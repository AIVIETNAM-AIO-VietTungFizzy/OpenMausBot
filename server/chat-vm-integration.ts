// Chat-to-VM runtime for Local VMs run by the host VM agent.
//
// Builds on the server's own Local VM primitives (server/local-vm-lease.ts,
// server/local-vm-seat-pool.ts, server/auto-vm-claims.ts) and follows the
// server's contracts in index.ts:
//
//   localVmTargetForThread  (including the pool extension)
//   releaseLocalVmThread
//   claimAutoLocalVm        (lease first, readiness walk, drop the lease on
//                            failure, re-validate after the walk)
//   attachLocalVm           (strict claims skip the seen gate)
//   attachmentVmForTurn     (thread entry OR generation-matched slot, then
//                            gate + ownership)
//   POST /api/internal/vm-exec
//
// One deliberate hardening over the server's own target selection: an
// explicitly private bot (computer === "vm") keeps its own digest seat in
// EVERY mode. Deriving targets from the mode alone would silently move a
// private bot onto the shared singleton in shared mode. Nothing else in the
// authorization model changes: no global selector, no auto-adopt, no
// read-path mutations.
//
// Readiness authority (one source per backend, no competing registries):
//   agent configured  -> resolveVmReadiness (agent /status, authoritative)
//   agent unset       -> injected cliStatus (the server passes
//                        containerComputerStatus; default here: fail-closed
//                        unconfigured)
// The CLI backend is kept through injection; nothing in the CLI path is
// edited or weakened.

import { LocalVmLeasePool } from "./local-vm-lease.ts";
import { LocalVmSeatPool } from "./local-vm-seat-pool.ts";
import { startAutoVmClaim, type AutoVmClaimTable } from "./auto-vm-claims.ts";
import {
  resolveVmReadiness,
  assessPersistence,
  type VmMount,
  type VmReadiness,
} from "./chat-vm-readiness.ts";
import {
  localVmTargetForThread as stage1Select,
  perBotTargetFor,
  SHARED_KEY,
  type LocalVmMode,
} from "./chat-vm-claim.ts";
import {
  NO_VM_409,
  IN_USE_409,
  OWNERSHIP_409,
  UNAVAILABLE_409,
  AGENT_DOWN_409,
} from "./chat-vm-exec.ts";
import {
  planReconciliation,
  applyReconciliation,
  type ReconBot,
  type ReconVm,
  type ReconConfig,
  type ReconReport,
  type ReconAction,
} from "./reconcile-vms.ts";
import type { VmAgentClient } from "./vm-agent-client.ts";

export const SHARED_CONTAINER = "openmausbot-computer";

/** The server's LocalVmTarget, minimal fields needed by the agent path. */
export interface IntegrationTarget {
  key: string;
  containerName: string;
  label: string;
}

export interface IntegrationBot {
  id: string;
  computer: string | null; // "vm" = explicitly private, else Auto
  threads?: string[]; // threads this bot owns (connectorThread equivalent)
}

interface Capability {
  botId: string;
  threadId: string;
  generation: string;
  active: boolean;
}

export interface AttachResult {
  ok: true;
  target: IntegrationTarget;
}

export interface AttachFailure {
  ok: false;
  code:
    | "not-seen"
    | "not-ready"
    | "lease-held"
    | "capacity-exhausted"
    | "ownership"
    | "mode-incompatible";
  key: string;
  message: string;
}

export interface ExecOk {
  ok: true;
  status: 200;
  targetKey: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecDenied {
  ok: false;
  status: number;
  message: string;
  targetKey?: string;
}

export interface ChatVmRuntimeDeps {
  mode: LocalVmMode;
  maxInstances: number;
  agentClient: VmAgentClient | null;
  /** CLI fallback status probe (the server passes containerComputerStatus). */
  cliStatus?: (target: IntegrationTarget) => Promise<{ ready: boolean; detail?: string } | null>;
  /** CLI fallback exec (the server passes containerExec via the runtime). */
  cliExec?: (
    target: IntegrationTarget,
    command: string,
    seconds: number,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
  /** CLI runtime presence (the server passes containerRuntimeStatus().runtime). */
  cliRuntime?: () => Promise<string | null>;
  now?: () => number;
  /** localVmOwnerBusy equivalent: true while the owner's bot is otherwise busy. */
  busy?: (botId: string) => boolean;
  leaseTtlMs?: number;
}

/** Failure type that carries the harness HTTP status, mirroring the server's
 *  `throw Object.assign(new Error(...), { status })` at the route. */
export class RouteError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const err = (status: number, message: string): RouteError => new RouteError(status, message);

export class ChatVmRuntime {
  private mode: LocalVmMode;
  private readonly maxInstances: number;
  private agentClient: VmAgentClient | null;
  private readonly cliStatus: ChatVmRuntimeDeps["cliStatus"];
  private readonly cliExec: ChatVmRuntimeDeps["cliExec"];
  private readonly cliRuntime: ChatVmRuntimeDeps["cliRuntime"];
  private readonly busy: (botId: string) => boolean;

