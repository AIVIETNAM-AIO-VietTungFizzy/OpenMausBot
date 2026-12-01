// A bot's browser tools, answered by a tab the person allowed in their own Chrome instead of a browser this server runs.
//
// Security invariants:
// - Only the ten tools below exist here. Anything else is refused before a grant is looked for or a browser is asked.
// - The turn comes from the caller's own capability (the step context), never from what the model wrote.
// - The owner rule is checked when a grant is chosen and again immediately before the act is sent.
// - Nothing here falls back to another browser. Every way out is a refusal the bot can explain.
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { ACT_DEADLINE_MS, ACTION_PARAMS, isWriteAction, type Action, type InflightPhase, type ResultFrame } from "../../../shared/browser-device/protocol.ts";
import { navigationRefusal } from "../../../shared/browser-device/scope.ts";
import type { StepContext } from "../../browser-steps.ts";
import { NOT_PROOF, SNAPSHOT_FIRST, extensionGuidance, failureGuidance, ownerGuidance, type GuidanceCode } from "./guidance.ts";
import type { GrantLeases } from "./leases.ts";
import type { DeviceLinkHub, LiveGrant } from "./link.ts";
import type { EnrolledDevice, OwnerRefusal, Turn } from "./owner.ts";

const ref = z.string().regex(/^@?s[1-9]\d{0,8}e[1-9]\d{0,5}$/u).describe("An element ref from the newest snapshot, such as s3e12.");
const MAX_WAIT_MS = 20_000;

const TOOLS = {
  agent_browser_status: {
    input: z.strictObject({}),
    description: "The tab the person allowed in their own Chrome: its address, title, and whether your use of it is paused.",
    act: () => ({ action: "status" as const, params: {} }),
  },
  agent_browser_snapshot: {
    input: z.strictObject({}),
    description: "The allowed tab's accessibility tree with element refs (s3e12) that the other tools act on. Refs from an earlier snapshot stop working. Frames from other sites are not shown. No screenshots.",
    act: () => ({ action: "snapshot" as const, params: {} }),
  },
  agent_browser_read: {
    input: z.strictObject({}),
    description: "The allowed tab's text as a person would read it, without refs. Frames from other sites are not shown.",
    act: () => ({ action: "read" as const, params: {} }),
  },
  agent_browser_click: {
    input: z.strictObject({ ref }),
    description: "Click one element by its ref. The tab must be the one shown in its window and visible. Links and buttons that open a new tab are refused, and menus that open only while the mouse hovers do not open. The answer says the click was sent, not that it worked: take a snapshot to check.",
    act: (input: { ref: string }) => ({ action: "click" as const, params: { ref: input.ref.replace(/^@/u, "") } }),
  },
  agent_browser_fill: {
    input: z.strictObject({ ref, text: z.string().max(10_000).describe("The text the field holds afterwards.") }),
    description: "Clear a text field or text area, named by its ref, and put text in it; for a list (select), choose the option with that text. To submit, press Enter afterwards with agent_browser_press.",
    act: (input: { ref: string; text: string }) => ({ action: "fill" as const, params: { ref: input.ref.replace(/^@/u, ""), text: input.text } }),
  },
  agent_browser_type: {
    input: z.strictObject({ text: z.string().min(1).max(2_000) }),
    description: "Type text into the field that has the focus in the allowed tab.",
    act: (input: { text: string }) => ({ action: "type" as const, params: { text: input.text } }),
  },
  agent_browser_press: {
    input: z.strictObject({
      key: z.string().min(1).max(16).describe("Enter, Escape, Backspace, Delete, an arrow key, Home, End, PageUp, PageDown, Space, or one character."),
      modifiers: z.array(z.enum(["Shift"])).max(1).optional().describe("Shift, with one character only."),
    }),
    description: "Press one key at the focus in the allowed tab. Tab, copy, paste and other shortcuts are not available: to reach another field, fill or click it by its ref.",
    act: (input: { key: string; modifiers?: string[] }) => ({ action: "press" as const, params: { key: input.key, ...(input.modifiers?.length ? { modifiers: input.modifiers } : {}) } }),
  },
  agent_browser_scroll: {
    input: z.strictObject({ dx: z.number().min(-10_000).max(10_000).optional(), dy: z.number().min(-10_000).max(10_000).optional().describe("Positive scrolls down. Defaults to 600.") }),
    description: "Scroll the allowed tab by dx and dy CSS pixels.",
    act: (input: { dx?: number; dy?: number }) => ({ action: "scroll" as const, params: { dx: input.dx ?? 0, dy: input.dy ?? (input.dx === undefined ? 600 : 0) } }),
  },
  agent_browser_navigate: {
    input: z.strictObject({
      url: z.string().min(1).max(2_048).optional().describe("An address on the site the person allowed. Pass this or action."),
      action: z.enum(["reload"]).optional().describe("Reload the page. Pass this or url."),
    }).refine((input) => (input.url === undefined) !== (input.action === undefined), { message: "pass url or action, not both" }),
    description: "Go to an address on the allowed site in the allowed tab, or reload it. Other sites are refused. Earlier refs stop working.",
    act: (input: { url?: string; action?: "reload" }) => ({ action: "navigate" as const, params: input.url === undefined ? { reload: true as const } : { url: input.url } }),
  },
  agent_browser_wait: {
    input: z.strictObject({
      ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Wait this long."),
      text: z.string().min(1).max(2_000).optional().describe("Until the allowed tab shows this text."),
      timeoutMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("How long to wait for text at most. Defaults to 10000."),
    }).refine((input) => input.ms !== undefined || input.text !== undefined, { message: "pass ms or text" }),
    description: "Wait a time, or until the allowed tab shows some text. 20 s at most.",
    act: (input: { ms?: number; text?: string; timeoutMs?: number }) => ({ action: "wait" as const, params: { ...input } }),
  },
} as const;

