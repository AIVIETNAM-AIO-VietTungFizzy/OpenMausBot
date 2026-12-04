/** The link between an OpenMausBot server and the companion Chrome extension: every frame either side may send. */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const MAX_FRAME_BYTES = 256 * 1024;
export const MAX_PREAUTH_FRAME_BYTES = 8 * 1024;
export const PREAUTH_DEADLINE_MS = 5_000;
export const HEARTBEAT_SECONDS = 20;
export const OFFLINE_AFTER_MS = 45_000;
export const GRANT_DEFAULT_MS = 30 * 60_000;
export const GRANT_MAX_MS = 2 * 60 * 60_000;
export const ACT_DEADLINE_MS = 30_000;
export const UNKNOWN_GRACE_MS = 5_000;
export const MAX_TEXT_CHARS = 20_000;

export const READ_ACTIONS = ["status", "snapshot", "read", "wait"] as const;
export const WRITE_ACTIONS = ["click", "fill", "type", "press", "scroll", "navigate"] as const;
export const ACTIONS = [...READ_ACTIONS, ...WRITE_ACTIONS] as const;
export type Action = (typeof ACTIONS)[number];
export type WriteAction = (typeof WRITE_ACTIONS)[number];

export function isWriteAction(action: Action): action is WriteAction {
  return (WRITE_ACTIONS as readonly string[]).includes(action);
}

/** Why the extension did not dispatch an act. */
export const EXT_REFUSALS = [
  "stopped", "paused", "no_grant", "stale_lease", "stale_ref", "deadline", "busy", "out_of_scope", "tab_not_visible",
  "not_focused", "focus_elsewhere", "user_active", "opens_new_tab", "obscured", "restricted_url", "unknown_action", "invalid_params", "detached", "cancelled", "version",
] as const;
export type ExtRefusal = (typeof EXT_REFUSALS)[number];

/** The address mark the server's Pair dialog gives its tab while open; the extension pairs with one click only there.
 * Not a secret: the dialog's mark, never its code. */
export const PAIR_HASH = "#pair-browser";

/** How the bot's answer begins when the owner rule refused a turn; the app recognises it to offer a new conversation. */
export const OWNER_RULE_REFUSAL = "Only a conversation the person who paired the browser writes themself";

/** Why the server did not send an act. Never on the wire. */
export const SERVER_REFUSALS = ["disabled", "offline", "no_grant_for_bot", "ambiguous_grant", "someone_else", "reconcile_required"] as const;
export type ServerRefusal = (typeof SERVER_REFUSALS)[number];

export const CLOSE_CODES = { protocol: 4400, unauthorized: 4401, disabled: 4403, timeout: 4408, replaced: 4409 } as const;
export type CloseCode = (typeof CLOSE_CODES)[keyof typeof CLOSE_CODES];

const v = z.literal(PROTOCOL_VERSION);
const id = z.string().regex(/^[\w-]{1,64}$/u);
const base64url = (min: number, max: number) => z.string().regex(/^[\w-]+$/u).min(min).max(max);
const origin = z.string().max(300).regex(/^https?:\/\/[^\s/?#]+$/u);
const generation = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const turn = z.strictObject({ threadId: z.string().min(1).max(200), generation: z.string().min(1).max(200) });

/** Only the public half of a P-256 key: a pairing must never carry `d`. */
export const publicJwkSchema = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: base64url(43, 43),
  y: base64url(43, 43),
  ext: z.boolean().optional(),
  key_ops: z.array(z.string().max(16)).max(4).optional(),
});
export type PublicJwk = z.output<typeof publicJwkSchema>;

export const challengeSchema = z.strictObject({ v, type: z.literal("challenge"), nonce: base64url(43, 43), serverId: z.string().min(1).max(128) });
export const authSchema = z.strictObject({ v, type: z.literal("auth"), deviceId: id, sig: base64url(86, 86) });
export const pairSchema = z.strictObject({
  v, type: z.literal("pair"),
  code: z.string().min(1).max(32),
  publicKey: publicJwkSchema,
  label: z.string().max(80),
  sig: base64url(86, 86),
});
export const welcomeSchema = z.strictObject({
  v, type: z.literal("welcome"),
  linkId: id,
  deviceId: id,
  heartbeat_s: z.number().int().min(1).max(600),
  max_inflight: z.literal(1),
  bots: z.array(z.strictObject({ id: z.string().min(1).max(128), name: z.string().max(200) })).max(1_000),
  /** The label of the session that enrolled this device, so the person can see whose it is. */
  enrolledAs: z.string().max(80),
  /** Changes each time the server starts. A browser that sees a new one ends its grants: the server it knew, with what it
   * knew of them, is gone. */
  instance: id,
});