  // === the server's stores (single registries, same semantics as index.ts) ===
  /** Mirrors localVmThreadTargets. */
  readonly threadTargets = new Map<string, IntegrationTarget>();
  /** The server's claim table + state machine. */
  readonly autoClaims: AutoVmClaimTable = new Map();
  /** Mirrors localVmSeen. */
  readonly seen = new Set<string>();
  /** The server's per-key exclusive leases. */
  readonly leases: LocalVmLeasePool;
  /** The server's pool seat affinities. */
  readonly seatPool: LocalVmSeatPool;
  /** Mirrors localVmActiveThreads (key -> threadId). */
  readonly activeThreads = new Map<string, string>();
  /** Turn capabilities (internalCapabilityIsActive equivalent). */
  private readonly capabilities = new Map<string, Capability>();
  /** Seats known to exist (seeded from inventory, grown on ready reads). */
  private readonly provisioned = new Set<string>();

  constructor(deps: ChatVmRuntimeDeps) {
    this.mode = deps.mode;
    this.maxInstances = deps.maxInstances;
    this.agentClient = deps.agentClient;
    this.cliStatus = deps.cliStatus;
    this.cliExec = deps.cliExec;
    this.cliRuntime = deps.cliRuntime;
    this.busy =
      deps.busy ??
      ((botId: string) => {
        // localVmOwnerBusy equivalent: a bot with a live turn keeps its
        // leases; an ended turn's leases expire (never stale).
        for (const cap of this.capabilities.values()) {
          if (cap.botId === botId && cap.active) return true;
        }
        return false;
      });
    this.leases = new LocalVmLeasePool(deps.leaseTtlMs ?? 10 * 60_000);
    this.seatPool = new LocalVmSeatPool(() => this.maxInstances);
  }

  // --- wiring -------------------------------------------------------------
  setAgentClient(client: VmAgentClient | null): void {
    this.agentClient = client; // models agent disconnect / reconnect
  }

  setMode(mode: LocalVmMode): { key: string; threadId: string }[] {
    this.mode = mode;
    return this.reconcileOnModeSwitch();
  }

  seedProvisioned(keys: string[]): void {
    for (const k of keys) this.provisioned.add(k);
  }

  /** Agent-backed availability probe for createLocalVmAvailability. */
  availabilityProbe = async (): Promise<{ available?: string[]; daemonUp?: boolean }> => {
    if (!this.agentClient) return { available: [], daemonUp: false };
    try {
      await this.agentClient.health(3000);
      return { available: ["vm-agent"], daemonUp: true };
    } catch {
      return { available: [], daemonUp: false };
    }
  };

  // --- turn lifecycle ------------------------------------------------------
  /** Turn start: registers the capability. A new generation on the same
   *  thread supersedes that thread's own entries only (restart/reconnect). */
  startTurn(botId: string, threadId: string, generation: string): void {
    const prev = this.capabilities.get(threadId);
    if (prev && (prev.botId !== botId || prev.generation === generation)) {
      // Foreign bot or same generation re-start: never touch live claims here.
    }
    if (prev && prev.botId === botId && prev.generation !== generation) {
      this.releaseThread(threadId); // own stale entries only
    }
    this.capabilities.set(threadId, { botId, threadId, generation, active: true });
  }

  /** Turn end: capability dies and the thread's claim is released. */
  endTurn(threadId: string): void {
    const cap = this.capabilities.get(threadId);
    if (cap) cap.active = false;
    this.releaseThread(threadId);
  }