type ToolName = keyof typeof TOOLS;

export const EXTENSION_TOOLS: ReadonlySet<string> = new Set(Object.keys(TOOLS));

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const EXTENSION_TOOL_LIST: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }> =
  (Object.keys(TOOLS) as ToolName[]).map((name) => ({ name, description: TOOLS[name].description, inputSchema: jsonSchema(TOOLS[name].input) }));

export interface ExtensionRuntimeDeps {
  /** The feature is on, and this is a self-hosted server. */
  enabled(): boolean;
  hub: Pick<DeviceLinkHub, "online" | "grantsOf" | "bind" | "lease" | "request" | "reconcile">;
  leases: Pick<GrantLeases, "acquire">;
  /** Every paired browser that is not revoked. */
  devices(): ReadonlyArray<EnrolledDevice & { id: string }>;
  ownerRefusal(turn: Turn, device: EnrolledDevice): OwnerRefusal | null;
  threadTitle(turn: Turn): string;
  now?: () => number;
  log?: (line: string) => void;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true };

const answer = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const refuse = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text }] });

const PHASE_WORDS: Record<InflightPhase, string> = {
  received: "received it and had not started it",
  dispatching: "had started sending it to the page",
  dispatched: "sent it to the page",
  refused: "refused it, so it did not happen",
  none: "has no record of it",
};

type Picked = { grant: LiveGrant; device: EnrolledDevice & { id: string } } | { refusal: GuidanceCode; owner?: OwnerRefusal };

const SNAPSHOT_AGAIN = "Take another snapshot before anything that changes the page.";

export class ExtensionRuntime {
  readonly #deps: ExtensionRuntimeDeps;
  readonly #now: () => number;
  readonly #log: (line: string) => void;

  constructor(deps: ExtensionRuntimeDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#log = deps.log ?? ((line) => console.log(line));
  }