export const GRANT_END_REASONS = ["stopped", "expired", "unpaired", "tab_closed", "detached", "restart", "server_restart", "disabled", "restricted_url", "opened_window"] as const;
export const grantSchema = z.strictObject({
  v, type: z.literal("grant"),
  grantId: id,
  botId: z.string().min(1).max(128),
  origin,
  scopeOrigins: z.array(origin).min(1).max(16),
  expiresAt: z.number().int().positive(),
});
export const grantEndSchema = z.strictObject({ v, type: z.literal("grant_end"), grantId: id, reason: z.enum(GRANT_END_REASONS) });
export const boundSchema = z.strictObject({ v, type: z.literal("bound"), grantId: id, threadTitle: z.string().max(200) });
export const leaseSchema = z.strictObject({ v, type: z.literal("lease"), leaseId: id, grantId: id, botId: z.string().min(1).max(128), turn });
export const leaseEndSchema = z.strictObject({ v, type: z.literal("lease_end"), leaseId: id, grantId: id });

const ref = z.string().regex(/^s[1-9]\d{0,8}e[1-9]\d{0,5}$/u);
/** Keys the extension makes as the page's own key events. Tab and shortcuts are not among them: such a key cannot move
 * the focus or run a browser command. */
export const PRESS_KEYS = [
  "Enter", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End",
  "PageUp", "PageDown", "Space",
] as const;

export type PressKey = (typeof PRESS_KEYS)[number];

/** Shift only with one character, which arrives already shaped. */
const pressParams = z.strictObject({
  key: z.union([z.enum(PRESS_KEYS), z.string().regex(/^[\x21-\x7e]$/u)]),
  modifiers: z.array(z.literal("Shift")).max(1).optional(),
}).refine((press) => !press.modifiers?.length || !(PRESS_KEYS as readonly string[]).includes(press.key), { message: "Shift only with one character" });

export const ACTION_PARAMS = {
  status: z.strictObject({}),
  snapshot: z.strictObject({}),
  read: z.strictObject({}),
  wait: z.strictObject({
    ms: z.number().int().min(0).max(ACT_DEADLINE_MS).optional(),
    text: z.string().min(1).max(2_000).optional(),
    timeoutMs: z.number().int().min(0).max(ACT_DEADLINE_MS).optional(),
  }).refine((wait) => wait.ms !== undefined || wait.text !== undefined, { message: "ms or text" }),
  click: z.strictObject({ ref }),
  fill: z.strictObject({ ref, text: z.string().max(10_000) }),
  type: z.strictObject({ text: z.string().min(1).max(2_000) }),
  press: pressParams,
  scroll: z.strictObject({ dx: z.number().min(-10_000).max(10_000).optional(), dy: z.number().min(-10_000).max(10_000).optional() }),
  navigate: z.union([
    z.strictObject({ url: z.string().min(1).max(2_048) }),
    z.strictObject({ reload: z.literal(true) }),
  ]),
} as const satisfies Record<Action, z.ZodType>;
export type ActionParams<A extends Action> = z.output<(typeof ACTION_PARAMS)[A]>;

export const actSchema = z.strictObject({
  v, type: z.literal("act"),
  linkId: id,
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  id,
  leaseId: id,
  grantId: id,
  botId: z.string().min(1).max(128),
  turn,
  navGen: generation,
  snapGen: generation,
  deadline: z.number().int().positive(),
  action: z.enum(ACTIONS),
  params: z.record(z.string(), z.unknown()),
}).superRefine((act, context) => {
  const checked = ACTION_PARAMS[act.action].safeParse(act.params);
  if (!checked.success) context.addIssue({ code: "custom", path: ["params"], message: "invalid params for the action" });
});
export type ActFrame = z.output<typeof actSchema>;

const resultData = z.strictObject({
  // Bounded so that a result always fits a frame, however its text escapes in JSON.
  text: z.string().max(MAX_TEXT_CHARS + 2_000).optional(),
  truncated: z.boolean().optional(),
  refs: z.number().int().min(0).max(100_000).optional(),
  url: z.string().max(2_048).optional(),
  title: z.string().max(200).optional(),
  paused: z.boolean().optional(),
});
const resultBase = { v, type: z.literal("result"), id, navGen: generation, snapGen: generation } as const;

/** What the extension did with one act. `unknown` and `not_sent` are the server's own conclusions and never parse here. */
export const resultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ...resultBase, outcome: z.literal("done"), data: resultData.optional() }),
  z.strictObject({ ...resultBase, outcome: z.literal("dispatched"), verified: z.boolean().nullable(), data: resultData.optional() }),
  z.strictObject({ ...resultBase, outcome: z.literal("refused"), code: z.enum(EXT_REFUSALS) }),
  z.strictObject({ ...resultBase, outcome: z.literal("failed"), code: z.string().regex(/^[a-z_]{1,40}$/u), partial: z.boolean() }),
]);
export type ResultFrame = z.output<typeof resultSchema>;
export type WireOutcome = ResultFrame["outcome"];
export type ServerOutcome = { outcome: "not_sent"; reason: "cancelled" | "deadline" | "offline" | "disabled" } | { outcome: "unknown" };

export const eventSchema = z.strictObject({
  v, type: z.literal("event"),
  grantId: id,
  kind: z.enum(["navigated", "paused", "resumed"]),
  navGen: generation,
});

