// Authorized chat-to-VM assignment for Local VMs run by the host VM agent.
//
// Follows the server's chat-turn claim lifecycle with the same store names
// (`localVmThreadTargets`, `autoVmClaims`, `localVmSeen`, per-key exclusive
// lease), so tests can assert the real contracts:
//
//   attachmentVmForTurn(threadId, generation) -> key | undefined
//   POST /api/internal/vm-exec -> 409 unless a valid assignment exists
//
// Rules (the same as the server's own Local VM assignment):
// - Target selection is server-derived only. In `per-bot` mode the shared VM
//   is NEVER selected; an explicitly private bot NEVER falls back to shared.
// - Auto (unseen) turns never silently grab a VM: the `localVmSeen` gate is
//   enforced for auto claims; strict (private/explicit) claims skip it.
// - Claims bind (threadId, generation, botId, targetKey). A stale generation
//   never resolves, never executes, and never revokes a newer claim.
// - Leases are exclusive per target key. Release requires the exact holder
//   (threadId + generation); releasing one turn never revokes another's.
// - Capacity (`maxInstances`) bounds distinct per-bot seats; the shared
//   singleton stays exclusive under concurrency.
// - Mode switches invalidate only the claims incompatible with the new mode.
// - Restart/reconnect: claiming a thread under a new generation supersedes
//   that thread's older entries only — never another thread's claim.
//
// This module performs no I/O itself: readiness and execution are injected
// (`VmReadinessFn`, `VmAgentClient`), so every rule above is unit-testable
// with fake infrastructure and the live agent.

import { createHash } from "node:crypto";
import type { VmReadiness } from "./chat-vm-readiness.ts";

export type LocalVmMode = "shared" | "per-bot" | "pool";

/** Minimal bot view needed for assignment. `computer: "vm"` marks an
 *  explicitly private bot; `null`/anything else is an Auto bot. */
export interface ClaimBot {
  id: string;
  computer: string | null;
  /** Explicit private target override (validated, never caller-controlled
   *  beyond the bot's own record). Must be bot:<digest> or pool:<seat>. */
  explicitTargetKey?: string;
}

export interface LocalVmTarget {
  key: string;
  container: string;
}

const TARGET_RE = /^(shared|bot:[0-9a-f]{64}|pool:\d+)$/;
const EXPLICIT_RE = /^(bot:[0-9a-f]{64}|pool:\d+)$/;
export const SHARED_KEY = "shared";
export const SHARED_CONTAINER = "openmausbot-computer";

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function perBotTargetFor(botId: string): LocalVmTarget {
  const digest = sha256Hex(botId);
  return { key: `bot:${digest}`, container: `${SHARED_CONTAINER}-${digest.slice(0, 16)}` };
}

/** Server-side target selection (mirrors `localVmTargetForThread`).
 *  Throws fail-closed on malformed explicit overrides. */
export function localVmTargetForThread(mode: LocalVmMode, bot: ClaimBot): LocalVmTarget {
  if (bot.explicitTargetKey !== undefined) {
    if (!EXPLICIT_RE.test(bot.explicitTargetKey)) throw new Error("refusing malformed explicit VM target (fail-closed)");
    const key = bot.explicitTargetKey;
    if (key === SHARED_KEY) throw new Error("refusing explicit shared target (fail-closed)");
    if (key.startsWith("pool:")) return { key, container: `${SHARED_CONTAINER}-p${key.slice(5)}` };
    return { key, container: `${SHARED_CONTAINER}-${key.slice(4, 20)}` };
  }
  // Explicitly private bots keep their own seat in EVERY mode: no silent
  // fallback to the shared singleton, even when mode is "shared".
  if (bot.computer === "vm") return perBotTargetFor(bot.id);
  if (mode === "shared") return { key: SHARED_KEY, container: SHARED_CONTAINER };
  return perBotTargetFor(bot.id);
}

// --- exclusive per-key lease (mirrors server/local-vm-lease.ts) ----------

export interface LeaseHolder {
  threadId: string;
  generation: number;
  botId: string;
}

interface LeaseEntry extends LeaseHolder {
  acquiredAt: number;
  ttlMs: number;
}

export const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;

export class LocalVmLeaseStore {
  private leases = new Map<string, LeaseEntry>();
  private now: () => number;
  private ttlMs: number;
  constructor(now: () => number = Date.now, ttlMs: number = DEFAULT_LEASE_TTL_MS) {
    this.now = now;
    this.ttlMs = ttlMs;
  }

  private live(key: string): LeaseEntry | undefined {
    const e = this.leases.get(key);
    if (!e) return undefined;
    if (this.now() - e.acquiredAt >= e.ttlMs) {
      this.leases.delete(key); // stale leases expire; no manual clear needed
      return undefined;
    }
    return e;
  }

  holder(key: string): LeaseHolder | undefined {
    const e = this.live(key);
    return e ? { threadId: e.threadId, generation: e.generation, botId: e.botId } : undefined;
  }