  internalCapabilityIsActive(threadId: string, generation: string): boolean {
    const cap = this.capabilities.get(threadId);
    return !!cap && cap.active && cap.generation === generation;
  }

  /** The server's releaseLocalVmThread (index.ts), minus store/notify deps. */
  releaseThread(threadId: string): void {
    this.autoClaims.delete(threadId);
    const target = this.threadTargets.get(threadId);
    if (!target) return;
    if (this.mode === "pool") {
      const pooled = /^pool:(\d+)$/.exec(target.key);
      if (pooled) this.seatPool.renew(threadId, Number(pooled[1]));
      else this.seatPool.touch(threadId);
    }
    this.leases.forTarget(target.key).release(threadId);
    if (this.activeThreads.get(target.key) === threadId) this.activeThreads.delete(target.key);
    this.threadTargets.delete(threadId);
  }

  // --- target selection (the server's localVmTargetForThread + private rule) ---
  resolveTarget(bot: IntegrationBot, threadId: string): IntegrationTarget {
    if (this.mode === "pool") {
      const seat = this.seatPool.assign(threadId, (s) => {
        const cur = this.leases.forTarget(`pool:${s}`).current(this.busy);
        return cur ? { threadId: cur.threadId, expiresAt: cur.expiresAt } : null;
      });
      return { key: `pool:${seat}`, containerName: `${SHARED_CONTAINER}-p${seat}`, label: `pool-${seat}` };
    }
    const selected = stage1Select(this.mode, {
      id: bot.id,
      computer: bot.computer,
    });
    return {
      key: selected.key,
      containerName:
        selected.key === SHARED_KEY ? SHARED_CONTAINER : `${SHARED_CONTAINER}-${selected.key.slice(4, 20)}`,
      label: selected.key === SHARED_KEY ? SHARED_KEY : selected.key.slice(4),
    };
  }

  /** Status probe for pool mode that records no affinity (as in index.ts). */
  resolveTargetForStatus(bot: IntegrationBot, threadId?: string): IntegrationTarget {
    if (this.mode !== "pool") {
      const selected = stage1Select(this.mode, { id: bot.id, computer: bot.computer });
      return {
        key: selected.key,
        containerName: selected.key === SHARED_KEY ? SHARED_CONTAINER : `${SHARED_CONTAINER}-${selected.key.slice(4, 20)}`,
        label: selected.key === SHARED_KEY ? SHARED_KEY : selected.key.slice(4),
      };
    }
    const active = threadId ? this.threadTargets.get(threadId) : undefined;
    if (active) return active;
    const seat = (threadId ? this.seatPool.affinitySeat(threadId) : null) ?? 0;
    return { key: `pool:${seat}`, containerName: `${SHARED_CONTAINER}-p${seat}`, label: `pool-${seat}` };
  }

  // --- readiness (agent-authoritative, CLI fallback) ------------------------
  private async readinessFor(target: IntegrationTarget): Promise<VmReadiness> {
    if (this.agentClient) return resolveVmReadiness(this.agentClient, target.key);
    if (this.cliStatus) {
      const s = await this.cliStatus(target).catch(() => null);
      if (s?.ready) {
        return { ready: true, reason: "ready", targetKey: target.key };
      }
      return { ready: false, reason: "agent-unconfigured", targetKey: target.key, detail: s?.detail };
    }
    return { ready: false, reason: "agent-unconfigured", targetKey: target.key };
  }

