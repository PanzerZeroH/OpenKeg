import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { SAVE } from "../shared/save-policy.mjs";
import { LIMITS, ENGINE } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { validatePersistentSteps } from "../shared/models.mjs";
import { snapshotHash } from "./templates.mjs";

/** Only fully validated, recursively frozen codec roots qualify for zero-copy ownership transfer. */
const validatedSaves = new WeakSet();
/** @param {object} state Candidate supplied by a trusted core caller; shallow Object.freeze is insufficient. */
export function isValidatedSave(state) {
  return validatedSaves.has(state);
}

/** Early allocation bounds mirror existing arrays; malformed files cannot grow arbitrary trees before validation. */
const ARRAY_LIMITS = Object.freeze({
  scenes: LIMITS.scenes,
  cards: LIMITS.cards,
  snapshots: LIMITS.cards,
  assets: ENGINE.jsonNodes,
  maps: LIMITS.mapsPerScene,
  tokens: LIMITS.tokensPerScene,
  objects: LIMITS.objectsPerScene,
  fog: LIMITS.gridSize ** 2 * (LIMITS.floorMax - LIMITS.floorMin + 1),
  floorVisibility: LIMITS.floorMax - LIMITS.floorMin + 1,
  statusIcons: LIMITS.iconsPerToken,
  rows: LIMITS.templateRows,
  columns: LIMITS.rowColumns,
});
/** Conservative node ceiling derived from maximum fog, entity fields, full templates/cards and assets. */
const MAX_NODES =
  LIMITS.scenes *
    (ARRAY_LIMITS.fog * 4 +
      (LIMITS.mapsPerScene + LIMITS.tokensPerScene + LIMITS.objectsPerScene) * 32) +
  LIMITS.cards * LIMITS.templateRows * LIMITS.rowColumns * 32 +
  ENGINE.jsonNodes * 8;

/** Walk the immutable committed tree without cloning it or constructing whole-world JSON.
 * @param {unknown} value Validated persistent JSON node. */
