// Internal routes for a Local VM run by the host VM agent (server/vm-agent-client.ts). index.ts calls this inside its
// internal-capability block, after the bearer, sender and conversation checks, like its other internal tool routes.
import type { ServerResponse } from "node:http";
import type { LocalVmTarget } from "../container-computer.ts";
import { perBotTargetFor } from "../chat-vm-claim.ts";
import { ChatVmRuntime, handleReconcileRequest } from "../chat-vm-integration.ts";
import { parseAgentState } from "../chat-vm-readiness.ts";
import { json } from "../harness/http.ts";
import { vmAgentClient } from "../vm-agent-client.ts";
import { PASS } from "./table.ts";

export interface LocalVmAgentInternalRequest {
  method: string;
  path: string;
  res: ServerResponse;
  /** The internal body reader: it refuses once the owning turn has settled. */
  readBody(): Promise<any>;
  requireActive(): void;
  senderOwnsThread(): boolean;
  turnVm(): Promise<LocalVmTarget | undefined>;
  vmStillActive(vm: LocalVmTarget): boolean;
  sharedVmHeld(): boolean;
  touch(vm: LocalVmTarget): void;
  mode(): "shared" | "per-bot" | "pool";
  maxInstances(): number;
  botIds(): string[];
}

export async function localVmAgentInternalRoutes(request: LocalVmAgentInternalRequest): Promise<typeof PASS | void> {
  const { method, path } = request;
  if (method === "POST" && path === "/api/internal/vm-inbox") return deliverToVmInbox(request);
  if (method === "GET" && path === "/api/internal/vm-reconcile") return reconcileReport(request);
  return PASS;
}

/** Stage an authorized attachment into the turn's VM inbox through the agent. Gated on the active turn like vm-exec; the
 * agent enforces the name, extension and size allow-lists and never overwrites a file in the VM. */
async function deliverToVmInbox(request: LocalVmAgentInternalRequest): Promise<void> {
  const { res } = request;
  if (!request.senderOwnsThread()) return json(res, 403, { error: "source conversation does not belong to sender" });
  const body = await request.readBody();
  try {
    const vm = await request.turnVm();
    if (!vm) return json(res, 409, { error: "You have no Local VM desktop in this turn, so there is nowhere to deliver the file." });
    request.requireActive();
    if (!request.vmStillActive(vm) || request.sharedVmHeld()) {
      return json(res, 409, { error: "The Local VM is no longer available to this turn." });
    }
    const agent = vmAgentClient();
    if (!agent) return json(res, 409, { error: "The host VM agent is not configured, so files cannot be delivered to the Local VM." });
    const name = typeof body.name === "string" ? body.name : "";
    const data = Buffer.from(typeof body.dataBase64 === "string" ? body.dataBase64 : "", "base64");
    const pushed = await agent.push(vm.key, name, data);
    request.touch(vm);
    return json(res, 200, pushed);
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
    return json(res, status, { error: error instanceof Error ? error.message : "could not deliver the file" });
  }
}

/** Read-only inventory diagnostic: it plans, never repairs (repair is a separate, approved local step). Without an agent
 * enumeration API only the expected keys (shared and each bot's) are probed, so an orphaned seat does not show here. */
async function reconcileReport(request: LocalVmAgentInternalRequest): Promise<void> {
  const { res } = request;
  try {
    const agent = vmAgentClient();
    if (!agent) return json(res, 409, { error: "The host VM agent is not configured." });
    const mode = request.mode();
    if (mode !== "shared" && mode !== "per-bot") {
      return json(res, 409, { error: `VM inventory diagnostic covers shared/per-bot modes only (current: ${mode}).` });
    }
    const bots = request.botIds().map((id) => ({ id, computer: null as string | null }));
    const keys = ["shared", ...bots.map((b) => perBotTargetFor(b.id).key)];
    const settled = await Promise.all(keys.map(async (key) => {
      try {
        const s = await agent.status(key);
        return { targetKey: key, container: s.container, state: s.state, mounts: parseAgentState(s.state).mounts };
      } catch {
        return null;
      }
    }));
    const reconcileRuntime = new ChatVmRuntime({ mode, maxInstances: request.maxInstances(), agentClient: agent });
    const out = handleReconcileRequest(reconcileRuntime, {
      authed: true,
      method: "GET",
      config: { mode, maxInstances: request.maxInstances() },
      bots,
      actual: settled.filter((v): v is NonNullable<typeof v> => v !== null),
    });
    return json(res, out.status, out.json);
  } catch (error) {
    return json(res, 409, { error: error instanceof Error ? error.message : "could not read VM inventory" });
  }
}
