import fs from "node:fs";
import { createHash } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { canonicalJson, entityId, parseJson, serializedBytes } from "../shared/validation.mjs";
import { compileTemplate, freezeTemplateTree } from "../shared/templates.mjs";

/** Same canonical hash contract used by Authority since chapter04; arrays retain semantic row/column order.
 * @param {object} template Validated JSON content (validation is the responsibility of the boundary caller).
 */
export function snapshotHash(template) {
  return `sha256:${createHash("sha256").update(canonicalJson(template)).digest("hex")}`;
}

/** @param {Buffer|string} input Bounded strict UTF-8 template JSON. @param {AbortSignal} signal Cancellation barrier. */
export function loadTemplate(input, signal) {
  signal?.throwIfAborted();
  const plan = compileTemplate(parseJson(input, LIMITS.templateBytes)); // One validator for imported files and in-room snapshots.
  signal?.throwIfAborted();
  return plan;
}

/** Explicit file selection capability for CLI/local editor only; never accepts a remote path.
 * A bounded descriptor read checks size and type before allocation and rejects concurrent replacement.
 * @param {string} selectedPath Explicitly selected local JSON path. @param {number} maximum Byte bound for this JSON category.
 * @param {AbortSignal} signal Optional cancellation before/after synchronous I/O.
 */
export function readSelectedJson(selectedPath, maximum = LIMITS.templateBytes, signal) {
  signal?.throwIfAborted();
  const before = fs.lstatSync(selectedPath); // Reject symlinks before opening any file.
  requireCondition(before.isFile() && !before.isSymbolicLink() && before.nlink === 1, "PATH");
  requireCondition(before.size <= maximum, "CAPACITY");
  const descriptor = fs.openSync(selectedPath, "r"); // Owned descriptor always closed in finally.
  try {
    const opened = fs.fstatSync(descriptor); // Detect replacement between lstat and open.
    requireCondition(
      opened.isFile() &&
        opened.ino === before.ino &&
        opened.dev === before.dev &&
        opened.nlink === 1,
      "CONFLICT",
    );
    requireCondition(opened.size <= maximum, "CAPACITY");
    const bytes = Buffer.alloc(opened.size); // Allocation is bounded by the validated file size.
    let offset = 0; // Bytes read from this same descriptor.
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset); // Count may be short if externally truncated.
      requireCondition(count > 0, "CONFLICT");
      offset += count;
    }
    const after = fs.fstatSync(descriptor); // Best-effort external-change detection; complete syntax/content still validated downstream.
    requireCondition(
      after.size === opened.size &&
        after.mtimeMs === opened.mtimeMs &&
        after.ctimeMs === opened.ctimeMs,
      "CONFLICT",
    );
    signal?.throwIfAborted();
    return bytes;
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Core-owned shared immutable snapshots; owner IDs are future card IDs, not user names.
 * Releasing the final owner releases compiled programs and content. No disk writes or implicit global cache.
 */
