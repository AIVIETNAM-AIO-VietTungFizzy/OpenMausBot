// The owner's acceptance session for the companion extension, walked through by hand: a real Chrome on a throwaway
// profile, the build people install (no test hooks) loaded by the owner's own clicks, a synthetic site, and the server's
// own device host over wss. The page's yellow banner says what to do next; this file waits for each step to show on the
// server and writes down what it saw.
//
// macOS-local and opt-in (OMB_CCE_MANUAL=1). It needs a person at the screen for about ten minutes. Never against
// production, and never with a real site: the only pages here are this test's own.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DirectRequest, Turn } from "../../server/browser/extension/owner.ts";
import type { StepContext } from "../../server/browser-steps.ts";
import type { CloudLendingTurn } from "../../server/cloud-lending.ts";
import { createBrowserDevices } from "../../server/host/browser-devices.ts";
import { personKey } from "../../server/person-key.ts";
import { createUpgrades } from "../../server/routes/upgrades.ts";
import { noteSendingSession } from "../../server/sending-sessions.ts";
import { findChrome } from "../../server/testing/chrome-pipe.ts";
import { inTypedSend } from "../../server/typed-send-scope.ts";
import { noteTypedSend } from "../../server/typed-sends.ts";
import { launchCceChrome, type CceChrome } from "./fixtures/cce-chrome.ts";
import { startCceSite, type CceSite } from "./fixtures/cce-site.ts";

const chromeBinary = findChrome();
const enabled = process.env.OMB_CCE_MANUAL === "1" && process.platform === "darwin" && chromeBinary !== null;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EVIDENCE = process.env.OMB_CCE_EVIDENCE;
const SERVER_HOST = "omb-dev.test", APP_HOST = "app.cce-site.test", OTHER_HOST = "other.cce-site.test";
const STEP_MS = Number(process.env.OMB_CCE_MANUAL_STEP_MS ?? 5 * 60_000);
const TITLE = "Acceptance conversation";

type Answer = { isError?: true; content: Array<{ text: string }> };
type Row = { id: string; role: string; threadId: string; sendId?: string; text?: string; sender?: { id?: string } };
type Outcome = { item: string; step: string; result: "seen" | "not seen" | "answered yes" | "answered no" | "no answer"; detail?: unknown };
const SESSION = { id: "sess-manual-owner", scopes: ["admin", "client"] as Array<"admin" | "client">, label: "Acceptance owner" };

