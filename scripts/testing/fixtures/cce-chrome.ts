// A real, visible Chrome on a throwaway profile, driven over --remote-debugging-pipe, with one unpacked extension loaded
// through the pipe. For the companion extension's end-to-end test.
//
// Chrome 137+ ignores --load-extension in branded builds, so the extension is loaded with Extensions.loadUnpacked,
// which needs --remote-debugging-pipe and --enable-unsafe-extension-debugging. Chrome exits when the pipe closes.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string };

export interface CceChrome {
  extensionId: string;
  /** A browser-level command. */
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Evaluates in the extension's service worker and returns the value; a rejected promise throws. */
  worker<T = unknown>(expression: string): Promise<T>;
  /** Opens a tab in front and waits until it finished loading. */
  open(url: string): Promise<string>;
  activate(targetId: string): Promise<void>;
  closeTab(targetId: string): Promise<void>;
  close(): Promise<void>;
}

/** `extension`: a folder to load through the pipe, or the id of one a person will load by hand in the window. */
export async function launchCceChrome(binary: string, extension: string | { loadedByHand: string }, flags: string[]): Promise<CceChrome> {
  const profile = mkdtempSync(join(tmpdir(), "omb-cce-e2e-profile-"));
  const child = spawn(binary, [
    `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--disable-sync", "--disable-background-networking",
    "--disable-component-update", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--window-size=1100,900", ...flags, "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const toChrome = child.stdio[3] as Writable, fromChrome = child.stdio[4] as Readable;
  const pending = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
  const listeners = new Set<(message: Message) => void>();
  let nextId = 0, buffer = Buffer.alloc(0), exited = false;
  child.once("exit", () => { exited = true; for (const waiting of pending.values()) waiting.reject(new Error("Chrome exited")); pending.clear(); });
  fromChrome.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end >= 0; end = buffer.indexOf(0)) {
      const message = JSON.parse(buffer.subarray(0, end).toString("utf8")) as Message;
      buffer = buffer.subarray(end + 1);
      const waiting = message.id === undefined ? undefined : pending.get(message.id);
      if (waiting && message.id !== undefined) {
        pending.delete(message.id);
        if (message.error) waiting.reject(new Error(message.error.message));
        else waiting.resolve((message.result ?? {}) as never);
      } else for (const listener of listeners) listener(message);
    }
  });
  const send = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> => new Promise<T>((resolve, reject) => {
    if (exited) return reject(new Error("Chrome exited"));
    const id = ++nextId;
    pending.set(id, { resolve: resolve as never, reject });
    toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const until = (matches: (message: Message) => boolean, timeoutMs: number, what: string) => new Promise<Message>((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(listener); reject(new Error(`timed out waiting for ${what}`)); }, timeoutMs);
    const listener = (message: Message) => { if (matches(message)) { clearTimeout(timer); listeners.delete(listener); resolve(message); } };
    listeners.add(listener);
  });

  const extensionId = typeof extension === "string" ? (await send<{ id: string }>("Extensions.loadUnpacked", { path: extension })).id : extension.loadedByHand;
  let workerSession: string | null = null;
  async function workerSessionId(): Promise<string> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { targetInfos } = await send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>("Target.getTargets");
      const worker = targetInfos.find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`));
      if (worker) return (await send<{ sessionId: string }>("Target.attachToTarget", { targetId: worker.targetId, flatten: true })).sessionId;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("the extension's service worker never started");
  }
  listeners.add((message) => { if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === workerSession) workerSession = null; });

  return {
    extensionId,
    send,
    async worker<T>(expression: string): Promise<T> {
      workerSession ??= await workerSessionId();
      const answer = await send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true }, workerSession);
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      return answer.result.value as T;
    },
    async open(url) {
      const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      const loaded = until((message) => message.sessionId === sessionId && message.method === "Page.loadEventFired", 15_000, `${url} to load`);
      await send("Page.navigate", { url }, sessionId);
      await loaded;
      // The test's own debugger leaves the tab before the extension attaches.
      await send("Target.detachFromTarget", { sessionId });
      await send("Target.activateTarget", { targetId });
      return targetId;
    },
    activate: async (targetId) => { await send("Target.activateTarget", { targetId }); },
    closeTab: async (targetId) => { await send("Target.closeTarget", { targetId }); },
    async close() {
      if (!exited) {
        await send("Browser.close").catch(() => undefined);
        await new Promise<void>((resolve) => { if (exited) resolve(); else { child.once("exit", () => resolve()); setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5_000); } });
      }
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
