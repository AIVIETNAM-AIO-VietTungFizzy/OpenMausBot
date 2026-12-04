import { describe, expect, it } from "vitest";

import { GRANT_DEFAULT_MS, GRANT_MAX_MS, type ActFrame } from "../../shared/browser-device/protocol.ts";
import { nameHash, type RefRecord } from "../../shared/browser-device/observe.ts";
import { isApproved, normalizeApproved, originOf, parseApprovedOrigin } from "../src/allowlist.ts";
import { GRANT_MIN_MS, GrantState, type PageState } from "../src/grants.ts";

const APP = "https://app.example.com";
const T0 = 1_700_000_000_000;
let n = 0;
const newId = () => `g_${++n}`;

const page = (over: Partial<PageState> = {}): PageState => ({
  url: `${APP}/inbox`, tabActive: true, windowMinimized: false, windowFocused: false, coverIsSeen: true, visible: true,
  frames: new Map([["main", { loaderId: "L1", origin: APP }]]), mainFrameId: "main", ...over,
});
const ref = (over: Partial<RefRecord> = {}): RefRecord => ({ ref: "s1e1", snapGen: 1, navGen: 0, frameId: "main", loaderId: "L1", frameOrigin: APP, backendNodeId: 7, role: "button", nameHash: nameHash("Send"), ...over });
const act = (action: ActFrame["action"], params: Record<string, unknown> = {}, over: Partial<ActFrame> = {}): ActFrame => ({
  v: 1, type: "act", linkId: "l_1", seq: 1, id: `a_${++n}`, leaseId: "le_1", grantId: "g_x", botId: "bot-a", turn: { threadId: "t1", generation: "gen1" },
  navGen: 0, snapGen: 1, deadline: T0 + 30_000, action, params, ...over,
});

function granted(over: { minutes?: number; approved?: string[]; url?: string } = {}) {
  const state = new GrantState();
  state.onLink("l_1");
  const made = state.grant({ tabId: 5, botId: "bot-a", url: over.url ?? `${APP}/inbox`, approved: over.approved ?? [APP], now: T0, newId, ...(over.minutes === undefined ? {} : { minutes: over.minutes }) });
  if ("refused" in made) throw new Error(`grant refused: ${made.refused}`);
  state.setLease(made.grant.grantId, { leaseId: "le_1", threadId: "t1", generation: "gen1" });
  state.onSnapshot(made.grant.grantId, 1, [ref()]);
  return { state, grant: made.grant, grantId: made.grant.grantId };
}

