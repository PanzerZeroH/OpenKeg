import { LIMITS } from "./limits.mjs";

/** Local transparent-render ranges, not room data or permissions. Maps must populate depth before
 * images/controls blend over them; object-center sorting alone can paint a map over a higher ring.
 * Reserve the full original100-token range so even its last image cannot be drawn after controls. */
const TOKEN_IMAGE_START = 1; // First image layer, immediately after the common map layer.
const TOKEN_IMAGE_END = TOKEN_IMAGE_START + LIMITS.tokensPerScene; // Exclusive upper bound derived from the unchanged product capacity.

/** Object content range precedes every local control; depth testing still governs cross-floor occlusion. */
const OBJECT_IMAGE_START = TOKEN_IMAGE_END;
/** Exclusive content upper bound, including every legal object overlap rank. */
const OBJECT_IMAGE_END = OBJECT_IMAGE_START + LIMITS.objectsPerScene;

export const SCENE_DRAW_ORDER = Object.freeze({
  map: 0, // Maps keep their existing center-depth sorting within the same content range.
  tokenImageStart: TOKEN_IMAGE_START, // Persistent array order remains the image overlap order.
  objectImageStart: OBJECT_IMAGE_START, // Persistent object array order.
  preview: OBJECT_IMAGE_END, // Local footprint preview blends after all token and object content.
  rotation: OBJECT_IMAGE_END + 1, // Selected rotation circle is the last local control, with depth testing still enabled.
});

/** @param {number} overlapIndex Zero-based authoritative object array order. */
export function objectImageDrawOrder(overlapIndex) {
  return SCENE_DRAW_ORDER.objectImageStart + overlapIndex;
}

/** @param {number} overlapIndex Validated token-array index, zero-based and below tokensPerScene. */
export function tokenImageDrawOrder(overlapIndex) {
  return SCENE_DRAW_ORDER.tokenImageStart + overlapIndex;
}
