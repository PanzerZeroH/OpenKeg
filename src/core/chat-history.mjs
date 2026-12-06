import { randomUUID } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import { CHAT } from "../shared/chat.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { nextRevision } from "../shared/validation.mjs";

/** Fixed ring belongs only to the current authority world; no filesystem capability. */
export class ChatHistory {
  /** @param {Function} now Trusted monotonic clock, replaceable only by core tests. */
  constructor(now = () => performance.now()) {
    this.now = now; // Monotonic milliseconds, independent of user/browser wall clocks.
    this.clear();
  }
  /** Release all retained text and throttles on world reset or room close. */
  clear() {
    this.ring = new Array(LIMITS.chatHistory); // Fixed capacity, overwritten entries lose all owner references.
    this.start = 0; // Oldest retained slot.
    this.length = 0; // Current occupied slot count.
    this.revision = "1"; // Empty-stream baseline; each new submission increments once.
    this.rates = new Map(); // At most one bounded timestamp list per connected capability.
    this.latest = null; // Last committed entry, consumed synchronously by RoomSync publication.
  }
  /** @param {string} connectionId Departing identity; public history is intentionally retained. */
  disconnect(connectionId) {
    this.rates.delete(connectionId);
  }
  /** Called only after envelope/authentication/dedup checks; no awaits between validation and commit.
   * @param {object} session Trusted identity and role. @param {string} senderName Server-owned display name.
   * @param {string} text Already validated plain text.
   */
  append(session, senderName, text) {
    const now = this.now(); // One monotonic observation for this atomic rate decision.
    const recent = (this.rates.get(session.connectionId) ?? []).filter(
      (time) => time > now - CHAT.windowMs,
    ); // time is an accepted send timestamp.
    requireCondition(recent.length < CHAT.messagesPerWindow, "CHAT_RATE");
    const revision = nextRevision(this.revision); // Overflow checked before changing ring or throttle.
    const entry = Object.freeze({
      messageId: randomUUID(),
      revision,
      senderId: session.connectionId,
      senderName,
      senderRole: session.role,
      text,
    }); // Caller cannot choose sender, identity, order or results.
    if (this.length === LIMITS.chatHistory) {
      this.ring[this.start] = entry;
      this.start = (this.start + 1) % LIMITS.chatHistory;
    } else {
      this.ring[(this.start + this.length) % LIMITS.chatHistory] = entry;
      this.length++;
    }
    recent.push(now);
    this.rates.set(session.connectionId, recent);
    this.revision = revision;
    this.latest = entry;
    return entry;
  }
  /** New array captures an immutable baseline; later ring overwrites cannot alter an in-flight snapshot. */
  snapshot() {
    return {
      revision: this.revision,
      entries: Array.from(
        { length: this.length },
        (_, index) => this.ring[(this.start + index) % LIMITS.chatHistory],
      ),
    }; // _ is unused array value; index is chronological ring offset.
  }
}
