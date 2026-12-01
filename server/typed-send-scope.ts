// The request in which a signed-in session typed a line, carried to wherever that same request stores the line.
//
// Security invariant: the scope exists only inside the send route's own handling of a typed send (no button press, no
// app's message, no guarded send, no goal), and names the session that made that request. A line is "typed by that
// session" only when it is stored before that request's own work has ended, with the request's send id and words, and
// only the first such line. The scope is spent once such a line is stored and when the request's work ends, whichever
// comes first, so a timer or a turn the request started cannot use it later. Nothing is looked up by send id
// afterwards: a send id or words another request supplies, a line queued and stored later, and a row another route
// places are never inside a live scope.
import { AsyncLocalStorage } from "node:async_hooks";

export type TypedSend = { readonly session: string; readonly threadId: string; readonly sendId: string; readonly text: string; spent: boolean };

const scope = new AsyncLocalStorage<TypedSend>();

/** Runs a send's work as the typed send of `send.session`; with null, as nobody's. */
export function inTypedSend<T>(send: Omit<TypedSend, "spent"> | null, work: () => T): T {
  if (!send) return work();
  const typed: TypedSend = { ...send, spent: false };
  const end = () => { typed.spent = true; };
  let result: T;
  try {
    result = scope.run(typed, work);
  } catch (error) {
    end();
    throw error;
  }
  if (result instanceof Promise) return result.finally(end) as T;
  end();
  return result;
}

/** The typed send whose own request is storing something now, if any. */
export function typedSendInProgress(): TypedSend | undefined {
  return scope.getStore();
}
