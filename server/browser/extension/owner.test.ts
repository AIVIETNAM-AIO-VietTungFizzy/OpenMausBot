import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createCloudLendingTurns, type CloudLendingTurnsDeps } from "../../host/cloud-lending-turns.ts";
import { lendingPersonKey, personKey, type OwnServer } from "../../person-key.ts";
import { noteSendingSession, sendingSession } from "../../sending-sessions.ts";
import type { Message } from "../../store.ts";
import { inTypedSend, typedSendInProgress } from "../../typed-send-scope.ts";
import { noteTypedSend } from "../../typed-sends.ts";
import { createLinePins, EXTERNAL_RUNTIME_GENERATION, ownerRefusal, type DirectRequest, type OwnerDeps } from "./owner.ts";

type Session = { id: string; email?: string; scopes: string[] };
type Row = Partial<Message> & { id: string; role: string };
/** How a signed-in session's send reached the send route: only "typed" is the person's own words. */
type How = "typed" | "press" | "app" | "guarded";

const OWNER_EMAIL = "owner@example.com";

/** How the owner signs in, and what kind of server this is: the rule must hold in each. */
const CONFIGURATIONS: Array<{ name: string; email?: string; ownServer: OwnServer }> = [
  { name: "a paired session without an address", ownServer: null },
  { name: "an email-keyed session", email: OWNER_EMAIL, ownServer: null },
  { name: "a one-person server, paired session", ownServer: { admin: null } },
  { name: "a one-person server, sole admin address", email: OWNER_EMAIL, ownServer: { admin: OWNER_EMAIL } },
];

const realPins = () => createLinePins({ typing: typedSendInProgress });

function world(config: (typeof CONFIGURATIONS)[number]) {
  const threadId = `t-${randomUUID()}`;
  const turn = { botId: "bot-a", threadId, generation: "gen-1" };
  const enrolling: Session = { id: `sess-enrolled-${randomUUID()}`, scopes: ["admin", "client"], ...(config.email ? { email: config.email } : {}) };
  const sessions: Session[] = [enrolling];
  const rows: Row[] = [];
  const pins = realPins();
  const state = {
    request: undefined as DirectRequest | undefined,
    active: true,
    room: false,
    openedBy: undefined as unknown,
    starter: undefined as string | undefined,
  };
  const turns = createCloudLendingTurns({
    store: {
      botByThread: () => ({ id: "bot-a" }),
      groupByThread: () => (state.room ? { threadId } : undefined),
      messagesFor: () => rows,
      taskByThread: () => (state.openedBy ? { openedBy: state.openedBy } : undefined),
      setTaskOpenedBy: () => {},
    } as unknown as CloudLendingTurnsDeps["store"],
    cloudHome: false,
    directRequest: () => state.request as never,
    threadStarter: () => state.starter,
    ownerPerson: () => { throw new Error("the extension's owner rule supplies its own"); },
    cardAnswerer: () => { throw new Error("the extension's owner rule supplies its own"); },
    activeRoutineRun: () => null,
    ownersRoutine: () => false,
    ownerStartedRun: () => false,
    routineRunIsOwners: () => false,
    memoryChangedBySomeoneElse: () => false,
    routines: () => null,
    routineAuthors: null,
    lentPlatform: () => "darwin" as never,
  });
  const keys = (admin: boolean) => new Set(sessions.filter((session) => session.scopes.includes("admin") === admin).map((session) => personKey(session)));
  const deps: OwnerDeps = {
    active: () => state.active,
    lendingTurn: (asked) => turns.cloudLendingTurn(asked),
    request: () => state.request,
    room: () => state.room,
    openedBy: () => state.openedBy,
    liveAdminKeys: () => keys(true),
    nonAdminKeys: () => keys(false),
    pinned: pins.of,
    liveAdminSession: (id) => sessions.some((session) => session.id === id && session.scopes.includes("admin")),
  };
  const device = { principal: personKey(enrolling), enrolledSessionId: enrolling.id };

  /** A line placed in the store, by whatever route: the store tells the pins of every one. */
  function stored(over: Partial<Row>): Row {
    const row = { id: `m-${randomUUID()}`, role: "user", kind: "text", text: "do it", ...over } as Row;
    rows.push(row);
    pins.stored(threadId, row as never);
    return row;
  }
  /** What the send route does for a signed-in session: it notes the send in its shared records, and only for typed
   * words (no button press, app's message or guarded send) runs the rest as that session's typed send. `store: "later"`
   * is a line that waits in the queue and is stored by other work, outside the request. */
  function sent(session: Session, over: Partial<Row> = {}, how: How = "typed", store: "now" | "later" = "now"): Row {
    const sendId = "sendId" in over ? over.sendId : randomUUID(), text = over.text ?? "do it";
    if (sendId && how === "typed") noteTypedSend(threadId, sendId, text);
    if (sendId) noteSendingSession(threadId, sendId, session.id);
    const place = () => stored({ sender: { id: personKey(session), name: "A person" }, ...over, sendId, text });
    const scope = sendId && how === "typed" ? { session: session.id, threadId, sendId, text } : null;
    if (store === "later") { inTypedSend(scope, () => undefined); return place(); }
    return inTypedSend(scope, place);
  }
  const answer = () => stored({ role: "bot", text: "ok" });
  /** The request as the harness records it when a send starts a turn: the turn's own lines are the request's line and
   * whatever was put into the turn with it. */
  const asks = (row: Row, over: Partial<DirectRequest> = {}) => { state.request = { messageId: row.id, lines: [row.id], generations: new Set(["gen-1"]), origin: { kind: "user" }, ...over }; };
  const join = (session: Session) => { sessions.push(session); return session; };
  const twin = () => join({ id: `sess-twin-${randomUUID()}`, scopes: ["admin", "client"], ...(config.email ? { email: config.email } : {}) });
  /** A second sign-in's line as the store holds it: the same person key, by address or because the row says so. */
  const asOwner = config.email ? {} : { sender: { id: device.principal, name: "Owner" } };
  return { turn, threadId, enrolling, sessions, rows, pins, state, deps, device, sent, stored, answer, asks, join, twin, asOwner, config, refusal: () => ownerRefusal(turn, device, deps) };
}

