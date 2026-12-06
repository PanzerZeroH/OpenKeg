import { LIMITS } from "./limits.mjs";
import { CARD_FILE_BYTES } from "./cards.mjs";
import { exactObject, entityId, revision, integer, boundedText } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";

/** Transport engineering bounds; D03 decimal KB/MB and approved D06 first + three retries. */
export const RESOURCE = Object.freeze({
  attempts: 4, // Total attempts per explicit request, including the first.
  timeoutMs: 15000, // Maximum silence while awaiting a begin/chunk/ACK.
  retryMs: 100, // Yield to controls before restarting at byte zero.
  metadataBytes: 2048, // Small binary-frame JSON header, never bulk base64.
  binaryFlag: 0x80000000, // High prefix bit selects binary; controls retain their original bound.
  prefixBytes: 4, // Unsigned big-endian metadata length inside a binary frame.
  framesPerSecond: 256, // Separate bounded resource-control/fragment flood budget.
  pendingRequests: 8, // Local requests waiting for the one receiving slot.
  uploadBytes: 128000000, // GM total live compressed uploads across all PLs.
  pngOverhead: 1048576, // Bound for lossless PNG container/deflate overhead beyond RGBA pixels.
});

/** Receive ceilings are derived from game pixels, not smaller compressed-original limits. */
export const RESOURCE_TYPES = Object.freeze({
  saved: Math.max(CARD_FILE_BYTES, LIMITS.mapOriginalBytes, LIMITS.objectOriginalBytes), // Explicit originals/container, never the game cache.
  map: LIMITS.mapGamePixels * 4 + RESOURCE.pngOverhead,
  token: LIMITS.tokenGamePixels * 4 + RESOURCE.pngOverhead,
  object: LIMITS.objectGamePixels * 4 + RESOURCE.pngOverhead,
  icon: LIMITS.iconGameEdge ** 2 * 4 + RESOURCE.pngOverhead,
  template: LIMITS.templateBytes,
  card: LIMITS.cardBytes,
});

/** @param {object} input Untrusted request context; contains IDs only, never paths or claimed permissions. */
export function validateImageRequest(input) {
  exactObject(input, ["worldId", "generation", "sceneId", "revision", "mapId"]);
  for (const key of ["worldId", "sceneId", "mapId"]) entityId(input[key]); // key identifies a stable entity.
  revision(input.generation);
  revision(input.revision);
  return input;
}

/** @param {object} value Untrusted begin manifest, checked before allocating any receive buffer. */
export function validateDescriptor(value) {
  exactObject(value, ["id", "type", "hash", "bytes", "version"]);
  entityId(value.id);
  requireCondition(Object.hasOwn(RESOURCE_TYPES, value.type));
  requireCondition(typeof value.hash === "string" && /^sha256:[a-f0-9]{64}$/.test(value.hash));
  integer(value.bytes, 1, RESOURCE_TYPES[value.type]);
  revision(value.version);
  return value;
}

/** @param {string} name Display-only filename from an authorized resource. */
export function validateResourceName(name) {
  boundedText(name, 180);
  requireCondition(!/[\\/\u0000-\u001f]/.test(name));
}