function* tokens(value) {
  if (Array.isArray(value)) {
    yield "[";
    // index is the persisted ordering, including token/icon draw order.
    for (let index = 0; index < value.length; index++) {
      if (index) yield ",";
      yield* tokens(value[index]);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    let first = true; // Object separators; only the small key array is copied.
    for (const key of Object.keys(value).sort()) {
      // key is an own schema property from the immutable authority.
      if (!first) yield ",";
      first = false;
      yield JSON.stringify(key);
      yield ":";
      yield* tokens(value[key]);
    }
    yield "}";
  } else yield JSON.stringify(value);
}

/** @param {object} state Authority-owned frozen root, already admitted by validatePersistent.
 * @param {AbortSignal} signal Room/job cancellation. */
export async function* encodeSave(state, signal) {
  const digest = createHash("sha256"); // Integrity covers exact serialized payload bytes.
  let buffer = Buffer.allocUnsafe(SAVE.chunkBytes); // Only one reusable output chunk.
  let used = 0; // Initialized bytes in the current chunk.
  let total = SAVE.overheadBytes; // Container overhead is included in the product ceiling.
  yield Buffer.from(SAVE.signature);
  for (const token of tokens(state)) {
    // token is at most one bounded scalar, never a complete card/world serialization.
    signal?.throwIfAborted();
    const bytes = Buffer.from(token); // UTF-8 conversion bounded by the scalar schema ceiling.
    let offset = 0; // Next byte in this JSON token.
    total += bytes.length;
    requireCondition(total <= LIMITS.roomBytes, "CAPACITY");
    while (offset < bytes.length) {
      const length = Math.min(bytes.length - offset, buffer.length - used); // Space available in this bounded chunk.
      bytes.copy(buffer, used, offset, offset + length);
      used += length;
      offset += length;
      if (used === buffer.length) {
        digest.update(buffer);
        yield buffer;
        await yieldTurn(); // Let room commands proceed while the old frozen root stays consistent.
        buffer = Buffer.allocUnsafe(SAVE.chunkBytes);
        used = 0;
      }
    }
  }
  if (used) {
    digest.update(buffer.subarray(0, used));
    yield buffer.subarray(0, used);
  }
  yield digest.digest();
}

/** Incremental strict JSON parser. It builds only the destination tree, not a second full string.
 * Limits apply to depth/scalars/bytes; valid full-scene fog can exceed control-message node limits. */
class JsonTree {
  constructor() {
    this.stack = []; // Open containers with grammar state; bounded by ENGINE.jsonDepth.
    this.root = undefined; // Single final destination tree.
    this.token = ""; // Current bounded scalar, possibly crossing disk chunks.
    this.quoted = false; // JSON string tokenizer state.
    this.escaped = false; // Last character was an unpaired backslash.
    this.tokenBytes = 0; // UTF-16 bound is checked before appending; UTF-8 checked on scalar completion.
    this.nodes = 0; // Allocation work bounded independently of serialized bytes.
  }
  /** @param {unknown} value Parsed primitive or newly allocated container. */
  value(value) {
    requireCondition(++this.nodes <= MAX_NODES, "CAPACITY");
    const parent = this.stack.at(-1); // Container accepting this value.
    if (!parent) {
      requireCondition(this.root === undefined);
      this.root = value;
    } else if (parent.array) {
      requireCondition(["first", "value"].includes(parent.phase));
      requireCondition(parent.value.length < parent.maximum, "CAPACITY");
      if (parent.checkboxes) requireCondition(typeof value === "boolean");
      parent.value.push(value);
      parent.phase = "comma";
    } else {
      requireCondition(parent.phase === "value");
      parent.value[parent.key] = value;
      parent.phase = "comma";
    }
  }
  /** Complete one scalar via the native parser, with strict duplicate/prototype key rejection. */
  scalar() {
    requireCondition(Buffer.byteLength(this.token) <= SAVE.scalarBytes, "CAPACITY");
    const value = JSON.parse(this.token); // Only one scalar, never a whole document.
    const parent = this.stack.at(-1); // Determines whether a string is a property name or a value.
    if (parent && !parent.array && ["first", "key"].includes(parent.phase)) {
      requireCondition(
        typeof value === "string" && !["__proto__", "prototype", "constructor"].includes(value),
      );
      requireCondition(!Object.hasOwn(parent.value, value));
      requireCondition(++parent.keys <= LIMITS.templateRows * LIMITS.rowColumns, "CAPACITY");
      parent.key = value;
      parent.phase = "colon";
    } else this.value(value);
    this.token = "";
    this.tokenBytes = 0;
  }
  /** @param {string} text One fatal-decoded UTF-8 chunk. */
  feed(text) {
    // index walks one bounded decoded chunk; strings append slices, not millions of per-character rope nodes.
    for (let index = 0; index < text.length; index++) {
      const character = text[index]; // Current JSON syntax code unit.
      if (this.quoted) {
        const start = index; // Beginning of the next scalar slice in this chunk.
        while (index < text.length) {
          const current = text[index++]; // Scan escapes without allocating individual strings.
          if (current === '"' && !this.escaped) {
            this.quoted = false;
            break;
          }
          this.escaped = current === "\\" && !this.escaped;
        }
        this.tokenBytes += index - start;
        requireCondition(this.tokenBytes <= SAVE.scalarBytes, "CAPACITY");
        this.token += text.slice(start, index);
        index--;
        if (!this.quoted) this.scalar();
        continue;
      }
      if (this.token && /[\s,\]}]/.test(character)) this.scalar();
      if (/\s/.test(character)) {
        requireCondition(/[ \t\r\n]/.test(character));
        continue;
      }
      const parent = this.stack.at(-1); // Current grammar frame.
      if (character === '"') {
        requireCondition(!this.token);
        this.token = character;
        this.quoted = true;
        this.escaped = false;
      } else if (character === "{" || character === "[") {
        requireCondition(!this.token && this.stack.length < ENGINE.jsonDepth, "DEPTH");
        const array = character === "["; // Container kind determines allowed separators.
        const checkboxes =
          array &&
          this.stack.length === 4 &&
          this.stack[0].key === "cards" &&
          this.stack[1].array &&
          this.stack[2].key === "values" &&
          !parent.array; // Only world.cards[].values[fieldId] may use a dynamic array key.
        const maximum = checkboxes ? LIMITS.checkboxCount : ARRAY_LIMITS[parent?.key]; // Other arrays retain their named collection limits.
        requireCondition(
          !array ||
            checkboxes ||
            (parent && !parent.array && Object.hasOwn(ARRAY_LIMITS, parent.key)),
          "INVALID",
        );
        const value = array ? [] : {}; // Only parsed JSON data; never evaluate file content.
        this.value(value);
        this.stack.push({ array, checkboxes, value, phase: "first", key: null, maximum, keys: 0 });
      } else if (character === "}" || character === "]") {
        requireCondition(
          parent &&
            parent.array === (character === "]") &&
            ["first", "comma"].includes(parent.phase),
        );
        Object.freeze(parent.value); // Containers close bottom-up: the sole candidate is deeply immutable and can transfer to Authority without a whole-world clone.
        this.stack.pop();
      } else if (character === ":") {
        requireCondition(parent && !parent.array && parent.phase === "colon");
        parent.phase = "value";
      } else if (character === ",") {
        requireCondition(parent?.phase === "comma");
        parent.phase = parent.array ? "value" : "key";
      } else {
        requireCondition(/[0-9eE+.\-a-z]/.test(character));
        this.token += character;
        requireCondition(++this.tokenBytes <= SAVE.scalarBytes, "CAPACITY");
      }
    }
  }
  finish() {
    requireCondition(!this.quoted);
    if (this.token) this.scalar();
    requireCondition(!this.stack.length && this.root !== undefined);
    return this.root;
  }
}

