import { requireCondition } from "../shared/errors.mjs";
import { SYNC } from "../shared/sync-policy.mjs";

/** Each feature registers its own synchronous release action. Persistent data is never cleared here. */
export class RoomLifecycle {
  constructor() {
    this.handlers = new Set(); // Bounded registrations owned by this room/core lifetime.
    this.failures = 0; // Diagnostics count only, never private data or exception strings.
  }
  /** @param {Function} release Receives disconnect/reset/close plus connection/world identity; must release synchronously. */
  register(release) {
    requireCondition(typeof release === "function" && this.handlers.size < SYNC.cleanupHandlers);
    this.handlers.add(release);
    return () => this.handlers.delete(release);
  }
  /** @param {object} event Validated owner-generated lifetime change; no remote callback code. */
  emit(event) {
    for (const release of this.handlers) {
      // release owns a feature's grants, locks, work, cache or UI subscriptions.
      try {
        release(Object.freeze({ ...event }));
      } catch {
        this.failures++;
      } // One defective feature must not prevent other cleanup.
    }
    if (event.type === "close") this.handlers.clear();
  }
}
