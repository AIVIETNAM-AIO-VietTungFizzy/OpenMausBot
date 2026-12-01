import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GRANT_DEFAULT_MS } from "../../../shared/browser-device/protocol.ts";
import { GrantLeases, type Holder } from "./leases.ts";
import { DeviceLinkHub, type ActRequest } from "./link.ts";
import { FakeExtension } from "./testing-extension.ts";
import type { DeviceRecord } from "./registry.ts";

const T0 = 1_700_000_000_000;
const K = "d_1\ng_1";
const key = (deviceId: string, grantId = "g_1") => `${deviceId}\n${grantId}`;

const device = (id = "d_1", principal = "p_owner"): DeviceRecord => ({
  id, label: "Chrome", principal, enrolledSessionId: `sess-${principal}`, publicKey: { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) },
  createdAt: T0, lastSeenAt: null, revokedAt: null,
});

function fixture() {
  const revokeListeners: Array<(id: string) => void> = [];
  const revoked: string[] = [];
  const logs: string[] = [];
  const state = { enabled: true, bots: [{ id: "bot-a", name: "A" }, { id: "bot-b", name: "B" }] };
  const hub = new DeviceLinkHub({
    registry: {
      revoke: (id) => { revoked.push(id); for (const listener of revokeListeners) listener(id); return true; },
      onRevoked: (listener) => { revokeListeners.push(listener); return () => { revokeListeners.splice(revokeListeners.indexOf(listener), 1); }; },
    },
    botsFor: (principal) => (principal.startsWith("p_owner") ? state.bots : []),
    enabled: () => state.enabled,
    sessionLabel: (id) => `label of ${id}`,
    log: (line) => logs.push(line),
  });
  const online = new Map<string, FakeExtension>();
  function connect(record = device(), linkId = "l_1") {
    const ext = new FakeExtension();
    hub.attach(ext, record, linkId);
    online.set(record.id, ext);
    return ext;
  }
  /** The browser advertises a grant; unless `free`, the conversation the acts below name takes it at once and looks at
   * the page once, as a turn must before it changes anything. `unseen` leaves that look out. */
  const grant = (ext: FakeExtension, over: Record<string, unknown> = {}, free = false, unseen = false) => {
    ext.say({ type: "grant", grantId: "g_1", botId: "bot-a", origin: "https://app.example.com", scopeOrigins: ["https://app.example.com"], expiresAt: Date.now() + GRANT_DEFAULT_MS, ...over });
    const device = [...online].find(([, socket]) => socket === ext)?.[0];
    if (free || !device) return;
    const grantKey = key(device, String(over.grantId ?? "g_1"));
    if (!hub.bind(grantKey, "t1", "Invoices") || unseen) return;
    const sent = ext.of("act").length;
    void hub.request(grantKey, act("snapshot", {}, { botId: String(over.botId ?? "bot-a") }), opts());
    if (ext.of("act").length > sent) ext.say(result(lastAct(ext).id));
  };
  return { hub, state, revoked, logs, connect, grant, fire: (id: string) => { for (const listener of revokeListeners.slice()) listener(id); } };
}

let n = 0;
const act = (action: ActRequest["action"], params: Record<string, unknown> = {}, over: Partial<ActRequest> = {}): ActRequest => ({
  id: `a_${++n}`, leaseId: "le_1", botId: "bot-a", turn: { threadId: "t1", generation: "gen1" }, navGen: 0, snapGen: 0,
  deadline: Date.now() + 30_000, action, params, ...over,
});
const opts = () => ({ deadline: Date.now() + 30_000, stillActive: () => {} });
const result = (id: string, over: Record<string, unknown> = {}) => ({ type: "result", id, navGen: 0, snapGen: 0, outcome: "done", ...over });
const lastAct = (ext: FakeExtension) => ext.of("act").at(-1)!;

/** Sends an act and answers it from the browser. */
async function answered(hub: DeviceLinkHub, ext: FakeExtension, request: ActRequest, reply: Record<string, unknown> = {}, grantKey = K) {
  const sent = hub.request(grantKey, request, opts());
  ext.say(result(lastAct(ext).id, reply));
  return sent;
}
/** A write whose reply never comes. */
async function lostWrite(hub: DeviceLinkHub, grantKey = K) {
  const write = act("click", { ref: "s1e1" });
  const sent = hub.request(grantKey, write, opts());
  await vi.advanceTimersByTimeAsync(30_000 + 5_000);
  expect(await sent).toEqual({ source: "server", outcome: "unknown" });
  return write;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); n = 0; });
afterEach(() => { vi.useRealTimers(); });