/** Read/verify a managed regular-file descriptor in bounded chunks. Callers own path admission.
 * @param {string} filename Trusted managed filename, including internal staging.
 * @param {AbortSignal} signal Cancellation releases descriptor and candidate tree.
 * @param {boolean} materialize False verifies a known encoding without duplicating the live world.
 * @param {string|null} expectedHash Optional full-file digest from the writer protects staging changes. */
export async function readSave(filename, signal, materialize = true, expectedHash = null) {
  const handle = await fs.open(filename, "r"); // Single descriptor avoids re-opening different contents between header/payload/hash.
  try {
    const metadata = await handle.stat(); // Admission is repeated on the opened object.
    requireCondition(metadata.isFile() && metadata.nlink === 1, "PATH");
    requireCondition(
      metadata.size > SAVE.overheadBytes && metadata.size <= LIMITS.roomBytes,
      "CAPACITY",
    );
    const allHash = createHash("sha256"); // Optional exact staged-file verification.
    const digest = createHash("sha256"); // Payload digest, independent of JSON ordering.
    const header = Buffer.alloc(Buffer.byteLength(SAVE.signature)); // Fixed version header.
    await handle.read(header, 0, header.length, 0);
    requireCondition(header.toString() === SAVE.signature, "VERSION");
    allHash.update(header);
    const tree = materialize ? new JsonTree() : null; // No second world during ordinary save verification.
    const decoder = new TextDecoder("utf-8", { fatal: true }); // Reject malformed UTF-8 across chunk boundaries.
    const buffer = Buffer.allocUnsafe(SAVE.chunkBytes); // Shared bounded disk buffer.
    let offset = header.length; // Current file offset.
    const end = metadata.size - 32; // Binary SHA-256 footer begins here.
    while (offset < end) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, end - offset),
        offset,
      ); // Actual bytes; short reads are supported.
      requireCondition(bytesRead > 0, "INTEGRITY");
      const chunk = buffer.subarray(0, bytesRead); // Borrowed until the next read only.
      digest.update(chunk);
      allHash.update(chunk);
      tree?.feed(decoder.decode(chunk, { stream: true }));
      offset += bytesRead;
      await yieldTurn();
    }
    tree?.feed(decoder.decode());
    const footer = Buffer.alloc(32); // SHA-256 byte length is fixed by the format.
    const { bytesRead } = await handle.read(footer, 0, footer.length, end); // Complete footer required.
    requireCondition(bytesRead === footer.length && digest.digest().equals(footer), "INTEGRITY");
    allHash.update(footer);
    requireCondition(!expectedHash || expectedHash === allHash.digest("hex"), "INTEGRITY");
    requireCondition((await handle.stat()).size === metadata.size, "INTEGRITY");
    if (!tree) return null;
    const state = tree.finish(); // Sole reconstructed candidate; no authority changes occur here.
    let validationAt = performance.now(); // Current cooperative validation slice start, in monotonic milliseconds.
    for (const step of validatePersistentSteps(state)) {
      // step marks a bounded scalar or schema unit; no whole-room validation pause at the final stage.
      void step;
      signal?.throwIfAborted();
      if (performance.now() - validationAt >= SAVE.validationSliceMs) {
        await yieldTurn();
        validationAt = performance.now();
      }
    }
    for (const snapshot of state.snapshots) {
      // snapshot must retain the complete creation-time template and canonical content identity.
      requireCondition(snapshot.hash === snapshotHash(snapshot.template), "INTEGRITY");
      signal?.throwIfAborted();
      await yieldTurn();
    }
    signal?.throwIfAborted();
    validatedSaves.add(state);
    return state;
  } finally {
    await handle.close();
  }
}
