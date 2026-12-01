import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BrowserDeviceRegistry } from "../browser/extension/registry.ts";
import { testDeviceKey } from "../browser/extension/testing-keys.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { createBrowserDeviceRoutes } from "./browser-devices.ts";
import { PASS, type RouteContext } from "./table.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const session = (id: string, scopes: string[], email?: string) => ({ kind: "session", via: "cookie", scopes, session: { id, ...(email ? { email } : {}) } }) as unknown as RequestAuth;
const OWNER = session("sess-owner", ["admin", "client"]);
const CLIENT = session("sess-client", ["client"]);
const LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const SERVICE = { kind: "loopback", scopes: ["admin", "client"], trust: "service" } as RequestAuth;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-device-routes-"));
  dirs.push(dir);
  const registry = new BrowserDeviceRegistry({ file: join(dir, "browser-devices.json") });
  const state = { enabled: true, live: true, online: new Set<string>() };
  const route = createBrowserDeviceRoutes({
    enabled: () => state.enabled,
    registry,
    personKey: (record: SessionRecord) => `p_${record.email ?? record.id}`,
    sessionLive: () => state.live,
    sessionLabel: (id) => (id === "sess-gone" ? null : `label of ${id}`),
    online: (id) => state.online.has(id),
    designate: (profileId, on) => {
      designated.push([profileId, on]);
      if (profileId === "gone") return { ok: false, status: 404, error: "That browser profile no longer exists." };
      return profileId === "in-use" && !on ? { ok: false, status: 409, error: "Still used by A." } : { ok: true };
    },
  });
  const designated: Array<[string, boolean]> = [];
  async function call(method: string, path: string, auth: RequestAuth, body: unknown = {}) {
    let answered: { status: number; body: Record<string, unknown> } | null = null;
    const out = await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://localhost"), path, method, auth,
      json: ((_res: ServerResponse, status: number, body: Record<string, unknown>) => { answered = { status, body }; }) as RouteContext["json"],
      readBody: (async () => body) as unknown as RouteContext["readBody"],
    });
    return { passed: out === PASS, answered: answered as { status: number; body: Record<string, unknown> } | null };
  }
  return { registry, state, call, designated };
}

