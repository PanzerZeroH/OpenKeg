import { LIMITS } from "./limits.mjs";
import { DomainError, requireCondition } from "./errors.mjs";

/** Product limits, in bytes/pixels; D03 and original specification are authoritative. */
export const IMAGE_RULES = Object.freeze({
  Maps: Object.freeze({
    bytes: LIMITS.mapOriginalBytes,
    edge: LIMITS.mapOriginalEdge,
    pixels: LIMITS.mapOriginalPixels,
    gameEdge: LIMITS.mapGameEdge,
    gamePixels: LIMITS.mapGamePixels,
    scenePixels: LIMITS.mapScenePixels,
    count: LIMITS.mapsPerScene,
  }),
  CharacterImages: Object.freeze({
    bytes: LIMITS.tokenOriginalBytes,
    edge: LIMITS.tokenOriginalEdge,
    pixels: LIMITS.tokenOriginalPixels,
    gameEdge: LIMITS.tokenGameEdge,
    gamePixels: LIMITS.tokenGamePixels,
    scenePixels: LIMITS.tokenScenePixels,
    count: LIMITS.tokensPerScene,
  }),
  ObjectImages: Object.freeze({
    bytes: LIMITS.objectOriginalBytes,
    edge: LIMITS.objectOriginalEdge,
    pixels: LIMITS.objectOriginalPixels,
    gameEdge: LIMITS.objectGameEdge,
    gamePixels: LIMITS.objectGamePixels,
    scenePixels: LIMITS.objectScenePixels,
    count: LIMITS.objectsPerScene,
  }),
  StatusIcons: Object.freeze({
    bytes: LIMITS.iconOriginalBytes,
    edge: LIMITS.iconOriginalEdge,
    pixels: LIMITS.iconOriginalPixels,
    gameEdge: LIMITS.iconGameEdge,
    gamePixels: LIMITS.iconGameEdge ** 2,
    scenePixels: LIMITS.statusIcons * LIMITS.iconGameEdge ** 2,
    count: LIMITS.statusIcons,
  }),
});

/** Engineering bounds: global bounded OS-isolated native decoders, killed on cancellation/deadline. */
export const IMAGE_ENGINE = Object.freeze({
  workerReady: 0x49, // One-byte readiness marker at the start of the local stdout frame, after native module initialization.
  timeoutMs: 30000,
  pngCompression: 9,
  channels: 4,
  encodedOverheadBytes: 1048576,
  placeholderColor: "#800080",
});

/** @param {string} category Trusted category key, never a prototype member. */
export function imageRule(category) {
  requireCondition(Object.hasOwn(IMAGE_RULES, category), "INVALID");
  return IMAGE_RULES[category];
}

/** @param {string} category Image class. @param {number} bytes Original byte count.
 * @param {number} width Original pixel width. @param {number} height Original pixel height. */
export function validateImageSize(category, bytes, width, height) {
  const rule = imageRule(category); // Fixed policy for all three independent limits.
  requireCondition(
    Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0,
    "IMAGE_CORRUPT",
  );
  for (const [dimension, used, limit] of [
    ["bytes", bytes, rule.bytes],
    ["edge", Math.max(width, height), rule.edge],
    ["pixels", width * height, rule.pixels],
  ]) {
    // dimension labels the violated limit; used/limit contain only safe numeric diagnostic data.
    requireCondition(Number.isSafeInteger(used) && used > 0, "IMAGE_CORRUPT");
    if (used > limit) throw new DomainError("IMAGE_LIMIT", { category, dimension, used, limit });
  }
}

/** Equal scale, floor to whole pixels, never enlarge. @param {string} category Image class.
 * @param {number} width Pixel width. @param {number} height Pixel height. */
export function gameDimensions(category, width, height) {
  const rule = imageRule(category); // Both edge and area must hold after rounding.
  const scale = Math.min(
    1,
    rule.gameEdge / width,
    rule.gameEdge / height,
    Math.sqrt(rule.gamePixels / (width * height)),
  ); // Unitless uniform scale.
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/** Core-only budget gate; callers supply resolved authoritative records, never client claims.
 * D07: maps count every placement even when textures share; other classes deduplicate game hashes.
 * @param {string} category Image class. @param {object[]} records One resolved record per placement.
 */
export function imageBudget(category, records) {
  const rule = imageRule(category); // Independent category ceiling.
  const hashes = new Set(); // GPU/content sharing keys, independent from map accounting.
  let pixels = 0; // Total decoded pixels charged to this scene/class.
  for (const record of records) {
    // record must have been loaded by AssetService; validate minimum shape to reject accidental misuse.
    requireCondition(
      record.category === category && /^sha256:[a-f0-9]{64}$/.test(record.game.hash),
    );
    requireCondition(
      Number.isSafeInteger(record.game.width) &&
        record.game.width > 0 &&
        record.game.width <= rule.gameEdge,
    );
    requireCondition(
      Number.isSafeInteger(record.game.height) &&
        record.game.height > 0 &&
        record.game.height <= rule.gameEdge,
    );
    if (category === "Maps" || !hashes.has(record.game.hash))
      pixels += record.game.width * record.game.height;
    hashes.add(record.game.hash);
  }
  if (records.length > rule.count || pixels > rule.scenePixels)
    throw new DomainError("IMAGE_BUDGET", {
      category,
      count: records.length,
      countLimit: rule.count,
      used: pixels,
      limit: rule.scenePixels,
    });
  return {
    category,
    count: records.length,
    pixels,
    limit: rule.scenePixels,
    textures: hashes.size,
  };
}

/** Virtual rendering instruction; never an original asset or disk file.
 * @param {object} placement Original map/token/object configuration, copied without modification.
 * @param {string} name Original filename for plain-text rendering. @param {string} reason Classified error. */
export function imagePlaceholder(placement, name, reason) {
  requireCondition(["IMAGE_MISSING", "IMAGE_CORRUPT", "IMAGE_TRANSFER"].includes(reason));
  return {
    kind: "virtual",
    color: IMAGE_ENGINE.placeholderColor,
    textId: `error.${reason}`,
    name,
    placement: structuredClone(placement),
  };
}
