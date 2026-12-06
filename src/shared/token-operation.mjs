/** Interaction policies are implementation constants, not new game rules or configurable capacity. */
export const OPERATION = Object.freeze({
  leaseMs: 30000, // Maximum uncommitted gesture duration; expiry restores the authoritative position.
  cleanupMs: 5000, // Bound cancellation HTTP cleanup; the GM lease expiry remains the final guarantee after lost transport.
  maximumLocks: 3000, // Ten scenes times (100 tokens + 200 objects); fixed bounded transient table.
  dragPixels: 4, // CSS pixel movement required to distinguish selection from a drag.
  snapDegrees: 15, // Specification 2.19.6:11.
  turnDegrees: 360, // Mathematical full turn.
  ringSegments: 64, // Smooth reusable geometry, independent of grid resolution.
  ringInnerRadius: 0.5, // Token inner radius in unit-ring geometry, before scaling to its footprint.
  objectRingInnerRadius: 0.92, // Object inner radius in unit-ring geometry, preserving the existing boundary against image drags.
  ringMargin: 0.12, // Grid units beyond the footprint edge.
  ringWidth: 0.16, // Radial thickness before footprint scaling, twice the previous 0.08 for both visible meshes and ray hits.
  previewOpacity: 0.25, // Subtle whole-footprint local highlight.
  ringOpacity: 0.7, // Readable normal-floor control ring, distinct from whole-floor translucency.
  menuOffsetRatio: 0.04, // Viewport-height fraction placing the local action menu below its selected footprint.
});

/** @param {number} degrees Pointer-derived angle. @param {boolean} free Shift disables fifteen-degree snapping. */
export function operationAngle(degrees, free) {
  const snapped = free
    ? degrees
    : Math.round(degrees / OPERATION.snapDegrees) * OPERATION.snapDegrees; // Quantize before positive full-turn normalization.
  return ((snapped % OPERATION.turnDegrees) + OPERATION.turnDegrees) % OPERATION.turnDegrees;
}

/** Category preference is local and applies only after each renderer filters permissions/occlusion.
 * @param {object|null} token Authorized token body hit. @param {object|null} object Authorized object body hit. @param {boolean} objectPriority Local independent toggle. */
export function selectSceneEntity(token, object, objectPriority) {
  if (objectPriority && object) return { kind: "object", entity: object };
  if (token) return { kind: "token", entity: token };
  return object ? { kind: "object", entity: object } : null;
}

/** Permission filtering precedes authoritative overlap ordering, independent of image height/distance.
 * @param {object[]} entries Actual ray-hit entries in persisted order. @param {boolean} editable Control or viewing policy. @param {Set<string>} readable Permitted card manifest IDs. */
export function selectTokenHits(entries, editable = true, readable = new Set()) {
  return entries
    .filter((entry) => (editable ? entry.token.editable : readable.has(entry.token.cardId)))
    .toSorted((left, right) => right.order - left.order)
    .map((entry) => entry.token);
}
