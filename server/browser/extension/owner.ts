// Whether a turn may use a tab the person granted in their own Chrome.
//
// Security invariants:
// - Only an interactive one-on-one turn that answers a line the enrolled person typed. Never a room, a conversation a
//   bot opened, a routine, a webhook, work handed on, or a runtime outside the server.
// - The request's line was typed, in this server process, by the very session that enrolled the device, and so was every
//   line the harness put into the same turn and every line added since. This reads a pin made as a line is stored by the
//   enrolling session's own send request. A stored sender id or send id is never taken as proof of who sent a line: an
//   admin route can place rows that carry any, and anyone who can read a transcript can read a send id.
// - Only the turn the person's send itself started. A later turn that reuses the request (a hand-off's result, a retry,
//   a continuation) is not one the person is watching.
// - Every other user line and every answered card in the conversation carries that session's person key, and the key
//   belongs to a live full-access session and to no session without full access.
// - Identity is `personKey(session)` only. The shared-computer lender key folds every full-access device of a one-person
//   server into one person, which would make a session minted by a program on the server equal to the enrolled one.
import { cloudHomeOwnTurnRefusal, type CloudLendingTurn } from "../../cloud-lending.ts";
import type { TypedSend } from "../../typed-send-scope.ts";

export const EXTERNAL_RUNTIME_GENERATION = "external-runtime";

export type OwnerRefusal = "inactive" | "external" | "room" | "bot-opened" | "automation" | "unproven" | "not-owner" | "someone-else";

export type Turn = { botId: string; threadId: string; generation: string };

export type EnrolledDevice = { principal: string; enrolledSessionId: string };

export type DirectRequest = {
  messageId?: string;
  /** The stored lines the harness put into the turn that this request started: the request's own line, the lines
   * queued with it, and earlier lines the engine had not seen yet and is shown now. */
  lines?: readonly string[];
  generations: ReadonlySet<string>;
  stopped?: boolean;
  automation?: unknown;
  origin?: { kind: string };
};

export interface OwnerDeps {
  /** The turn's internal capability is still the live one. */
  active(turn: Turn): boolean;
  /** The conversation as the lending judge reads it. */
  lendingTurn(turn: Turn): CloudLendingTurn;
  /** The one-on-one request this conversation's turns answer. */
  request(threadId: string): DirectRequest | undefined;
  room(threadId: string): boolean;
  /** Set when a bot opened the conversation. */
  openedBy(botId: string, threadId: string): unknown;
  /** The person keys of the sessions that are live with full access. */
  liveAdminKeys(): ReadonlySet<string>;
  /** The person keys of the live sessions without full access. */
  nonAdminKeys(): ReadonlySet<string>;
  /** The session pinned to this stored line, if it was typed by a signed-in session in this server process. */
  pinned(threadId: string, lineId: string): string | undefined;
  liveAdminSession(sessionId: string): boolean;
}

type StoredLine = { id: string; role: string; sendId?: string; text?: string };

/** Which session typed each stored line, decided once, as the line is stored. */
export interface LinePins {
  stored(threadId: string, line: StoredLine): void;
  /** A stored line was changed in place. */
  changed(threadId: string, line: StoredLine): void;
  /** The conversation was deleted. */
  forget(threadId: string): void;
  of(threadId: string, lineId: string): string | undefined;
}

const MAX_PINNED_THREADS = 2_000;
const MAX_PINS_PER_THREAD = 2_000;

/** Security invariant: a line is pinned to a session only when it is stored while that session's own typed-send request
 * is at work (server/typed-send-scope.ts), carries that request's send id and words, and is the first such line. No
 * record is consulted by send id: a row placed by another route or another request, a button press, an app's message, a
 * line stored later out of a queue, and a line that reuses a send id are never pinned. A pinned line whose words, send
 * id or role change afterwards loses its pin for good, and a deleted conversation's pins go with it. Forgetting a pin
 * (the bounds below) only ever refuses. */
