import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { linkSigningInput, pairSigningInput } from "../../../shared/browser-device/protocol.ts";
import { requestSource } from "../../request-auth.ts";
import { createUpgrades, type PublicUpgrade } from "../../routes/upgrades.ts";
import { LINK_PATH, MAX_PREAUTH_GLOBAL, MAX_PREAUTH_PER_SOURCE, acceptPublicLink } from "./link-auth.ts";
import { BrowserDeviceRegistry, pairingCodeHash, type DeviceRecord } from "./registry.ts";
import { testDeviceKey } from "./testing-keys.ts";

const EXT = "abcdefghijklmnopabcdefghijklmnop";
const ORIGIN = `chrome-extension://${EXT}`;
const SERVER_ID = "srv-test";
const CREATOR = { sessionId: "sess-owner", principal: "p_owner" };

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function harness(over: { deadlineMs?: number; source?: (req: IncomingMessage) => string; consoleLog?: true; sessionLive?: () => boolean; verifyGate?: Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-link-auth-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new BrowserDeviceRegistry({ file: join(dir, "browser-devices.json") });
  const state = { enabled: true, live: true, origin: "" };
  const attached: Array<{ ws: WebSocket; device: DeviceRecord; linkId: string }> = [];
  const handled: string[] = [];
  const logs: string[] = [];
  const upgrades = createUpgrades();
  upgrades.routePublic((path) => path === LINK_PATH, acceptPublicLink({
    enabled: () => state.enabled,
    allowedExtensionIds: () => [EXT],
    serverId: SERVER_ID,
    ownOrigins: () => [state.origin],
    registry: over.verifyGate === undefined ? registry : {
      consumeCode: (code, source) => registry.consumeCode(code, source), enroll: (input) => registry.enroll(input), revoke: (id, why) => registry.revoke(id, why),
      pairingLocked: () => registry.pairingLocked(),
      verifyLink: async (...args) => { await over.verifyGate; return registry.verifyLink(...args); },
    },
    sessionLive: over.sessionLive ?? (() => state.live),
    attach: (ws, device, linkId) => { attached.push({ ws: ws as unknown as WebSocket, device, linkId }); },
    ...(over.consoleLog ? {} : { log: (line: string) => logs.push(line) }),
    ...(over.deadlineMs ? { deadlineMs: over.deadlineMs } : {}),
    ...(over.source ? { source: over.source } : {}),
  }));
  const handle = async (req: IncomingMessage, res: ServerResponse) => { handled.push(req.url ?? ""); res.writeHead(401).end(); };
  const server: Server = createServer((req, res) => void handle(req, res));
  upgrades.attach(server, handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upgrades.close(); server.closeAllConnections(); server.close(() => resolve()); }));
  state.origin = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open: WebSocket[] = [];
  cleanups.push(() => { for (const ws of open) ws.terminate(); });

  function dial(origin: string | null = ORIGIN, path = LINK_PATH, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`${state.origin}${path}`, { ...(origin === null ? {} : { origin }), headers });
    open.push(ws);
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<(frame: Record<string, unknown>) => void> = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(frame); else frames.push(frame);
    });
    ws.on("error", () => {});
    return {
      ws,
      next: () => new Promise<Record<string, unknown>>((resolve) => { const frame = frames.shift(); if (frame) resolve(frame); else waiters.push(resolve); }),
      closed: new Promise<number>((resolve) => ws.once("close", (code) => resolve(code))),
      refused: new Promise<number>((resolve) => ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0))),
      send: (frame: unknown) => ws.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
    };
  }

  async function pair(code: string, key: Awaited<ReturnType<typeof testDeviceKey>>, origin = state.origin) {
    const link = dial();
    const challenge = await link.next();
    const sig = await key.sign(pairSigningInput(SERVER_ID, origin, String(challenge.nonce), pairingCodeHash(code)));
    link.send({ v: 1, type: "pair", code, publicKey: key.publicKey, label: "Test Chrome", sig });
    return { link, challenge, sig };
  }

  async function auth(deviceId: string, key: Awaited<ReturnType<typeof testDeviceKey>>, origin = state.origin, headers: Record<string, string> = {}) {
    const link = dial(ORIGIN, LINK_PATH, headers);
    const challenge = await link.next();
    const sig = await key.sign(linkSigningInput(SERVER_ID, origin, String(challenge.nonce), deviceId));
    link.send({ v: 1, type: "auth", deviceId, sig });
    return { link, challenge, sig };
  }

  return { registry, state, attached, handled, logs, dial, pair, auth };
}

