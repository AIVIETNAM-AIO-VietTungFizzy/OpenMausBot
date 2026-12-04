// Chat vm_exec dispatch for Local VMs run by the host VM agent.
//
// Follows `POST /api/internal/vm-exec` over the agent-aware assignment and
// readiness path: a chat turn executes against the VM
// agent ONLY with a valid, generation-matched, capability-active assignment.
// Every denial returns the harness's 409 shapes; the agent is never called
// unless the turn is authorized (asserted by tests via the docker log).
//
// Denial texts are the server's own, so what the model is told does not
// change; only the assignment source differs (agent-aware readiness).

import type { VmAgentClient } from "./vm-agent-client.ts";
import { ChatVmAssignment } from "./chat-vm-claim.ts";

export const NO_VM_409 = "You have no Local VM desktop in this turn, so there is nowhere to run a command.";
export const IN_USE_409 = "This Local VM desktop is already being used by another turn; wait for it to finish and try again.";
export const OWNERSHIP_409 = "This turn no longer owns the Local VM desktop.";
export const UNAVAILABLE_409 = "The Local VM desktop is no longer available for this turn.";
export const AGENT_DOWN_409 = "The Local VM agent is temporarily unavailable; try again shortly.";

export interface ChatVmExecRequest {
  threadId: string;
  generation: number;
  command: string;
  timeoutSeconds?: number;
  /** Mirrors internalCapabilityIsActive(threadId, generation): false for
   *  stale generations or revoked capabilities. */
  capabilityActive: boolean;
}

export type ChatVmExecResult =
  | { ok: true; targetKey: string; exitCode: number; stdout: string; stderr: string; timedOut: boolean }
  | { ok: false; status: number; message: string; targetKey?: string };

/** The real chat execution path under test:
 *  assignment -> capability -> lease -> agent exec -> output. */
export async function chatVmExec(
  assignment: ChatVmAssignment,
  client: VmAgentClient,
  req: ChatVmExecRequest,
): Promise<ChatVmExecResult> {
  const key = assignment.attachmentVmForTurn(req.threadId, req.generation);
  if (!key) {
    return { ok: false, status: 409, message: NO_VM_409 };
  }
  if (!req.capabilityActive) {
    return { ok: false, status: 409, message: OWNERSHIP_409 };
  }
  const holder = assignment.leaseHolder(key);
  if (!holder || holder.threadId !== req.threadId || holder.generation !== req.generation) {
    // Slot resolved but the exclusive lease moved on (or expired): the
    // desktop is no longer this turn's. Distinguish contention from loss.
    if (holder) return { ok: false, status: 409, message: IN_USE_409 };
    return { ok: false, status: 409, message: UNAVAILABLE_409 };
  }
  const command = req.command ?? "";
  if (!command.trim()) return { ok: false, status: 400, message: "command is required", targetKey: key };
  if (command.length > 20_000) return { ok: false, status: 400, message: "command is too long", targetKey: key };
  const secs = Math.min(Math.max(Math.floor(req.timeoutSeconds ?? 30), 1), 300);
  try {
    const r = await client.exec(key, command, secs);
    return { ok: true, targetKey: key, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
  } catch (e) {
    const status = (e as { status?: unknown })?.status;
    if (status === 404) return { ok: false, status: 409, message: UNAVAILABLE_409, targetKey: key };
    if (status === 400 || status === 413 || status === 415) {
      return { ok: false, status: status as number, message: e instanceof Error ? e.message : "invalid exec request", targetKey: key };
    }
    // Agent auth/transport failures fail closed with the harness's
    // unavailable text: never fall back to host exec, never leak details.
    return { ok: false, status: 409, message: AGENT_DOWN_409, targetKey: key };
  }
}