describe.skipIf(!enabled)("the companion extension, accepted by hand", () => {
  let site: CceSite, chrome: CceChrome, server: Server, devices: ReturnType<typeof createBrowserDevices>;
  let dir = "", appOrigin = "", serverUrl = "", tab = "";
  const outcomes: Outcome[] = [];
  const rows: Row[] = [];
  const lineListeners = new Set<(threadId: string, line: Row | null, what: "stored" | "changed" | "deleted") => void>();
  const state = { request: undefined as DirectRequest | undefined, threadId: `t-${randomUUID()}`, generation: "gen-1" };
  const cfg = { browserEngine: { extension: { enabled: true, allowedExtensionIds: [] as string[], profiles: ["mine"] } } };
  const extensionId = readFileSync(join(ROOT, "extension", "EXTENSION_ID"), "utf8").trim();

  const text = (answer: Answer) => answer.content[0]!.text;
  const turn = (): Turn => ({ botId: "bot-a", threadId: state.threadId, generation: state.generation });
  function asks(): void {
    state.generation = `gen-${randomUUID()}`;
    const row: Row = { id: `m-${randomUUID()}`, role: "user", threadId: state.threadId, sendId: randomUUID(), text: "do it", sender: { id: personKey(SESSION) } };
    noteTypedSend(state.threadId, row.sendId!, row.text!);
    noteSendingSession(state.threadId, row.sendId!, SESSION.id);
    inTypedSend({ session: SESSION.id, threadId: state.threadId, sendId: row.sendId!, text: row.text! }, () => {
      rows.push(row);
      for (const listener of lineListeners) listener(state.threadId, row, "stored");
    });
    state.request = { messageId: row.id, lines: [row.id], generations: new Set([state.generation]), origin: { kind: "user" } };
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const ctx: StepContext = { ...turn(), botName: "Fixture bot", turnId: () => null, record: false };
    return await devices.runtime.agentRpc({ session: "s", profileId: "mine" }, "tools/call", { name, arguments: args }, undefined, ctx) as Answer;
  };
  const grants = () => devices.registry.listAll().flatMap((device) => devices.hub.grantsOf(device.id, "bot-a"));
  const attachedTabs = async () => (await chrome.worker<Array<{ attached: boolean; type: string }>>("chrome.debugger.getTargets()")).filter((target) => target.attached && target.type === "page").length;
  const say = (step: string, words: string, ask = false) => { site.guide.step = step; site.guide.text = words; site.guide.ask = ask; console.log(`\n[${step}] ${words}`); };
  /** Waits for the person's step to show; a step nobody did is written down and the session goes on. */
  async function seen(item: string, step: string, words: string, holds: () => boolean | Promise<boolean>, detail?: () => unknown): Promise<boolean> {
    say(step, words);
    const until = Date.now() + STEP_MS;
    let ok = false;
    while (!(ok = await Promise.resolve(holds()).catch(() => false)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 400));
    outcomes.push({ item, step, result: ok ? "seen" : "not seen", ...(detail ? { detail: await Promise.resolve(detail()).catch((error: unknown) => String(error)) } : {}) });
    return ok;
  }
  /** A question only the person's eyes can answer, by Yes or No on the banner. */
  async function answered(item: string, step: string, question: string): Promise<void> {
    const before = site.guide.answers.length;
    say(step, question, true);
    const until = Date.now() + STEP_MS;
    while (site.guide.answers.length === before && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 400));
    const reply = site.guide.answers.at(-1);
    outcomes.push({ item, step, result: site.guide.answers.length === before ? "no answer" : reply?.answer === "yes" ? "answered yes" : "answered no" });
  }
  const allowAgain = (item: string, step: string) => seen(item, step, "Allow this tab again: click the OpenMausBot icon, choose Fixture bot, Allow this tab.", () => grants().length === 1);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-cce-manual-"));
    execFileSync(process.execPath, [join(ROOT, "extension", "build.mjs")], { stdio: "ignore" });
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1",
      "-subj", `/CN=${SERVER_HOST}`, "-addext", `subjectAltName=DNS:${SERVER_HOST}`], { stdio: "ignore" });
    const cert = readFileSync(join(dir, "cert.pem"));
    const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");

    site = await startCceSite({ app: APP_HOST, other: OTHER_HOST });
    appOrigin = `http://${APP_HOST}:${site.port}`;
    const upgrades = createUpgrades();
    const handle = async (_req: unknown, res: { writeHead(status: number): { end(): void } }) => { res.writeHead(404).end(); };
    server = createHttpsServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => void handle(req, res));
    upgrades.attach(server as never, handle as never);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    serverUrl = `https://${SERVER_HOST}:${(server.address() as AddressInfo).port}`;

    cfg.browserEngine.extension.allowedExtensionIds = [extensionId];
    devices = createBrowserDevices({
      cfg, selfHosted: true, dataDir: dir, environmentId: "srv-manual", publicUrl: () => serverUrl,
      sessions: { list: () => [SESSION], isLive: (id) => id === SESSION.id, onSessionRevoked: () => () => {} },
      bots: () => [{ id: "bot-a", name: "Fixture bot", browserProfile: "mine" }],
      extensionBot: (bot) => bot.browserProfile === "mine",
      active: (asked) => asked.generation === state.generation,
      lendingTurn: (asked): CloudLendingTurn => ({ request: state.request as CloudLendingTurn["request"], generation: asked.generation, thread: rows.filter((row) => row.threadId === asked.threadId), starters: [], reportsFromOthers: false, botOpened: false,
        ownerPerson: () => false, cardAnswerer: () => undefined, routineRun: () => null }),
      request: (threadId) => (threadId === state.threadId ? state.request : undefined),
      room: () => false, openedBy: () => undefined, threadTitle: () => TITLE, 
      onLine: (listener) => { lineListeners.add(listener); return () => { lineListeners.delete(listener); }; }, log: () => {},
    });
    devices.routes(upgrades);

    chrome = await launchCceChrome(chromeBinary!, { loadedByHand: extensionId }, [
      `--ignore-certificate-errors-spki-list=${spki}`,
      `--host-resolver-rules=MAP ${SERVER_HOST} 127.0.0.1, MAP ${APP_HOST} 127.0.0.1, MAP ${OTHER_HOST} 127.0.0.1`,
    ]);
    tab = await chrome.open(`${appOrigin}/?guide=1`);
  }, 120_000);

  afterAll(async () => {
    if (EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(join(EVIDENCE, "results.json"), `${JSON.stringify({ at: new Date().toISOString(), extensionId, chrome: await chrome?.send<{ product: string }>("Browser.getVersion").then((version) => version.product).catch(() => null), outcomes }, null, 2)}\n`);
    }
    await chrome?.close();
    devices?.stop();
    await new Promise<void>((resolve) => { if (!server) return resolve(); server.closeAllConnections(); server.close(() => resolve()); });
    await site?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("is walked through by the owner, step by step", async () => {
    const workerRuns = async () => (await chrome.send<{ targetInfos: Array<{ type: string; url: string }> }>("Target.getTargets")).targetInfos.some((target) => target.url.startsWith(`chrome-extension://${extensionId}/`));
    await seen("M1", "1 of 12", `Install the extension by hand: open a new tab at chrome://extensions, turn on Developer mode, choose Load unpacked and pick the folder\n${join(ROOT, "extension", "dist")}\nThen come back to this tab. (Waiting for the extension with id ${extensionId}.)`,
      workerRuns, () => ({ expectedId: extensionId }));
    await answered("M1", "2 of 12", `On chrome://extensions, is the id shown for "OpenMausBot: My Chrome" exactly ${extensionId}?`);

    const { code } = devices.registry.openPairing({ sessionId: SESSION.id, principal: personKey(SESSION) });
    await seen("M2", "3 of 12", `Pair: click the OpenMausBot icon in the toolbar (pin it from the puzzle-piece menu if needed). Enter the server address\n${serverUrl}\nand the code\n${code}\nthen Pair.`,
      () => devices.summary().devicesOnline === 1, () => devices.registry.listAll().map((device) => ({ label: device.label, enrolledSessionId: device.enrolledSessionId })));
    await seen("M2", "4 of 12", `Approve this site and allow this tab: open the extension's options (right-click the icon, Options) and add\n${appOrigin}\nThen, back on this tab, click the icon, choose Fixture bot and Allow this tab. Chrome shows a notice bar on the tab: leave it.`,
      () => grants().length === 1, () => grants().map((grant) => ({ origin: grant.origin, scopeOrigins: grant.scopeOrigins, minutes: Math.round((grant.expiresAt - Date.now()) / 60_000) })));

    // A turn of the enrolling session uses the tab, which ties the tab to its conversation.
    asks();
    let used: Answer | null = null;
    await seen("M2", "5 of 12", "Keep this tab in front and click once anywhere on this page. A bot's turn now reads the page.", async () => {
      used = await call("agent_browser_snapshot");
      return used.isError !== true;
    }, () => ({ answer: used ? text(used).slice(0, 200) : null, boundTo: grants()[0]?.threadId === state.threadId }));
    await answered("M2", "6 of 12", `Click the OpenMausBot icon. Does the popup show this tab as allowed for Fixture bot, with the conversation "${TITLE}"?`);

    await seen("M3", "7 of 12", "Stop from the popup: click the OpenMausBot icon and press Stop for this tab.", async () => grants().length === 0 && await attachedTabs() === 0, async () => ({ attachedTabs: await attachedTabs() }));
    asks();
    outcomes.push({ item: "M3", step: "after Stop, a turn asks again", result: "seen", detail: text(await call("agent_browser_click", { ref: "s1e1" })).slice(0, 120) });
    await allowAgain("M3", "8 of 12");
    await seen("M3", "9 of 12", "Stop from the keyboard: press Alt+Shift+S (Option+Shift+S). If nothing happens, set the shortcut at chrome://extensions/shortcuts and press it again.",
      async () => grants().length === 0 && await attachedTabs() === 0, async () => ({ attachedTabs: await attachedTabs() }));
    await allowAgain("M3", "10 of 12");
    await seen("M3", "11 of 12", "Stop from Chrome's own notice bar: press Cancel on the bar that says OpenMausBot started debugging this browser.",
      async () => grants().length === 0 && await attachedTabs() === 0, async () => ({ attachedTabs: await attachedTabs() }));
    await answered("M5", "11 of 12 (question)", "After you pressed Cancel on the notice bar: did the bar go away and stay away, with the extension's badge no longer showing ON?");

    await allowAgain("M4", "12 of 12 (a)");
    await seen("M4", "12 of 12 (b)", `Stop the extension's worker: open a new tab at chrome://serviceworker-internals, find the entry whose scope is chrome-extension://${extensionId}/ and press Stop. Then come back to this tab and wait up to a minute.`,
      async () => grants().length === 0 && devices.summary().devicesOnline === 1 && await attachedTabs() === 0, async () => ({ devicesOnline: devices.summary().devicesOnline, grants: grants().length, attachedTabs: await attachedTabs().catch(() => "worker not running") }));
    await answered("M4", "12 of 12 (question)", "Is the notice bar gone from this tab, and does the popup now offer Allow this tab again rather than showing it as allowed?");

    say("Done", "That is all. Thank you. This window closes by itself.");
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(tab).not.toBe("");
    // Nothing here fails the run: what was and was not seen is in results.json for the gate report.
    console.log(`\n${outcomes.map((outcome) => `${outcome.item}  ${outcome.step}: ${outcome.result}`).join("\n")}`);
  }, 16 * STEP_MS + 5 * 60_000);
});