describe("a device link", () => {
  it("welcomes the device with its person's bots, whose session enrolled it, and this server run's id", () => {
    const { connect } = fixture();
    const ext = connect();
    const welcome = ext.of("welcome")[0]!;
    expect(welcome).toMatchObject({ linkId: "l_1", deviceId: "d_1", heartbeat_s: 20, max_inflight: 1, bots: [{ id: "bot-a", name: "A" }, { id: "bot-b", name: "B" }], enrolledAs: "label of sess-p_owner" });
    expect(connect(device("d_2")).of("welcome")[0]!.instance).toBe(welcome.instance);
    expect(fixture().connect().of("welcome")[0]!.instance).not.toBe(welcome.instance);
  });

  it("numbers acts strictly, and starts again at 1 on a new link", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext, {}, false, true);
    for (let i = 1; i <= 3; i++) {
      const sent = hub.request(K, act("status"), opts());
      expect(lastAct(ext)).toMatchObject({ seq: i, linkId: "l_1", grantId: "g_1" });
      ext.say(result(lastAct(ext).id));
      expect((await sent).source).toBe("wire");
    }
    const again = connect(device(), "l_2");
    expect(ext.closedWith).toBe(4409);
    grant(again, {}, false, true);
    void hub.request(K, act("status"), opts());
    expect(again.of("act")[0]).toMatchObject({ seq: 1, linkId: "l_2" });
  });

  it("sends nothing that changes the page on a grant before a snapshot of it has completed", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext, {}, false, true);
    for (const write of [act("click", { ref: "s1e1" }), act("fill", { ref: "s1e1", text: "x" }), act("press", { key: "Enter" }), act("type", { text: "x" }), act("scroll", { dy: 100 }), act("navigate", { url: "https://app.example.com/a" })]) {
      expect(await hub.request(K, write, opts()), write.action).toEqual({ source: "server", outcome: "not_sent", reason: "look_first" });
    }
    expect(ext.of("act")).toEqual([]);
    // Reading is not held back, and a snapshot that fails or is refused is not a look.
    expect((await answered(hub, ext, act("read"))).source).toBe("wire");
    await answered(hub, ext, act("snapshot"), { outcome: "refused", code: "tab_not_visible" });
    await answered(hub, ext, act("status"), { snapGen: 3 });
    expect(await hub.request(K, act("press", { key: "Enter" }), opts())).toMatchObject({ outcome: "not_sent", reason: "look_first" });
    await answered(hub, ext, act("snapshot"), { snapGen: 4 });
    expect((await answered(hub, ext, act("press", { key: "Enter" }), { outcome: "dispatched", verified: null })).source).toBe("wire");
    // The look belongs to the grant: a tab allowed anew is looked at again, and the same grant back after a dropped link is not.
    const again = connect(device(), "l_2");
    grant(again, {}, false, true);
    expect((await answered(hub, again, act("press", { key: "Enter" }), { outcome: "dispatched", verified: null })).source).toBe("wire");
    again.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    grant(again, { grantId: "g_2" }, false, true);
    expect(await hub.request(key("d_1", "g_2"), act("press", { key: "Enter" }), opts())).toMatchObject({ outcome: "not_sent", reason: "look_first" });
  });

  it("does not count a snapshot of an earlier grant for one the browser made anew under the same id", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext, {}, false, true);
    const look = hub.request(K, act("snapshot"), opts());
    const asked = lastAct(ext).id;
    // The person stops the tab and allows one again while the snapshot is on its way.
    ext.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    grant(ext, {}, false, true);
    ext.say(result(asked, { snapGen: 7 }));
    expect((await look).source).toBe("wire");
    expect(hub.grant(K)).toMatchObject({ lastSnapGen: 0 });
    expect(await hub.request(K, act("press", { key: "Enter" }), opts())).toMatchObject({ outcome: "not_sent", reason: "look_first" });
    // The same grant advertised again, as a browser does after a pause, is the same grant.
    const again = hub.request(K, act("snapshot"), opts());
    const second = lastAct(ext).id;
    ext.say({ type: "grant", grantId: "g_1", botId: "bot-a", origin: "https://app.example.com", scopeOrigins: ["https://app.example.com"], expiresAt: Date.now() + GRANT_DEFAULT_MS });
    ext.say(result(second, { snapGen: 1 }));
    expect((await again).source).toBe("wire");
    expect((await answered(hub, ext, act("press", { key: "Enter" }), { outcome: "dispatched", verified: null })).source).toBe("wire");
  });

  it("calls a lost reply unknown five seconds after its deadline, never sends the act again, and holds writes", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const click = act("click", { ref: "s1e1" });
    const sent = hub.request(K, click, opts());
    let settled = false;
    void sent.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sent).toEqual({ source: "server", outcome: "unknown" });
    expect(ext.of("act").filter((frame) => frame.action === "click")).toHaveLength(1);
    expect(hub.grant(K)?.uncertain).toEqual({ actId: click.id, phase: null });
    expect(hub.uncertain(K)).toBe(true);
    expect(hub.inFlight(K)).toBe(false);
    expect(() => hub.request(K, click, opts())).toThrow(/never sent twice/u);
    ext.say(result(click.id, { outcome: "dispatched", verified: true }));
    expect(hub.uncertain(K)).toBe(true);
    expect(ext.of("act").filter((frame) => frame.action === "click")).toHaveLength(1);
  });

  it("does not hold writes for a read whose reply is lost", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const sent = hub.request(K, act("snapshot"), opts());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await sent).toEqual({ source: "server", outcome: "unknown" });
    expect(hub.grant(K)?.uncertain).toBeNull();
  });

  it.each([["the phase first", true], ["the snapshot first", false]])("refuses writes on an uncertain grant until the browser says the act is over and a snapshot asked for afterwards completes (%s)", async (_name, phaseFirst) => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const fill = act("fill", { ref: "s1e1", text: "x" });
    expect((await answered(hub, ext, fill, { outcome: "failed", code: "cdp_error", partial: true })).source).toBe("wire");
    expect(hub.grant(K)?.uncertain).toEqual({ actId: fill.id, phase: null });
    const write = () => hub.request(K, act("click", { ref: "s1e1" }), opts());
    const held = async () => expect(await write()).toEqual({ source: "server", outcome: "not_sent", reason: "reconcile_required" });
    await held();
    expect((await answered(hub, ext, act("status"))).source).toBe("wire");
    expect((await answered(hub, ext, act("read"))).source).toBe("wire");

    if (phaseFirst) {
      ext.say({ type: "inflight", acts: [{ id: fill.id, phase: "dispatched" }] });
      await held();
      await answered(hub, ext, act("snapshot"), { snapGen: 2 });
    } else {
      // A snapshot taken before the browser said the act was over shows the page as it was while the act could
      // still be running: another is needed once it has said so.
      await answered(hub, ext, act("snapshot"), { snapGen: 2 });
      await held();
      ext.say({ type: "inflight", acts: [{ id: "a_other", phase: "dispatched" }] });
      await held();
      ext.say({ type: "inflight", acts: [{ id: fill.id, phase: "none" }] });
      await held();
      await answered(hub, ext, act("snapshot"), { snapGen: 3 });
    }
    const sentBefore = ext.of("act").length;
    const allowed = write();
    expect(ext.of("act")).toHaveLength(sentBefore + 1);
    ext.say(result(lastAct(ext).id, { outcome: "dispatched", verified: true }));
    expect((await allowed).source).toBe("wire");
    expect(hub.grant(K)?.uncertain).toBeNull();
  });

  it("does not take a result that merely carries a newer snapshot number for a snapshot", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const write = await lostWrite(hub);
    ext.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
    await answered(hub, ext, act("status"), { snapGen: 99 });
    await answered(hub, ext, act("read"), { snapGen: 99 });
    await answered(hub, ext, act("snapshot"), { outcome: "refused", code: "paused", snapGen: 99 });
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
    await answered(hub, ext, act("snapshot"), { snapGen: 100 });
    const allowed = hub.request(K, act("type", { text: "x" }), opts());
    ext.say(result(lastAct(ext).id, { outcome: "dispatched", verified: null }));
    expect((await allowed).source).toBe("wire");
  });

  it("does not count a snapshot that completed before the write went wrong", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    await answered(hub, ext, act("snapshot"), { snapGen: 1 });
    const write = await lostWrite(hub);
    ext.say({ type: "inflight", acts: [{ id: write.id, phase: "refused" }] });
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
  });

  it("keeps holding while the browser says the act is still under way", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const write = await lostWrite(hub);
    for (const phase of ["received", "dispatching"] as const) {
      ext.say({ type: "inflight", acts: [{ id: write.id, phase }] });
      await answered(hub, ext, act("snapshot"), { snapGen: 5 });
      expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
    }
    // The act is over now, but every snapshot so far was taken while it could still be running.
    ext.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
    // Saying so again changes nothing: the snapshot must come after the first time it said so.
    ext.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
    await answered(hub, ext, act("snapshot"), { snapGen: 6 });
    ext.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
    const allowed = hub.request(K, act("type", { text: "x" }), opts());
    expect(lastAct(ext).action).toBe("type");
    ext.say(result(lastAct(ext).id, { outcome: "dispatched", verified: null }));
    await allowed;
  });

  it("asks the browser how far an uncertain act got when reconciling", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const press = await lostWrite(hub);
    const waiting = hub.reconcile(K);
    expect(ext.of("inflight_query")).toEqual([{ v: 1, type: "inflight_query", ids: [press.id] }]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await waiting).toEqual({ state: "pending", phase: null });
    const asked = hub.reconcile(K);
    ext.say({ type: "inflight", acts: [{ id: press.id, phase: "dispatched" }] });
    expect(await asked).toEqual({ state: "pending", phase: "dispatched" });
    await answered(hub, ext, act("snapshot"), { snapGen: 1 });
    expect(await hub.reconcile(K)).toEqual({ state: "cleared", phase: "dispatched" });
    expect(await hub.reconcile(K)).toEqual({ state: "cleared", phase: null });
  });

  it("keeps what was uncertain, and the conversation a grant is bound to, across a reconnect of the same browser", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    expect(hub.bind(K, "t1", "Invoices")).toBe(true);
    expect(ext.of("bound")).toEqual([{ v: 1, type: "bound", grantId: "g_1", threadTitle: "Invoices" }]);
    const click = act("click", { ref: "s1e1" });
    const lost = hub.request(K, click, opts());
    ext.drop();
    expect(await lost).toEqual({ source: "server", outcome: "unknown" });
    expect(hub.grant(K)).toBeNull();
    expect(hub.uncertain(K)).toBe(true);

    const back = connect(device(), "l_2");
    grant(back, { botId: "bot-b" });
    grant(back, { origin: "https://other.example.com", scopeOrigins: ["https://other.example.com"] });
    grant(back, { scopeOrigins: ["https://app.example.com", "https://more.example.com"] });
    expect(hub.grant(K)).toBeNull();
    grant(back, { expiresAt: Date.now() + GRANT_DEFAULT_MS + 30 * 60_000 });
    expect(hub.grant(K)).toMatchObject({ threadId: "t1", uncertain: { actId: click.id }, expiresAt: T0 + GRANT_DEFAULT_MS });
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
    expect(hub.bind(K, "t2", "Another")).toBe(false);
    expect(hub.grant(K)?.threadId).toBe("t1");
    expect(back.of("bound")).toEqual([]);
  });

  it("keeps one browser's grants apart from another's, whatever ids it sends", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    hub.bind(K, "t1", "Invoices");
    const write = await lostWrite(hub);
    const other = connect(device("d_2", "p_owner_minted"), "l_other");
    grant(other, {}, true);
    const theirs = key("d_2");
    expect(hub.grant(theirs)).toMatchObject({ deviceId: "d_2", threadId: null, uncertain: null });
    expect(hub.grant(K)).toMatchObject({ deviceId: "d_1", threadId: "t1", uncertain: { actId: write.id } });
    expect(hub.grantsOf("d_1", "bot-a").map((entry) => entry.key)).toEqual([K]);
    expect(hub.grantsOf("d_2", "bot-a").map((entry) => entry.key)).toEqual([theirs]);

    // The other browser answers for the first one's act, says it is over, and completes a snapshot of its own.
    other.say(result(write.id, { outcome: "dispatched", verified: true }));
    other.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
    expect(hub.grant(K)?.uncertain?.phase).toBeNull();
    expect(hub.bind(theirs, "t1", "Theirs")).toBe(true);
    await answered(hub, other, act("snapshot"), { snapGen: 7 }, theirs);
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
    expect(hub.grant(K)).toMatchObject({ lastSnapGen: 0, uncertain: { actId: write.id, phase: null } });
    const ended: string[] = [];
    hub.onGrantEnded((gone) => ended.push(gone));
    other.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    expect(ended).toEqual([theirs]);
    expect(hub.grant(K)).toMatchObject({ threadId: "t1", uncertain: { actId: write.id } });

    grant(other, {}, true);
    expect(hub.bind(theirs, "t9", "Theirs")).toBe(true);
    const sent = hub.request(theirs, act("status", {}, { turn: { threadId: "t9", generation: "gen1" } }), opts());
    expect(other.of("act")).toHaveLength(2);
    expect(ext.of("act").filter((frame) => frame.action === "status")).toEqual([]);
    other.say(result(lastAct(other).id));
    await sent;
    expect(hub.grant(K)?.threadId).toBe("t1");
  });

  it("keeps the hold on a bot when the browser ends the grant and allows a tab again, under the same id or another", async () => {
    for (const again of ["g_1", "g_2"]) {
      const { hub, connect, grant } = fixture();
      const ext = connect();
      const ended: string[] = [];
      hub.onGrantEnded((gone) => ended.push(gone));
      grant(ext);
      const write = await lostWrite(hub);
      ext.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
      expect(ended).toEqual([K]);
      expect(hub.grant(K)).toBeNull();
      expect(await hub.request(K, act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "offline" });
      grant(ext, { grantId: again });
      const next = key("d_1", again);
      expect(hub.grant(next), again).toMatchObject({ uncertain: { actId: write.id, phase: null } });
      expect(await hub.request(next, act("type", { text: "x" }), opts()), again).toMatchObject({ reason: "reconcile_required" });
      ext.say({ type: "inflight", acts: [{ id: write.id, phase: "dispatched" }] });
      await answered(hub, ext, act("snapshot"), { snapGen: 1 }, next);
      const allowed = hub.request(next, act("type", { text: "x" }), opts());
      ext.say(result(lastAct(ext).id, { outcome: "dispatched", verified: null }));
      expect((await allowed).source, again).toBe("wire");
      // Another bot's grant on the same browser was never held.
      grant(ext, { grantId: "g_b", botId: "bot-b" });
      expect(hub.grant(key("d_1", "g_b"))?.uncertain).toBeNull();
    }
  });

  it("holds for a write that was on the way when its grant ended, or when a newer grant replaced it", async () => {
    for (const how of ["ended", "replaced"] as const) {
      const { hub, connect, grant } = fixture();
      const ext = connect();
      grant(ext);
      const click = act("click", { ref: "s1e1" });
      const sent = hub.request(K, click, opts());
      if (how === "ended") ext.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
      grant(ext, { grantId: "g_2" });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await sent).toEqual({ source: "server", outcome: "unknown" });
      expect(hub.grant(key("d_1", "g_2")), how).toMatchObject({ uncertain: { actId: click.id } });
    }
  });

  it("holds for a write that says it failed part-way after its grant had ended", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const fill = act("fill", { ref: "s1e1", text: "x" });
    const sent = hub.request(K, fill, opts());
    ext.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    ext.say(result(fill.id, { outcome: "failed", code: "stopped", partial: true }));
    expect((await sent).source).toBe("wire");
    grant(ext, { grantId: "g_2" });
    expect(hub.grant(key("d_1", "g_2"))).toMatchObject({ uncertain: { actId: fill.id } });
    expect(await hub.request(key("d_1", "g_2"), act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
  });

  it("keeps a hold and a binding across a dropped link while what is remembered is tidied, and drops a hold only when it is too old to matter", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const write = await lostWrite(hub);
    ext.drop();
    hub.tidy();
    await vi.advanceTimersByTimeAsync(60_000);
    hub.tidy();
    const back = connect(device(), "l_2");
    grant(back, {}, true);
    expect(hub.grant(K)).toMatchObject({ threadId: "t1", uncertain: { actId: write.id } });
    back.drop();
    // Past the longest a grant can last: the remembered grant is gone, and so is the hold.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 + 2 * 60_000);
    hub.tidy();
    const late = connect(device(), "l_3");
    grant(late, { grantId: "g_9" }, true);
    expect(hub.grant(key("d_1", "g_9"))).toMatchObject({ threadId: null, uncertain: null });
  });

  it("makes a turn look before it writes on a tab allowed anew, once an old hold has been dropped for its age", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const write = await lostWrite(hub);
    // The person stops the tab and, half an hour on, allows one again for two hours. Nobody looks at it.
    ext.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    const pass = async (ms: number) => { for (let waited = 0; waited < ms; waited += 20_000) { ext.say({ type: "heartbeat" }); await vi.advanceTimersByTimeAsync(20_000); } };
    await pass(30 * 60_000);
    const later = key("d_1", "g_2");
    grant(ext, { grantId: "g_2", expiresAt: Date.now() + 2 * 60 * 60_000 }, false, true);
    expect(hub.grant(later)).toMatchObject({ uncertain: { actId: write.id } });
    expect(await hub.request(later, act("press", { key: "Enter" }), opts())).toMatchObject({ outcome: "not_sent", reason: "reconcile_required" });
    // The hold reaches its age limit while that grant still stands.
    await pass(92 * 60_000);
    hub.tidy();
    expect(hub.grant(later)).toMatchObject({ uncertain: null });
    const sent = ext.of("act").length;
    for (const early of [act("fill", { ref: "s1e1", text: "x" }), act("press", { key: "Enter" }), act("type", { text: "x" }), act("scroll", { dy: 100 }), act("navigate", { url: "https://app.example.com/a" })]) {
      expect(await hub.request(later, early, opts()), early.action).toMatchObject({ outcome: "not_sent", reason: "look_first" });
    }
    expect(ext.of("act")).toHaveLength(sent);
    await answered(hub, ext, act("snapshot"), { snapGen: 1 }, later);
    expect((await answered(hub, ext, act("press", { key: "Enter" }), { outcome: "dispatched", verified: null }, later)).source).toBe("wire");
  });

  it("forgets what it remembered of a grant the browser ends before bringing it back", () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    ext.drop();
    const back = connect(device(), "l_2");
    back.say({ type: "grant_end", grantId: "g_1", reason: "stopped" });
    grant(back, {}, true);
    expect(hub.grant(K)?.threadId).toBeNull();
  });

  it("sends no act that names another bot or another conversation than its grant's", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext, {}, false, true);
    expect(await hub.request(K, act("status", {}, { botId: "bot-b" }), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "cancelled" });
    expect(await hub.request(K, act("status", {}, { turn: { threadId: "t2", generation: "gen1" } }), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "cancelled" });
    const free = connect(device("d_2"), "l_free");
    grant(free, {}, true);
    expect(await hub.request(key("d_2"), act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "cancelled" });
    expect([...ext.of("act"), ...free.of("act")]).toEqual([]);
  });

  it("closes a revoked device with 4401, calls its act in flight unknown, and remembers nothing of it", async () => {
    const { hub, connect, grant, fire, revoked } = fixture();
    const ext = connect();
    grant(ext);
    const sent = hub.request(K, act("navigate", { url: "https://app.example.com/x" }), opts());
    fire("d_1");
    expect(ext.closedWith).toBe(4401);
    expect(await sent).toEqual({ source: "server", outcome: "unknown" });
    expect(hub.online("d_1")).toBe(false);
    expect(hub.uncertain(K)).toBe(false);
    // Were the same device to return, nothing of it is there: no conversation, no hold.
    const returned = connect(device(), "l_returned");
    grant(returned, {}, true);
    expect(hub.grant(K)).toMatchObject({ threadId: null, uncertain: null });
    returned.drop();

    const second = connect(device("d_2"));
    second.say({ type: "unpair" });
    expect(revoked).toEqual(["d_2"]);
    expect(second.closedWith).toBe(4401);
  });

  it("closes every link with 4403 when turned off, sends nothing while off, and keeps what was bound and uncertain", async () => {
    const { hub, state, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    hub.bind(K, "t1", "Invoices");
    const write = act("scroll", { dy: 100 });
    const sent = hub.request(K, write, opts());
    hub.disableAll();
    expect(ext.closedWith).toBe(4403);
    expect(await sent).toEqual({ source: "server", outcome: "unknown" });
    expect(hub.uncertain(K)).toBe(true);
    state.enabled = false;
    const off = connect(device(), "l_2");
    grant(off);
    expect(await hub.request(K, act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "disabled" });
    expect(off.of("act")).toEqual([]);
    state.enabled = true;
    expect(hub.grant(K)).toMatchObject({ threadId: "t1", uncertain: { actId: write.id } });
    expect(await hub.request(K, act("type", { text: "x" }), opts())).toMatchObject({ reason: "reconcile_required" });
  });

  it("cuts links without a reason when the server stops, and listens to nothing afterwards", async () => {
    const { hub, connect, fire } = fixture();
    const ext = connect();
    hub.shutdown();
    expect(ext.closedWith).toBe("terminated");
    fire("d_1");
    // A stopped hub takes no link and sends nothing.
    const later = new FakeExtension();
    hub.attach(later, device("d_3"), "l_3");
    expect(later.closedWith).toBe("terminated");
    expect(later.received).toEqual([]);
    expect(hub.online("d_3")).toBe(false);
    expect(await hub.request(K, act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "offline" });
  });

  it("drops a link that is silent for 45 seconds", async () => {
    const { hub, connect } = fixture();
    const ext = connect();
    await vi.advanceTimersByTimeAsync(40_000);
    ext.say({ type: "heartbeat" });
    expect(ext.of("heartbeat")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(hub.online("d_1")).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ext.closedWith).toBe(4408);
    expect(hub.online("d_1")).toBe(false);
  });

  it("takes a grant only for a bot its person may use, a public site, and no longer than two hours", () => {
    const { hub, logs, connect, grant } = fixture();
    const ext = connect();
    grant(ext, { grantId: "g_bot", botId: "bot-zzz" });
    grant(ext, { grantId: "g_local", origin: "http://192.168.1.1", scopeOrigins: ["http://192.168.1.1"] });
    grant(ext, { grantId: "g_scope", scopeOrigins: ["https://other.example.com"] });
    grant(ext, { grantId: "g_long", expiresAt: Date.now() + 3 * 60 * 60_000 });
    grant(ext, { grantId: "g_past", expiresAt: Date.now() - 1 });
    expect(hub.grantsOf("d_1", "bot-a")).toEqual([]);
    expect(logs.filter((line) => line.includes("grant refused"))).toHaveLength(1);
    const stranger = connect(device("d_9", "p_stranger"));
    grant(stranger);
    expect(hub.grantsOf("d_9", "bot-a")).toEqual([]);
  });

  it("keeps one grant per bot on a device, and lets a grant expire", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    const ended: string[] = [];
    hub.onGrantEnded((gone) => ended.push(gone));
    grant(ext);
    grant(ext, { grantId: "g_2" });
    expect(hub.grantsOf("d_1", "bot-a").map((entry) => entry.grantId)).toEqual(["g_2"]);
    expect(ended).toEqual([K]);
    await vi.advanceTimersByTimeAsync(GRANT_DEFAULT_MS + 1);
    ext.say({ type: "heartbeat" });
    expect(hub.grantsOf("d_1", "bot-a")).toEqual([]);
    expect(await hub.request(key("d_1", "g_2"), act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "offline" });
  });

  it("remembers one dropped grant for each bot of a device, however many ids a browser cycles through", () => {
    const { hub, connect, grant } = fixture();
    const first = connect(device(), "l_first");
    grant(first, { grantId: "g_b", botId: "bot-b" }, true);
    expect(hub.bind(key("d_1", "g_b"), "t_b", "Other bot")).toBe(true);
    first.drop();
    for (let round = 0; round < 50; round++) {
      const ext = connect(device(), `l_${round}`);
      grant(ext, { grantId: `g_${round}` }, true);
      expect(hub.bind(key("d_1", `g_${round}`), `t_${round}`, "Invoices")).toBe(true);
      ext.drop();
    }
    const back = connect(device(), "l_back");
    // Every id but the last comes back as a new grant, tied to no conversation.
    for (const round of [0, 25, 48]) {
      grant(back, { grantId: `g_${round}` }, true);
      expect(hub.grant(key("d_1", `g_${round}`))?.threadId, `g_${round}`).toBeNull();
    }
    expect(hub.grantsOf("d_1", "bot-a").map((entry) => entry.grantId)).toEqual(["g_48"]);
    back.drop();
    const again = connect(device(), "l_again");
    grant(again, { grantId: "g_49" }, true);
    expect(hub.grant(key("d_1", "g_49"))?.threadId).toBeNull();
    grant(again, { grantId: "g_48" }, true);
    expect(hub.grant(key("d_1", "g_48"))?.threadId).toBeNull();
    // Another bot's remembered grant is its own.
    grant(again, { grantId: "g_b", botId: "bot-b" }, true);
    expect(hub.grant(key("d_1", "g_b"))?.threadId).toBe("t_b");
  });

  it("sends nothing for a turn that is already over, and cancels one that ends while waiting", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const looked = ext.of("act").length;
    const over = () => { throw new Error("turn ended"); };
    expect(await hub.request(K, act("click", { ref: "s1e1" }), { deadline: Date.now() + 30_000, stillActive: over })).toEqual({ source: "server", outcome: "not_sent", reason: "cancelled" });
    expect(ext.of("act")).toHaveLength(looked);
    expect(await hub.request(K, act("status"), { deadline: Date.now() - 1, stillActive: () => {} })).toEqual({ source: "server", outcome: "not_sent", reason: "deadline" });

    let active = true;
    const sent = hub.request(K, act("click", { ref: "s1e1" }), { deadline: Date.now() + 30_000, stillActive: () => { if (!active) throw new Error("turn ended"); } });
    const frame = ext.of("act").at(-1)!;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ext.of("cancel")).toEqual([]);
    active = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ext.of("cancel")).toEqual([{ v: 1, type: "cancel", id: frame.id }]);
    ext.say(result(frame.id, { outcome: "refused", code: "cancelled" }));
    expect(await sent).toMatchObject({ source: "wire", result: { outcome: "refused", code: "cancelled" } });
    expect(hub.grant(K)?.uncertain).toBeNull();
  });

  it("sends one act at a time over a grant", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext, {}, false, true);
    const first = hub.request(K, act("status"), opts());
    expect(hub.inFlight(K)).toBe(true);
    expect(await hub.request(K, act("status"), opts())).toEqual({ source: "server", outcome: "not_sent", reason: "busy" });
    ext.say(result(ext.of("act")[0]!.id));
    await first;
    expect(ext.of("act")).toHaveLength(1);
    expect(hub.inFlight(K)).toBe(false);
  });

  it("drops a link that sends anything it should not", () => {
    const { connect } = fixture();
    for (const bad of [(ext: FakeExtension) => ext.raw("{"), (ext: FakeExtension) => ext.say({ type: "auth", deviceId: "d_1", sig: "A".repeat(86) }), (ext: FakeExtension) => ext.say({ type: "result", id: "x", outcome: "unknown", navGen: 0, snapGen: 0 }), (ext: FakeExtension) => ext.say({ type: "act" })]) {
      const ext = connect(device(`d_${Math.random().toString(36).slice(2, 8)}`));
      bad(ext);
      expect(ext.closedWith).toBe(4400);
    }
  });

  it("tells the browser of a lease and of its end", () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    hub.lease(K, "le_9", { botId: "bot-a", threadId: "t1", generation: "gen1" });
    hub.leaseEnded(K, "le_9");
    expect(ext.of("lease")).toEqual([{ v: 1, type: "lease", leaseId: "le_9", grantId: "g_1", botId: "bot-a", turn: { threadId: "t1", generation: "gen1" } }]);
    expect(ext.of("lease_end")).toEqual([{ v: 1, type: "lease_end", leaseId: "le_9", grantId: "g_1" }]);
  });
});