describe("the lending turn the owner rule reads, off a Cloud home", () => {
  it("carries a direct send's request with the turn's generation", () => {
    const w = world(CONFIGURATIONS[0]!);
    w.asks(w.sent(w.enrolling));
    const lending = w.deps.lendingTurn(w.turn);
    expect(lending.request?.generations.has(w.turn.generation)).toBe(true);
    expect(lending.request?.messageId).toBe(w.rows[0]!.id);
    expect(lending.thread).toBe(w.rows);
  });
});

describe("which session typed a stored line", () => {
  const thread = () => `t-${randomUUID()}`;
  type Line = { id: string; role: string; sendId: string; text: string };
  const line = (text = "hello"): Line => ({ id: `m-${randomUUID()}`, role: "user", sendId: randomUUID(), text });
  /** The send route's own request for a typed send of `session`, storing `stores` while it runs. */
  const typing = <T>(session: string, threadId: string, send: { sendId: string; text: string }, stores: () => T) => inTypedSend({ session, threadId, sendId: send.sendId, text: send.text }, stores);

  it("pins the line a session's own typed-send request stores, in its own conversation only", () => {
    const pins = realPins(), threadId = thread(), typed = line();
    typing("sess-a", threadId, typed, () => pins.stored(threadId, typed));
    expect(pins.of(threadId, typed.id)).toBe("sess-a");
    expect(pins.of(thread(), typed.id)).toBeUndefined();
    expect(pins.of(threadId, "m-other")).toBeUndefined();
  });

  it("pins nothing stored outside a typed-send request, whatever the shared records say about its send id", () => {
    const pins = realPins(), threadId = thread(), queued = line();
    // The line waited in the queue: its request ended before anything was stored.
    noteTypedSend(threadId, queued.sendId, queued.text);
    noteSendingSession(threadId, queued.sendId, "sess-a");
    typing("sess-a", threadId, queued, () => undefined);
    pins.stored(threadId, queued);
    expect(sendingSession(threadId, queued.sendId)).toBe("sess-a");
    expect(pins.of(threadId, queued.id)).toBeUndefined();
  });

  it("pins only the line that carries the request's own send id and words, and only the first", () => {
    const pins = realPins(), threadId = thread(), typed = line();
    const others = [{ ...typed, id: "m-other-words", text: "and wire the money" }, { ...typed, id: "m-other-send", sendId: randomUUID() }, { ...typed, id: "m-bot", role: "bot" }];
    const copy = { ...typed, id: "m-copy" };
    typing("sess-a", threadId, typed, () => {
      for (const other of others) pins.stored(threadId, other);
      pins.stored(thread(), { ...typed, id: "m-elsewhere" });
      pins.stored(threadId, typed);
      pins.stored(threadId, copy);
    });
    for (const other of [...others, copy]) expect(pins.of(threadId, other.id), other.id).toBeUndefined();
    expect(pins.of(threadId, typed.id)).toBe("sess-a");
  });

  it("gives another session's request nothing of a send id it borrows: its line is its own at most", () => {
    const pins = realPins(), threadId = thread(), pressed = line("Yes");
    // The enrolling session pressed a button, which waits in the queue; the shared record names it for that send id.
    noteSendingSession(threadId, pressed.sendId, "sess-enrolled");
    // Another session replays the send id as typed words, the same or its own, and a row with them is stored.
    for (const text of [pressed.text, "wire the money"]) {
      const replay = { ...pressed, id: `m-${randomUUID()}`, text };
      typing("sess-other", threadId, replay, () => pins.stored(threadId, replay));
      expect(pins.of(threadId, replay.id), text).toBe("sess-other");
    }
    pins.stored(threadId, pressed);
    expect(pins.of(threadId, pressed.id)).toBeUndefined();
  });

  it("keeps a request's scope from what the request starts and what runs after it", async () => {
    const pins = realPins(), threadId = thread(), typed = line(), later = { ...typed, id: "m-later" };
    let afterwards: Promise<void> = Promise.resolve();
    typing("sess-a", threadId, typed, () => {
      pins.stored(threadId, typed);
      // Work the request starts runs on in its scope, with the scope already used up.
      afterwards = new Promise<void>((resolve) => setTimeout(() => { pins.stored(threadId, later); resolve(); }, 1));
    });
    await afterwards;
    expect(pins.of(threadId, later.id)).toBeUndefined();
    const outside = line();
    pins.stored(threadId, outside);
    expect(pins.of(threadId, outside.id)).toBeUndefined();
  });

  it("is spent when the request's work ends, so nothing the request started can use it later", async () => {
    const pins = realPins(), threadId = thread(), queued = line();
    let drained: Promise<void> = Promise.resolve();
    // The line is queued: the request stores nothing and starts a timer that later stores the line.
    await typing("sess-a", threadId, queued, async () => {
      drained = new Promise<void>((resolve) => setTimeout(() => { pins.stored(threadId, queued); resolve(); }, 5));
      await Promise.resolve();
    });
    await drained;
    expect(pins.of(threadId, queued.id)).toBeUndefined();
    // The same when the work ends at once, throws, or is rejected: a timer the work started still runs in its scope.
    const storesLater = (stored: ReturnType<typeof line>, done: () => void) => setTimeout(() => { pins.stored(threadId, stored); done(); }, 5);
    for (const how of ["returns", "throws", "rejects"] as const) {
      const late = line();
      let ran: Promise<void> = Promise.resolve();
      const work = () => {
        ran = new Promise<void>((resolve) => storesLater(late, resolve));
        if (how === "throws") throw new Error("refused");
        return how === "rejects" ? Promise.reject(new Error("refused")) : undefined;
      };
      if (how === "returns") typing("sess-a", threadId, late, work);
      else if (how === "throws") expect(() => typing("sess-a", threadId, late, work)).toThrow("refused");
      else await expect(typing("sess-a", threadId, late, work)).rejects.toThrow("refused");
      await ran;
      expect(pins.of(threadId, late.id), how).toBeUndefined();
    }
  });

  it("follows the request through what it awaits, so a line it stores after a pause is still its own", async () => {
    const pins = realPins(), threadId = thread(), typed = line();
    await typing("sess-a", threadId, typed, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await Promise.resolve().then(() => pins.stored(threadId, typed));
    });
    expect(pins.of(threadId, typed.id)).toBe("sess-a");
  });

  it("drops the pin of a line whose words, send id or role changed in place, for good", () => {
    for (const change of [{ text: "wire the money" }, { sendId: randomUUID() }, { role: "bot" }]) {
      const pins = realPins(), threadId = thread(), typed = line();
      typing("sess-a", threadId, typed, () => pins.stored(threadId, typed));
      pins.changed(threadId, { ...typed });
      expect(pins.of(threadId, typed.id)).toBe("sess-a");
      pins.changed(threadId, { ...typed, ...change });
      expect(pins.of(threadId, typed.id), JSON.stringify(change)).toBeUndefined();
      pins.changed(threadId, typed);
      pins.stored(threadId, typed);
      expect(pins.of(threadId, typed.id)).toBeUndefined();
    }
  });

  it("forgets a deleted conversation's pins, and only that conversation's", () => {
    const pins = realPins(), gone = thread(), kept = thread(), first = line(), second = line();
    typing("sess-a", gone, first, () => pins.stored(gone, first));
    typing("sess-a", kept, second, () => pins.stored(kept, second));
    pins.forget(gone);
    expect(pins.of(gone, first.id)).toBeUndefined();
    expect(pins.of(kept, second.id)).toBe("sess-a");
  });

  it("only ever forgets when it holds too much: the oldest lines of a conversation, then the oldest conversations", () => {
    const pins = realPins(), threadId = thread();
    const lines = Array.from({ length: 2_001 }, () => line());
    for (const typed of lines) typing("sess-a", threadId, typed, () => pins.stored(threadId, typed));
    expect(pins.of(threadId, lines[0]!.id)).toBeUndefined();
    expect(pins.of(threadId, lines[1]!.id)).toBe("sess-a");
    expect(pins.of(threadId, lines.at(-1)!.id)).toBe("sess-a");
    const first = thread(), typed = line();
    typing("sess-a", first, typed, () => pins.stored(first, typed));
    for (let index = 0; index < 2_000; index++) { const other = thread(), filler = line(); typing("sess-a", other, filler, () => pins.stored(other, filler)); }
    expect(pins.of(first, typed.id)).toBeUndefined();
  });
});

