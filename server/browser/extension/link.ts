// The open links to paired browsers: what each has granted, and one act at a time over each grant.
//
// Security invariants:
// - A grant belongs to the device that advertised it. Everything here is keyed by device and grant together, so one paired
//   browser can never name, bind, end or receive acts for another's grant, whatever ids it sends.
// - An act is sent once. A reply that never comes makes the outcome unknown; it is never sent again.
// - After a write whose outcome is unknown or partial, no further write is sent for that bot over that browser until the
//   browser has said the act is over and a snapshot asked for after it said so has completed. This is enforced here,
//   not left to what a model is told. It is held for the browser and the bot, not for one grant id, so it outlives a
//   dropped link, the feature being turned off and on, and the tab being allowed anew under another id. The snapshot
//   that lifts it is one of whatever tab the bot is allowed then, and a hold older than a grant can last is dropped.
// - No write is sent on a grant before a snapshot of it has completed. A grant made after a hold was dropped for its age,
//   or after this server started again and lost its holds, is therefore looked at before anything changes its page.
// - A grant is only what the browser itself advertised on an authenticated link, for a bot its person may use. While it
//   lives, or is remembered across a dropped link, it does not change: not its bot, its site, or the conversation it
//   was first used in. A browser that ends a grant and advertises one again has made a new grant, by the person's own
//   click in the honest extension; the browser is trusted for that, as it is for what it reports of its own tabs.
import { randomBytes } from "node:crypto";

import {
  CLOSE_CODES, GRANT_MAX_MS, HEARTBEAT_SECONDS, OFFLINE_AFTER_MS, PROTOCOL_VERSION, UNKNOWN_GRACE_MS, isWriteAction, parseFrame,
  type ActFrame, type CloseCode, type ExtensionFrame, type InflightPhase, type ResultFrame, type ServerFrame,
} from "../../../shared/browser-device/protocol.ts";
import { classifyUrl } from "../../../shared/browser-device/scope.ts";
import type { BrowserDeviceRegistry, DeviceRecord } from "./registry.ts";

export interface LinkSocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message", listener: (data: unknown, binary: boolean) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type LiveGrant = {
  /** Names this grant on this server: the device and the grant id together. */
  key: string;
  grantId: string;
  deviceId: string;
  principal: string;
  enrolledSessionId: string;
  botId: string;
  origin: string;
  scopeOrigins: readonly string[];
  expiresAt: number;
  threadId: string | null;
  /** A write over this grant ended without a known outcome. `phase`: how far the browser says it got, once it has said. */
  uncertain: { actId: string; phase: InflightPhase | null } | null;
  lastSnapGen: number;
  navGen: number;
  paused: boolean;
};

export type ActRequest = Omit<ActFrame, "v" | "type" | "linkId" | "seq" | "grantId">;
export type NotSentReason = "cancelled" | "deadline" | "offline" | "disabled" | "busy" | "reconcile_required" | "look_first";
export type ActOutcome =
  | { source: "wire"; result: ResultFrame }
  | { source: "server"; outcome: "unknown" }
  | { source: "server"; outcome: "not_sent"; reason: NotSentReason };

const MAX_GRANTS_PER_LINK = 16;
const HEARTBEAT_CHECK_MS = 5_000;
const ACTIVE_POLL_MS = 1_000;
const RECONCILE_WAIT_MS = 2_000;
const EXPIRY_SKEW_MS = 60_000;
const MAX_SENT_IDS = 4_096;
/** The phases that say an act is over: nothing more of it will reach the page. */
const OVER: ReadonlySet<InflightPhase> = new Set<InflightPhase>(["dispatched", "refused", "none"]);