describe("grant leases", () => {
  const A: Holder = { botId: "bot-a", threadId: "t1", generation: "gen1" };
  const B: Holder = { botId: "bot-a", threadId: "t1", generation: "gen2" };

  function leases(state: { active: Set<string>; inFlight: Set<string> }) {
    return new GrantLeases({ active: (holder) => state.active.has(holder.generation), inFlight: (grant) => state.inFlight.has(grant) });
  }

  it("give the same turn the same lease, and another turn busy while the holder's turn is live", () => {
    const state = { active: new Set(["gen1", "gen2"]), inFlight: new Set<string>() };
    const held = leases(state);
    const first = held.acquire(K, A);
    expect(first).toMatchObject({ ok: true, fresh: true });
    expect(held.acquire(K, A)).toEqual({ ...first, fresh: false });
    expect(held.acquire(K, B)).toEqual({ ok: false, code: "busy" });
    expect(held.holder(K)).toMatchObject(A);
  });

  it("do not pass on from a turn that is over while an act of its is still on the way", () => {
    const state = { active: new Set(["gen1"]), inFlight: new Set([K]) };
    const held = leases(state);
    const first = held.acquire(K, A);
    state.active.delete("gen1");
    expect(held.acquire(K, B)).toEqual({ ok: false, code: "busy" });
    expect(held.sweep()).toEqual([]);
    state.inFlight.delete(K);
    const taken = held.acquire(K, B);
    expect(taken).toMatchObject({ ok: true, fresh: true });
    expect(taken.ok && first.ok && taken.leaseId !== first.leaseId).toBe(true);
  });

  it("pass on from a finished turn whose write was never answered, so the next turn can look at the page", async () => {
    const { hub, connect, grant } = fixture();
    const ext = connect();
    grant(ext);
    const active = new Set(["gen1"]);
    const held = new GrantLeases({ active: (holder) => active.has(holder.generation), inFlight: (grantKey) => hub.inFlight(grantKey) });
    expect(held.acquire(K, A).ok).toBe(true);
    await lostWrite(hub);
    active.delete("gen1");
    expect(hub.uncertain(K)).toBe(true);
    expect(held.acquire(K, B)).toMatchObject({ ok: true, fresh: true });
    expect(await hub.request(K, act("click", { ref: "s1e1" }), opts())).toMatchObject({ reason: "reconcile_required" });
    expect((await answered(hub, ext, act("snapshot"), { snapGen: 3 })).source).toBe("wire");
  });

  it("release what a finished turn held, and say which", () => {
    const state = { active: new Set(["gen1"]), inFlight: new Set<string>() };
    const held = leases(state);
    const first = held.acquire(K, A);
    expect(held.sweep()).toEqual([]);
    state.active.clear();
    expect(held.sweep()).toEqual([{ leaseId: first.ok ? first.leaseId : "", grantId: K }]);
    expect(held.holder(K)).toBeNull();
  });

  it("hold nothing after a restart, and nothing for a grant that ended", () => {
    const state = { active: new Set(["gen1", "gen2"]), inFlight: new Set<string>() };
    const before = leases(state);
    const first = before.acquire(K, A);
    const after = leases(state);
    expect(after.holder(K)).toBeNull();
    expect(after.acquire(K, B)).toMatchObject({ ok: true, fresh: true });
    expect(before.drop(K)).toBe(first.ok ? first.leaseId : null);
    expect(before.acquire(K, B)).toMatchObject({ ok: true, fresh: true });
    before.release("nope");
    expect(before.holder(K)).toMatchObject(B);
  });
});
