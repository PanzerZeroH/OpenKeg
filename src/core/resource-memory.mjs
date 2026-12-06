import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Single-room compressed LRU. Ownership moves into this table after hash verification; leases prevent eviction. */
export class ResourceMemory {
  /** @param {number} maximum Byte capacity; production uses the fixed 128 MB default. */
  constructor(maximum = LIMITS.playerCacheBytes) {
    this.maximum = maximum; // Tests may reduce the capacity to exercise eviction without huge fixtures.
    this.entries = new Map(); // Insertion order is LRU; each entry owns one buffer and a lease count.
    this.bytes = 0; // Includes pinned verified bytes; receiving staging belongs to ResourceReceiver.
  }
  /** @param {string} hash Verified content address. @param {Buffer} bytes Ownership is transferred, not copied. */
  put(hash, bytes, sourceBytes = bytes.length, category = null) {
    // sourceBytes binds the wire descriptor; category binds validation after safe PNG reconstruction.
    if (this.entries.has(hash)) {
      if (this.entries.get(hash).bytes !== bytes) bytes.fill(0);
      return;
    }
    requireCondition(bytes.length <= this.maximum, "CAPACITY");
    for (const [key, entry] of this.entries) {
      // key/entry identify the oldest unleased buffer; leased decode/HTTP consumers cannot be evicted.
      if (this.bytes + bytes.length <= this.maximum) break;
      if (entry.refs) continue;
      this.entries.delete(key);
      this.bytes -= entry.bytes.length;
      entry.bytes.fill(0);
    }
    requireCondition(this.bytes + bytes.length <= this.maximum, "BUSY");
    this.entries.set(hash, { bytes, sourceBytes, category, refs: 0 });
    this.bytes += bytes.length;
  }
  /** @param {string} hash Content address; callers must revalidate permission even on a cache hit. */
  acquire(hash) {
    const entry = this.entries.get(hash); // Borrowed bytes remain immutable until release.
    if (!entry) return null;
    this.entries.delete(hash);
    this.entries.set(hash, entry);
    entry.refs++;
    let released = false; // Idempotent release supports HTTP close/finish races.
    return {
      bytes: entry.bytes,
      sourceBytes: entry.sourceBytes,
      category: entry.category,
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
      },
    };
  }
  /** @param {string} hash Revoked content identity; wipe even currently pinned bytes. */
  remove(hash) {
    const entry = this.entries.get(hash); // hash is an authority-revoked card body/template, never a filesystem path.
    if (!entry) return;
    entry.bytes.fill(0);
    this.bytes -= entry.bytes.length;
    this.entries.delete(hash);
  }
  clear() {
    for (const entry of this.entries.values()) entry.bytes.fill(0); // entry is room-owned, never a persisted file.
    this.entries.clear();
    this.bytes = 0;
  }
}
