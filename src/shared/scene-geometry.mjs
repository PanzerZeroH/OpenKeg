import { validateObjectViews } from "./scene-objects.mjs";
import { validateTokenViews } from "./tokens.mjs";
import { LIMITS } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";
import { exactObject, entityId, integer, revision } from "./validation.mjs";

/** Engine convention: GridX -> +X, GridY -> +Z, height -> +Y. Cell centers have a half-unit offset. */
export const SCENE = Object.freeze({
  half: 0.5, // Mathematical center of a unit cell; also the upper-floor tie rule.
  radians: Math.PI / 180, // Degrees to engine radians.
  rotations: Object.freeze([0, 90, 180, 270]), // Only quarter-turn map artwork rotations.
});
/** @param {number} height Continuous focus height in grid units. @param {number} spacing Shared integer floor spacing. */
export function focusFloor(height, spacing) {
  return Math.max(
    LIMITS.floorMin,
    Math.min(LIMITS.floorMax, Math.floor(height / spacing + SCENE.half)),
  );
}
/** @param {number} x Grid horizontal coordinate. @param {number} y Grid vertical coordinate. @param {number} floor Integer floor. @param {number} spacing Shared spacing. */
export function gridToWorld(x, y, floor, spacing) {
  return { x, y: floor * spacing, z: y };
}
/** @param {object} point Engine point. @param {number} floor Ray intersection's actual floor, never camera focus. */
export function worldToCell(point, floor) {
  return { x: Math.floor(point.x), y: Math.floor(point.z), floor };
}
/** @param {object} map Axis-aligned occupied rectangle; width/height already reflect rotation. @param {number} x GridX. @param {number} y GridY. */
export function containsCell(map, x, y) {
  return x >= map.x && y >= map.y && x < map.x + map.width && y < map.y + map.height;
}
/** @param {object} left First occupied rectangle. @param {object} right Second rectangle. */
export function mapsOverlap(left, right) {
  return (
    left.floor === right.floor &&
    left.x < right.x + right.width &&
    right.x < left.x + left.width &&
    left.y < right.y + right.height &&
    right.y < left.y + left.height
  );
}
/** Shared by core validation, renderer projection and the forthcoming editor; never samples image alpha.
 * @param {object[]} maps Bounded map placements. */
export function validateMaps(maps) {
  requireCondition(Array.isArray(maps) && maps.length <= LIMITS.mapsPerScene, "CAPACITY");
  const ids = new Set(); // Stable placement identities must not alias.
  for (const [index, map] of maps.entries()) {
    // index/map validate this rectangle against earlier rectangles only.
    exactObject(map, [
      "mapId",
      "assetId",
      "floor",
      "x",
      "y",
      "width",
      "height",
      "public",
      ...(Object.hasOwn(map, "rotation") ? ["rotation"] : []),
    ]);
    entityId(map.mapId);
    entityId(map.assetId);
    requireCondition(!ids.has(map.mapId));
    ids.add(map.mapId);
    integer(map.floor, LIMITS.floorMin, LIMITS.floorMax);
    integer(map.x, 0, LIMITS.gridSize - 1);
    integer(map.y, 0, LIMITS.gridSize - 1);
    integer(map.width, 1, LIMITS.gridSize - map.x);
    integer(map.height, 1, LIMITS.gridSize - map.y);
    requireCondition(
      typeof map.public === "boolean" && SCENE.rotations.includes(map.rotation ?? 0),
    );
    requireCondition(!maps.slice(0, index).some((other) => mapsOverlap(map, other)), "CONFLICT"); // other is an already validated placement.
  }
  return maps;
}
/** @param {object[]} maps Authorized placements only. @param {number} floor Requested floor. Returns cell-center area-weighted average or null. */
export function mapCenter(maps, floor) {
  let count = 0,
    sumX = 0,
    sumY = 0; // Covered cell count and sums of cell centers; no per-cell objects.
  for (const map of maps) {
    // map is one non-overlapping rectangle.
    if (map.floor !== floor) continue;
    const area = map.width * map.height; // Weight in covered grid cells, independent of image pixels.
    count += area;
    sumX += area * (map.x + map.width / 2);
    sumY += area * (map.y + map.height / 2);
  }
  return count ? { x: sumX / count, y: sumY / count } : null;
}
/** @param {object[]} maps Visible maps across ALL floors; camera limits must not jump at height boundaries. */
export function mapBounds(maps) {
  return maps.length
    ? {
        minX: Math.min(...maps.map((map) => map.x)),
        minY: Math.min(...maps.map((map) => map.y)),
        maxX: Math.max(...maps.map((map) => map.x + map.width)),
        maxY: Math.max(...maps.map((map) => map.y + map.height)),
      }
    : { minX: 0, minY: 0, maxX: LIMITS.gridSize, maxY: LIMITS.gridSize }; // map callbacks extract occupied edges only.
}
/** @param {object|null} view Recipient's current scene geometry. @param {string|null} destination Authenticated navigation. @param {boolean} gm Trusted recipient role. */
export function validateSceneView(view, destination, gm) {
  if (destination === null) {
    requireCondition(view === null, "SYNC");
    return;
  }
  exactObject(view, [
    "sceneId",
    "revision",
    "floorVisibility",
    "maps",
    ...(Object.hasOwn(view, "fog") ? ["fog"] : []),
    ...(Object.hasOwn(view, "objects") ? ["objects"] : []),
    ...(Object.hasOwn(view, "tokens") ? ["tokens"] : []),
    ...(Object.hasOwn(view, "tokenCards") ? ["tokenCards"] : []),
  ]);
  requireCondition(view.sceneId === destination, "SYNC");
  entityId(view.sceneId);
  revision(view.revision);
  requireCondition(
    Array.isArray(view.floorVisibility) &&
      view.floorVisibility.length === LIMITS.floorMax - LIMITS.floorMin + 1,
  );
  for (const visible of view.floorVisibility) requireCondition(typeof visible === "boolean"); // visible is a GM-issued public flag, not local opacity.
  validateMaps(view.maps);
  if (view.fog) validateFogView(view.fog, view.maps);
  if (view.tokenCards) {
    requireCondition(
      Array.isArray(view.tokenCards) &&
        view.tokenCards.length <= LIMITS.tokensPerScene &&
        new Set(view.tokenCards).size === view.tokenCards.length,
      "SYNC",
    );
    for (const cardId of view.tokenCards) entityId(cardId); // cardId conveys existence without geometry.
  }
  if (view.objects) validateObjectViews(view.objects, view.maps, gm);
  if (view.tokens) validateTokenViews(view.tokens, view.maps, gm);
  if (!gm)
    for (const map of view.maps)
      requireCondition(map.public && view.floorVisibility[map.floor - LIMITS.floorMin], "SYNC"); // map must be public through both layers.
}
/** @param {number} pixels Minimum projected cell-edge length in CSS pixels, independent of device pixel ratio. */
export function gridDensity(pixels) {
  return pixels >= LIMITS.gridFinePixels
    ? 1
    : pixels * LIMITS.gridCoarseStep >= LIMITS.gridFinePixels
      ? LIMITS.gridCoarseStep
      : 0;
}
import { validateFogView } from "./fog.mjs";