  // --- attach (the server's attachLocalVm + claimAutoLocalVm, agent-aware) -----
  async attachForTurn(
    bot: IntegrationBot,
    threadId: string,
    strict: boolean,
    automationSource = false,
  ): Promise<AttachResult | AttachFailure> {
    const cap = this.capabilities.get(threadId);
    if (!cap || !cap.active || cap.botId !== bot.id) {
      return { ok: false, code: "ownership", key: "", message: OWNERSHIP_409 };
    }
    const generation = cap.generation;
    const target = this.resolveTarget(bot, threadId);

    if (!strict && this.mode === "pool") {
      const candidate = { key: `pool:${this.seatPool.candidate(threadId, () => null)}`, containerName: "", label: "" };
      if (!this.seen.has(candidate.key) && !automationSource) {
        return { ok: false, code: "not-seen", key: target.key, message: "This conversation's Local VM seat has not been seen yet." };
      }
    }
    if (!strict && !this.seen.has(target.key) && !automationSource) {
      // Agent-aware first contact: an agent-verified managed + running +
      // healthy target establishes first contact (the agent's equivalent of
      // noteLocalVmSeen). Anything else fails closed exactly as before.
      const firstSeen = await this.readinessFor(target);
      if (!firstSeen.ready) {
        return { ok: false, code: "not-seen", key: target.key, message: "This bot has no Local VM desktop in this turn yet; open its Local VM once, then retry." };
      }
      this.seen.add(target.key);
    }

    const ready = await this.readinessFor(target);
    if (!ready.ready) {
      if (ready.reason === "unassigned") {
        // Provision fence (the server's `run` fence in index.ts): a missing
        // seat past maxInstances is a capacity refusal; otherwise the seat
        // needs approval-gated creation — never silent auto-provisioning.
        if (!this.provisioned.has(target.key) && this.provisionedCount() >= this.maxInstances && target.key.startsWith("bot:")) {
          return {
            ok: false,
            code: "capacity-exhausted",
            key: target.key,
            message: `All ${this.maxInstances} Local VM seats are in use; wait for a turn to finish and try again.`,
          };
        }
        return {
          ok: false,
          code: "not-ready",
          key: target.key,
          message: `Local VM desktop is not assigned in this turn; ask an operator to reconcile VM inventory.`,
        };
      }
      if (ready.reason === "agent-unreachable") {
        return { ok: false, code: "not-ready", key: target.key, message: "The Local VM agent is temporarily unavailable; try again shortly." };
      }
      if (ready.reason === "agent-auth") {
        return { ok: false, code: "not-ready", key: target.key, message: `Local VM authorization failed${ready.detail ? ` (${ready.detail})` : ""}; ask an operator to check the agent wiring.` };
      }
      if (ready.reason === "stopped") {
        return { ok: false, code: "not-ready", key: target.key, message: `Local VM desktop is stopped (${ready.detail ?? "not running"}); start it and try again.` };
      }
      return { ok: false, code: "not-ready", key: target.key, message: `Local VM desktop is not ready${ready.detail ? ` (${ready.detail})` : ""}.` };
    }
    this.provisioned.add(target.key);
    this.seen.add(target.key);

    // Claim before any further await (as in index.ts): synchronous race fence.
    if (!this.leases.forTarget(target.key).claim(threadId, bot.id, this.busy)) {
      return { ok: false, code: "lease-held", key: target.key, message: "This Local VM is already being used by another turn; wait for that turn to finish and try again." };
    }
    const dropLease = (): void => {
      if (this.threadTargets.get(threadId) !== target) {
        this.leases.forTarget(target.key).release(threadId);
        return;
      }
      this.leases.forTarget(target.key).release(threadId);
      if (this.activeThreads.get(target.key) === threadId) this.activeThreads.delete(target.key);
      this.threadTargets.delete(threadId);
    };

    // Re-validate after the readiness walk (as in index.ts): the lease may
    // have expired or moved while awaiting the agent.
    const owner = this.leases.forTarget(target.key).current(this.busy);
    if (owner?.threadId !== threadId || owner.botId !== bot.id) {
      dropLease();
      return { ok: false, code: "lease-held", key: target.key, message: "The Local VM lease expired while preparing the turn." };
    }

    this.threadTargets.set(threadId, target);
    this.activeThreads.set(target.key, threadId);
    // The server's own claim table + state machine: the slot fires its
    // (already satisfied) claim through startAutoVmClaim, so claimed/failed/
    // retry semantics are the server's.
    this.autoClaims.set(threadId, {
      owner: { threadId, generation },
      lazy: true,
      label: "the Local VM",
      localVm: true,
      claim: async () => {},
    });
    startAutoVmClaim(this.autoClaims, threadId, generation);
    return { ok: true, target };
  }