  heldKeys(): string[] {
    const out: string[] = [];
    for (const k of Array.from(this.leases.keys())) if (this.live(k)) out.push(k);
    return out.sort();
  }

  /** Claim the exclusive lease. Returns ok, or heldBy when another live
   *  turn owns the key. Re-claiming by the identical holder refreshes. */
  claim(key: string, holder: LeaseHolder): { ok: true } | { ok: false; heldBy: LeaseHolder } {
    const cur = this.live(key);
    if (cur && (cur.threadId !== holder.threadId || cur.generation !== holder.generation)) {
      return { ok: false, heldBy: { threadId: cur.threadId, generation: cur.generation, botId: cur.botId } };
    }
    this.leases.set(key, { ...holder, acquiredAt: this.now(), ttlMs: this.ttlMs });
    return { ok: true };
  }

  /** Release only when the caller IS the live holder. Never revokes
   *  another turn's valid claim; stale generations are no-ops. */
  release(key: string, threadId: string, generation: number): boolean {
    const cur = this.live(key);
    if (!cur) {
      this.leases.delete(key);
      return false;
    }
    if (cur.threadId !== threadId || cur.generation !== generation) return false;
    this.leases.delete(key);
    return true;
  }

  /** Number of distinct per-bot seats currently leased (for maxInstances). */
  perBotSeatsHeld(): number {
    return this.heldKeys().filter((k) => k.startsWith("bot:")).length;
  }
}

// --- turn assignment (mirrors localVmThreadTargets / autoVmClaims) --------

export interface TurnRef {
  threadId: string;
  generation: number;
}

interface ThreadTarget extends TurnRef {
  key: string;
  botId: string;
}

interface AutoSlot extends TurnRef {
  key: string;
  botId: string;
}

export type ClaimCode =
  | "not-seen"
  | "not-ready"
  | "lease-held"
  | "capacity-exhausted"
  | "invalid-target"
  | "mode-incompatible";

export interface ClaimFailure {
  ok: false;
  code: ClaimCode;
  key: string;
  message: string;
}

export type VmReadinessFn = (targetKey: string) => Promise<VmReadiness>;

export class ChatVmAssignment {
  /** Mirrors `localVmThreadTargets`: thread -> bound target. */
  readonly localVmThreadTargets = new Map<string, ThreadTarget>();
  /** Mirrors `autoVmClaims[localVm]` slots: target key -> owning turn. */
  readonly autoVmClaims = new Map<string, AutoSlot>();
  /** Mirrors `localVmSeen`: bots whose VM was explicitly seen/ready. */
  readonly localVmSeen = new Set<string>();
  private leases: LocalVmLeaseStore;
  private maxInstances: number;

  constructor(leases?: LocalVmLeaseStore, maxInstances?: number) {
    this.leases = leases ?? new LocalVmLeaseStore();
    this.maxInstances = maxInstances ?? 2;
  }

  markSeen(botId: string): void {
    this.localVmSeen.add(botId);
  }

  /** The server's assignment gate (attachmentVmForTurn): a turn resolves to a
   *  VM only via its own thread entry OR a generation-matched auto slot.
   *  When both exist they must agree, else fail closed. */
  attachmentVmForTurn(threadId: string, generation: number): string | undefined {
    const t = this.localVmThreadTargets.get(threadId);
    let slotKey: string | undefined;
    for (const [key, slot] of this.autoVmClaims) {
      if (slot.threadId === threadId && slot.generation === generation) {
        slotKey = key;
        break;
      }
    }
    if (!t && !slotKey) return undefined;
    if (t && t.generation !== generation) return undefined; // stale generation
    if (t && slotKey && t.key !== slotKey) return undefined; // disagree: fail closed
    return t ? t.key : slotKey;
  }

