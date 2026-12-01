// Agent-backed readiness for Local VMs run by the host VM agent.
//
// Why: the chat-turn assignment path consumes CLI-based `containerComputerStatus`, which cannot inspect
// agent-managed VMs from inside `omb` (no docker/podman CLI, no socket).
// A healthy VM is therefore invisible to the chat runtime even though the
// host agent reports it running/healthy and direct agent exec succeeds.
//
// So: when the VM agent is configured, readiness-for-assignment is decided
// from the agent's authoritative, authenticated inventory/status interface
// (`VmAgentClient.status(target.key)`) for the exact server-derived target
// key. The CLI path is kept untouched as the fallback when no agent client
// is configured.
//
// Security boundaries preserved:
// - Keys are server-derived and shape-validated (TARGET_RE); anything else is
//   refused fail-closed before any network call.
// - Manageability (local-vm=1, workspace=1, target-label binding) is enforced
//   agent-side: an unmanaged/foreign target answers 404 and is never ready.
// - Agent auth failures (401/403/429) and transport failures never produce a
//   ready state and never fall back to an unsafe assignment.
// - This module only *observes*: no lease, claim, create, or destroy path.

import type { VmAgentClient } from "./vm-agent-client.ts";

export type VmTargetKey = string; // "shared" | "bot:<64hex>" | "pool:<seat>"

const TARGET_RE = /^(shared|bot:[0-9a-f]{64}|pool:\d+)$/;

/** Parsed form of the agent `/status` state string:
 *  "<status>/<health> <src>>><dst> ..." (docker inspect format). */
export interface VmMount {
  source: string;
  dest: string;
}

export interface ParsedAgentState {
  status: string; // docker container status: running, exited, created, ...
  health: string; // health status: healthy, starting, unhealthy, none
  mounts: VmMount[];
  raw: string;
}

/** Parse the agent state string. Never throws: unparseable input yields
 *  status "unknown" so callers fail closed. */
export function parseAgentState(state: string): ParsedAgentState {
  const raw = String(state ?? "");
  const head = raw.trim().split(/\s+/)[0] ?? "";
  const slash = head.indexOf("/");
  let status = "unknown";
  let health = "none";
  if (slash > 0) {
    status = head.slice(0, slash).toLowerCase() || "unknown";
    health = head.slice(slash + 1).toLowerCase() || "none";
    if (health === "<no" || health === "<no value>") health = "none";
  } else if (head) {
    status = head.toLowerCase();
  }
  const mounts: VmMount[] = [];
  const mountRe = /(\S+)>>(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = mountRe.exec(raw)) !== null) {
    mounts.push({ source: m[1], dest: m[2] });
  }
  return { status, health, mounts, raw };
}

export type ReadinessReason =
  | "ready"
  | "agent-unconfigured" // no agent client: caller keeps the CLI path
  | "unassigned" // agent 404: no managed VM exists for this exact key
  | "stopped" // a VM exists but is not running (wakeAction: start)
  | "unhealthy" // running but healthcheck failing/starting (wakeAction: wait)
  | "agent-unreachable" // transient transport/5xx: safe to retry, never ready
  | "agent-auth" // 401/403/429: misconfiguration or lockout, fail-closed
  | "invalid-target"; // malformed key: caller bug, fail-closed

export interface VmReadiness {
  ready: boolean;
  reason: ReadinessReason;
  targetKey: string;
  container?: string;
  state?: ParsedAgentState;
  /** Suggested operator/wake action. "start" never executes from this
   *  module; it is a hint for the wake path which enforces leases. */
  wakeAction?: "start" | "wait" | "none";
  /** True when the failure is transient (safe to retry later). */
  transient?: boolean;
  detail?: string;
}

/** Decide readiness from an already-parsed agent state. The VM must be
 *  managed (guaranteed by the agent: unmanaged keys answer 404 and never
 *  reach here) AND running. Health refines but never alone decides:
 *  - healthy (or no healthcheck configured) + running => ready.
 *  - starting/unhealthy + running => not ready (never auto-restarted here).
 *  Shell `vm_exec` needs only a running managed container; interactive
 *  desktop (Cua screenshot) health stays a separate, non-blocking gate. */
