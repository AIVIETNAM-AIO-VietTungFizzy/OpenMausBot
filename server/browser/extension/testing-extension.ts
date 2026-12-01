import { parseServerFrame, type ServerFrame } from "../../../shared/browser-device/protocol.ts";
import type { LinkSocket } from "./link.ts";

/** The extension's end of a link, in memory. */
export class FakeExtension implements LinkSocket {
  readonly OPEN = 1;
  readyState = 1;
  closedWith: number | "terminated" | null = null;
  readonly received: ServerFrame[] = [];
  #message: ((data: unknown, binary: boolean) => void) | null = null;
  #close: (() => void) | null = null;

  send(data: string): void {
    const parsed = parseServerFrame(data);
    if (!parsed.ok) throw new Error(`the server sent a frame the extension would refuse: ${parsed.error} ${data}`);
    this.received.push(parsed.frame);
  }
  close(code?: number): void { this.readyState = 3; this.closedWith = code ?? 1000; }
  terminate(): void { this.readyState = 3; this.closedWith = "terminated"; }
  on(event: string, listener: (...args: never[]) => void): unknown {
    if (event === "message") this.#message = listener as never;
    if (event === "close") this.#close = listener as never;
    return this;
  }
  say(frame: Record<string, unknown>): void { this.#message?.(JSON.stringify({ v: 1, ...frame }), false); }
  raw(text: string): void { this.#message?.(text, false); }
  drop(): void { this.readyState = 3; this.#close?.(); }
  of<T extends ServerFrame["type"]>(type: T): Array<Extract<ServerFrame, { type: T }>> {
    return this.received.filter((frame): frame is Extract<ServerFrame, { type: T }> => frame.type === type);
  }
}