export function createLinePins(deps: { typing(): TypedSend | undefined }): LinePins {
  const threads = new Map<string, Map<string, { session: string; sendId: string; text: string }>>();
  return {
    stored(threadId, line) {
      const send = deps.typing();
      if (!send || send.spent || line.role !== "user" || send.threadId !== threadId || line.sendId !== send.sendId || line.text !== send.text) return;
      send.spent = true;
      let pins = threads.get(threadId);
      if (!pins) {
        threads.set(threadId, pins = new Map());
        if (threads.size > MAX_PINNED_THREADS) threads.delete(threads.keys().next().value!);
      }
      pins.set(line.id, { session: send.session, sendId: send.sendId, text: send.text });
      if (pins.size > MAX_PINS_PER_THREAD) pins.delete(pins.keys().next().value!);
    },
    changed(threadId, line) {
      const pins = threads.get(threadId), pin = pins?.get(line.id);
      if (pin && (line.role !== "user" || line.sendId !== pin.sendId || line.text !== pin.text)) pins!.delete(line.id);
    },
    forget(threadId) {
      threads.delete(threadId);
    },
    of: (threadId, lineId) => threads.get(threadId)?.get(lineId)?.session,
  };
}

const NOT_THE_OWNER = "not-the-owner";

/** Null when the turn may use the device's grants. Checked when a grant is chosen and again before every act. */
export function ownerRefusal(turn: Turn, device: EnrolledDevice, deps: OwnerDeps): OwnerRefusal | null {
  if (!deps.active(turn)) return "inactive";
  if (turn.generation === EXTERNAL_RUNTIME_GENERATION) return "external";
  if (deps.room(turn.threadId)) return "room";
  if (deps.openedBy(turn.botId, turn.threadId)) return "bot-opened";
  const request = deps.request(turn.threadId);
  if (!request?.messageId || request.stopped || !request.generations.has(turn.generation)) return "unproven";
  if (request.automation !== undefined || request.origin?.kind !== "user") return "automation";
  // The first generation of a request is the turn the send started; every later one reuses it.
  if (request.generations.values().next().value !== turn.generation) return "automation";

  const lending = deps.lendingTurn(turn);
  const at = lending.thread.findIndex((candidate) => candidate.id === request.messageId);
  if (at < 0) return "unproven";
  if (!deps.liveAdminSession(device.enrolledSessionId)) return "not-owner";
  const typedByEnroller = (line: { id: string }) => deps.pinned(turn.threadId, line.id) === device.enrolledSessionId;
  const asked = lending.thread[at]!;
  if (asked.role !== "user" || !typedByEnroller(asked)) return "not-owner";
  // Every line the harness says it put into this turn, wherever it sits in the conversation.
  if (!request.lines?.includes(request.messageId)) return "unproven";
  for (const id of request.lines) {
    const line = lending.thread.find((candidate) => candidate.id === id);
    // What a bot or the harness wrote is shown to the engine too; only a person's line says who is asking.
    if (!line || (line.role === "user" && !typedByEnroller(line))) return "not-owner";
  }
  // The lines stored next to the request, and any line added since.
  let from = at;
  while (from > 0 && lending.thread[from - 1]!.role === "user") from -= 1;
  for (const line of lending.thread.slice(from)) {
    if (line.role === "user" && !typedByEnroller(line)) return "not-owner";
  }

  const admins = deps.liveAdminKeys(), others = deps.nonAdminKeys();
  return cloudHomeOwnTurnRefusal({
    ...lending,
    request: { messageId: request.messageId, generations: request.generations },
    generation: turn.generation,
    ownerPerson: (person) => person !== undefined && person === device.principal && admins.has(person) && !others.has(person),
    cardAnswerer: (card) => (card.answeredBy?.kind === "session" && card.answeredBy.person ? card.answeredBy.person : NOT_THE_OWNER),
  });
}
