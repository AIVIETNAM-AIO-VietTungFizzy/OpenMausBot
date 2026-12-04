// Inventory reconciliation for Local VMs run by the host VM agent.
//
// Read-only planning interface with an explicit execution step. `plan`
// classifies the live inventory against the configured mode WITHOUT touching
// anything; `apply` refuses every mutation unless each action is explicitly
// approved. Deterministic (all lists sorted) and idempotent (pure function of
// its inputs).
//
// Classification vocabulary:
//  1. expected + healthy        -> matched
//  2. expected + missing        -> missing (private-required vs on-demand)
//  3. healthy + unassigned      -> mode-conflict (selectable in another mode)
//  4. orphaned                  -> orphaned (digest matches no current bot)
//  5. incompatible global mode  -> mode-conflict
//  6. mismatched owner/label    -> owner-mismatch
//  7. incompatible mounts       -> persistence-warning (read-only, see
//                                  assessPersistence in chat-vm-readiness.ts)
//
// Protections (enforced by `apply`): no orphan may be removed or
// adopted, no private VM reassigned, no mode change, no VM creation /
// destruction / migration / lease clearing without explicit per-action
// approval. Resource changes are scoped to specific targets only.

import { assessPersistence, type VmMount } from "./chat-vm-readiness.ts";
import { perBotTargetFor, SHARED_KEY, type LocalVmMode } from "./chat-vm-claim.ts";

export interface ReconBot {
  id: string;
  computer: string | null; // "vm" = explicitly private, else Auto
}

export interface ReconVm {
  /** Server-derived key this container answers to. */
  targetKey: string;
  container: string;
  /** Raw agent state string ("running/healthy ..."), if observed. */
  state?: string;
  /** Bind mounts observed by the agent ("src>>dst" parsed or raw). */
  mounts?: VmMount[];
  /** Value of the target label, when known (undefined = not inspected). */
  targetLabel?: string;
  /** Digest of the owning bot when the key is bot:<digest>. */
  ownerDigest?: string;
}

export interface ReconConfig {
  mode: LocalVmMode;
  maxInstances: number;
}

export interface ReconMissing {
  targetKey: string;
  botId: string;
  required: boolean; // true for explicitly private bots
  container: string;
}

export interface ReconReport {
  configuredMode: LocalVmMode;
  configuredCapacity: number;
  knownBots: { total: number; auto: number; private: string[] };
  expectedVmTargets: string[];
  actualVmTargets: string[];
  matched: { targetKey: string; container: string; state?: string }[];
  missing: ReconMissing[];
  orphaned: { targetKey: string; container: string; state?: string }[];
  modeConflicts: { targetKey: string; container: string; reason: string }[];
  /** Managed pool seats matching no expected target: healthy but unassigned.
   *  Protected like orphans (no auto-adopt/delete); assignable on demand
   *  within capacity only after approval. */
  unassignedHealthy: { targetKey: string; container: string; state?: string; note: string }[];
  ownerMismatches: { targetKey: string; container: string; reason: string }[];
  persistenceWarnings: { targetKey: string; warning: string; actual: string[] }[];
  recommendedRepair: { option: "A" | "B"; summary: string; steps: string[]; approval: string[] };
  approvalRequired: string[];
}

const sortStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function expectedLabelFor(key: string): string | undefined {
  if (key === SHARED_KEY) return "shared";
  if (key.startsWith("bot:")) return key.slice(4);
  if (key.startsWith("pool:")) return `pool-${key.slice(5)}`;
  return undefined;
}

