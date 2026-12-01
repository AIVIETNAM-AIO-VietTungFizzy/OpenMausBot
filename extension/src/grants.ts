// What the person has allowed, and whether one act may run. Pure: no chrome.* and no network, so every rule here is
// tested directly. The service worker supplies what it observed (the page's state) and does what this decides.
//
// Security invariants:
// - A grant exists only while this worker lives. A fresh worker has none: the person allows the tab again.
// - Every act is checked here in one fixed order before anything is sent to the page, and again between the steps of an
//   action that takes several.
// - A ref names one element of the newest snapshot of the document it was read from. Anything older is stale.
import { GRANT_DEFAULT_MS, GRANT_MAX_MS, isWriteAction, type ActFrame, type ExtRefusal, type GRANT_END_REASONS, type InflightPhase, type ResultFrame } from "../../shared/browser-device/protocol.ts";
import type { RefRecord } from "../../shared/browser-device/observe.ts";
import { parseRef } from "../../shared/browser-device/refs.ts";
import { classifyUrl, inScope } from "../../shared/browser-device/scope.ts";

export const GRANT_MIN_MS = 60_000;
const DEDUPE_IDS = 256;
const JOURNAL_IDS = 64;
const REF_ACTIONS = new Set(["click", "fill"]);

export type GrantEndReason = (typeof GRANT_END_REASONS)[number];

export type Grant = {
  grantId: string;
  tabId: number;
  botId: string;
  origin: string;
  scopeOrigins: readonly string[];
  expiresAt: number;
  paused: boolean;
  navGen: number;
  snapGen: number;
  lease: { leaseId: string; threadId: string; generation: string } | null;
  /** The conversation whose turn first held a lease on this grant. No other conversation's turn ever holds one. */
  threadId: string | null;
  threadTitle: string | null;
  refs: Map<string, RefRecord>;
  inflight: string | null;
  /** When the last act that reached the page ended. */
  lastActEnd?: number;
};

/** What the worker observed of the tab immediately before a check. */
export type PageState = {
  url: string;
  tabActive: boolean;
  /** As the browser reports the tab's window, not as the page does. */
  windowMinimized: boolean;
  windowFocused: boolean;
  /** Whether this Chrome reports a page hidden when another window covers it (it does on macOS and Windows). */
  coverIsSeen: boolean;
  visible: boolean;
  /** Every frame of the tab now, by id. */
  frames: ReadonlyMap<string, { loaderId: string; origin: string }>;
  mainFrameId: string;
};

export type Effect =
  | { kind: "grant"; grant: Grant }
  | { kind: "grant_end"; grantId: string; tabId: number; reason: GrantEndReason }
  | { kind: "event"; grantId: string; event: "navigated" | "paused" | "resumed"; navGen: number };

export type GrantRequest = { tabId: number; botId: string; url: string; minutes?: number; approved: readonly string[]; now: number; newId: () => string };

export class GrantState {
  readonly #writing = new Set<string>();
  readonly #grants = new Map<string, Grant>();
  readonly #ended = new Map<string, GrantEndReason>();
  readonly #results = new Map<string, ResultFrame>();
  readonly #journal = new Map<string, InflightPhase>();
  #linkId: string | null = null;
  #lastSeq = 0;
  #serverInstance: string | null = null;

  /** `journal`: what an earlier worker of this browser session had recorded, so it can still say how far an act got.
   * That worker is gone and sends nothing more: an act it had begun is taken as having reached the page, one it had
   * only received as never started. A command that worker had already handed to Chrome may still take effect after
   * this; that is what "reached the page" leaves open, and why a snapshot is asked for before anything else. */
  constructor(restored: { journal?: ReadonlyArray<readonly [string, InflightPhase]> } = {}) {
    for (const [id, phase] of restored.journal ?? []) this.#journal.set(id, phase === "dispatching" ? "dispatched" : phase === "received" ? "refused" : phase);
  }