  /** Explicit wake/start (never from the read path): capability- and
   *  lease-gated agent lifecycle start. */
  async startVm(bot: IntegrationBot, threadId: string): Promise<{ ok: true; key: string } | AttachFailure> {
    const cap = this.capabilities.get(threadId);
    if (!cap || !cap.active || cap.botId !== bot.id) {
      return { ok: false, code: "ownership", key: "", message: OWNERSHIP_409 };
    }
    const target = this.resolveTarget(bot, threadId);
    if (!this.agentClient) {
      return { ok: false, code: "not-ready", key: target.key, message: "No VM agent is configured; start the desktop from Settings." };
    }
    if (!this.leases.forTarget(target.key).claim(threadId, bot.id, this.busy)) {
      const holder = this.leases.forTarget(target.key).current(this.busy);
      if (holder && holder.threadId !== threadId) {
        return { ok: false, code: "lease-held", key: target.key, message: "This Local VM is already being used by another turn; wait for that turn to finish and try again." };
      }
    }
    try {
      await this.agentClient.lifecycle(target.key, "start", true);
    } catch (e) {
      return { ok: false, code: "not-ready", key: target.key, message: e instanceof Error ? e.message : "could not start the Local VM" };
    } finally {
      // Starting is not assignment: release the lifecycle hold so the turn's
      // later attach performs the real claim.
      const holder = this.leases.forTarget(target.key).current(this.busy);
      if (holder?.threadId === threadId && !this.threadTargets.has(threadId)) {
        this.leases.forTarget(target.key).release(threadId);
      }
    }
    return { ok: true, key: target.key };
  }

  // --- assignment gate (attachmentVmForTurn in index.ts) ---------------------
  attachmentForTurn(threadId: string, generation: string): IntegrationTarget {
    const slot = this.autoClaims.get(threadId);
    if (
      !this.threadTargets.has(threadId) &&
      !(slot?.localVm && slot.owner.generation === generation)
    ) {
      throw err(409, NO_VM_409);
    }
    // Held-gate (computerCallGate equivalent): another turn owning the key
    // blocks dispatch instead of leaking its desktop.
    const resolved = this.threadTargets.get(threadId);
    if (!resolved) throw err(409, NO_VM_409);
    const active = this.activeThreads.get(resolved.key);
    if (active !== undefined && active !== threadId) throw err(409, IN_USE_409);
    if (!this.internalCapabilityIsActive(threadId, generation)) {
      throw err(409, OWNERSHIP_409);
    }
    const lease = this.leases.forTarget(resolved.key).current(this.busy);
    if (!lease || lease.threadId !== threadId) throw err(409, UNAVAILABLE_409);
    return resolved;
  }

  // --- execution (POST /api/internal/vm-exec in index.ts) --------------------
  async handleVmExec(
    senderId: string,
    threadId: string,
    generation: string,
    body: { command?: unknown; timeout_seconds?: unknown },
    ownsThread: (botId: string, threadId: string) => boolean,
  ): Promise<ExecOk | ExecDenied> {
    if (!ownsThread(senderId, threadId)) {
      return { ok: false, status: 403, message: "source conversation does not belong to sender" };
    }
    let vm: IntegrationTarget;
    try {
      vm = this.attachmentForTurn(threadId, generation);
    } catch (e) {
      if (e instanceof RouteError) return { ok: false, status: e.status, message: e.message };
      throw e;
    }
    // The server reads containerRuntimeStatus().runtime here; with the agent
    // configured the agent IS the runtime. CLI fallback preserved.
    const runtime = this.agentClient ? "vm-agent" : await this.cliRuntime?.().catch(() => null) ?? null;
    if (!runtime || !this.internalCapabilityIsActive(threadId, generation) || this.activeThreads.get(vm.key) !== threadId) {
      return { ok: false, status: 409, message: UNAVAILABLE_409, targetKey: vm.key };
    }
    const command = typeof body.command === "string" ? body.command : "";
    const timeoutSeconds = typeof body.timeout_seconds === "number" ? body.timeout_seconds : undefined;
    if (!command.trim()) return { ok: false, status: 400, message: "command is required", targetKey: vm.key };
    if (command.length > 20_000) return { ok: false, status: 400, message: "command is too long", targetKey: vm.key };
    const secs = Math.min(Math.max(Math.floor(timeoutSeconds ?? 30), 1), 300);
    try {
      const result = this.agentClient
        ? await this.agentClient.exec(vm.key, command, secs)
        : await this.cliExecOrThrow(vm, command, secs);
      this.leases.forTarget(vm.key).touch(threadId);
      return { ok: true, status: 200, targetKey: vm.key, ...result };
    } catch (e) {
      const status = (e as { status?: unknown }).status;
      if (status === 404) return { ok: false, status: 409, message: UNAVAILABLE_409, targetKey: vm.key };
      if (status === 400 || status === 413 || status === 415) {
        return { ok: false, status: status as number, message: e instanceof Error ? e.message : "invalid exec request", targetKey: vm.key };
      }
      if (!this.agentClient) {
        return { ok: false, status: typeof status === "number" ? status : 409, message: e instanceof Error ? e.message : "could not run the command", targetKey: vm.key };
      }
      return { ok: false, status: 409, message: AGENT_DOWN_409, targetKey: vm.key };
    }
  }