describe("what the person allowed", () => {
  it("takes an act an earlier worker left under way as over: begun means it reached the page, only received means it never started", () => {
    const fresh = new GrantState({ journal: [["a_begun", "dispatching"], ["a_received", "received"], ["a_done", "dispatched"], ["a_refused", "refused"]] });
    expect(fresh.inflightReport(["a_begun", "a_received", "a_done", "a_refused", "a_unknown"])).toEqual([
      { id: "a_begun", phase: "dispatched" }, { id: "a_received", phase: "refused" }, { id: "a_done", phase: "dispatched" }, { id: "a_refused", phase: "refused" }, { id: "a_unknown", phase: "none" },
    ]);
    expect(fresh.journalEntries().map(([, phase]) => phase)).not.toContain("dispatching");
  });

  it("never forgets an act that is still under way, however many acts come after it", () => {
    const state = new GrantState();
    state.journal("a_slow", "dispatching");
    state.journal("a_waiting", "received");
    for (let n = 0; n < 200; n += 1) state.journal(`a_${n}`, n % 2 ? "dispatched" : "refused");
    expect(state.inflightReport(["a_slow", "a_waiting", "a_0", "a_199"])).toEqual([
      { id: "a_slow", phase: "dispatching" }, { id: "a_waiting", phase: "received" }, { id: "a_0", phase: "none" }, { id: "a_199", phase: "dispatched" },
    ]);
    expect(state.journalEntries().length).toBeLessThanOrEqual(64);
    state.journal("a_slow", "dispatched");
    for (let n = 200; n < 264; n += 1) state.journal(`a_${n}`, "dispatched");
    expect(state.inflightReport(["a_slow", "a_waiting"])).toEqual([{ id: "a_slow", phase: "none" }, { id: "a_waiting", phase: "received" }]);
  });

  it("reports no more acts at once than the server takes, those still under way first", () => {
    const state = new GrantState();
    for (let n = 0; n < 60; n += 1) state.journal(`a_done_${n}`, "dispatched");
    for (let n = 0; n < 70; n += 1) state.journal(`a_live_${n}`, "dispatching");
    const report = state.inflightReport();
    expect(report).toHaveLength(64);
    expect(report.every((act) => act.phase === "dispatching")).toBe(true);
    const few = new GrantState();
    few.journal("a_done", "refused");
    few.journal("a_live", "received");
    expect(few.inflightReport()).toEqual([{ id: "a_live", phase: "received" }, { id: "a_done", phase: "refused" }]);
  });

  it("is gone in a fresh worker, which still remembers how far an earlier act got", () => {
    const { state } = granted();
    state.journal("a_lost", "dispatching");
    const fresh = new GrantState({ journal: state.journalEntries() });
    expect(fresh.grants()).toEqual([]);
    expect(fresh.inflightReport(["a_lost", "a_never"])).toEqual([{ id: "a_lost", phase: "dispatched" }, { id: "a_never", phase: "none" }]);
    expect(fresh.check(act("status", {}, { grantId: "g_1" }), T0, page())).toBe("no_grant");
  });

  it("is only for a site the person approved in this browser, and never a restricted address", () => {
    const state = new GrantState();
    const ask = (url: string, approved: string[]) => state.grant({ tabId: 1, botId: "bot-a", url, approved, now: T0, newId });
    expect(ask(`${APP}/x`, [])).toEqual({ refused: "not_approved" });
    expect(ask("https://other.example.com/", [APP])).toEqual({ refused: "not_approved" });
    for (const url of ["chrome://settings", "file:///etc/passwd", "http://192.168.1.1/", "http://localhost:3000/", "about:blank", "https://chromewebstore.google.com/"]) {
      expect(ask(url, [APP, url]), url).toEqual({ refused: "restricted_url" });
    }
    expect("grant" in ask(`${APP}/x`, [APP])).toBe(true);
  });

  it("lasts thirty minutes unless asked, never under a minute or over two hours", () => {
    expect(granted().grant.expiresAt - T0).toBe(GRANT_DEFAULT_MS);
    expect(granted({ minutes: 10 }).grant.expiresAt - T0).toBe(10 * 60_000);
    expect(granted({ minutes: 0 }).grant.expiresAt - T0).toBe(GRANT_MIN_MS);
    expect(granted({ minutes: 24 * 60 }).grant.expiresAt - T0).toBe(GRANT_MAX_MS);
    const { state, grantId } = granted({ minutes: 1 });
    expect(state.check(act("status", {}, { grantId }), T0 + 60_000, page())).toBe("no_grant");
    expect(state.expire(T0 + 60_000)).toEqual([{ kind: "grant_end", grantId, tabId: 5, reason: "expired" }]);
  });

  it("is one per tab and one per bot: a new one ends the one before", () => {
    const { state, grantId } = granted();
    const second = state.grant({ tabId: 9, botId: "bot-a", url: `${APP}/b`, approved: [APP], now: T0, newId });
    expect("effects" in second && second.effects[0]).toEqual({ kind: "grant_end", grantId, tabId: 5, reason: "stopped" });
    const third = state.grant({ tabId: 9, botId: "bot-b", url: `${APP}/c`, approved: [APP], now: T0, newId });
    expect("effects" in third && third.effects[0]).toMatchObject({ kind: "grant_end", tabId: 9 });
    expect(state.grants()).toHaveLength(1);
  });
});

