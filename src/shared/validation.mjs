import { ENGINE, MAX_REVISION } from "./limits.mjs";
import { DomainError, requireCondition } from "./errors.mjs";

/** Shared UTF-8 encoder works in both the core and offline editor; no browser Buffer shim is needed. */
const utf8 = new TextEncoder();

/** @param {unknown} value Input object. @param {string[]} keys Exact required keys. */
export function exactObject(value, keys) {
  requireCondition(value !== null && typeof value === "object" && !Array.isArray(value));
  requireCondition(Object.keys(value).length === keys.length);
  // key is a schema key, never inherited from external input.
  for (const key of keys) requireCondition(Object.hasOwn(value, key));
}

/** @param {unknown} value String. @param {number} maximum Unicode code point limit. @param {number} minimum Minimum count. */
export function boundedText(value, maximum, minimum = 0) {
  requireCondition(typeof value === "string");
  requireCondition(value.isWellFormed(), "INVALID");
  let count = 0; // Count code points, stopping early rather than allocating an array.
  // character is one Unicode code point (including supplementary-plane emoji).
  for (const character of value) {
    void character;
    count += 1;
    requireCondition(count <= maximum, "CAPACITY");
  }
  requireCondition(count >= minimum);
  return value;
}

/** @param {unknown} value Opaque stable identity, distinct from display names. */
export function entityId(value) {
  boundedText(value, ENGINE.idCharacters, 1);
  requireCondition(/^[A-Za-z0-9_-]+$/.test(value));
  return value;
}

/** @param {unknown} value Decimal representation of a revision. */
export function revision(value) {
  requireCondition(typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value));
  requireCondition(BigInt(value) <= MAX_REVISION, "CAPACITY");
  return value;
}

/** @param {string} value Existing revision. Overflow is rejected, never wrapped. */
export function nextRevision(value) {
  revision(value);
  return revision((BigInt(value) + 1n).toString());
}

/** @param {unknown} value Integer. @param {number} minimum Inclusive minimum. @param {number} maximum Inclusive maximum. */
export function integer(value, minimum, maximum) {
  requireCondition(Number.isSafeInteger(value) && value >= minimum && value <= maximum);
  return value;
}

/** Count canonical UTF-8 JSON without building a second whole-state string.
 * @param {unknown} value JSON-only data. @param {number} maximum Byte ceiling.
 */
export function serializedBytes(value, maximum = Number.MAX_SAFE_INTEGER) {
  let total = 0; // Accumulated uncompressed serialized bytes.
  /** @param {number} bytes Next bounded contribution. */
  function add(bytes) {
    total += bytes;
    requireCondition(total <= maximum, "CAPACITY");
  }
  /** @param {string} content String counted with the exact JSON escaping rules. */
  function stringSize(content) {
    add(2 + utf8.encode(content).byteLength); // One bounded scalar encoding, not millions of per-code-point temporary buffers.
    // match is an escaped code point; the Unicode regex excludes valid surrogate pairs.
    for (const match of content.matchAll(/["\\\u0000-\u001f\uD800-\uDFFF]/gu)) {
      const character = match[0]; // Only the extra bytes beyond normal UTF-8 need adding.
      if (character === '"' || character === "\\" || "\b\f\n\r\t".includes(character)) add(1);
      else if (character.codePointAt(0) < 32) add(5);
      else add(3); // A lone surrogate is three replacement UTF-8 bytes but six JSON escape bytes.
    }
  }
  /** @param {unknown} item Current tree node. @param {number} depth Recursion depth. */
  function visit(item, depth) {
    requireCondition(depth <= ENGINE.jsonDepth, "DEPTH");
    if (typeof item === "string") return stringSize(item);
    if (item === null || typeof item === "boolean") return add(String(item).length);
    if (typeof item === "number") {
      requireCondition(Number.isFinite(item));
      return add(JSON.stringify(item).length);
    }
    requireCondition(typeof item === "object");
    if (Array.isArray(item)) {
      add(2 + Math.max(0, item.length - 1));
      // child is a JSON array element.
      for (const child of item) visit(child, depth + 1);
    } else {
      requireCondition(
        Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null,
      );
      // keys are sorted for deterministic serialization; only keys are copied.
      const keys = Object.keys(item).sort();
      add(2 + Math.max(0, keys.length - 1));
      // key is an explicit property, not a prototype member.
      for (const key of keys) {
        stringSize(key);
        add(1);
        visit(item[key], depth + 1);
      }
    }
  }
  visit(value, 0);
  return total;
}

/** Validate bytes before parsing, then bound recursion/node count and reject prototype keys.
 * @param {Buffer|string} input UTF-8 JSON. @param {number} maximum Message-specific byte ceiling.
 */
export function parseJson(input, maximum) {
  requireCondition(typeof input === "string" || input instanceof Uint8Array);
  const bytes = typeof input === "string" ? utf8.encode(input) : input; // Core Buffers are Uint8Arrays; browser imports use the same decoder and size bound.
  requireCondition(bytes.byteLength <= maximum, "CAPACITY");
  let value; // Parsed data is never instantiated as executable objects.
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new DomainError("INVALID");
  }
  let nodes = 0; // Bounds traversal work independently of nesting.
  /** @param {unknown} item Current node. @param {number} depth Current depth. */
  function visit(item, depth) {
    nodes += 1;
    requireCondition(depth <= ENGINE.jsonDepth && nodes <= ENGINE.jsonNodes, "DEPTH");
    if (item && typeof item === "object") {
      // key is checked before recursively examining its value.
      for (const key of Object.keys(item)) {
        requireCondition(!["__proto__", "prototype", "constructor"].includes(key));
        visit(item[key], depth + 1);
      }
    }
  }
  visit(value, 0);
  return value;
}

/** @param {unknown} value Validated JSON tree. Produces stable hash input, not UI text. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    // key is a stable ordinal property name.
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
