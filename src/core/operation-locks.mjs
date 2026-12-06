import { randomUUID } from "node:crypto";
import { requireCondition } from "../shared/errors.mjs";
import { OPERATION } from "../shared/token-operation.mjs";

/** Bounded, memory-only entity leases. The feature adapter supplies current permission/context validation.
 * No lease or connection capability is saved in a world snapshot. */
export class OperationLocks {
  /** @param {Function} valid Rechecks an adapter's captured context. @param {Function} now Trusted millisecond clock, replaceable in tests. */
  constructor(valid, now = Date.now) {
    this.valid = valid; // Owning authority validates every context before use.
    this.now = now; // Server time, never supplied by a browser.
    this.entries = new Map(); // Entity key to one exclusive lease and its expiry timer.
  }
  sweep() {
    for (const [key, lease] of this.entries)
      if (lease.expiresAt <= this.now() || !this.valid(lease.context)) this.release(key);
    // key/lease are transient entity ownership; invalidated grants/navigation cannot be revived.
  }
  /** @param {string} key Namespaced scene/entity key. @param {object} context Adapter-owned immutable operation context. */
  acquire(key, context) {
    this.sweep();
    requireCondition(!this.entries.has(key), "OPERATION_LOCKED");
    requireCondition(this.entries.size < OPERATION.maximumLocks, "CAPACITY");
    const lease = {
      id: randomUUID(),
      context,
      expiresAt: this.now() + OPERATION.leaseMs,
      timer: null,
    }; // Opaque capability is returned only to its authenticated owner.
    lease.timer = setTimeout(() => this.release(key), OPERATION.leaseMs);
    lease.timer.unref();
    this.entries.set(key, lease);
    return { lockId: lease.id, leaseMs: OPERATION.leaseMs };
  }
  /** @param {string} key Entity key. @param {string} id Opaque lease ID. @param {string} owner Authenticated connection ID. @param {string} operation Optional required operation kind. */
  require(key, id, owner, operation) {
    this.sweep();
    const lease = this.entries.get(key); // Never accept another user's ID or a previous lease for this entity.
    requireCondition(
      lease &&
        lease.id === id &&
        lease.context.owner === owner &&
        (!operation || lease.context.operation === operation),
      "OPERATION_EXPIRED",
    );
    return lease;
  }
  /** @param {string} key Entity whose timer and lease are both owned here. */
  release(key) {
    clearTimeout(this.entries.get(key)?.timer);
    this.entries.delete(key);
  }
  /** @param {string} owner Authenticated connection starting a new scene load. */
  releaseOwner(owner) {
    for (const [key, lease] of this.entries) if (lease.context.owner === owner) this.release(key); // key/lease belong to this connection only.
  }
  clear() {
    for (const key of this.entries.keys()) this.release(key); // key releases every timer on reset/GM close.
  }
}