  /** The grant this turn may use: the one tied to its conversation, else the only one tied to none yet; or why there is
   * none. Nothing is tied here: that happens once the call is sure to be sent. */
  #select(turn: Turn): Picked {
    const devices = this.#deps.devices();
    if (!devices.length) return { refusal: "offline" };
    let owner: OwnerRefusal | undefined;
    const eligible = devices.filter((device) => {
      const refusal = this.#deps.ownerRefusal(turn, device);
      owner ??= refusal ?? undefined;
      return refusal === null;
    });
    if (!eligible.length) return { refusal: "someone_else", ...(owner ? { owner } : {}) };
    const online = eligible.filter((device) => this.#deps.hub.online(device.id));
    if (!online.length) return { refusal: "offline" };
    const grants = online.flatMap((device) => this.#deps.hub.grantsOf(device.id, turn.botId).map((grant) => ({ grant, device })));
    const bound = grants.find((entry) => entry.grant.threadId === turn.threadId);
    if (bound) return bound;
    const unbound = grants.filter((entry) => entry.grant.threadId === null);
    if (unbound.length > 1) return { refusal: "ambiguous_grant" };
    const only = unbound[0];
    return only ?? { refusal: "no_grant_for_bot" };
  }

  async agentRpc(_target: { session: string; profileId: string }, method: "tools/list" | "tools/call", params: unknown, beforeDispatch?: () => void, ctx?: StepContext): Promise<unknown> {
    if (method === "tools/list") return { tools: EXTENSION_TOOL_LIST.map((tool) => ({ ...tool })) };
    if (!this.#deps.enabled()) return refuse(extensionGuidance("disabled"));
    const call = (params ?? {}) as { name?: unknown; arguments?: unknown };
    if (typeof call.name !== "string" || !Object.hasOwn(TOOLS, call.name)) return refuse(extensionGuidance("unknown_action"));
    const tool = TOOLS[call.name as ToolName];
    const input = tool.input.safeParse(call.arguments ?? {});
    if (!input.success) {
      const problems = input.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
      return refuse(`${extensionGuidance("invalid_params")} (${problems})`);
    }
    const { action, params: actParams } = (tool.act as (input: unknown) => { action: Action; params: Record<string, unknown> })(input.data);
    if (!ACTION_PARAMS[action].safeParse(actParams).success) return refuse(extensionGuidance("invalid_params"));
    if (!ctx) return refuse(extensionGuidance("no_turn"));
    const turn: Turn = { botId: ctx.botId, threadId: ctx.threadId, generation: ctx.generation };

    const picked = this.#select(turn);
    if ("refusal" in picked) return refuse(picked.owner ? ownerGuidance(picked.owner) : extensionGuidance(picked.refusal));
    const { grant, device } = picked;
    if (action === "navigate" && typeof actParams.url === "string") {
      const off = navigationRefusal(actParams.url, { origins: grant.scopeOrigins });
      if (off) return refuse(extensionGuidance(off));
    }
    // Only now is the grant tied to this conversation: a call refused above leaves it free for the one the person meant.
    if (grant.threadId === null && !this.#deps.hub.bind(grant.key, turn.threadId, this.#deps.threadTitle(turn))) return refuse(extensionGuidance("no_grant_for_bot"));
    const lease = this.#deps.leases.acquire(grant.key, turn);
    if (!lease.ok) return refuse(extensionGuidance("busy"));
    if (lease.fresh) this.#deps.hub.lease(grant.key, lease.leaseId, turn);

    let first = true, thrown: unknown, refusedBeforeSend: GuidanceCode | null = null;
    const stillActive = () => {
      if (first) {
        first = false;
        try { beforeDispatch?.(); } catch (error) { thrown = error ?? new Error("refused"); throw error; }
      }
      const code: GuidanceCode | null = !this.#deps.enabled() ? "disabled" : this.#deps.ownerRefusal(turn, device) ? "someone_else" : null;
      if (code) { refusedBeforeSend ??= code; throw new Error(code); }
    };
    const uncertainBefore = grant.uncertain;
    // The browser is asked how far the unanswered act got before the page is looked at, so that this snapshot is one
    // taken after the act was over and one look is enough.
    if (action === "snapshot" && uncertainBefore) await this.#deps.hub.reconcile(grant.key);
    const started = this.#now();
    const outcome = await this.#deps.hub.request(grant.key, {
      id: `a_${randomBytes(12).toString("base64url")}`, leaseId: lease.leaseId, botId: turn.botId,
      turn: { threadId: turn.threadId, generation: turn.generation }, navGen: grant.navGen, snapGen: grant.lastSnapGen,
      deadline: started + ACT_DEADLINE_MS, action, params: actParams,
    }, { deadline: started + ACT_DEADLINE_MS, stillActive });
    const label = outcome.source === "wire" ? outcome.result.outcome : outcome.outcome === "not_sent" ? `not_sent:${outcome.reason}` : "unknown";
    this.#log(`browser-device act grant=${grant.grantId} action=${action} outcome=${label} ms=${this.#now() - started}`);
    if (thrown !== undefined) throw thrown;

    if (outcome.source === "server") {
      if (outcome.outcome === "unknown") return refuse(extensionGuidance(isWriteAction(action) ? "unknown" : "unanswered"));
      return refuse(extensionGuidance(outcome.reason === "cancelled" && refusedBeforeSend ? refusedBeforeSend : outcome.reason));
    }
    const result = outcome.result;
    if (result.outcome === "refused") return refuse(extensionGuidance(result.code));
    if (result.outcome === "failed") {
      const outcomeText = result.partial ? `Part of it may have happened. Do not repeat it. ${SNAPSHOT_FIRST}` : "Nothing was changed on the page.";
      return refuse([`The action failed in the person's Chrome (${result.code}).`, outcomeText, failureGuidance(result.code)].filter(Boolean).join(" "));
    }
    if (result.outcome === "dispatched") {
      const seen = result.verified === true ? "the page reacted as expected" : result.verified === false ? "the expected change was NOT seen on the page" : "what the page did could not be checked";
      return answer(`${action} was sent to the page; ${seen}. ${NOT_PROOF}`);
    }
    let text = this.#describe(action, result);
    if (action === "snapshot" && uncertainBefore) {
      const { state, phase } = await this.#deps.hub.reconcile(grant.key);
      const reported = phase ? `The browser ${PHASE_WORDS[phase]}. ` : state === "cleared" ? "" : "The browser has not said yet how far it got. ";
      text += `\n\nAbout your earlier action whose outcome was unknown: ${reported}${state === "cleared" ? "Judge from this snapshot whether it took effect. Actions that change the page are allowed again." : SNAPSHOT_AGAIN}`;
    }
    return answer(text);
  }

  #describe(action: Action, result: Extract<ResultFrame, { outcome: "done" }>): string {
    const data = result.data ?? {};
    const where = [data.url ? `Address: ${data.url}` : "", data.title ? `Title: ${data.title}` : ""].filter(Boolean).join("\n");
    if (action === "status") return [where || "The allowed tab is open.", data.paused ? "Your use of it is paused: the tab left the allowed site." : "It is ready."].join("\n");
    if (action === "wait") return "Waited.";
    const body = data.text ?? "";
    return [where, body, data.truncated ? "(The page is larger than this shows.)" : ""].filter(Boolean).join("\n\n");
  }
}