/** Read-only, deterministic, idempotent inventory plan. */
export function planReconciliation(
  config: ReconConfig,
  bots: ReconBot[],
  actual: ReconVm[],
): ReconReport {
  const sortedBots = [...bots].sort((a, b) => sortStr(a.id, b.id));
  const privateBots = sortedBots.filter((b) => b.computer === "vm");

  // Expected targets under the configured mode.
  const expected = new Map<string, { botId: string; required: boolean; container: string }>();
  if (config.mode === "shared") {
    expected.set(SHARED_KEY, { botId: "(shared singleton)", required: true, container: "openmausbot-computer" });
    for (const b of privateBots) {
      const t = perBotTargetFor(b.id);
      expected.set(t.key, { botId: b.id, required: true, container: t.container });
    }
  } else {
    for (const b of sortedBots) {
      const t = perBotTargetFor(b.id);
      expected.set(t.key, { botId: b.id, required: b.computer === "vm", container: t.container });
    }
  }
  const actualByKey = new Map<string, ReconVm>();
  for (const v of actual) actualByKey.set(v.targetKey, v);

  const matched: ReconReport["matched"] = [];
  const missing: ReconMissing[] = [];
  for (const [key, e] of [...expected].sort((a, b) => sortStr(a[0], b[0]))) {
    const a = actualByKey.get(key);
    if (a) matched.push({ targetKey: key, container: a.container, state: a.state });
    else missing.push({ targetKey: key, botId: e.botId, required: e.required, container: e.container });
  }

  const expectedDigests = new Set(sortedBots.map((b) => perBotTargetFor(b.id).key));
  const orphaned: ReconReport["orphaned"] = [];
  const modeConflicts: ReconReport["modeConflicts"] = [];
  const ownerMismatches: ReconReport["ownerMismatches"] = [];
  const persistenceWarnings: ReconReport["persistenceWarnings"] = [];
  const unassignedHealthy: ReconReport["unassignedHealthy"] = [];

  for (const v of [...actual].sort((a, b) => sortStr(a.targetKey, b.targetKey))) {
    const isExpected = expected.has(v.targetKey);
    if (v.targetKey === SHARED_KEY && config.mode !== "shared") {
      modeConflicts.push({
        targetKey: v.targetKey,
        container: v.container,
        reason: `healthy shared VM exists but global mode is "${config.mode}": unselectable until an approved mode change`,
      });
    } else if (v.targetKey.startsWith("bot:") && config.mode === "shared" && !privateBots.some((b) => perBotTargetFor(b.id).key === v.targetKey)) {
      modeConflicts.push({
        targetKey: v.targetKey,
        container: v.container,
        reason: 'per-bot seat exists but global mode is "shared": unselectable unless returned to per-bot mode',
      });
    } else if (v.targetKey.startsWith("bot:") && !expectedDigests.has(v.targetKey)) {
      orphaned.push({ targetKey: v.targetKey, container: v.container, state: v.state });
    } else if (v.targetKey.startsWith("pool:") && !isExpected) {
      unassignedHealthy.push({
        targetKey: v.targetKey,
        container: v.container,
        state: v.state,
        note: "managed pool seat with no expected owner: protected (no auto-adopt/delete); assignable on demand within capacity only after approval",
      });
    } else if (!isExpected && !v.targetKey.startsWith("pool:")) {
      orphaned.push({ targetKey: v.targetKey, container: v.container, state: v.state });
    }
    const wantLabel = expectedLabelFor(v.targetKey);
    if (v.targetLabel !== undefined && wantLabel !== undefined) {
      const okLabel = v.targetKey === SHARED_KEY ? v.targetLabel === "shared" || v.targetLabel === "" : v.targetLabel === wantLabel;
      if (!okLabel) {
        ownerMismatches.push({
          targetKey: v.targetKey,
          container: v.container,
          reason: `target label ${JSON.stringify(v.targetLabel)} does not match owning key`,
        });
      }
    }
    if (v.mounts) {
      const p = assessPersistence(v.mounts);
      if (p.persistence !== "durable") {
        persistenceWarnings.push({
          targetKey: v.targetKey,
          warning: p.warning ?? "workspace persistence could not be verified",
          actual: p.actual,
        });
      }
    }
  }

  // Repair options for the verified deployment shape. Recommended by
  // architecture, never executed here.
  const missingPrivate = missing.filter((m) => m.required);
  const sharedActual = actualByKey.get(SHARED_KEY);
  const recommendB =
    sharedActual !== undefined &&
    (missingPrivate.length > 0 || config.mode !== "shared" || sortedBots.length > config.maxInstances);
  const recommendedRepair: ReconReport["recommendedRepair"] = recommendB
    ? {
        option: "B",
        summary:
          "Transition to shared mode after approval, using the existing healthy shared VM under the preserved exclusive lease and authorization rules.",
        steps: [
          "Approve the global mode change (per-bot -> shared).",
          "Keep the healthy shared container untouched; do not recreate it.",
          "Leave explicitly private bots on their own seats; create each missing private VM host-side (the agent has no run path).",
          "Protect the orphaned seat: no adoption, deletion, or remapping without its own approval.",
          "Recreate omb so the new mode takes effect; re-run the chat acceptance probe.",
        ],
        approval: [
          "global mode change to shared",
          ...missingPrivate.map((m) => `host-side creation of private VM ${m.container}`),
          "operator sign-off on shared-singleton contention (27 bots, exclusive lease)",
        ],
      }
    : {
        option: "A",
        summary:
          "Preserve per-bot mode and create each missing private VM host-side after approval, with exact managed labels and host-path binds.",
        steps: [
          "Approve host-side creation of each missing private VM (exact managed labels + host-path bind; the agent deliberately has no run path).",
          "Protect the orphaned seat: no adoption, deletion, or remapping without its own approval.",
          "Re-run the per-bot chat acceptance probe inside the new VM.",
        ],
        approval: [
          ...missingPrivate.map((m) => `host-side creation of private VM ${m.container}`),
          "operator sign-off on per-bot seat capacity vs bot count",
        ],
      };

  return {
    configuredMode: config.mode,
    configuredCapacity: config.maxInstances,
    knownBots: {
      total: sortedBots.length,
      auto: sortedBots.length - privateBots.length,
      private: privateBots.map((b) => b.id).sort(),
    },
    expectedVmTargets: [...expected.keys()].sort(),
    actualVmTargets: [...actualByKey.keys()].sort(),
    matched,
    missing: missing.sort((a, b) => sortStr(a.targetKey, b.targetKey)),
    orphaned,
    modeConflicts,
    unassignedHealthy: unassignedHealthy.sort((a, b) => sortStr(a.targetKey, b.targetKey)),
    ownerMismatches: ownerMismatches.sort((a, b) => sortStr(a.targetKey, b.targetKey)),
    persistenceWarnings,
    recommendedRepair,
    approvalRequired: [
      "no orphaned VM may be removed or adopted without explicit approval",
      "no private VM may be reassigned without explicit approval",
      "no global mode change without explicit approval",
      "no VM creation, destruction, migration, or lease clearing without explicit per-target approval",
    ],
  };
}

export type ReconActionKind =
  | "create-vm"
  | "remove-vm"
  | "adopt-vm"
  | "reassign-vm"
  | "mode-change"
  | "migrate-data"
  | "clear-lease";

export interface ReconAction {
  kind: ReconActionKind;
  target?: string;
  detail: string;
  approved: boolean;
}

export interface ReconApplyResult {
  applied: ReconAction[];
  refused: ReconAction[];
  note: string;
}

/** Explicit execution step. Default is read-only: with no per-action
 *  `approved: true` flags, EVERYTHING is refused and nothing mutates.
 *  This function performs no I/O itself — approved actions are returned for
 *  the operator to execute host-side (VM creation has no harness path by
 *  design), each scoped to its specific target. */
export function applyReconciliation(actions: ReconAction[]): ReconApplyResult {
  const applied = actions.filter((a) => a.approved);
  const refused = actions.filter((a) => !a.approved);
  if (applied.length === 0) {
    return {
      applied: [],
      refused,
      note: "read-only: no approved actions; inventory unchanged. Pass explicit per-target approval to proceed.",
    };
  }
  return {
    applied,
    refused,
    note: `${applied.length} approved action(s) returned for operator execution; ${refused.length} refused without approval. No action executes inside this function.`,
  };
}