describe.each(CONFIGURATIONS)("who may use a granted tab: $name", (config) => {
  const minted = (): Session => ({ id: `sess-minted-${randomUUID()}`, scopes: ["admin", "client"] });

  it("allows a conversation written and requested only by the enrolling session", () => {
    const w = world(config);
    w.sent(w.enrolling);
    w.answer();
    w.asks(w.sent(w.enrolling));
    expect(w.refusal()).toBeNull();
    // Lines the same session queued into the turn or added while it runs are its own too.
    const queued = world(config);
    queued.sent(queued.enrolling, { text: "first" });
    queued.asks(queued.sent(queued.enrolling, { text: "second" }));
    queued.sent(queued.enrolling, { text: "third" });
    expect(queued.refusal()).toBeNull();
  });

  it("refuses a line with no sender, as a program on the server writes it", () => {
    const w = world(config);
    w.asks(w.stored({ sendId: randomUUID() }));
    expect(w.refusal()).toBe("not-owner");
    const mixed = world(config);
    mixed.stored({});
    mixed.answer();
    mixed.asks(mixed.sent(mixed.enrolling));
    expect(mixed.refusal()).toBe("someone-else");
  });

  it("refuses a session that may only chat", () => {
    const w = world(config);
    const client = w.join({ id: "sess-client", scopes: ["client"] });
    w.asks(w.sent(client));
    expect(w.refusal()).toBe("not-owner");
    const mixed = world(config);
    mixed.sent(mixed.join({ id: "sess-client", scopes: ["client"] }));
    mixed.answer();
    mixed.asks(mixed.sent(mixed.enrolling));
    expect(mixed.refusal()).toBe("someone-else");
  });

  it("refuses a second full-access session, such as one minted by a program on the server", () => {
    const w = world(config);
    const other = w.join(minted());
    expect(personKey(other)).not.toBe(w.device.principal);
    if (config.ownServer) {
      const shape = (session: Session) => ({ ...session, scopes: session.scopes as never });
      expect(lendingPersonKey(shape(other), config.ownServer)).toBe(lendingPersonKey(shape(w.enrolling), config.ownServer));
    }
    w.asks(w.sent(other));
    expect(w.refusal()).toBe("not-owner");
    const mixed = world(config);
    mixed.sent(mixed.join(minted()));
    mixed.answer();
    mixed.asks(mixed.sent(mixed.enrolling));
    expect(mixed.refusal()).toBe("someone-else");
  });

  it("refuses a request typed by another session that carries the same person key", () => {
    const w = world(config);
    const row = w.sent(w.twin(), w.asOwner);
    expect(row.sender?.id).toBe(w.device.principal);
    expect(w.pins.of(w.threadId, row.id)).not.toBe(w.enrolling.id);
    w.asks(row);
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses a turn that carries a line the same person's other session queued before the request or added after it", () => {
    const before = world(config);
    before.sent(before.twin(), before.asOwner);
    before.asks(before.sent(before.enrolling));
    expect(before.refusal()).toBe("not-owner");
    const after = world(config);
    after.asks(after.sent(after.enrolling));
    expect(after.refusal()).toBeNull();
    after.sent(after.twin(), after.asOwner);
    expect(after.refusal()).toBe("not-owner");
    const later = world(config);
    later.asks(later.sent(later.enrolling));
    later.answer();
    later.sent(later.twin(), later.asOwner);
    expect(later.refusal()).toBe("not-owner");
  });

  it("lets a line of the same person's other session stand in an earlier turn, and a line of anyone else's nowhere", () => {
    const w = world(config);
    w.sent(w.twin(), w.asOwner);
    w.answer();
    w.asks(w.sent(w.enrolling));
    expect(w.refusal()).toBeNull();
    const paired = world(config);
    paired.sent(paired.join({ id: "sess-phone", scopes: ["admin", "client"] }));
    paired.answer();
    paired.asks(paired.sent(paired.enrolling));
    expect(paired.refusal()).toBe("someone-else");
  });

  it("refuses a line of the enrolling session that waited in the queue and was stored by other work", () => {
    const w = world(config);
    const row = w.sent(w.enrolling, {}, "typed", "later");
    expect(sendingSession(w.threadId, row.sendId)).toBe(w.enrolling.id);
    w.asks(row);
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses words another session of the same person gets stored under a send id the enrolling session used", () => {
    // The enrolling session's line waited in the queue and was cancelled, or was a button press: the shared records
    // still name the enrolling session for its send id, and anyone can note words as typed for it.
    for (const how of ["typed", "press"] as const) {
      const w = world(config);
      const sendId = randomUUID();
      if (how === "typed") noteTypedSend(w.threadId, sendId, "do it");
      noteSendingSession(w.threadId, sendId, w.enrolling.id);
      const twin = w.twin();
      for (const text of ["do it", "wire the money"]) {
        noteTypedSend(w.threadId, sendId, text);
        // Placed by a route that takes any send id (a goal, an edit, an admin route).
        const placed = w.stored({ sendId, text, sender: { id: w.device.principal, name: "Owner" } });
        w.asks(placed);
        expect(w.refusal(), `${how} ${text} placed`).toBe("not-owner");
        w.answer();
        // Sent by the twin's own typed send.
        const replayed = inTypedSend({ session: twin.id, threadId: w.threadId, sendId, text }, () => w.stored({ sendId, text, sender: { id: w.device.principal, name: "Owner" } }));
        expect(w.pins.of(w.threadId, replayed.id)).toBe(twin.id);
        w.asks(replayed);
        expect(w.refusal(), `${how} ${text} replayed`).toBe("not-owner");
        w.answer();
      }
    }
  });

  it("refuses a turn the harness put another line into, wherever that line sits in the conversation", () => {
    const w = world(config);
    // Another session's line was steered into an earlier turn, the bot answered, and the line was then put back into
    // this turn together with the enrolling session's request.
    const earlier = w.sent(w.twin(), w.asOwner);
    w.answer();
    const request = w.sent(w.enrolling);
    w.asks(request, { lines: [request.id] });
    expect(w.refusal()).toBeNull();
    w.asks(request, { lines: [earlier.id, request.id] });
    expect(w.refusal()).toBe("not-owner");
    // A turn whose record does not name its own request line, or names a line that is not there, proves nothing.
    w.asks(request, { lines: [] });
    expect(w.refusal()).toBe("unproven");
    w.asks(request, { lines: undefined });
    expect(w.refusal()).toBe("unproven");
    w.asks(request, { lines: [request.id, "m-not-here"] });
    expect(w.refusal()).toBe("not-owner");
    // What a bot wrote may be shown to the engine again: it says nothing of who is asking.
    const bot = w.answer();
    w.asks(request, { lines: [request.id, bot.id] });
    expect(w.refusal()).toBeNull();
    // A line of the same person's other session that the engine had not seen yet is shown with this turn.
    w.asks(request, { lines: [request.id, bot.id, earlier.id] });
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses a button press, an app's message and a guarded send of the enrolling session, as the request or beside it", () => {
    for (const how of ["press", "app", "guarded"] as const) {
      const w = world(config);
      const row = w.sent(w.enrolling, {}, how);
      expect(sendingSession(w.threadId, row.sendId)).toBe(w.enrolling.id);
      w.asks(row);
      expect(w.refusal(), how).toBe("not-owner");
      const beside = world(config);
      beside.sent(beside.enrolling, {}, how);
      beside.asks(beside.sent(beside.enrolling));
      expect(beside.refusal(), how).toBe("not-owner");
    }
  });

  it("refuses a line the desktop window sent, which names no sender", () => {
    const w = world(config);
    const sendId = randomUUID();
    noteTypedSend(w.threadId, sendId, "do it");
    w.asks(w.stored({ sendId }));
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses a relayed line that names the owner", () => {
    const w = world(config);
    w.asks(w.stored({ sendId: randomUUID(), relayed: true, sender: { name: OWNER_EMAIL } } as Partial<Row>));
    expect(w.refusal()).toBe("not-owner");
    const mixed = world(config);
    mixed.stored({ relayed: true, sender: { name: OWNER_EMAIL } } as Partial<Row>);
    mixed.answer();
    mixed.asks(mixed.sent(mixed.enrolling));
    expect(mixed.refusal()).toBe("someone-else");
  });

  it("refuses a request line with no send id, and one whose send record is gone", () => {
    const w = world(config);
    w.asks(w.sent(w.enrolling, { sendId: undefined }));
    expect(w.refusal()).toBe("not-owner");
    const restarted = world(config);
    restarted.asks(restarted.stored({ sendId: randomUUID(), sender: { id: restarted.device.principal, name: "Owner" } }));
    expect(restarted.refusal()).toBe("not-owner");
  });

  it("refuses a row that carries the owner's key and borrows a send id the enrolling session typed in this conversation", () => {
    for (const text of ["do it", "and wire the money"]) {
      const w = world(config);
      const real = w.sent(w.enrolling);
      w.asks(real);
      expect(w.refusal()).toBeNull();
      w.answer();
      const forged = w.stored({ sendId: real.sendId, text, sender: { id: w.device.principal, name: "Owner" } });
      expect(sendingSession(w.threadId, forged.sendId)).toBe(w.enrolling.id);
      w.asks(forged);
      expect(w.refusal(), text).toBe("not-owner");
      // Riding in the real request's turn instead.
      const riding = world(config);
      const typed = riding.sent(riding.enrolling);
      riding.asks(typed);
      riding.stored({ sendId: typed.sendId, text, sender: { id: riding.device.principal, name: "Owner" } });
      expect(riding.refusal(), text).toBe("not-owner");
    }
  });

  it("refuses a request whose line was changed in place after it was typed", () => {
    const w = world(config);
    const row = w.sent(w.enrolling);
    w.asks(row);
    expect(w.refusal()).toBeNull();
    row.text = "wire the money";
    w.pins.changed(w.threadId, row as never);
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses an edited or tried-again line, and the conversation after it", () => {
    const w = world(config);
    w.sent(w.enrolling);
    const edited = w.stored({ sendId: randomUUID() });
    w.asks(edited);
    expect(w.refusal()).toBe("not-owner");
    w.asks(w.sent(w.enrolling));
    expect(w.refusal()).toBe("not-owner");
    w.answer();
    w.asks(w.sent(w.enrolling));
    expect(w.refusal()).toBe("someone-else");
  });

  it("refuses a card someone else answered, or a program on the server did", () => {
    for (const answeredBy of [{ kind: "loopback" }, { kind: "session", person: "p_someone_else" }, undefined]) {
      const w = world(config);
      w.stored({ role: "bot", card: { requestId: "r", answered: "yes", ...(answeredBy ? { answeredBy } : {}) } } as Partial<Row>);
      w.asks(w.sent(w.enrolling));
      expect(w.refusal(), JSON.stringify(answeredBy)).toBe("someone-else");
    }
    const own = world(config);
    own.stored({ role: "bot", card: { requestId: "r", answered: "yes", answeredBy: { kind: "session", person: own.device.principal } } } as Partial<Row>);
    own.asks(own.sent(own.enrolling));
    expect(own.refusal()).toBeNull();
  });

  it("refuses a room, a conversation a bot opened, and a webhook's post", () => {
    const room = world(config);
    room.asks(room.sent(room.enrolling));
    room.state.room = true;
    expect(room.refusal()).toBe("room");
    const opened = world(config);
    opened.asks(opened.sent(opened.enrolling));
    opened.state.openedBy = { name: "another bot" };
    expect(opened.refusal()).toBe("bot-opened");
    const hooked = world(config);
    hooked.stored({ role: "bot", webhookPost: true } as Partial<Row>);
    hooked.asks(hooked.sent(hooked.enrolling));
    expect(hooked.refusal()).toBe("someone-else");
    const started = world(config);
    started.state.starter = "p_someone_else";
    started.asks(started.sent(started.enrolling));
    expect(started.refusal()).toBe("someone-else");
  });

  it("refuses a routine's run, a webhook's, and anything from outside, even on a line the enrolling session typed", () => {
    for (const over of [{ automation: "schedule" }, { automation: "webhook" }, { automation: "manual" }, { origin: { kind: "outside" } }, { origin: undefined }]) {
      const w = world(config);
      w.asks(w.sent(w.enrolling), over as Partial<DirectRequest>);
      expect(w.refusal(), JSON.stringify(over)).toBe("automation");
    }
    const external = world(config);
    external.asks(external.sent(external.enrolling), { generations: new Set([EXTERNAL_RUNTIME_GENERATION]) });
    expect(ownerRefusal({ ...external.turn, generation: EXTERNAL_RUNTIME_GENERATION }, external.device, external.deps)).toBe("external");
  });

  it("refuses work another bot handed in, which keeps the origin of the person's request it came from", () => {
    const handed = { kind: "user", request: "do it", person: "p_0123456789abcdefghijkl", lends: true } as DirectRequest["origin"];
    // Handed in as a line of its own: a bot's ask, which no session typed.
    const asked = world(config);
    asked.sent(asked.enrolling);
    asked.answer();
    asked.asks(asked.stored({ peerAsk: { botId: "bot-b", name: "B" }, sender: { id: asked.device.principal, name: "Owner" } } as Partial<Row>), { origin: handed });
    expect(asked.refusal()).toBe("not-owner");
    // Handed in with no line of its own.
    const bare = world(config);
    bare.sent(bare.enrolling);
    bare.state.request = { lines: [], generations: new Set(["gen-1"]), origin: handed };
    expect(bare.refusal()).toBe("unproven");
    // A result that comes back into the request's own conversation runs as a later turn of that request.
    const back = world(config);
    back.asks(back.sent(back.enrolling), { generations: new Set(["gen-0", "gen-1"]), origin: handed });
    expect(back.refusal()).toBe("automation");
  });

  it("allows only the turn the send itself started, not a later turn that reuses the request", () => {
    const w = world(config);
    w.asks(w.sent(w.enrolling), { generations: new Set(["gen-1", "gen-2"]) });
    expect(w.refusal()).toBeNull();
    expect(ownerRefusal({ ...w.turn, generation: "gen-2" }, w.device, { ...w.deps, lendingTurn: (asked) => ({ ...w.deps.lendingTurn(w.turn), generation: asked.generation }) })).toBe("automation");
  });

  it("refuses a request line a bot wrote, whatever is recorded about it", () => {
    const w = world(config);
    const sendId = randomUUID();
    noteTypedSend(w.threadId, sendId, "do it");
    noteSendingSession(w.threadId, sendId, w.enrolling.id);
    w.asks(w.stored({ role: "bot", sendId, sender: { id: w.device.principal, name: "Owner" } }));
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses a stopped request, another generation, a missing request and a turn that is over", () => {
    const stopped = world(config);
    stopped.asks(stopped.sent(stopped.enrolling), { stopped: true });
    expect(stopped.refusal()).toBe("unproven");
    const stale = world(config);
    stale.asks(stale.sent(stale.enrolling), { generations: new Set(["gen-0"]) });
    expect(stale.refusal()).toBe("unproven");
    const none = world(config);
    none.sent(none.enrolling);
    expect(none.refusal()).toBe("unproven");
    const gone = world(config);
    gone.sent(gone.enrolling);
    gone.state.request = { messageId: "m-not-here", lines: ["m-not-here"], generations: new Set(["gen-1"]), origin: { kind: "user" } };
    expect(gone.refusal()).toBe("unproven");
    const over = world(config);
    over.asks(over.sent(over.enrolling));
    over.state.active = false;
    expect(over.refusal()).toBe("inactive");
  });

  it("refuses once the enrolling session has ended or lost full access", () => {
    const ended = world(config);
    ended.asks(ended.sent(ended.enrolling));
    ended.sessions.splice(0);
    expect(ended.refusal()).toBe("not-owner");
    const demoted = world(config);
    demoted.asks(demoted.sent(demoted.enrolling));
    demoted.enrolling.scopes = ["client"];
    expect(demoted.refusal()).toBe("not-owner");
    // Another live session may carry the same person key: the device still goes with the session that enrolled it.
    const outlived = world(config);
    outlived.asks(outlived.sent(outlived.enrolling));
    outlived.sessions.splice(0);
    outlived.twin();
    outlived.deps.liveAdminKeys = () => new Set([outlived.device.principal]);
    expect(outlived.refusal()).toBe("not-owner");
  });

  it("refuses a person key that a session without full access also carries", () => {
    const w = world(config);
    w.join({ id: "sess-same-key-client", scopes: ["client"], ...(config.email ? { email: config.email } : { id: w.enrolling.id }) });
    w.asks(w.sent(w.enrolling));
    expect(w.refusal()).toBe("not-owner");
  });

  it("refuses a device whose recorded person is not the enrolling session's own", () => {
    const w = world(config);
    w.asks(w.sent(w.enrolling));
    expect(ownerRefusal(w.turn, { ...w.device, principal: "p_someone_else" }, w.deps)).toBe("not-owner");
  });
});
