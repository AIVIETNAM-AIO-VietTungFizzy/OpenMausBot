// Which turn may use a grant. One lease per grant, in memory only: after a restart there is none.
//
// Security invariant: a grant passes to another turn only when its holder's turn is over and no act of that holder is
// still on its way, so two turns never act in one tab. A write whose outcome is unknown does not hold the lease: the hub
// holds further writes instead, for whichever turn comes next, until a snapshot settles it.
import { randomBytes } from "node:crypto";

export type Holder = { botId: string; threadId: string; generation: string };

type Lease = { leaseId: string; grantId: string; holder: Holder };

const sameHolder = (a: Holder, b: Holder) => a.botId === b.botId && a.threadId === b.threadId && a.generation === b.generation;

export class GrantLeases {
  readonly #byGrant = new Map<string, Lease>();
  readonly #active: (holder: Holder) => boolean;
  readonly #inFlight: (grantId: string) => boolean;

  constructor(deps: { active: (holder: Holder) => boolean; inFlight: (grantId: string) => boolean }) {
    this.#active = deps.active;
    this.#inFlight = deps.inFlight;
  }

  acquire(grantId: string, holder: Holder): { ok: true; leaseId: string; fresh: boolean } | { ok: false; code: "busy" } {
    const held = this.#byGrant.get(grantId);
    if (held && sameHolder(held.holder, holder)) return { ok: true, leaseId: held.leaseId, fresh: false };
    if (held && (this.#active(held.holder) || this.#inFlight(grantId))) return { ok: false, code: "busy" };
    const lease: Lease = { leaseId: `le_${randomBytes(12).toString("base64url")}`, grantId, holder };
    this.#byGrant.set(grantId, lease);
    return { ok: true, leaseId: lease.leaseId, fresh: true };
  }

  holder(grantId: string): (Holder & { leaseId: string }) | null {
    const held = this.#byGrant.get(grantId);
    return held ? { ...held.holder, leaseId: held.leaseId } : null;
  }

  release(leaseId: string): void {
    for (const [grantId, lease] of this.#byGrant) if (lease.leaseId === leaseId) this.#byGrant.delete(grantId);
  }

  /** The grant ended, or its link did: whatever held it holds nothing. */
  drop(grantId: string): string | null {
    const held = this.#byGrant.get(grantId);
    this.#byGrant.delete(grantId);
    return held?.leaseId ?? null;
  }

  /** Releases every lease whose turn is over with no act on its way, and says which. */
  sweep(): Array<{ leaseId: string; grantId: string }> {
    const released: Array<{ leaseId: string; grantId: string }> = [];
    for (const [grantId, lease] of this.#byGrant) {
      if (this.#active(lease.holder) || this.#inFlight(grantId)) continue;
      this.#byGrant.delete(grantId);
      released.push({ leaseId: lease.leaseId, grantId });
    }
    return released;
  }
}