type Unversioned<F> = F extends unknown ? Omit<F, "v"> : never;
type Grant = Omit<LiveGrant, "uncertain"> & { /** When the newest completed snapshot was asked for. */ snapshotTick: number; /** When the browser first advertised it: a grant made anew under an old id is another grant. */ made: number };
type Uncertain = { actId: string; tick: number; phase: InflightPhase | null; at: number };
type Pending = { id: string; key: string; made: number; hold: string; action: ActFrame["action"]; write: boolean; tick: number; settle(outcome: ActOutcome): void };
type Link = {
  ws: LinkSocket; device: DeviceRecord; linkId: string; seq: number; heardAt: number; timer: NodeJS.Timeout;
  grants: Map<string, Grant>; pending: Map<string, Pending>; refusalLogged: boolean;
};

const textOf = (data: unknown) => (typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Array.isArray(data) ? Buffer.concat(data as Buffer[]).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8"));
const keyOf = (deviceId: string, grantId: string) => `${deviceId}\n${grantId}`;
const deviceOf = (key: string) => key.slice(0, key.indexOf("\n"));
const grantOf = (key: string) => key.slice(key.indexOf("\n") + 1);
/** What a hold is kept under: the browser and the bot. */
const holdOf = (grant: { deviceId: string; botId: string }) => keyOf(grant.deviceId, grant.botId);

export class DeviceLinkHub {
  readonly #links = new Map<string, Link>();
  /** By browser and bot. Kept while the link is down, while the feature is off, and across grants. */
  readonly #uncertain = new Map<string, Uncertain>();
  /** Grants whose link dropped without the browser ending them: the same browser may bring them back as they were. */
  readonly #remembered = new Map<string, Grant>();
  readonly #phaseWaiters = new Map<string, Set<() => void>>();
  readonly #sentIds = new Set<string>();
  readonly #grantEnded = new Set<(key: string) => void>();
  readonly #botsFor: (principal: string) => Array<{ id: string; name: string }>;
  readonly #enabled: () => boolean;
  readonly #sessionLabel: (sessionId: string) => string;
  readonly #registry: Pick<BrowserDeviceRegistry, "revoke" | "onRevoked">;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #unsubscribe: () => void;
  readonly #instance = `i_${randomBytes(9).toString("base64url")}`;
  #tick = 0;
  #stopped = false;

  constructor(deps: {
    registry: Pick<BrowserDeviceRegistry, "revoke" | "onRevoked">;
    botsFor: (principal: string) => Array<{ id: string; name: string }>;
    enabled: () => boolean;
    sessionLabel?: (sessionId: string) => string;
    now?: () => number;
    log?: (line: string) => void;
  }) {
    this.#registry = deps.registry;
    this.#botsFor = deps.botsFor;
    this.#enabled = deps.enabled;
    this.#sessionLabel = deps.sessionLabel ?? (() => "");
    this.#now = deps.now ?? Date.now;
    this.#log = deps.log ?? ((line) => console.log(line));
    this.#unsubscribe = deps.registry.onRevoked((deviceId) => this.#revoked(deviceId));
  }

  #send(link: Link, frame: Unversioned<ServerFrame>): void {
    if (link.ws.readyState === link.ws.OPEN) link.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...frame }));
  }

  #live(link: Link | undefined): link is Link {
    return link !== undefined && this.#links.get(link.device.id) === link;
  }

  /** An authenticated device's socket. A newer link for the same device replaces the one before. */
  attach(socket: LinkSocket, device: DeviceRecord, linkId: string): void {
    if (this.#stopped) { socket.terminate(); return; }
    this.close(device.id, CLOSE_CODES.replaced);
    const link: Link = {
      ws: socket, device, linkId, seq: 0, heardAt: this.#now(), grants: new Map(), pending: new Map(), refusalLogged: false,
      timer: setInterval(() => { if (this.#now() - link.heardAt > OFFLINE_AFTER_MS) this.#drop(link, CLOSE_CODES.timeout); }, HEARTBEAT_CHECK_MS),
    };
    link.timer.unref?.();
    this.#links.set(device.id, link);
    socket.on("message", (data, binary) => {
      if (!this.#live(link)) return;
      const parsed = binary ? null : parseFrame(textOf(data));
      if (!parsed?.ok) return this.#drop(link, CLOSE_CODES.protocol);
      link.heardAt = this.#now();
      this.#receive(link, parsed.frame);
    });
    socket.on("close", () => this.#drop(link, null));
    socket.on("error", () => this.#drop(link, null));
    this.#send(link, {
      type: "welcome", linkId, deviceId: device.id, heartbeat_s: HEARTBEAT_SECONDS, max_inflight: 1,
      bots: this.#botsFor(device.principal).slice(0, 1_000).map((bot) => ({ id: bot.id, name: bot.name.slice(0, 200) })),
      enrolledAs: this.#sessionLabel(device.enrolledSessionId).slice(0, 80),
      instance: this.#instance,
    });
  }

  #receive(link: Link, frame: ExtensionFrame): void {
    switch (frame.type) {
      case "heartbeat": return this.#send(link, { type: "heartbeat" });
      case "grant": return this.#granted(link, frame);
      case "grant_end":
        // Also one that is only remembered: the browser ended it before bringing it back.
        this.#remembered.delete(keyOf(link.device.id, frame.grantId));
        return this.#endGrant(link, frame.grantId, true);
      case "result": return this.#result(link, frame);
      case "event": {
        const grant = link.grants.get(frame.grantId);
        if (!grant) return;
        grant.navGen = Math.max(grant.navGen, frame.navGen);
        if (frame.kind === "paused") grant.paused = true;
        if (frame.kind === "resumed") grant.paused = false;
        return;
      }
      case "inflight": {
        // Only this device's own holds: what one browser says of an act is nothing to another's.
        for (const act of frame.acts) {
          for (const [hold, entry] of this.#uncertain) {
            if (deviceOf(hold) !== link.device.id || entry.actId !== act.id) continue;
            // Only a snapshot asked for after the browser said the act is over shows the page as the act left it.
            if (OVER.has(act.phase) && (entry.phase === null || !OVER.has(entry.phase))) entry.tick = ++this.#tick;
            entry.phase = act.phase;
            for (const wake of this.#phaseWaiters.get(hold) ?? []) wake();
          }
        }
        return;
      }
      case "unpair": {
        this.#registry.revoke(link.device.id, "unpair");
        return;
      }
      // Authentication frames belong before the link is open.
      case "auth": case "pair": return this.#drop(link, CLOSE_CODES.protocol);
    }
  }

  #granted(link: Link, frame: Extract<ExtensionFrame, { type: "grant" }>): void {
    const now = this.#now();
    const key = keyOf(link.device.id, frame.grantId);
    const known = link.grants.get(frame.grantId) ?? this.#remembered.get(key);
    const sameScope = (grant: Grant) => grant.scopeOrigins.length === frame.scopeOrigins.length && grant.scopeOrigins.every((origin, index) => origin === frame.scopeOrigins[index]);
    const allowed = this.#botsFor(link.device.principal).some((bot) => bot.id === frame.botId)
      && frame.scopeOrigins.includes(frame.origin)
      && frame.scopeOrigins.every((origin) => classifyUrl(`${origin}/`) === "ok")
      && frame.expiresAt > now && frame.expiresAt <= now + GRANT_MAX_MS + EXPIRY_SKEW_MS
      && (!known || (known.botId === frame.botId && known.origin === frame.origin && sameScope(known) && known.expiresAt > now));
    if (!allowed) {
      if (!link.refusalLogged) this.#log(`browser-device grant refused device=${link.device.id}`);
      link.refusalLogged = true;
      return;
    }
    for (const [grantId, grant] of link.grants) if (grant.botId === frame.botId && grantId !== frame.grantId) this.#endGrant(link, grantId, true);
    if (!link.grants.has(frame.grantId) && link.grants.size >= MAX_GRANTS_PER_LINK) return;
    this.#remembered.delete(key);
    // Coming back, a grant never lasts longer than it was first given.
    link.grants.set(frame.grantId, known ? { ...known, expiresAt: Math.min(known.expiresAt, frame.expiresAt), paused: false } : {
      key, grantId: frame.grantId, deviceId: link.device.id, principal: link.device.principal, enrolledSessionId: link.device.enrolledSessionId,
      botId: frame.botId, origin: frame.origin, scopeOrigins: [...frame.scopeOrigins], expiresAt: frame.expiresAt,
      threadId: null, lastSnapGen: 0, navGen: 0, paused: false, snapshotTick: 0, made: ++this.#tick,
    });
  }

  /** `forgotten`: the browser ended the grant itself. Otherwise its link dropped, and the same browser may bring it back
   * as it was. Either way a hold on the bot stays. */
  #endGrant(link: Link, grantId: string, forgotten: boolean): void {
    const grant = link.grants.get(grantId);
    if (!grant) return;
    link.grants.delete(grantId);
    if (!forgotten) {
      // One remembered grant for each bot of a device, so a browser that keeps reconnecting with new ids parks nothing more.
      for (const [key, other] of this.#remembered) if (other.deviceId === grant.deviceId && other.botId === grant.botId) this.#remembered.delete(key);
      this.#remembered.set(grant.key, grant);
    }
    for (const listener of this.#grantEnded) listener(grant.key);
  }

  #markUncertain(hold: string, actId: string): void {
    this.#uncertain.set(hold, { actId, tick: ++this.#tick, phase: null, at: this.#now() });
  }

  #result(link: Link, frame: ResultFrame): void {
    const pending = link.pending.get(frame.id);
    if (!pending) return;
    const grant = link.grants.get(grantOf(pending.key));
    // Not a grant the browser ended and made anew under the same id while the act was on its way.
    if (grant && grant.made === pending.made) {
      grant.navGen = Math.max(grant.navGen, frame.navGen);
      grant.lastSnapGen = Math.max(grant.lastSnapGen, frame.snapGen);
      // Only a snapshot that completed counts as one, and it counts from when it was asked for.
      if (pending.action === "snapshot" && frame.outcome === "done") grant.snapshotTick = Math.max(grant.snapshotTick, pending.tick);
    }
    // Also when the grant has ended meanwhile: the person may allow a tab for the bot again.
    if (pending.write && frame.outcome === "failed" && frame.partial) this.#markUncertain(pending.hold, frame.id);
    pending.settle({ source: "wire", result: frame });
  }

  /** `code` null: the socket is already gone, or is cut without a reason the browser would show the person. */
  #drop(link: Link, code: CloseCode | null): void {
    if (!this.#live(link)) return;
    this.#links.delete(link.device.id);
    clearInterval(link.timer);
    // Every act waiting here was handed to the socket: whether it reached the page is not known.
    for (const pending of link.pending.values()) {
      if (pending.write) this.#markUncertain(pending.hold, pending.id);
      pending.settle({ source: "server", outcome: "unknown" });
    }
    for (const grantId of link.grants.keys()) this.#endGrant(link, grantId, false);
    this.#log(`browser-device link closed device=${link.device.id} close=${code ?? "cut"}`);
    if (code !== null) link.ws.close(code);
    else link.ws.terminate();
  }

  /** A revoked device is gone for good: nothing of it is remembered. */
  #revoked(deviceId: string): void {
    this.close(deviceId, CLOSE_CODES.unauthorized);
    for (const key of this.#remembered.keys()) if (deviceOf(key) === deviceId) this.#remembered.delete(key);
    for (const hold of this.#uncertain.keys()) if (deviceOf(hold) === deviceId) this.#uncertain.delete(hold);
  }

  online(deviceId: string): boolean {
    return this.#links.has(deviceId);
  }

  onlineCount(): number {
    return this.#links.size;
  }

  #find(key: string): { link: Link; grant: Grant } | null {
    const link = this.#links.get(deviceOf(key));
    const grant = link?.grants.get(grantOf(key));
    if (!link || !grant) return null;
    if (grant.expiresAt <= this.#now()) { this.#endGrant(link, grant.grantId, true); return null; }
    return { link, grant };
  }

  #view(grant: Grant): LiveGrant {
    const entry = this.#uncertain.get(holdOf(grant));
    const { snapshotTick: _tick, made: _made, ...shown } = grant;
    return { ...shown, uncertain: entry ? { actId: entry.actId, phase: entry.phase } : null };
  }

  /** The live grants one paired browser holds for this bot. */
  grantsOf(deviceId: string, botId: string): LiveGrant[] {
    const link = this.#links.get(deviceId);
    if (!link) return [];
    const grants: LiveGrant[] = [];
    for (const grant of link.grants.values()) {
      if (grant.expiresAt <= this.#now()) { this.#endGrant(link, grant.grantId, true); continue; }
      if (grant.botId === botId) grants.push(this.#view(grant));
    }
    return grants;
  }

  grant(key: string): LiveGrant | null {
    const found = this.#find(key);
    return found ? this.#view(found.grant) : null;
  }

  onGrantEnded(listener: (key: string) => void): () => void {
    this.#grantEnded.add(listener);
    return () => { this.#grantEnded.delete(listener); };
  }

  /** Ties an unbound grant to the conversation that first uses it. False for a grant another conversation has. */
  bind(key: string, threadId: string, threadTitle: string): boolean {
    const found = this.#find(key);
    if (!found || (found.grant.threadId !== null && found.grant.threadId !== threadId)) return false;
    if (found.grant.threadId === null) {
      found.grant.threadId = threadId;
      this.#send(found.link, { type: "bound", grantId: found.grant.grantId, threadTitle: threadTitle.slice(0, 200) });
    }
    return true;
  }

  lease(key: string, leaseId: string, holder: { botId: string; threadId: string; generation: string }): void {
    const found = this.#find(key);
    if (found) this.#send(found.link, { type: "lease", leaseId, grantId: found.grant.grantId, botId: holder.botId, turn: { threadId: holder.threadId, generation: holder.generation } });
  }

  leaseEnded(key: string, leaseId: string): void {
    const found = this.#find(key);
    if (found) this.#send(found.link, { type: "lease_end", leaseId, grantId: found.grant.grantId });
  }

  /** An act is on its way over this grant and has not been answered. */
  inFlight(key: string): boolean {
    const link = this.#links.get(deviceOf(key));
    if (!link) return false;
    for (const pending of link.pending.values()) if (pending.key === key) return true;
    return false;
  }

  /** Writes are held for this grant's bot on its browser: a write for it ended without a known outcome. */
  uncertain(key: string): boolean {
    const grant = this.#links.get(deviceOf(key))?.grants.get(grantOf(key)) ?? this.#remembered.get(key);
    return grant !== undefined && this.#uncertain.has(holdOf(grant));
  }

  #settled(grant: Grant): boolean {
    const hold = holdOf(grant), entry = this.#uncertain.get(hold);
    if (!entry) return true;
    if (entry.phase === null || !OVER.has(entry.phase) || grant.snapshotTick <= entry.tick) return false;
    this.#uncertain.delete(hold);
    return true;
  }

  /** Sends one act and waits for its result. `stillActive` throws once the turn that asked is over. `deadline` is when
   * the browser must have started it; its answer is waited for a little longer. */
  request(key: string, act: ActRequest, options: { deadline: number; stillActive: () => void }): Promise<ActOutcome> {
    const notSent = (reason: NotSentReason): Promise<ActOutcome> => Promise.resolve({ source: "server", outcome: "not_sent", reason });
    if (this.#sentIds.has(act.id)) throw new Error("an act id is never sent twice");
    if (!this.#enabled()) return notSent("disabled");
    const found = this.#find(key);
    if (!found) return notSent("offline");
    const { link, grant } = found;
    // The act must be for the grant's own bot and the conversation it is tied to, whatever the caller checked.
    if (act.botId !== grant.botId || act.turn.threadId !== grant.threadId) return notSent("cancelled");
    const hold = holdOf(grant);
    const write = isWriteAction(act.action);
    if (write && !this.#settled(grant)) return notSent("reconcile_required");
    if (write && grant.snapshotTick === 0) return notSent("look_first");
    if (this.inFlight(key)) return notSent("busy");
    try { options.stillActive(); } catch { return notSent("cancelled"); }
    if (options.deadline <= this.#now()) return notSent("deadline");
    if (this.#sentIds.size >= MAX_SENT_IDS) this.#sentIds.delete(this.#sentIds.values().next().value!);
    this.#sentIds.add(act.id);

    return new Promise<ActOutcome>((resolve) => {
      let cancelled = false;
      const pending: Pending = {
        id: act.id, key, made: grant.made, hold, action: act.action, write, tick: ++this.#tick,
        settle: (outcome) => {
          if (!link.pending.delete(act.id)) return;
          clearTimeout(deadline);
          clearInterval(poll);
          resolve(outcome);
        },
      };
      link.pending.set(act.id, pending);
      const deadline = setTimeout(() => {
        if (write) this.#markUncertain(hold, act.id);
        pending.settle({ source: "server", outcome: "unknown" });
      }, Math.max(0, options.deadline - this.#now()) + UNKNOWN_GRACE_MS);
      const poll = setInterval(() => {
        if (cancelled) return;
        try { options.stillActive(); } catch {
          cancelled = true;
          this.#send(link, { type: "cancel", id: act.id });
        }
      }, ACTIVE_POLL_MS);
      this.#send(link, { type: "act", linkId: link.linkId, seq: ++link.seq, ...act, grantId: grant.grantId });
    });
  }

  /** Whether the grant may take writes again, and how far the browser says the uncertain act got. Asks the browser when
   * it has not said. */
  async reconcile(key: string): Promise<{ state: "cleared" | "pending"; phase: InflightPhase | null }> {
    const found = this.#find(key);
    if (!found) return { state: "pending", phase: null };
    const hold = holdOf(found.grant), entry = this.#uncertain.get(hold);
    if (!entry) return { state: "cleared", phase: null };
    if (entry.phase === null || !OVER.has(entry.phase)) {
      await new Promise<void>((resolve) => {
        const waiters = this.#phaseWaiters.get(hold) ?? new Set<() => void>();
        this.#phaseWaiters.set(hold, waiters);
        const done = () => { clearTimeout(timer); waiters.delete(done); if (!waiters.size) this.#phaseWaiters.delete(hold); resolve(); };
        const timer = setTimeout(done, RECONCILE_WAIT_MS);
        timer.unref?.();
        waiters.add(done);
        this.#send(found.link, { type: "inflight_query", ids: [entry.actId] });
      });
    }
    return { state: this.#settled(found.grant) ? "cleared" : "pending", phase: entry.phase };
  }

  /** The feature was turned off: every link closes, and nothing is sent again until it is on and they return. What was
   * bound and what was uncertain is kept for when they do. */
  disableAll(): void {
    for (const link of this.#links.values()) this.#drop(link, CLOSE_CODES.disabled);
  }

  /** The server is stopping: links are cut without a reason, so browsers simply reconnect to the next one. */
  shutdown(): void {
    this.#stopped = true;
    for (const link of this.#links.values()) this.#drop(link, null);
    for (const waiters of this.#phaseWaiters.values()) for (const wake of waiters) wake();
    this.#unsubscribe();
  }

  close(deviceId: string, code: CloseCode): void {
    const link = this.#links.get(deviceId);
    if (link) this.#drop(link, code);
  }

  /** Drops what is remembered about grants that have since expired, and holds too old to matter. */
  tidy(): void {
    const now = this.#now();
    for (const [key, grant] of this.#remembered) if (grant.expiresAt <= now) this.#remembered.delete(key);
    // A hold is dropped only once no grant that was live when it arose can still be.
    for (const [hold, entry] of this.#uncertain) if (entry.at + GRANT_MAX_MS + EXPIRY_SKEW_MS <= now) this.#uncertain.delete(hold);
  }
}