  grants(): Grant[] {
    return [...this.#grants.values()];
  }

  get(grantId: string): Grant | undefined {
    return this.#grants.get(grantId);
  }

  forTab(tabId: number): Grant | undefined {
    return this.grants().find((grant) => grant.tabId === tabId);
  }

  /** The person allows this tab for one bot. Null when the address may not be allowed. */
  grant(request: GrantRequest): { grant: Grant; effects: Effect[] } | { refused: "restricted_url" | "not_approved" } {
    if (classifyUrl(request.url) !== "ok" || request.url === "about:blank") return { refused: "restricted_url" };
    const origin = new URL(request.url).origin;
    if (!request.approved.includes(origin)) return { refused: "not_approved" };
    const effects: Effect[] = [];
    for (const other of this.grants()) {
      if (other.tabId === request.tabId || other.botId === request.botId) effects.push(...this.#end(other.grantId, "stopped"));
    }
    const ttl = Math.min(GRANT_MAX_MS, Math.max(GRANT_MIN_MS, Math.round((request.minutes ?? GRANT_DEFAULT_MS / 60_000) * 60_000)));
    const grant: Grant = {
      grantId: request.newId(), tabId: request.tabId, botId: request.botId, origin, scopeOrigins: [origin], expiresAt: request.now + ttl,
      paused: false, navGen: 0, snapGen: 0, lease: null, threadId: null, threadTitle: null, refs: new Map(), inflight: null,
    };
    this.#grants.set(grant.grantId, grant);
    effects.push({ kind: "grant", grant });
    return { grant, effects };
  }

  #end(grantId: string, reason: GrantEndReason): Effect[] {
    const grant = this.#grants.get(grantId);
    if (!grant) return [];
    this.#grants.delete(grantId);
    this.#ended.set(grantId, reason);
    if (this.#ended.size > DEDUPE_IDS) this.#ended.delete(this.#ended.keys().next().value!);
    return [{ kind: "grant_end", grantId, tabId: grant.tabId, reason }];
  }

  stop(grantId: string, reason: GrantEndReason = "stopped"): Effect[] {
    return this.#end(grantId, reason);
  }

  stopAll(reason: GrantEndReason = "stopped"): Effect[] {
    return this.grants().flatMap((grant) => this.#end(grant.grantId, reason));
  }

  stopTab(tabId: number, reason: GrantEndReason): Effect[] {
    const grant = this.forTab(tabId);
    return grant ? this.#end(grant.grantId, reason) : [];
  }

  expire(now: number): Effect[] {
    return this.grants().filter((grant) => grant.expiresAt <= now).flatMap((grant) => this.#end(grant.grantId, "expired"));
  }

  /** The person presses Resume: only once the tab is back on the allowed site. */
  resume(grantId: string, url: string): Effect[] {
    const grant = this.#grants.get(grantId);
    if (!grant || !grant.paused || classifyUrl(url) !== "ok" || !inScope(url, { origins: grant.scopeOrigins })) return [];
    grant.paused = false;
    return [{ kind: "event", grantId, event: "resumed", navGen: grant.navGen }];
  }

  /** The main frame went to another document, or changed its address within the document. Either way earlier refs are void. */
  onNavigate(tabId: number, url: string): Effect[] {
    const grant = this.forTab(tabId);
    if (!grant) return [];
    grant.navGen += 1;
    grant.refs.clear();
    if (classifyUrl(url) !== "ok") return this.#end(grant.grantId, "restricted_url");
    const effects: Effect[] = [{ kind: "event", grantId: grant.grantId, event: "navigated", navGen: grant.navGen }];
    if (!inScope(url, { origins: grant.scopeOrigins }) && !grant.paused) {
      grant.paused = true;
      effects.push({ kind: "event", grantId: grant.grantId, event: "paused", navGen: grant.navGen });
    }
    return effects;
  }

  /** A snapshot was taken: its refs replace every earlier one. */
  onSnapshot(grantId: string, snapGen: number, refs: readonly RefRecord[]): void {
    const grant = this.#grants.get(grantId);
    if (!grant) return;
    grant.snapGen = snapGen;
    grant.refs = new Map(refs.map((record) => [record.ref, record]));
  }

  /** Security invariant: a grant stays with the conversation that first used it, whatever the server sends later. */
  setLease(grantId: string, lease: { leaseId: string; threadId: string; generation: string }): void {
    const grant = this.#grants.get(grantId);
    if (!grant || (grant.threadId !== null && grant.threadId !== lease.threadId)) return;
    grant.threadId = lease.threadId;
    grant.lease = lease;
  }

  endLease(grantId: string, leaseId: string): void {
    const grant = this.#grants.get(grantId);
    if (grant?.lease?.leaseId === leaseId) grant.lease = null;
  }

  bound(grantId: string, threadTitle: string): void {
    const grant = this.#grants.get(grantId);
    if (grant) grant.threadTitle = threadTitle;
  }

  /** A new link: sequence numbers start again, and no lease of the old one stands. `instance` names the run of the
   * server that answered. Security invariant: when it is another run than the one these grants were told to, every
   * grant ends, because that run knows nothing of what was asked of these tabs or which conversation each was for. */
  onLink(linkId: string, instance?: string): Effect[] {
    const effects = instance !== undefined && this.#serverInstance !== null && this.#serverInstance !== instance ? this.stopAll("server_restart") : [];
    if (instance !== undefined) this.#serverInstance = instance;
    this.#linkId = linkId;
    this.#lastSeq = 0;
    // An act still running keeps its grant busy until it has stopped.
    for (const grant of this.#grants.values()) grant.lease = null;
    return effects;
  }

  /** The stored answer to an act already handled, so a duplicate is answered and never run again. */
  answered(id: string): ResultFrame | undefined {
    return this.#results.get(id);
  }

  remember(result: ResultFrame): void {
    this.#results.set(result.id, result);
    if (this.#results.size > DEDUPE_IDS) this.#results.delete(this.#results.keys().next().value!);
  }

  /** Security invariant: an act still under way is never forgotten, however many came after it. A forgotten act is
   * reported as `none`, which the server takes as over. */
  journal(id: string, phase: InflightPhase): void {
    this.#journal.delete(id);
    this.#journal.set(id, phase);
    if (this.#journal.size <= JOURNAL_IDS) return;
    for (const [old, reached] of this.#journal) {
      if (reached === "received" || reached === "dispatching") continue;
      this.#journal.delete(old);
      return;
    }
  }

  journalEntries(): Array<[string, InflightPhase]> {
    return [...this.#journal];
  }

  /** How far each asked-about act got; `none` for one this browser never recorded. */
  inflightReport(ids?: readonly string[]): Array<{ id: string; phase: InflightPhase }> {
    if (!ids) {
      // No more than the server takes in one frame, acts still under way first.
      const all = [...this.#journal].map(([id, phase]) => ({ id, phase }));
      const underWay = all.filter((act) => act.phase === "received" || act.phase === "dispatching");
      return [...underWay, ...all.filter((act) => !underWay.includes(act))].slice(0, JOURNAL_IDS);
    }
    return ids.map((id) => ({ id, phase: this.#journal.get(id) ?? "none" }));
  }

  /** Whether the frame is this link's next one. A gap, a repeat or another link's number is refused. */
  acceptFrame(act: Pick<ActFrame, "linkId" | "seq">): boolean {
    if (act.linkId !== this.#linkId || act.seq !== this.#lastSeq + 1) return false;
    this.#lastSeq = act.seq;
    return true;
  }

  /** What can be said without looking at the page: whose grant, lease and turn this is, and whether it is still good.
   * Asked first, so an act for a grant that is gone is answered for what it is and the page is never probed for it. */
  precheck(act: ActFrame, now: number, started = false): ExtRefusal | null {
    const grant = this.#grants.get(act.grantId);
    if (!grant) {
      const ended = this.#ended.get(act.grantId);
      return ended === "stopped" ? "stopped" : ended === "detached" ? "detached" : "no_grant";
    }
    if (grant.botId !== act.botId) return "no_grant";
    // An act of an earlier link stops at its next check: the server no longer waits for it, and may ask anew.
    if (act.linkId !== this.#linkId) return "stale_lease";
    if (!grant.lease || grant.lease.leaseId !== act.leaseId || grant.lease.threadId !== act.turn.threadId || grant.lease.generation !== act.turn.generation) return "stale_lease";
    if (grant.expiresAt <= now) return "no_grant";
    if (grant.paused) return "paused";
    if (!started) {
      if (act.deadline <= now) return "deadline";
      if (grant.inflight !== null) return "busy";
    }
    return null;
  }

  /** Why this act may not run now, or null. Used before the first step and between the steps of a compound action;
   * `started` skips what only applies before the first step. */
  check(act: ActFrame, now: number, page: PageState, started = false): ExtRefusal | null {
    const early = this.precheck(act, now, started);
    if (early) return early;
    const grant = this.#grants.get(act.grantId)!;
    if (classifyUrl(page.url) !== "ok") return "restricted_url";
    if (!inScope(page.url, { origins: grant.scopeOrigins })) return "out_of_scope";
    if (REF_ACTIONS.has(act.action)) {
      const refusal = this.#refRefusal(grant, String((act.params as { ref?: unknown }).ref ?? ""), page);
      if (refusal) return refusal;
    }
    // Anything that changes the page happens only while the tab is the selected one of its window and can be seen. Its
    // window need not have the keyboard focus: the person may be typing elsewhere, and is never moved to this window.
    // Where Chrome cannot tell that a window is covered, a page under another window still says it is visible: there
    // the window must have the focus, as the only sign that nothing covers it.
    if (isWriteAction(act.action)) {
      if (!page.tabActive || !page.visible || page.windowMinimized) return "tab_not_visible";
      if (!page.coverIsSeen && !page.windowFocused) return "not_focused";
    }
    return null;
  }

  #refRefusal(grant: Grant, ref: string, page: PageState): ExtRefusal | null {
    const parsed = parseRef(ref);
    const record = grant.refs.get(ref);
    if (!parsed || !record || parsed.snapGen !== grant.snapGen || record.snapGen !== grant.snapGen || record.navGen !== grant.navGen) return "stale_ref";
    const frame = page.frames.get(record.frameId);
    if (!frame || frame.loaderId !== record.loaderId || frame.origin !== record.frameOrigin) return "stale_ref";
    return grant.scopeOrigins.includes(frame.origin) ? null : "stale_ref";
  }

  /** The element a ref names, once check() has passed. */
  ref(grantId: string, ref: string): RefRecord | undefined {
    return this.#grants.get(grantId)?.refs.get(ref);
  }

  /** An act with this id is running now. */
  running(id: string): boolean {
    return this.grants().some((grant) => grant.inflight === id);
  }

  begin(act: ActFrame): void {
    const grant = this.#grants.get(act.grantId);
    if (grant) grant.inflight = act.id;
    if (isWriteAction(act.action)) this.#writing.add(act.id); else this.#writing.delete(act.id);
  }

  /** `reached`: something the act sent reached the page. */
  finish(act: ActFrame, now = Date.now(), reached = false): void {
    const grant = this.#grants.get(act.grantId);
    if (grant?.inflight === act.id) { grant.inflight = null; if (reached && isWriteAction(act.action)) grant.lastActEnd = now; }
    this.#writing.delete(act.id);
  }

  /** A tab or window that the allowed tab opened, while an act ran there or within `afterMs` of the end of one that
   * reached the page, may be the bot's doing: the grant ends, and the new tab is left to the person. */
  onOpened(openerTabId: number, now: number, afterMs = 2_000): Effect[] {
    const grant = this.forTab(openerTabId);
    if (!grant) return [];
    const writing = grant.inflight !== null && this.#writing.has(grant.inflight);
    return writing || (grant.lastActEnd !== undefined && now - grant.lastActEnd <= afterMs) ? this.#end(grant.grantId, "opened_window") : [];
  }
}