export class TemplateSnapshots {
  #entries = new Map(); // Hash -> immutable snapshot, compiled plan, byte size and owners.
  #owners = new Map(); // Card ID -> hash; at most the room's fixed card count.
  #bytes = 0; // Sum of unique canonical template bytes, not repeated references.
  /** @param {string} ownerId Stable card owner. @param {object} template Fully validated before any pool mutation. */
  acquire(ownerId, template) {
    entityId(ownerId);
    const plan = compileTemplate(template); // Clone isolates later edits to the source template.
    const hash = snapshotHash(plan.template); // Key depends only on canonical validated content.
    const previous = this.#owners.get(ownerId); // Existing cards cannot silently change their fixed snapshot.
    requireCondition(!previous || previous === hash, "CONFLICT");
    if (previous) return this.#entries.get(hash).snapshot;
    requireCondition(this.#owners.size < LIMITS.cards, "CAPACITY");
    let entry = this.#entries.get(hash); // Shared entry is reused across equal source formatting/key order.
    if (!entry) {
      const bytes = serializedBytes(plan.template, LIMITS.templateBytes); // Count each unique template once.
      requireCondition(this.#bytes + bytes <= LIMITS.roomBytes, "CAPACITY");
      entry = {
        snapshot: Object.freeze({ hash, template: plan.template }),
        plan,
        bytes,
        owners: new Set(),
      };
      this.#entries.set(hash, entry);
      this.#bytes += bytes;
    }
    entry.owners.add(ownerId);
    this.#owners.set(ownerId, hash);
    return entry.snapshot;
  }
  /** @param {string} hash Required existing snapshot identity; no fallback to a changed disk file. */
  get(hash) {
    requireCondition(this.#entries.has(hash), "NOT_FOUND");
    return this.#entries.get(hash).snapshot;
  }
  /** @param {string} hash Existing snapshot; compilation is shared with every referencing card. */
  plan(hash) {
    requireCondition(this.#entries.has(hash), "NOT_FOUND");
    return this.#entries.get(hash).plan;
  }
  /** @param {string} ownerId Deleted card or cancelled provisional acquisition. */
  release(ownerId) {
    const hash = this.#owners.get(ownerId); // Missing owner makes cleanup idempotent.
    if (!hash) return;
    const entry = this.#entries.get(hash); // This owner's exact retained entry.
    entry.owners.delete(ownerId);
    this.#owners.delete(ownerId);
    if (!entry.owners.size) {
      this.#entries.delete(hash);
      this.#bytes -= entry.bytes;
    }
  }
  /** Safe persistent content only; refcounts and compiled programs never enter world saves. */
  snapshots() {
    return [...this.#entries.values()].map((entry) => entry.snapshot);
  } // entry is one deduplicated snapshot.
  /** Called by owner on room reset/close; existing externally retained frozen values remain immutable. */
  clear() {
    this.#owners.clear();
    this.#entries.clear();
    this.#bytes = 0;
  }
  get bytes() {
    return this.#bytes;
  }
}

/** Local template library adapter; all writes use chapter02 atomic managed files with chapter17 validation.
 * Editor overwrite/conflict UI belongs to chapter18; this import API never silently overwrites a name conflict.
 */
export class TemplateService {
  /** @param {ManagedFiles} files Trusted local core filesystem capability; never handed to PL transport. */
  constructor(files) {
    this.files = files;
  } // Owns no room data or background tasks.
  /** @param {string} name Explicit display filename. @param {Buffer} bytes Selected content. @param {AbortSignal} signal Cancellation before commit. */
  importBytes(name, bytes, signal) {
    const plan = loadTemplate(bytes, signal); // Validate original raw UTF-8 size before canonical formatting removes whitespace.
    const canonical = Buffer.from(canonicalJson(plan.template)); // Equivalent content imports share one managed JSON record.
    return this.files.importBytes("CardTemplates", name, canonical, loadTemplate, signal);
  }
  /** @param {string} name Local safe display filename. @param {string} selectedPath Explicitly selected source. @param {AbortSignal} signal Cancellation barrier. */
  importSelectedFile(name, selectedPath, signal) {
    return this.importBytes(
      name,
      readSelectedJson(selectedPath, LIMITS.templateBytes, signal),
      signal,
    );
  }
  /** @param {string} id Indexed template identity. @param {AbortSignal} signal Optional cancellation; every read revalidates content. */
  read(id, signal) {
    signal?.throwIfAborted();
    requireCondition(
      this.files.list("CardTemplates").some((entry) => entry.id === id),
      "NOT_FOUND",
    ); // entry prevents reading another asset category as a template.
    return loadTemplate(this.files.readAsset(id), signal);
  }
  /** Metadata only; actual content still passes validation on read. */
  list() {
    return freezeTemplateTree(this.files.list("CardTemplates"));
  }
}
