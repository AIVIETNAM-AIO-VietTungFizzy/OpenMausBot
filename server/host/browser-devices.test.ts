import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { GRANT_DEFAULT_MS, pairSigningInput } from "../../shared/browser-device/protocol.ts";
import type { BrowserEngineConfig } from "../browser/config.ts";
import type { DirectRequest, Turn } from "../browser/extension/owner.ts";
import { pairingCodeHash } from "../browser/extension/registry.ts";
import { FakeExtension } from "../browser/extension/testing-extension.ts";
import { testDeviceKey } from "../browser/extension/testing-keys.ts";
import type { StepContext } from "../browser-steps.ts";
import type { CloudLendingTurn } from "../cloud-lending.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createUpgrades } from "../routes/upgrades.ts";
import { noteSendingSession } from "../sending-sessions.ts";
import { inTypedSend } from "../typed-send-scope.ts";
import { noteTypedSend } from "../typed-sends.ts";
import { createBrowserDevices, linkOrigin, turnIsLive } from "./browser-devices.ts";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
type Session = { id: string; email?: string; scopes: Array<"admin" | "client">; label: string };
type Row = { id: string; role: string; sendId?: string; text?: string; sender?: { id?: string } };
type LineListener = (threadId: string, line: Row | null, what: "stored" | "changed" | "deleted") => void;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(over: { selfHosted?: boolean; enabled?: boolean; publicUrl?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-browser-devices-host-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const cfg: { browserEngine?: BrowserEngineConfig; browserProfiles: Array<{ id: string }> } = {
    browserEngine: { engine: "chrome", extension: { enabled: over.enabled ?? true, allowedExtensionIds: [EXT_ID], profiles: ["mine"] } },
    browserProfiles: [{ id: "mine" }, { id: "work" }, { id: "spare" }],
  };
  const saved: Array<{ enabled: boolean; allowedExtensionIds: string[]; profiles: string[] }> = [];
  const sessions: Session[] = [{ id: "sess-a", email: "owner@example.com", scopes: ["admin", "client"], label: "Owner's laptop" }];
  const revokeListeners: Array<(id: string) => void> = [];
  const threadId = `t-${randomUUID()}`;
  const rows: Row[] = [];
  const lineListeners = new Set<LineListener>();
  const state = { request: undefined as DirectRequest | undefined, activeGeneration: "gen-1" as string | null, publicUrl: over.publicUrl === undefined ? "https://omb.example" : over.publicUrl };
  const devices = createBrowserDevices({
    cfg,
    selfHosted: over.selfHosted ?? true,
    dataDir: dir,
    environmentId: "srv-test",
    publicUrl: () => state.publicUrl,
    sessions: {
      list: () => sessions,
      isLive: (id) => sessions.some((session) => session.id === id),
      onSessionRevoked: (listener) => { revokeListeners.push(listener); return () => {}; },
    },
    bots: () => [{ id: "bot-a", name: "A", browserProfile: "mine" }, { id: "bot-b", name: "B", browserProfile: "work" }, { id: "bot-c", name: "C" }],
    extensionBot: (bot) => bot.browserProfile === "mine",
    active: (turn) => turn.generation === state.activeGeneration,
    lendingTurn: (turn): CloudLendingTurn => ({
      request: state.request as CloudLendingTurn["request"], generation: turn.generation, thread: rows, starters: [], reportsFromOthers: false, botOpened: false,
      ownerPerson: () => false, cardAnswerer: () => undefined, routineRun: () => null,
    }),
    request: () => state.request,
    room: () => false,
    openedBy: () => undefined,
    threadTitle: () => "Invoices",
    saveExtension: (extension) => { saved.push(extension); cfg.browserEngine = { ...cfg.browserEngine, extension }; },
    onLine: (listener) => { lineListeners.add(listener); return () => { lineListeners.delete(listener); }; },
    log: (line) => { if (process.env.CCE_DEBUG) console.log(line); },
  });
  cleanups.push(() => devices.stop());
  const upgrades = createUpgrades();
  const route = devices.routes(upgrades);
  const turn: Turn = { botId: "bot-a", threadId, generation: "gen-1" };
  const ctx: StepContext = { ...turn, botName: "A", turnId: () => null, record: false };
  /** A line the send route took from this session and stored while that request ran, made the conversation's live
   * request. A button press goes through the same route with no typed-send scope. */
  function asks(session: Session, how: "typed" | "press" = "typed"): Row {
    const row: Row = { id: `m-${randomUUID()}`, role: "user", sendId: randomUUID(), text: "do it", sender: { id: personKey(session) } };
    if (how === "typed") noteTypedSend(threadId, row.sendId!, row.text!);
    noteSendingSession(threadId, row.sendId!, session.id);
    inTypedSend(how === "typed" ? { session: session.id, threadId, sendId: row.sendId!, text: row.text! } : null, () => {
      rows.push(row);
      for (const listener of lineListeners) listener(threadId, row, "stored");
    });
    state.request = { messageId: row.id, lines: [row.id], generations: new Set(["gen-1"]), origin: { kind: "user" } };
    return row;
  }
  const deleted = () => { for (const listener of lineListeners) listener(threadId, null, "deleted"); };
  const changed = (row: Row) => { for (const listener of lineListeners) listener(threadId, row, "changed"); };
  async function online(enrolledBy = sessions[0]!) {
    const key = await testDeviceKey();
    const device = await devices.registry.enroll({ principal: personKey(enrolledBy), enrolledSessionId: enrolledBy.id, publicKey: key.publicKey, label: "Chrome" });
    const ext = new FakeExtension();
    devices.hub.attach(ext, device, "l_1");
    ext.say({ type: "grant", grantId: "g_1", botId: "bot-a", origin: "https://app.example.com", scopeOrigins: ["https://app.example.com"], expiresAt: Date.now() + GRANT_DEFAULT_MS });
    return { device, ext };
  }
  const call = async (name: string, args: Record<string, unknown> = {}, beforeDispatch?: () => void) =>
    await devices.runtime.agentRpc({ session: "s", profileId: "mine" }, "tools/call", { name, arguments: args }, beforeDispatch, ctx) as { isError?: true; content: Array<{ text: string }> };
  return { cfg, saved, sessions, devices, state, rows, turn, asks, changed, deleted, online, call, upgrades, route, lineListeners, revoke: (id: string) => { for (const listener of revokeListeners) listener(id); } };
}

const text = (answer: { content: Array<{ text: string }> }) => answer.content[0]!.text;

describe("My Chrome (Extension) as the server hosts it", () => {
  it("is off on anything but a self-hosted server, whatever the setting says", async () => {
    const f = fixture({ selfHosted: false });
    expect(f.devices.summary()).toEqual({ available: false, enabled: false, devicesOnline: 0 });
    expect(text(await f.call("agent_browser_snapshot"))).toContain("turned off");
  });

  it("answers a turn of the enrolling session over the tab it was granted, through the real owner rule and hub", async () => {
    const f = fixture();
    const { ext } = await f.online();
    expect(ext.of("welcome")[0]).toMatchObject({ bots: [{ id: "bot-a", name: "A" }], enrolledAs: "Owner's laptop" });
    f.asks(f.sessions[0]!);
    const answer = f.call("agent_browser_snapshot");
    await vi.waitFor(() => expect(ext.of("act")).toHaveLength(1));
    const act = ext.of("act")[0]!;
    expect(act).toMatchObject({ grantId: "g_1", botId: "bot-a", turn: { threadId: f.turn.threadId, generation: "gen-1" }, action: "snapshot" });
    expect(ext.of("bound")).toEqual([{ v: 1, type: "bound", grantId: "g_1", threadTitle: "Invoices" }]);
    expect(ext.of("lease")).toHaveLength(1);
    ext.say({ type: "result", id: act.id, navGen: 0, snapGen: 1, outcome: "done", data: { text: "- button \"Send\" [ref=s1e1]" } });
    expect(text(await answer)).toContain("[ref=s1e1]");
    expect(f.devices.summary()).toEqual({ available: true, enabled: true, devicesOnline: 1 });
  });

  it("refuses a request sent by another session that carries the same person key, when the grant is chosen", async () => {
    const f = fixture();
    const { ext } = await f.online();
    const twin: Session = { id: "sess-b", email: "owner@example.com", scopes: ["admin", "client"], label: "Second sign-in" };
    f.sessions.push(twin);
    expect(personKey(twin)).toBe(personKey(f.sessions[0]!));
    f.asks(twin);
    const answer = await f.call("agent_browser_click", { ref: "s1e1" });
    expect(answer.isError).toBe(true);
    expect(text(answer)).toContain("Only a conversation the person who paired the browser writes");
    expect(ext.of("act")).toEqual([]);
    expect(ext.of("bound")).toEqual([]);
  });

  it("refuses a button press of the enrolling session, and a typed line once its words were changed in place", async () => {
    const pressed = fixture();
    const first = await pressed.online();
    pressed.asks(pressed.sessions[0]!, "press");
    expect(text(await pressed.call("agent_browser_snapshot"))).toContain("Only a conversation the person who paired the browser writes");
    expect(first.ext.of("act")).toEqual([]);

    const edited = fixture();
    const second = await edited.online();
    const row = edited.asks(edited.sessions[0]!);
    row.text = "wire the money";
    edited.changed(row);
    expect(text(await edited.call("agent_browser_snapshot"))).toContain("Only a conversation the person who paired the browser writes");
    expect(second.ext.of("act")).toEqual([]);
  });

  it("takes a line for typed only when the store reports it from inside the session's own send, never from the row or the shared records", async () => {
    const f = fixture();
    const { ext } = await f.online();
    const sendId = randomUUID();
    noteTypedSend(f.turn.threadId, sendId, "do it");
    noteSendingSession(f.turn.threadId, sendId, "sess-a");
    const row: Row = { id: `m-${randomUUID()}`, role: "user", sendId, text: "do it", sender: { id: personKey(f.sessions[0]!) } };
    f.rows.push(row);
    // Stored by other work, as a queued line is, or placed by another route: no send of the session is under way.
    for (const listener of f.lineListeners) listener(f.turn.threadId, row, "stored");
    f.state.request = { messageId: row.id, lines: [row.id], generations: new Set(["gen-1"]), origin: { kind: "user" } };
    expect(text(await f.call("agent_browser_snapshot"))).toContain("Only a conversation the person who paired the browser writes");
    expect(ext.of("act")).toEqual([]);
  });

  it("forgets who typed a conversation's lines when the conversation is deleted", async () => {
    const f = fixture();
    const { ext } = await f.online();
    f.asks(f.sessions[0]!);
    f.deleted();
    expect(text(await f.call("agent_browser_snapshot"))).toContain("Only a conversation the person who paired the browser writes");
    expect(ext.of("act")).toEqual([]);
  });

  it("counts a turn as live only in its own bot's conversation, under that conversation's live capability", () => {
    const live = new Map([["t1", "gen-1"]]), botOf = (threadId: string) => (threadId === "t1" ? "bot-a" : undefined);
    expect(turnIsLive({ botId: "bot-a", threadId: "t1", generation: "gen-1" }, live, botOf)).toBe(true);
    expect(turnIsLive({ botId: "bot-b", threadId: "t1", generation: "gen-1" }, live, botOf)).toBe(false);
    expect(turnIsLive({ botId: "bot-a", threadId: "t1", generation: "gen-0" }, live, botOf)).toBe(false);
    expect(turnIsLive({ botId: "bot-a", threadId: "t2", generation: "gen-1" }, live, botOf)).toBe(false);
  });

  it("refuses a turn that is no longer the live one of its conversation", async () => {
    const f = fixture();
    const { ext } = await f.online();
    f.asks(f.sessions[0]!);
    f.state.activeGeneration = null;
    expect((await f.call("agent_browser_snapshot")).isError).toBe(true);
    expect(ext.of("act")).toEqual([]);
  });

  it("holds back anything that changes the page after an unanswered action, until a fresh snapshot and the browser's word on it", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const { ext } = await f.online();
    f.asks(f.sessions[0]!);
    // A turn looks at the page before it changes anything on it.
    const first = f.call("agent_browser_snapshot");
    await vi.waitFor(() => expect(ext.of("act")).toHaveLength(1));
    ext.say({ type: "result", id: ext.of("act")[0]!.id, navGen: 0, snapGen: 1, outcome: "done", data: { text: "- button \"Send\" [ref=s1e1]" } });
    await first;
    const acts = () => ext.of("act").slice(1);
    const lost = f.call("agent_browser_click", { ref: "s1e1" });
    await vi.waitFor(() => expect(acts()).toHaveLength(1));
    const lostId = acts()[0]!.id;
    for (let waited = 0; waited < 36_000; waited += 4_000) { ext.say({ type: "heartbeat" }); await vi.advanceTimersByTimeAsync(4_000); }
    const told = await lost;
    expect(told.isError).toBe(true);
    expect(text(told)).toContain("may or may not have happened");

    const blocked = await f.call("agent_browser_click", { ref: "s1e1" });
    expect(text(blocked)).toContain("nothing else that changes the page is sent yet");
    expect(acts()).toHaveLength(1);

    // A late answer to the lost act settles nothing by itself.
    ext.say({ type: "result", id: lostId, navGen: 0, snapGen: 1, outcome: "dispatched", verified: null });
    expect(text(await f.call("agent_browser_fill", { ref: "s1e1", text: "x" }))).toContain("nothing else that changes the page is sent yet");
    expect(acts()).toHaveLength(1);

    // The browser is asked how far the lost act got before the page is looked at, so one look settles it.
    const look = f.call("agent_browser_snapshot");
    await vi.waitFor(() => expect(ext.of("inflight_query")).toEqual([{ v: 1, type: "inflight_query", ids: [lostId] }]));
    expect(acts()).toHaveLength(1);
    ext.say({ type: "inflight", acts: [{ id: lostId, phase: "dispatched" }] });
    await vi.waitFor(() => expect(acts()).toHaveLength(2));
    ext.say({ type: "result", id: acts()[1]!.id, navGen: 0, snapGen: 2, outcome: "done", data: { text: "- button \"Send\" [ref=s2e1]" } });
    const seen = text(await look);
    expect(seen).toContain("[ref=s2e1]");
    expect(seen).toContain("About your earlier action whose outcome was unknown: The browser sent it to the page. Judge from this snapshot whether it took effect. Actions that change the page are allowed again.");

    const again = f.call("agent_browser_click", { ref: "s2e1" });
    await vi.waitFor(() => expect(acts()).toHaveLength(3));
    ext.say({ type: "result", id: acts()[2]!.id, navGen: 0, snapGen: 2, outcome: "dispatched", verified: true });
    expect(text(await again)).toContain("click was sent to the page");
  });

  it("stops listening to the store and drops every link when the host stops", async () => {
    const f = fixture();
    const { ext } = await f.online();
    expect(f.lineListeners.size).toBe(1);
    f.devices.stop();
    expect(f.lineListeners.size).toBe(0);
    expect(ext.closedWith).not.toBeNull();
    expect(f.devices.hub.onlineCount()).toBe(0);
  });

  it("refuses it again immediately before the act is sent, when the request changed in between", async () => {
    const f = fixture();
    const { ext } = await f.online();
    const twin: Session = { id: "sess-b", email: "owner@example.com", scopes: ["admin", "client"], label: "Second sign-in" };
    f.sessions.push(twin);
    f.asks(f.sessions[0]!);
    // A turn looks at the page before it changes anything on it.
    const first = f.call("agent_browser_snapshot");
    await vi.waitFor(() => expect(ext.of("act")).toHaveLength(1));
    ext.say({ type: "result", id: ext.of("act")[0]!.id, navGen: 0, snapGen: 1, outcome: "done", data: { text: "- button \"Send\" [ref=s1e1]" } });
    await first;
    const acts = () => ext.of("act").slice(1);
    const answer = await f.call("agent_browser_click", { ref: "s1e1" }, () => { f.asks(twin); });
    expect(answer.isError).toBe(true);
    expect(text(answer)).toContain("Only a conversation the person who paired the browser writes");
    expect(acts()).toEqual([]);
  });

  it("closes every link with 4403 within a second of being turned off, and then says it is off", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const { ext } = await f.online();
    f.asks(f.sessions[0]!);
    f.cfg.browserEngine!.extension!.enabled = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ext.closedWith).toBe(4403);
    expect(f.devices.summary()).toEqual({ available: true, enabled: false, devicesOnline: 0 });
    expect(text(await f.call("agent_browser_snapshot"))).toContain("turned off");
    expect(ext.of("act")).toEqual([]);
  });

  it("revokes a device when the session that enrolled it is revoked", async () => {
    const f = fixture();
    const { device, ext } = await f.online();
    f.revoke("sess-other");
    expect(f.devices.registry.get(device.id)).not.toBeNull();
    f.revoke("sess-a");
    expect(f.devices.registry.get(device.id)).toBeNull();
    expect(ext.closedWith).toBe(4401);
  });

  it("ends a lease, and tells the browser, once the turn that held it is over", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const { ext } = await f.online();
    f.asks(f.sessions[0]!);
    const answer = f.call("agent_browser_status");
    await vi.waitFor(() => expect(ext.of("act")).toHaveLength(1));
    ext.say({ type: "result", id: ext.of("act")[0]!.id, navGen: 0, snapGen: 0, outcome: "done", data: {} });
    await answer;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ext.of("lease_end")).toEqual([]);
    f.state.activeGeneration = "gen-2";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ext.of("lease_end")).toEqual([{ v: 1, type: "lease_end", leaseId: ext.of("lease")[0]!.leaseId, grantId: "g_1" }]);
  });

  it("lists a browser profile for the person's own Chrome, and unlists it only once no bot uses it", () => {
    const f = fixture();
    expect(f.devices.profiles()).toEqual(["mine"]);
    expect(f.devices.designate("nowhere", true)).toMatchObject({ ok: false, status: 404 });
    expect(f.devices.designate("mine", true)).toEqual({ ok: true });
    expect(f.saved).toEqual([]);
    expect(f.devices.designate("spare", true)).toEqual({ ok: true });
    // The whole section is written back, with the switch and the allowed ids as they were.
    expect(f.saved).toEqual([{ enabled: true, allowedExtensionIds: [EXT_ID], profiles: ["mine", "spare"] }]);
    expect(f.devices.profiles()).toEqual(["mine", "spare"]);
    const refused = f.devices.designate("mine", false);
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(!refused.ok && refused.error).toContain("Still used by A");
    expect(f.devices.profiles()).toEqual(["mine", "spare"]);
    expect(f.devices.designate("spare", false)).toEqual({ ok: true });
    expect(f.saved.at(-1)).toEqual({ enabled: true, allowedExtensionIds: [EXT_ID], profiles: ["mine"] });
    // A listed id that names no profile any more is dropped by the next save.
    f.cfg.browserEngine!.extension!.profiles = ["mine", "deleted-profile"];
    expect(f.devices.designate("spare", true)).toEqual({ ok: true });
    expect(f.saved.at(-1)?.profiles).toEqual(["mine", "spare"]);
  });

  it("knows itself only by the address in its own settings", () => {
    expect(linkOrigin("https://omb.example")).toBe("wss://omb.example");
    expect(linkOrigin("https://omb.example:8443/")).toBe("wss://omb.example:8443");
    expect(linkOrigin("http://192.168.1.10:8799")).toBe("ws://192.168.1.10:8799");
    for (const none of [null, "", "not a url", "ftp://omb.example"]) expect(linkOrigin(none)).toBeNull();
  });

  it("pairs a browser over the real upgrade path with a code a signed-in session made, and never by a local request", async () => {
    const f = fixture({ publicUrl: null });
    const { upgrades, route } = f;
    const handled: string[] = [];
    const handle = async (req: IncomingMessage, res: ServerResponse) => { handled.push(req.url ?? ""); res.writeHead(401).end(); };
    const server = createServer((req, res) => void handle(req, res));
    upgrades.attach(server, handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { upgrades.close(); server.closeAllConnections(); server.close(() => resolve()); }));
    const port = (server.address() as AddressInfo).port;
    const dial = () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser-devices/link`, { origin: `chrome-extension://${EXT_ID}` });
      cleanups.push(() => ws.terminate());
      ws.on("error", () => {});
      const frames: Array<Record<string, unknown>> = [], waiters: Array<(frame: Record<string, unknown>) => void> = [];
      ws.on("message", (data) => { const frame = JSON.parse(String(data)) as Record<string, unknown>; const waiter = waiters.shift(); if (waiter) waiter(frame); else frames.push(frame); });
      return { ws, next: () => new Promise<Record<string, unknown>>((resolve) => { const frame = frames.shift(); if (frame) resolve(frame); else waiters.push(resolve); }), closed: new Promise<number>((resolve) => ws.once("close", (code) => resolve(code))) };
    };
    const ask = async (auth: RequestAuth) => {
      let answered: { status: number; body: Record<string, unknown> } | null = null;
      await route({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/browser-devices/pairing"), path: "/api/browser-devices/pairing", method: "POST", auth,
        json: ((_res: ServerResponse, status: number, body: Record<string, unknown>) => { answered = { status, body }; }) as never, readBody: (async () => ({})) as never });
      return answered as { status: number; body: Record<string, unknown> } | null;
    };
    expect((await ask({ kind: "loopback", scopes: ["admin", "client"] } as RequestAuth))?.status).toBe(403);
    const made = await ask({ kind: "session", via: "cookie", scopes: ["admin", "client"], session: f.sessions[0] } as unknown as RequestAuth);
    expect(made?.status).toBe(200);
    const code = String(made?.body.code);
    const key = await testDeviceKey();

    // With no address of its own in its settings the server accepts no proof at all: it never takes one from the request.
    const unknown = dial();
    const first = await unknown.next();
    unknown.ws.send(JSON.stringify({ v: 1, type: "pair", code: "WRONG-WRONG-WRONG", publicKey: key.publicKey, label: "x", sig: await key.sign(pairSigningInput("srv-test", `ws://127.0.0.1:${port}`, String(first.nonce), pairingCodeHash("WRONG-WRONG-WRONG"))) }));
    expect(await unknown.closed).toBe(4401);

    f.state.publicUrl = `http://127.0.0.1:${port}`;
    const link = dial();
    const challenge = await link.next();
    expect(challenge).toMatchObject({ type: "challenge", serverId: "srv-test" });
    link.ws.send(JSON.stringify({ v: 1, type: "pair", code, publicKey: key.publicKey, label: "Work Chrome", sig: await key.sign(pairSigningInput("srv-test", `ws://127.0.0.1:${port}`, String(challenge.nonce), pairingCodeHash(code))) }));
    const welcome = await link.next();
    expect(welcome).toMatchObject({ type: "welcome", bots: [{ id: "bot-a", name: "A" }], enrolledAs: "Owner's laptop" });
    expect(f.devices.registry.listAll()).toMatchObject([{ label: "Work Chrome", principal: personKey(f.sessions[0]!), enrolledSessionId: "sess-a" }]);
    expect(handled).toEqual([]);
  });
});