export function evaluateAgentStateReadiness(
  targetKey: string,
  container: string,
  state: ParsedAgentState,
): VmReadiness {
  if (state.status !== "running") {
    return {
      ready: false,
      reason: "stopped",
      targetKey,
      container,
      state,
      wakeAction: "start",
      detail: `container state is ${state.status || "unknown"}`,
    };
  }
  if (state.health === "healthy" || state.health === "none") {
    return { ready: true, reason: "ready", targetKey, container, state, wakeAction: "none" };
  }
  return {
    ready: false,
    reason: "unhealthy",
    targetKey,
    container,
    state,
    wakeAction: "wait",
    detail: `container health is ${state.health}`,
  };
}

function statusOf(e: unknown): number | null {
  const s = (e as { status?: unknown })?.status;
  return typeof s === "number" ? s : null;
}

/** Agent-aware readiness for one server-derived target key.
 *
 *  - client === null (agent not configured) => not ready with
 *    reason "agent-unconfigured"; the caller keeps its CLI status path.
 *  - agent 404 => "unassigned" (no managed VM for this key).
 *  - agent 401/403/429 => "agent-auth" (fail-closed, not transient).
 *  - transport/timeout/5xx => "agent-unreachable" (transient, fail-closed).
 *  - otherwise parse + evaluate the authoritative state string.
 *
 *  This function never returns ready on any failure, and never invents a
 *  ready state for unknown/unmanaged targets. */
export async function resolveVmReadiness(
  client: VmAgentClient | null,
  targetKey: string,
): Promise<VmReadiness> {
  if (!TARGET_RE.test(targetKey)) {
    return { ready: false, reason: "invalid-target", targetKey, detail: "malformed target key" };
  }
  if (!client) {
    return { ready: false, reason: "agent-unconfigured", targetKey, transient: false };
  }
  let res: { container: string; state: string };
  try {
    res = await client.status(targetKey);
  } catch (e) {
    const status = statusOf(e);
    if (status === 404) {
      return {
        ready: false,
        reason: "unassigned",
        targetKey,
        detail: "agent reports no managed Local VM for this target",
      };
    }
    if (status === 401 || status === 403 || status === 429) {
      return {
        ready: false,
        reason: "agent-auth",
        targetKey,
        transient: false,
        detail: e instanceof Error ? e.message : `agent auth failed (${status})`,
      };
    }
    return {
      ready: false,
      reason: "agent-unreachable",
      targetKey,
      transient: true,
      detail: e instanceof Error ? e.message : "vm agent unreachable",
    };
  }
  return evaluateAgentStateReadiness(targetKey, res.container, parseAgentState(res.state));
}

// --- persistence compatibility (read-only assessment) ----------------------

export interface PersistenceAssessment {
  persistence: "durable" | "unsafe" | "unknown";
  /** Harness-side workspace roots the runtime expects (DATA_DIR based). */
  expected: string[];
  /** Actual bind sources observed on the VM (host paths). */
  actual: string[];
  warning?: string;
}

const DEFAULT_EXPECTED_PREFIXES = ["/data/vm-home", "/data/vm-homes", "/data/.openmausbot/workspaces"];

/** Compare the harness-expected workspace paths against the bind sources the
 *  agent actually observes. Read-only: reports only, never migrates data.
 *
 *  When the VMs bind host paths that differ from the harness's
 *  `/data/vm-home*`, persistence is reported "unsafe": restart recovery and
 *  guest->host attachment mapping cannot rely on path equality. */
export function assessPersistence(
  mounts: VmMount[],
  expectedPrefixes: string[] = DEFAULT_EXPECTED_PREFIXES,
): PersistenceAssessment {
  const ws = mounts.filter((m) => m.dest === "/home/cua/workspace");
  const actual = ws.map((m) => m.source);
  if (ws.length === 0) {
    return {
      persistence: "unknown",
      expected: [...expectedPrefixes],
      actual: [],
      warning: "no /home/cua/workspace bind observed in agent status",
    };
  }
  const durable = ws.some((m) => expectedPrefixes.some((p) => m.source === p || m.source.startsWith(`${p}/`) || m.source.startsWith(`${p}-`)));
  if (durable) {
    return { persistence: "durable", expected: [...expectedPrefixes], actual };
  }
  return {
    persistence: "unsafe",
    expected: [...expectedPrefixes],
    actual,
    warning:
      "VM workspace bind source does not match the harness /data expectation; " +
      "persistence is unsafe and guest->host attachment mapping cannot rely on path equality. " +
      "No data was moved by this check.",
  };
}