describe("/api/browser-devices", () => {
  it("leaves other paths to other routes", async () => {
    const f = fixture();
    expect((await f.call("GET", "/api/browser", OWNER)).passed).toBe(true);
    expect((await f.call("GET", "/api/browser-devicesx", OWNER)).passed).toBe(true);
  });

  it("is absent while the feature is off, for everyone", async () => {
    const f = fixture();
    f.state.enabled = false;
    for (const auth of [OWNER, LOOPBACK]) {
      expect((await f.call("POST", "/api/browser-devices/pairing", auth)).answered?.status).toBe(404);
      expect((await f.call("GET", "/api/browser-devices", auth)).answered?.status).toBe(404);
    }
  });

  it("lists and unlists a browser profile for a signed-in full-access session only, and passes on why it was refused", async () => {
    const f = fixture();
    const post = (auth: RequestAuth, body: unknown) => f.call("POST", "/api/browser-devices/profiles", auth, body);
    for (const auth of [LOOPBACK, SERVICE, CLIENT]) expect((await post(auth, { profileId: "work", extension: true })).answered?.status).toBe(403);
    for (const body of [null, {}, { profileId: "work" }, { profileId: "work", extension: "yes" }, { profileId: "../x", extension: true }, { profileId: 7, extension: true }]) {
      expect((await post(OWNER, body)).answered?.status, JSON.stringify(body)).toBe(400);
    }
    expect(f.designated).toEqual([]);
    expect((await post(OWNER, { profileId: "work", extension: true })).answered).toEqual({ status: 200, body: { ok: true } });
    expect((await post(OWNER, { profileId: "in-use", extension: false })).answered).toEqual({ status: 409, body: { error: "Still used by A." } });
    expect((await post(OWNER, { profileId: "gone", extension: true })).answered?.status).toBe(404);
    expect(f.designated).toEqual([["work", true], ["in-use", false], ["gone", true]]);
    f.state.enabled = false;
    expect((await post(OWNER, { profileId: "work", extension: true })).answered?.status).toBe(404);
  });

  it("refuses a session-less local request on every route, and mints no code for it", async () => {
    const f = fixture();
    const key = await testDeviceKey();
    const device = await f.registry.enroll({ principal: "p_sess-owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "x" });
    for (const auth of [LOOPBACK, SERVICE]) {
      expect((await f.call("POST", "/api/browser-devices/pairing", auth)).answered?.status).toBe(403);
      expect((await f.call("GET", "/api/browser-devices", auth)).answered?.status).toBe(403);
      expect((await f.call("DELETE", `/api/browser-devices/${device.id}`, auth)).answered?.status).toBe(403);
    }
    expect(f.registry.get(device.id)).not.toBeNull();
    const codes = Array.from({ length: 16 }, () => f.registry.openPairing({ sessionId: "s", principal: "p" }));
    expect(codes).toHaveLength(16);
  });

  it("refuses a session that may only chat, and one that has ended", async () => {
    const f = fixture();
    expect((await f.call("POST", "/api/browser-devices/pairing", CLIENT)).answered?.status).toBe(403);
    expect((await f.call("GET", "/api/browser-devices", CLIENT)).answered?.status).toBe(403);
    f.state.live = false;
    expect((await f.call("POST", "/api/browser-devices/pairing", OWNER)).answered?.status).toBe(401);
  });

  it("gives a full-access session a code bound to that session and its person", async () => {
    const f = fixture();
    const made = await f.call("POST", "/api/browser-devices/pairing", OWNER);
    expect(made.answered?.status).toBe(200);
    const code = String(made.answered?.body.code);
    expect(f.registry.consumeCode(code, "src")).toEqual({ ok: true, principal: "p_sess-owner", enrolledSessionId: "sess-owner" });
  });

  it("says 429 when too many codes are open", async () => {
    const f = fixture();
    for (let i = 0; i < 16; i++) expect((await f.call("POST", "/api/browser-devices/pairing", OWNER)).answered?.status).toBe(200);
    expect((await f.call("POST", "/api/browser-devices/pairing", OWNER)).answered?.status).toBe(429);
  });

  it("shows every full-access session every paired browser and which sign-in enrolled it, and lets it remove any", async () => {
    const f = fixture();
    const key = await testDeviceKey();
    const mine = await f.registry.enroll({ principal: "p_sess-owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "Mine" });
    const theirs = await f.registry.enroll({ principal: "p_sess-minted", enrolledSessionId: "sess-minted", publicKey: key.publicKey, label: "Paired with a code I did not make" });
    const orphan = await f.registry.enroll({ principal: "p_sess-gone", enrolledSessionId: "sess-gone", publicKey: key.publicKey, label: "Old" });
    f.state.online.add(mine.id);
    const list = await f.call("GET", "/api/browser-devices", OWNER);
    expect(list.answered?.body.devices).toEqual([
      { id: mine.id, label: "Mine", createdAt: mine.createdAt, lastSeenAt: null, online: true, enrolledHere: true, yours: true, enrolledBy: "label of sess-owner" },
      { id: theirs.id, label: "Paired with a code I did not make", createdAt: theirs.createdAt, lastSeenAt: null, online: false, enrolledHere: false, yours: false, enrolledBy: "label of sess-minted" },
      { id: orphan.id, label: "Old", createdAt: orphan.createdAt, lastSeenAt: null, online: false, enrolledHere: false, yours: false, enrolledBy: null },
    ]);
    expect(JSON.stringify(list.answered?.body)).not.toContain(key.publicKey.x);

    expect((await f.call("DELETE", `/api/browser-devices/${theirs.id}`, OWNER)).answered?.status).toBe(200);
    expect(f.registry.get(theirs.id)).toBeNull();
    expect((await f.call("DELETE", `/api/browser-devices/${theirs.id}`, OWNER)).answered?.status).toBe(404);
    expect((await f.call("DELETE", `/api/browser-devices/${mine.id}`, CLIENT)).answered?.status).toBe(403);
    expect(f.registry.get(mine.id)).not.toBeNull();
    expect((await f.call("DELETE", "/api/browser-devices/d_nobody", OWNER)).answered?.status).toBe(404);
  });

  it("says pairing is paused while wrong codes are being tried", async () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) f.registry.consumeCode("WRONG", `source-${i}`);
    const refused = await f.call("POST", "/api/browser-devices/pairing", OWNER);
    expect(refused.answered?.status).toBe(429);
    expect(String(refused.answered?.body.error)).toContain("Pairing is paused");
  });

  it("has no other route: the device link is not an HTTP route here", async () => {
    const f = fixture();
    for (const [method, path] of [["GET", "/api/browser-devices/link"], ["POST", "/api/browser-devices/pair"], ["POST", "/api/browser-devices/ticket"], ["PUT", "/api/browser-devices"]] as const) {
      expect((await f.call(method, path, OWNER)).answered?.status, `${method} ${path}`).toBe(404);
      expect((await f.call(method, path, LOOPBACK)).answered?.status, `${method} ${path}`).toBe(403);
    }
  });
});