describe("whether an act may run", () => {
  it("passes for the turn that holds the lease, on the allowed site, in front and focused", () => {
    const { state, grantId } = granted();
    for (const [action, params] of [["status", {}], ["snapshot", {}], ["read", {}], ["wait", { ms: 10 }], ["click", { ref: "s1e1" }], ["fill", { ref: "s1e1", text: "x" }], ["type", { text: "x" }], ["press", { key: "Enter" }], ["scroll", { dy: 1 }], ["navigate", { url: `${APP}/next` }]] as const) {
      expect(state.check(act(action, params, { grantId }), T0, page()), action).toBeNull();
    }
  });

  it("refuses another grant, bot, lease, conversation or turn", () => {
    const { state, grantId } = granted();
    expect(state.check(act("status", {}, { grantId: "g_other" }), T0, page())).toBe("no_grant");
    expect(state.check(act("status", {}, { grantId, botId: "bot-b" }), T0, page())).toBe("no_grant");
    expect(state.check(act("status", {}, { grantId, leaseId: "le_2" }), T0, page())).toBe("stale_lease");
    expect(state.check(act("status", {}, { grantId, turn: { threadId: "t2", generation: "gen1" } }), T0, page())).toBe("stale_lease");
    expect(state.check(act("status", {}, { grantId, turn: { threadId: "t1", generation: "gen2" } }), T0, page())).toBe("stale_lease");
    state.endLease(grantId, "le_other");
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBeNull();
    state.endLease(grantId, "le_1");
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBe("stale_lease");
  });

  it("takes each link's frames strictly in order, and nothing from an earlier link", () => {
    const { state } = granted();
    expect(state.acceptFrame({ linkId: "l_1", seq: 1 })).toBe(true);
    expect(state.acceptFrame({ linkId: "l_1", seq: 1 })).toBe(false);
    expect(state.acceptFrame({ linkId: "l_1", seq: 3 })).toBe(false);
    expect(state.acceptFrame({ linkId: "l_1", seq: 2 })).toBe(true);
    state.onLink("l_2");
    expect(state.acceptFrame({ linkId: "l_1", seq: 3 })).toBe(false);
    expect(state.acceptFrame({ linkId: "l_2", seq: 1 })).toBe(true);
  });

  it("ends every grant when the server answers as another run of itself, and keeps them when it is the same run", () => {
    const state = new GrantState();
    expect(state.onLink("l_1", "run-1")).toEqual([]);
    const made = state.grant({ tabId: 5, botId: "bot-a", url: `${APP}/inbox`, approved: [APP], now: T0, newId });
    if ("refused" in made) throw new Error("grant refused");
    expect(state.onLink("l_2", "run-1")).toEqual([]);
    expect(state.grants()).toHaveLength(1);
    expect(state.onLink("l_3", "run-2")).toEqual([{ kind: "grant_end", grantId: made.grant.grantId, tabId: 5, reason: "server_restart" }]);
    expect(state.grants()).toEqual([]);
    expect(state.check(act("status", {}, { grantId: made.grant.grantId }), T0, page())).toBe("no_grant");
    // A grant made under the new run stays.
    const again = state.grant({ tabId: 5, botId: "bot-a", url: `${APP}/inbox`, approved: [APP], now: T0, newId });
    expect("refused" in again).toBe(false);
    expect(state.onLink("l_4", "run-2")).toEqual([]);
    expect(state.grants()).toHaveLength(1);
  });

  it("stops an act of an earlier link at its next check, and keeps its grant busy until it has stopped", () => {
    const { state, grantId } = granted();
    const running = act("click", { ref: "s1e1" }, { grantId });
    expect(state.check(running, T0, page())).toBeNull();
    state.begin(running);
    expect(state.running(running.id)).toBe(true);
    state.onLink("l_2");
    state.setLease(grantId, { leaseId: "le_1", threadId: "t1", generation: "gen1" });
    // The same lease is given again on the new link: the old act still may not go on, and a new one waits for it.
    expect(state.check(running, T0, page(), true)).toBe("stale_lease");
    const next = act("click", { ref: "s1e1" }, { grantId, linkId: "l_2" });
    expect(state.check(next, T0, page())).toBe("busy");
    state.finish(running);
    expect(state.running(running.id)).toBe(false);
    expect(state.check(next, T0, page())).toBeNull();
  });

  it("ends the grant, and leaves the new tab alone, when the allowed tab opens one during or just after an act that reached the page", () => {
    const ended = (effects: ReturnType<GrantState["onOpened"]>) => effects.map((effect) => effect.kind === "grant_end" ? effect.reason : effect.kind);
    // During a click.
    const during = granted();
    const click = act("click", { ref: "s1e1" }, { grantId: during.grantId });
    during.state.begin(click);
    expect(ended(during.state.onOpened(5, T0))).toEqual(["opened_window"]);
    // Within 2 s of its end, and not after.
    const after = granted();
    const fill = act("fill", { ref: "s1e2", text: "x" }, { grantId: after.grantId });
    after.state.begin(fill);
    after.state.finish(fill, T0, true);
    expect(after.state.onOpened(5, T0 + 2_001)).toEqual([]);
    expect(ended(after.state.onOpened(5, T0 + 2_000))).toEqual(["opened_window"]);
    // A write refused before anything reached the page counts for nothing once it is over.
    const refused = granted();
    const press = act("press", { key: "Enter" }, { grantId: refused.grantId });
    refused.state.begin(press);
    refused.state.finish(press, T0, false);
    expect(refused.state.onOpened(5, T0 + 10)).toEqual([]);
    // A read cannot reach the page: a tab the person opens meanwhile is theirs.
    const reading = granted();
    const snapshot = act("snapshot", {}, { grantId: reading.grantId });
    reading.state.begin(snapshot);
    expect(reading.state.onOpened(5, T0)).toEqual([]);
    reading.state.finish(snapshot, T0);
    expect(reading.state.onOpened(5, T0 + 10)).toEqual([]);
    // Another tab's new tab, and one with no act at all, change nothing.
    const idle = granted();
    expect(idle.state.onOpened(6, T0)).toEqual([]);
    expect(idle.state.onOpened(5, T0)).toEqual([]);
    expect(idle.state.grants()).toHaveLength(1);
  });

  it("drops every lease when the link is replaced", () => {
    const { state, grantId } = granted();
    state.onLink("l_2");
    expect(state.check(act("status", {}, { grantId, linkId: "l_2" }), T0, page())).toBe("stale_lease");
  });

  it("refuses anything that changes the page unless the tab is the selected one, its window is not minimized and the page is visible; never for want of the keyboard focus", () => {
    const { state, grantId } = granted();
    const writes: Array<[ActFrame["action"], Record<string, unknown>]> = [["click", { ref: "s1e1" }], ["fill", { ref: "s1e1", text: "x" }], ["type", { text: "x" }], ["press", { key: "Enter" }], ["scroll", { dy: 1 }], ["navigate", { reload: true }]];
    for (const [action, params] of writes) {
      expect(state.check(act(action, params, { grantId }), T0, page({ tabActive: false })), action).toBe("tab_not_visible");
      expect(state.check(act(action, params, { grantId }), T0, page({ visible: false })), action).toBe("tab_not_visible");
      expect(state.check(act(action, params, { grantId }), T0, page({ windowMinimized: true })), action).toBe("tab_not_visible");
      // The person may be typing in another window: a visible tab is enough.
      expect(state.check(act(action, params, { grantId }), T0, page()), action).toBeNull();
      // Where Chrome cannot see a cover, the window's focus is still the sign that nothing covers it.
      expect(state.check(act(action, params, { grantId }), T0, page({ coverIsSeen: false })), action).toBe("not_focused");
      expect(state.check(act(action, params, { grantId }), T0, page({ coverIsSeen: false, windowFocused: true })), action).toBeNull();
    }
    for (const action of ["status", "snapshot", "read"] as const) {
      expect(state.check(act(action, {}, { grantId }), T0, page({ tabActive: false, visible: false, windowMinimized: true })), action).toBeNull();
    }
  });

  it("refuses a ref from an earlier snapshot, an earlier document, a frame that reloaded or left, or one never given", () => {
    const { state, grantId } = granted();
    const clickRef = (name: string) => act("click", { ref: name }, { grantId });
    expect(state.check(clickRef("s1e1"), T0, page())).toBeNull();
    expect(state.check(clickRef("s1e2"), T0, page())).toBe("stale_ref");
    expect(state.check(clickRef("e1"), T0, page())).toBe("stale_ref");
    expect(state.check(clickRef("s1e1"), T0, page({ frames: new Map([["main", { loaderId: "L2", origin: APP }]]) }))).toBe("stale_ref");
    expect(state.check(clickRef("s1e1"), T0, page({ frames: new Map() }))).toBe("stale_ref");
    expect(state.check(clickRef("s1e1"), T0, page({ frames: new Map([["main", { loaderId: "L1", origin: "https://evil.example" }]]) }))).toBe("stale_ref");
    state.onSnapshot(grantId, 2, [ref({ ref: "s2e1", snapGen: 2 })]);
    expect(state.check(clickRef("s1e1"), T0, page())).toBe("stale_ref");
    expect(state.check(clickRef("s2e1"), T0, page())).toBeNull();
  });

  it("voids every ref when the page navigates, within the document or to another", () => {
    const { state, grantId } = granted();
    expect(state.onNavigate(5, `${APP}/inbox#thread-9`)).toEqual([{ kind: "event", grantId, event: "navigated", navGen: 1 }]);
    expect(state.check(act("click", { ref: "s1e1" }, { grantId }), T0, page())).toBe("stale_ref");
    state.onSnapshot(grantId, 2, [ref({ ref: "s2e1", snapGen: 2, navGen: 1 })]);
    expect(state.check(act("click", { ref: "s2e1" }, { grantId }), T0, page())).toBeNull();
    state.onNavigate(5, `${APP}/other`);
    expect(state.get(grantId)?.navGen).toBe(2);
    expect(state.check(act("click", { ref: "s2e1" }, { grantId }), T0, page())).toBe("stale_ref");
  });

  it("pauses when the tab leaves the allowed site, and resumes only by the person, back on it", () => {
    const { state, grantId } = granted();
    expect(state.onNavigate(5, "https://other.example.com/")).toEqual([
      { kind: "event", grantId, event: "navigated", navGen: 1 },
      { kind: "event", grantId, event: "paused", navGen: 1 },
    ]);
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBe("paused");
    expect(state.resume(grantId, "https://other.example.com/")).toEqual([]);
    expect(state.onNavigate(5, `${APP}/back`)).toEqual([{ kind: "event", grantId, event: "navigated", navGen: 2 }]);
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBe("paused");
    expect(state.resume(grantId, `${APP}/back`)).toEqual([{ kind: "event", grantId, event: "resumed", navGen: 2 }]);
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBeNull();
  });

  it("ends when the tab goes to a restricted address, and refuses a page it finds off the site", () => {
    const { state, grantId } = granted();
    expect(state.check(act("read", {}, { grantId }), T0, page({ url: "https://other.example.com/" }))).toBe("out_of_scope");
    expect(state.check(act("read", {}, { grantId }), T0, page({ url: "chrome://settings" }))).toBe("restricted_url");
    expect(state.onNavigate(5, "chrome://settings")).toEqual([{ kind: "grant_end", grantId, tabId: 5, reason: "restricted_url" }]);
    expect(state.check(act("read", {}, { grantId }), T0, page())).toBe("no_grant");
  });

  it("says stopped after the person stops, and detached after Chrome cut the debugger off", () => {
    const a = granted();
    expect(a.state.stop(a.grantId)).toEqual([{ kind: "grant_end", grantId: a.grantId, tabId: 5, reason: "stopped" }]);
    expect(a.state.check(act("click", { ref: "s1e1" }, { grantId: a.grantId }), T0, page())).toBe("stopped");
    const b = granted();
    b.state.stopTab(5, "detached");
    expect(b.state.check(act("status", {}, { grantId: b.grantId }), T0, page())).toBe("detached");
    const c = granted();
    expect(c.state.stopAll()).toHaveLength(1);
    expect(c.state.grants()).toEqual([]);
  });

  it("refuses an act past its deadline, and a second act while one runs", () => {
    const { state, grantId } = granted();
    const first = act("click", { ref: "s1e1" }, { grantId });
    expect(state.check(act("status", {}, { grantId, deadline: T0 }), T0, page())).toBe("deadline");
    state.begin(first);
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBe("busy");
    // The same act arriving again while it runs is a second act too.
    expect(state.check(first, T0, page())).toBe("busy");
    expect(state.check(first, T0 + 60_000, page(), true)).toBeNull();
    state.finish(first);
    expect(state.check(act("status", {}, { grantId }), T0, page())).toBeNull();
  });

  it("says what it can of an act without the page: whose it is, and whether its grant still stands", () => {
    const { state, grantId } = granted();
    expect(state.precheck(act("click", { ref: "s1e1" }, { grantId }), T0)).toBeNull();
    expect(state.precheck(act("click", {}, { grantId, botId: "bot-b" }), T0)).toBe("no_grant");
    expect(state.precheck(act("click", {}, { grantId, leaseId: "le_2" }), T0)).toBe("stale_lease");
    expect(state.precheck(act("click", {}, { grantId }), T0 + GRANT_MAX_MS + 1)).toBe("no_grant");
    expect(state.precheck(act("click", {}, { grantId, deadline: T0 }), T0)).toBe("deadline");
    expect(state.precheck(act("click", {}, { grantId, deadline: T0 }), T0, true)).toBeNull();
    state.onNavigate(5, "https://elsewhere.example.org/");
    expect(state.precheck(act("click", {}, { grantId }), T0)).toBe("paused");
    state.stop(grantId);
    expect(state.precheck(act("click", {}, { grantId }), T0)).toBe("stopped");
  });

  it("stays with the conversation whose turn first used it, whatever lease comes later", () => {
    const { state, grantId } = granted();
    const other = { turn: { threadId: "t2", generation: "gen9" }, leaseId: "le_9" };
    state.setLease(grantId, { leaseId: "le_9", threadId: "t2", generation: "gen9" });
    expect(state.get(grantId)?.lease).toMatchObject({ leaseId: "le_1", threadId: "t1" });
    expect(state.check(act("status", {}, { grantId, ...other }), T0, page())).toBe("stale_lease");
    // Not even once the first conversation's lease has ended, or after a new link.
    state.endLease(grantId, "le_1");
    state.setLease(grantId, { leaseId: "le_9", threadId: "t2", generation: "gen9" });
    expect(state.get(grantId)?.lease).toBeNull();
    state.onLink("l_2");
    state.setLease(grantId, { leaseId: "le_9", threadId: "t2", generation: "gen9" });
    expect(state.get(grantId)?.lease).toBeNull();
    // A later turn of the same conversation takes it as before.
    state.setLease(grantId, { leaseId: "le_3", threadId: "t1", generation: "gen2" });
    expect(state.get(grantId)?.lease).toMatchObject({ leaseId: "le_3", generation: "gen2" });
  });

  it("answers a repeated act from memory", () => {
    const { state } = granted();
    const result = { v: 1 as const, type: "result" as const, id: "a_done", navGen: 0, snapGen: 1, outcome: "done" as const };
    state.remember(result);
    expect(state.answered("a_done")).toBe(result);
    expect(state.answered("a_other")).toBeUndefined();
  });
});

describe("the approved-site list", () => {
  it("holds origins only, of addresses a tab may be allowed on", () => {
    expect(parseApprovedOrigin(" app.example.com ")).toBe(APP);
    expect(parseApprovedOrigin("https://app.example.com/path?q=1")).toBe(APP);
    expect(parseApprovedOrigin("http://app.example.com:8080")).toBe("http://app.example.com:8080");
    for (const bad of ["", "localhost", "http://192.168.1.1", "chrome://settings", "file:///x", "javascript:alert(1)"]) expect(parseApprovedOrigin(bad), bad).toBeNull();
    expect(originOf("https://app.example.com/a")).toBe(APP);
    expect(normalizeApproved([APP, `${APP}/again`, "http://10.0.0.1", 7, null])).toEqual([APP]);
    expect(normalizeApproved("nope")).toEqual([]);
    expect(isApproved(APP, [APP])).toBe(true);
    expect(isApproved("https://sub.app.example.com", [APP])).toBe(false);
  });
});