  private async cliExecOrThrow(
    target: IntegrationTarget,
    command: string,
    seconds: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
    if (!this.cliExec) throw err(409, "No container runtime is available for the Local VM");
    return this.cliExec(target, command, seconds);
  }

  // --- mode switch -----------------------------------------------------------
  private reconcileOnModeSwitch(): { key: string; threadId: string }[] {
    const dropped: { key: string; threadId: string }[] = [];
    const compatible = (key: string): boolean =>
      this.mode === "shared"
        ? key === SHARED_KEY || key.startsWith("pool:")
        : key.startsWith("bot:") || key.startsWith("pool:");
    for (const [threadId, target] of Array.from(this.threadTargets)) {
      if (!compatible(target.key)) {
        this.releaseThread(threadId); // drops slot + lease + active entry
        dropped.push({ key: target.key, threadId });
      }
    }
    // Note: autoClaims slots never outlive their thread entry in this
    // runtime (releaseThread drops both together), so no orphan sweep here:
    // a sweep keyed without the slot's target could destroy valid state.
    dropped.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return dropped;
  }

  // --- reconciliation + persistence ------------------------------------------
  reconcilePlan(config: ReconConfig, bots: ReconBot[], actual: ReconVm[]): ReconReport {
    return planReconciliation(config, bots, actual);
  }

  reconcileApply(actions: ReconAction[]) {
    return applyReconciliation(actions);
  }

  persistenceDiagnostics(mounts: VmMount[], expected?: string[]) {
    return assessPersistence(mounts, expected);
  }

  provisionedCount(): number {
    return this.provisioned.size;
  }

  perBotTarget(botId: string): IntegrationTarget {
    const t = perBotTargetFor(botId);
    return { key: t.key, containerName: t.container, label: t.key.slice(4) };
  }
}

// --- route handlers (how the server wires these) -----------------------------
//
// handleVmExecRequest mirrors the index.ts route body: auth + ownership are
// enforced before the runtime is consulted, and the agent is never called
// for unauthorized turns. Mount behind the existing internal-route auth
// (internalCapability/internalSender); do NOT expose publicly.
export interface InternalExecRequest {
  /** Result of the existing internal auth (capability + sender). */
  authed: boolean;
  senderId: string;
  threadId: string;
  generation: string;
  body: { command?: unknown; timeout_seconds?: unknown };
}

export async function handleVmExecRequest(
  runtime: ChatVmRuntime,
  req: InternalExecRequest,
  ownsThread: (botId: string, threadId: string) => boolean,
): Promise<{ status: number; json: unknown }> {
  if (!req.authed) return { status: 401, json: { error: "unauthorized" } };
  const out = await runtime.handleVmExec(req.senderId, req.threadId, req.generation, req.body, ownsThread);
  if (!out.ok) return { status: out.status, json: { error: out.message } };
  const { ok: _dropped, status: _s, ...result } = out;
  return { status: 200, json: result };
}

// Read-only reconciliation diagnostic. GET only; any mutation-shaped input
// is refused. Mount ONLY behind internal auth; never a public endpoint.
export function handleReconcileRequest(
  runtime: ChatVmRuntime,
  req: { authed: boolean; method: string; config: ReconConfig; bots: ReconBot[]; actual: ReconVm[] },
): { status: number; json: unknown } {
  if (!req.authed) return { status: 401, json: { error: "unauthorized" } };
  if (req.method !== "GET") {
    return { status: 405, json: { error: "reconciliation planning is read-only; repair actions require a separate approved step and are never triggered by reads" } };
  }
  const report = runtime.reconcilePlan(req.config, req.bots, req.actual);
  return { status: 200, json: report };
}