export const INFLIGHT_PHASES = ["received", "dispatching", "dispatched", "refused", "none"] as const;
export type InflightPhase = (typeof INFLIGHT_PHASES)[number];
/** The journalled phase of each act the extension still remembers; `none` for an id it never saw. */
export const inflightSchema = z.strictObject({
  v, type: z.literal("inflight"),
  acts: z.array(z.strictObject({ id, phase: z.enum(INFLIGHT_PHASES) })).max(64),
});
export const inflightQuerySchema = z.strictObject({ v, type: z.literal("inflight_query"), ids: z.array(id).max(64) });
export const cancelSchema = z.strictObject({ v, type: z.literal("cancel"), id });
export const heartbeatSchema = z.strictObject({ v, type: z.literal("heartbeat") });
export const unpairSchema = z.strictObject({ v, type: z.literal("unpair") });

const FROM_EXTENSION = {
  auth: authSchema, pair: pairSchema, grant: grantSchema, grant_end: grantEndSchema, result: resultSchema, event: eventSchema,
  inflight: inflightSchema, heartbeat: heartbeatSchema, unpair: unpairSchema,
} as const;
const FROM_SERVER = {
  challenge: challengeSchema, welcome: welcomeSchema, bound: boundSchema, lease: leaseSchema, lease_end: leaseEndSchema,
  act: actSchema, inflight_query: inflightQuerySchema, cancel: cancelSchema, heartbeat: heartbeatSchema,
} as const;
const PREAUTH = { auth: authSchema, pair: pairSchema } as const;

export type ExtensionFrame = { [K in keyof typeof FROM_EXTENSION]: z.output<(typeof FROM_EXTENSION)[K]> }[keyof typeof FROM_EXTENSION];
export type ServerFrame = { [K in keyof typeof FROM_SERVER]: z.output<(typeof FROM_SERVER)[K]> }[keyof typeof FROM_SERVER];
export type PreAuthFrame = z.output<typeof authSchema> | z.output<typeof pairSchema>;

type Parsed<F> = { ok: true; frame: F } | { ok: false; error: "too_large" | "not_json" | "unknown_type" | "invalid" | "version" };

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

function parseWith<F>(text: string, limit: number, schemas: Readonly<Record<string, z.ZodType>>): Parsed<F> {
  if (text.length > limit || utf8Bytes(text) > limit) return { ok: false, error: "too_large" };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: "not_json" }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid" };
  const { type, v: version } = raw as { type?: unknown; v?: unknown };
  if (version !== PROTOCOL_VERSION) return { ok: false, error: "version" };
  const schema = typeof type === "string" && Object.hasOwn(schemas, type) ? schemas[type] : undefined;
  if (!schema) return { ok: false, error: "unknown_type" };
  const parsed = schema.safeParse(raw);
  return parsed.success ? { ok: true, frame: parsed.data as F } : { ok: false, error: "invalid" };
}

/** A frame the extension sent. Before authentication only `auth` and `pair` exist, and only up to 8 KiB. */
export function parseFrame(text: string, options: { preAuth: true }): Parsed<PreAuthFrame>;
export function parseFrame(text: string, options?: { preAuth?: false }): Parsed<ExtensionFrame>;
export function parseFrame(text: string, options: { preAuth?: boolean } = {}): Parsed<ExtensionFrame> | Parsed<PreAuthFrame> {
  return options.preAuth ? parseWith<PreAuthFrame>(text, MAX_PREAUTH_FRAME_BYTES, PREAUTH) : parseWith<ExtensionFrame>(text, MAX_FRAME_BYTES, FROM_EXTENSION);
}

/** A frame the server sent, as the extension reads it. */
export function parseServerFrame(text: string): Parsed<ServerFrame> {
  return parseWith<ServerFrame>(text, MAX_FRAME_BYTES, FROM_SERVER);
}

/** What is hashed for a pairing code: the SHA-256 (hex) of this prefix and the normalized code is what a pairing signs. */
export const PAIRING_CODE_DOMAIN = "omb-browser-device-code:";

/** A typed code as its canonical letters: upper case, without the dashes and spaces it is shown with. */
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/gu, "");
}

function signingInput(domain: string, parts: readonly string[]): string {
  for (const part of parts) if (!part || part.includes("|")) throw new Error("a signing input field is empty or holds the separator");
  return [domain, ...parts].join("|");
}

/** What a device signs to open its link. `wsOrigin` is the origin the extension dialled, so a signature made for one
 * server is refused by any other. */
export function linkSigningInput(serverId: string, wsOrigin: string, nonce: string, deviceId: string): string {
  return signingInput("omb-link-v1", [serverId, wsOrigin, nonce, deviceId]);
}

/** What a new device signs to pair: proof it holds the private half of the key it presents. */
export function pairSigningInput(serverId: string, wsOrigin: string, nonce: string, codeHash: string): string {
  return signingInput("omb-pair-v1", [serverId, wsOrigin, nonce, codeHash]);
}