describe("the extension's public link", () => {
  it("answers 404 when the feature is off, before any handshake", async () => {
    const h = await harness();
    h.state.enabled = false;
    expect(await h.dial().refused).toBe(404);
    expect(h.handled).toEqual([]);
  });

  it("answers 404 to an upgrade that came through a relayed stream", () => {
    const refuse = vi.fn();
    const registry = { consumeCode: vi.fn(), enroll: vi.fn(), verifyLink: vi.fn(), revoke: vi.fn(), pairingLocked: vi.fn() };
    const accept = acceptPublicLink({ enabled: () => true, allowedExtensionIds: () => [EXT], serverId: SERVER_ID, ownOrigins: () => ["wss://omb.example"], registry, sessionLive: () => true, attach: vi.fn() });
    accept({ headers: { origin: ORIGIN }, socket: {} } as unknown as IncomingMessage, { relayed: true, refuse } as unknown as PublicUpgrade);
    expect(refuse).toHaveBeenCalledWith(404);
  });

  it("answers 403 to any origin that is not an allowed extension", async () => {
    const h = await harness();
    for (const origin of [null, "https://omb.example", "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba", `${ORIGIN}/`, "chrome-extension://short"]) {
      expect(await h.dial(origin).refused, String(origin)).toBe(403);
    }
    expect(h.handled).toEqual([]);
  });

  it("never reaches the request handler, so no session or local trust is read", async () => {
    const h = await harness();
    const link = h.dial();
    expect((await link.next()).type).toBe("challenge");
    expect(h.handled).toEqual([]);
    expect(await h.dial(ORIGIN, "/api/browser-devices/other").refused).toBe(404);
    expect(h.handled).toEqual([]);
  });

  it("caps waiting sockets per source", async () => {
    const h = await harness();
    const waiting = Array.from({ length: MAX_PREAUTH_PER_SOURCE }, () => h.dial());
    for (const link of waiting) await link.next();
    expect(await h.dial().refused).toBe(429);
    waiting[0]!.ws.terminate();
    await vi.waitFor(async () => {
      const again = h.dial();
      expect((await Promise.race([again.next().then(() => "open"), again.refused.then(() => "refused")]))).toBe("open");
    });
  });

  it("caps waiting sockets overall, whatever sources they claim, by dropping the oldest for a newcomer", async () => {
    let n = 0;
    const h = await harness({ source: () => `source-${n++}` });
    const waiting = Array.from({ length: MAX_PREAUTH_GLOBAL }, () => h.dial());
    for (const link of waiting) await link.next();
    const newcomer = h.dial();
    expect((await newcomer.next()).type).toBe("challenge");
    await waiting[0]!.closed;
    expect(waiting[0]!.ws.readyState).toBe(WebSocket.CLOSED);
    expect(waiting[1]!.ws.readyState).toBe(WebSocket.OPEN);
    expect(h.logs.filter((line) => line.includes("oldest idle one is dropped"))).toHaveLength(1);
    const another = h.dial();
    expect((await another.next()).type).toBe("challenge");
    expect(h.logs.filter((line) => line.includes("oldest idle one is dropped"))).toHaveLength(1);
  });

  it("does not drop a socket whose proof is being checked to make room", async () => {
    let n = 0, release = () => {};
    const verifyGate = new Promise<void>((resolve) => { release = resolve; });
    const h = await harness({ source: () => `source-${n++}`, deadlineMs: 5_000, verifyGate });
    const proving = Array.from({ length: MAX_PREAUTH_GLOBAL }, () => h.dial());
    for (const link of proving) {
      await link.next();
      await new Promise<void>((resolve) => link.ws.send(JSON.stringify({ v: 1, type: "auth", deviceId: "d_nobody", sig: "A".repeat(86) }), () => resolve()));
    }
    await vi.waitFor(async () => expect(await h.dial().refused).toBe(429));
    expect(proving.every((link) => link.ws.readyState === WebSocket.OPEN)).toBe(true);
    release();
    const outcomes = await Promise.all(proving.map((link) => link.closed));
    expect(new Set(outcomes)).toEqual(new Set([4401]));
  });

  it("leaves no device when the browser goes away while its pairing is checked", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const { code } = h.registry.openPairing(CREATOR);
    const link = h.dial();
    const challenge = await link.next();
    const sig = await key.sign(pairSigningInput(SERVER_ID, h.state.origin, String(challenge.nonce), pairingCodeHash(code)));
    await new Promise<void>((resolve) => link.ws.send(JSON.stringify({ v: 1, type: "pair", code, publicKey: key.publicKey, label: "x", sig }), () => resolve()));
    link.ws.terminate();
    await vi.waitFor(() => expect(h.logs.some((line) => line.includes("pairing abandoned") || line.includes("paired"))).toBe(true));
    await vi.waitFor(() => expect(h.registry.listAll()).toEqual([]));
    expect(h.registry.consumeCode(code, "later")).toEqual({ ok: false, status: 400 });
  });

  it("answers 404 to a link address with a query string", async () => {
    const h = await harness();
    expect(await h.dial(ORIGIN, `${LINK_PATH}?ticket=abc`).refused).toBe(404);
  });

  it("closes 4408 when no frame arrives in time", async () => {
    const h = await harness({ deadlineMs: 60 });
    const link = h.dial();
    await link.next();
    expect(await link.closed).toBe(4408);
  });

  it("pairs once per code, then authenticates the device on a new socket", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const { code } = h.registry.openPairing(CREATOR);
    const first = await h.pair(code, key);
    await vi.waitFor(() => expect(h.attached).toHaveLength(1));
    const device = h.attached[0]!.device;
    expect(device).toMatchObject({ principal: "p_owner", enrolledSessionId: "sess-owner", label: "Test Chrome" });
    expect(h.attached[0]!.linkId).toMatch(/^l_[\w-]{16}$/u);
    first.link.ws.terminate();

    const reused = await h.pair(code, key);
    expect(await reused.link.closed).toBe(4401);

    const again = await h.auth(device.id, key);
    await vi.waitFor(() => expect(h.attached).toHaveLength(2));
    expect(h.attached[1]!.device.id).toBe(device.id);
    expect(h.attached[1]!.linkId).not.toBe(h.attached[0]!.linkId);
    again.link.ws.terminate();
  });

  it("enrolls one device when two sockets race with one code", async () => {
    const h = await harness();
    const [a, b] = [await testDeviceKey(), await testDeviceKey()];
    const { code } = h.registry.openPairing(CREATOR);
    const [first, second] = await Promise.all([h.pair(code, a), h.pair(code, b)]);
    const codes = await Promise.all([Promise.race([first.link.closed, new Promise<number>((resolve) => setTimeout(() => resolve(0), 400))]), Promise.race([second.link.closed, new Promise<number>((resolve) => setTimeout(() => resolve(0), 400))])]);
    expect(codes.sort()).toEqual([0, 4401]);
    expect(h.attached).toHaveLength(1);
    expect(h.registry.list("p_owner")).toHaveLength(1);
  });

  it("refuses a proof signed for another server's address", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const { code } = h.registry.openPairing(CREATOR);
    const relayedPair = await h.pair(code, key, "wss://evil.example");
    expect(await relayedPair.link.closed).toBe(4401);
    expect(h.registry.list("p_owner")).toEqual([]);

    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const relayedAuth = await h.auth(device.id, key, "wss://evil.example");
    expect(await relayedAuth.link.closed).toBe(4401);
    expect(h.attached).toEqual([]);
  });

  it("never takes the signed address from the request: Host and forwarding headers change nothing", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const hostile = { Host: "evil.example", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https", Forwarded: "host=evil.example;proto=https" };
    for (const signedFor of ["wss://evil.example", "ws://evil.example", "https://evil.example"]) {
      expect(await (await h.auth(device.id, key, signedFor, hostile)).link.closed, signedFor).toBe(4401);
    }
    expect(h.attached).toEqual([]);
    const honest = await h.auth(device.id, key, h.state.origin, hostile);
    await vi.waitFor(() => expect(h.attached).toHaveLength(1));
    honest.link.ws.terminate();
  });

  it("revokes a device whose pairing was abandoned before it finished", async () => {
    let asked = 0;
    const h = await harness({ sessionLive: () => ++asked === 1 });
    const key = await testDeviceKey();
    const { code } = h.registry.openPairing(CREATOR);
    expect(await (await h.pair(code, key)).link.closed).toBe(4401);
    expect(asked).toBe(2);
    expect(h.attached).toEqual([]);
    expect(h.registry.listAll()).toEqual([]);
  });

  it("refuses a device whose key does not match, an unknown device, and a pairing signed by another key", async () => {
    const h = await harness();
    const [key, other] = [await testDeviceKey(), await testDeviceKey()];
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    expect(await (await h.auth(device.id, other)).link.closed).toBe(4401);
    expect(await (await h.auth("d_nobody", key)).link.closed).toBe(4401);
    const { code } = h.registry.openPairing(CREATOR);
    const link = h.dial();
    const challenge = await link.next();
    const sig = await other.sign(pairSigningInput(SERVER_ID, h.state.origin, String(challenge.nonce), pairingCodeHash(code)));
    link.send({ v: 1, type: "pair", code, publicKey: key.publicKey, label: "x", sig });
    expect(await link.closed).toBe(4401);
    expect(h.registry.list("p_owner").map((entry) => entry.id)).toEqual([device.id]);
  });

  it("revokes a device whose enrolling session is gone, and pairs nothing for a session that ended", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const { code } = h.registry.openPairing(CREATOR);
    h.state.live = false;
    expect(await (await h.auth(device.id, key)).link.closed).toBe(4401);
    expect(h.registry.get(device.id)).toBeNull();
    expect(await (await h.pair(code, await testDeviceKey())).link.closed).toBe(4401);
    expect(h.registry.list("p_owner")).toEqual([]);
  });

  it("closes 4400 on anything but one well-formed first frame", async () => {
    const h = await harness();
    const cases: Array<(link: ReturnType<typeof h.dial>) => void> = [
      (link) => link.send("{"),
      (link) => link.send({ v: 1, type: "heartbeat" }),
      (link) => link.send({ v: 2, type: "auth", deviceId: "d_1", sig: "A".repeat(86) }),
      (link) => link.ws.send(Buffer.from([1, 2, 3])),
      (link) => { link.send({ v: 1, type: "auth", deviceId: "d_1", sig: "A".repeat(86) }); link.send({ v: 1, type: "auth", deviceId: "d_1", sig: "A".repeat(86) }); },
    ];
    for (const send of cases) {
      const link = h.dial();
      await link.next();
      send(link);
      expect([4400, 4401]).toContain(await link.closed);
    }
    expect(h.attached).toEqual([]);
  });

  it("takes exactly one frame before the link is open: a second one ends it, even beside a valid proof", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const link = h.dial();
    const challenge = await link.next();
    const proof = { v: 1, type: "auth", deviceId: device.id, sig: await key.sign(linkSigningInput(SERVER_ID, h.state.origin, String(challenge.nonce), device.id)) };
    link.send(proof);
    link.send(proof);
    expect(await link.closed).toBe(4400);
    expect(h.attached).toEqual([]);
  });

  it("refuses a first frame over 8 KiB, even a well-formed one", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const link = h.dial();
    const challenge = await link.next();
    const proof = JSON.stringify({ v: 1, type: "auth", deviceId: device.id, sig: await key.sign(linkSigningInput(SERVER_ID, h.state.origin, String(challenge.nonce), device.id)) });
    link.send(`${proof}${" ".repeat(8 * 1024)}`);
    expect(await link.closed).toBe(4400);
    expect(h.attached).toEqual([]);
  });

  it("closes 4403 when the feature is turned off while a device proves itself", async () => {
    const h = await harness();
    const key = await testDeviceKey();
    const device = await h.registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const link = h.dial();
    const challenge = await link.next();
    h.state.enabled = false;
    link.send({ v: 1, type: "auth", deviceId: device.id, sig: await key.sign(linkSigningInput(SERVER_ID, h.state.origin, String(challenge.nonce), device.id)) });
    expect(await link.closed).toBe(4403);
    expect(h.attached).toEqual([]);
  });

  it("answers the same way on a unix-socket listener, the way a reverse proxy on the same machine reaches the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-link-sock-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const registry = new BrowserDeviceRegistry({ file: join(dir, "browser-devices.json") });
    const attached: DeviceRecord[] = [];
    const sources: string[] = [];
    const upgrades = createUpgrades();
    upgrades.routePublic((path) => path === LINK_PATH, acceptPublicLink({
      enabled: () => true, allowedExtensionIds: () => [EXT], serverId: SERVER_ID, ownOrigins: () => ["wss://omb.example"], registry,
      sessionLive: () => true, attach: (_ws, device) => { attached.push(device); }, log: () => {},
      source: (req) => { const source = requestSource(req); sources.push(source); return source; },
    }));
    const handled: string[] = [];
    const handle = async (req: IncomingMessage, res: ServerResponse) => { handled.push(req.url ?? ""); res.writeHead(401).end(); };
    const server = createServer((req, res) => void handle(req, res));
    upgrades.attach(server, handle);
    const socketPath = join(dir, "http.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => { upgrades.close(); server.closeAllConnections(); server.close(() => resolve()); }));
    const dial = (forwardedFor: string, origin = ORIGIN) => {
      const ws = new WebSocket(`ws+unix://${socketPath}:${LINK_PATH}`, { origin, headers: { "X-Forwarded-For": forwardedFor, "X-Forwarded-Proto": "https", Host: "omb.example" } });
      cleanups.push(() => ws.terminate());
      ws.on("error", () => {});
      return {
        ws, first: new Promise<Record<string, unknown>>((resolve) => ws.once("message", (data) => resolve(JSON.parse(String(data)) as Record<string, unknown>))),
        refused: new Promise<number>((resolve) => ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0))),
        closed: new Promise<number>((resolve) => ws.once("close", (code) => resolve(code))),
      };
    };
    expect(await dial("203.0.113.7", "https://evil.example").refused).toBe(403);
    const key = await testDeviceKey();
    const device = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    const link = dial("203.0.113.7");
    const challenge = await link.first;
    link.ws.send(JSON.stringify({ v: 1, type: "auth", deviceId: device.id, sig: await key.sign(linkSigningInput(SERVER_ID, "wss://omb.example", String(challenge.nonce), device.id)) }));
    await vi.waitFor(() => expect(attached.map((entry) => entry.id)).toEqual([device.id]));
    // The proxy's last hop names the client: the per-source cap counts the client, not the proxy.
    expect(new Set(sources)).toEqual(new Set(["203.0.113.7"]));
    const waiting = Array.from({ length: MAX_PREAUTH_PER_SOURCE }, () => dial("198.51.100.9"));
    for (const entry of waiting) await entry.first;
    expect(await dial("198.51.100.9").refused).toBe(429);
    expect((await dial("198.51.100.10").first).type).toBe("challenge");
    expect(handled).toEqual([]);
  });

  it("logs no code, nonce or signature, on success or on any refusal", async () => {
    const h = await harness({ consoleLog: true });
    const spies = (["log", "warn", "error", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    cleanups.push(() => { for (const spy of spies) spy.mockRestore(); });
    const [key, other] = [await testDeviceKey(), await testDeviceKey()];
    const { code } = h.registry.openPairing(CREATOR);
    const paired = await h.pair(code, key);
    await vi.waitFor(() => expect(h.attached).toHaveLength(1));
    const reused = await h.pair(code, key);
    await reused.link.closed;
    const second = h.registry.openPairing(CREATOR).code;
    const relayed = await h.pair(second, key, "wss://evil.example");
    await relayed.link.closed;
    const wrongKey = await h.auth(h.attached[0]!.device.id, other);
    await wrongKey.link.closed;
    const malformed = h.dial();
    const malformedChallenge = await malformed.next();
    malformed.send(`{"v":1,"type":"pair","code":"${second}"`);
    await malformed.closed;
    const authed = await h.auth(h.attached[0]!.device.id, key);
    await vi.waitFor(() => expect(h.attached).toHaveLength(2));
    const lines = spies.flatMap((spy) => spy.mock.calls.flat().map(String));
    const all = lines.join("\n");
    expect(lines.filter((line) => line.startsWith("browser-device link:")).length).toBeGreaterThanOrEqual(6);
    const secrets = [
      code, code.replaceAll("-", ""), pairingCodeHash(code), second, second.replaceAll("-", ""), pairingCodeHash(second),
      paired.sig, reused.sig, relayed.sig, wrongKey.sig, authed.sig,
      ...[paired, reused, relayed, wrongKey, authed].map((entry) => String(entry.challenge.nonce)), String(malformedChallenge.nonce),
    ];
    for (const secret of secrets) expect(all).not.toContain(secret);
  });
});