  /** Full authorized claim lifecycle for one chat turn.
   *  `strict` = private/explicit path (skips the seen gate); auto path
   *  requires the bot to have seen its VM first. */
  async claimForTurn(opts: {
    mode: LocalVmMode;
    bot: ClaimBot;
    threadId: string;
    generation: number;
    strict: boolean;
    readiness: VmReadinessFn;
  }): Promise<{ ok: true; key: string } | ClaimFailure> {
    const { mode, bot, threadId, generation, strict, readiness } = opts;
    let target: LocalVmTarget;
    try {
      target = localVmTargetForThread(mode, bot);
    } catch (e) {
      return {
        ok: false,
        code: "invalid-target",
        key: "",
        message: e instanceof Error ? e.message : "invalid VM target",
      };
    }

    if (!strict && !this.localVmSeen.has(bot.id)) {
      return {
        ok: false,
        code: "not-seen",
        key: target.key,
        message: "This bot has no Local VM desktop in this turn yet; open its Local VM once, then retry.",
      };
    }

    if (!TARGET_RE.test(target.key)) {
      return { ok: false, code: "invalid-target", key: target.key, message: "refusing malformed VM target (fail-closed)" };
    }

    const ready = await readiness(target.key);
    if (!ready.ready) {
      return {
        ok: false,
        code: "not-ready",
        key: target.key,
        message: ChatVmAssignment.notReadyMessage(target.key, ready.reason, ready.detail),
      };
    }

    // Reconnect/restart: a new generation supersedes THIS thread's older
    // entries (and its own old lease) BEFORE the capacity/lease checks, so a
    // reconnecting turn is not blocked by itself — and never by, or at the
    // expense of, another thread's claim.
    this.supersedeThread(threadId, generation);

    // Capacity: distinct per-bot seats are bounded by maxInstances. The
    // shared singleton is one seat and stays exclusive via the lease.
    if (target.key.startsWith("bot:") && !this.ownsSeat(target.key, threadId, generation)) {
      if (this.leases.perBotSeatsHeld() >= this.maxInstances) {
        return {
          ok: false,
          code: "capacity-exhausted",
          key: target.key,
          message: `All ${this.maxInstances} Local VM seats are in use; wait for a turn to finish and try again.`,
        };
      }
    }

    const holder: LeaseHolder = { threadId, generation, botId: bot.id };
    const claimed = this.leases.claim(target.key, holder);
    if (!claimed.ok) {
      return {
        ok: false,
        code: "lease-held",
        key: target.key,
        message: "This Local VM desktop is already being used by another turn; wait for it to finish and try again.",
      };
    }

    this.localVmThreadTargets.set(threadId, { threadId, generation, key: target.key, botId: bot.id });
    this.autoVmClaims.set(target.key, { threadId, generation, key: target.key, botId: bot.id });
    return { ok: true, key: target.key };
  }

  /** End-of-turn release. Only revokes entries owned by (threadId,
   *  generation); releasing a stale generation never touches the live claim. */
  releaseTurn(threadId: string, generation: number): boolean {
    let released = false;
    const t = this.localVmThreadTargets.get(threadId);
    if (t && t.generation === generation) {
      this.localVmThreadTargets.delete(threadId);
      released = true;
      const slot = this.autoVmClaims.get(t.key);
      if (slot && slot.threadId === threadId && slot.generation === generation) {
        this.autoVmClaims.delete(t.key);
      }
      if (this.leases.release(t.key, threadId, generation)) released = true;
    }
    return released;
  }

  /** Mode switch: invalidate exactly the claims incompatible with the new
   *  mode (shared keys under per-bot; bot: keys under shared). Returns the
   *  invalidated targets for the audit log. */
  reconcileOnModeSwitch(newMode: LocalVmMode): { key: string; threadId: string }[] {
    const dropped: { key: string; threadId: string }[] = [];
    const compatible = (key: string): boolean =>
      newMode === "shared" ? key === SHARED_KEY || key.startsWith("pool:") : key.startsWith("bot:") || key.startsWith("pool:");
    for (const [threadId, t] of Array.from(this.localVmThreadTargets)) {
      if (!compatible(t.key)) {
        this.localVmThreadTargets.delete(threadId);
        const slot = this.autoVmClaims.get(t.key);
        if (slot && slot.threadId === threadId) this.autoVmClaims.delete(t.key);
        this.leases.release(t.key, t.threadId, t.generation);
        dropped.push({ key: t.key, threadId });
      }
    }
    // Belt-and-braces: drop orphaned slots whose thread entry is gone.
    for (const [key, slot] of Array.from(this.autoVmClaims)) {
      if (!compatible(key) && !this.localVmThreadTargets.has(slot.threadId)) {
        this.autoVmClaims.delete(key);
      }
    }
    dropped.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return dropped;
  }

  leaseHolder(key: string): LeaseHolder | undefined {
    return this.leases.holder(key);
  }

  static notReadyMessage(key: string, reason: string, detail?: string): string {
    switch (reason) {
      case "unassigned":
        return `Local VM ${key === SHARED_KEY ? "shared desktop" : "desktop"} is not assigned in this turn; ask an operator to reconcile VM inventory.`;
      case "stopped":
        return `Local VM desktop is not running${detail ? ` (${detail})` : ""}; start it and try again.`;
      case "unhealthy":
        return `Local VM desktop is not healthy yet${detail ? ` (${detail})` : ""}; wait and try again.`;
      case "agent-unreachable":
        return "The Local VM agent is temporarily unavailable; try again shortly.";
      case "agent-auth":
        return `Local VM authorization failed${detail ? ` (${detail})` : ""}; ask an operator to check the agent wiring.`;
      default:
        return `Local VM desktop is not ready${detail ? ` (${detail})` : ""}.`;
    }
  }

  private ownsSeat(key: string, threadId: string, generation: number): boolean {
    const h = this.leases.holder(key);
    return !!h && h.threadId === threadId && h.generation === generation;
  }

  private supersedeThread(threadId: string, generation: number): void {
    const t = this.localVmThreadTargets.get(threadId);
    if (t && t.generation !== generation) {
      this.localVmThreadTargets.delete(threadId);
      const slot = this.autoVmClaims.get(t.key);
      if (slot && slot.threadId === threadId && slot.generation !== generation) {
        this.autoVmClaims.delete(t.key);
      }
      this.leases.release(t.key, t.threadId, t.generation);
    }
  }
}
