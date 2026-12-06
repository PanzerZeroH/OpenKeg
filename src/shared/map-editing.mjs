import { LIMITS } from "./limits.mjs";
import { validateMaps, mapsOverlap } from "./scene-geometry.mjs";
import { requireCondition } from "./errors.mjs";
import { integer } from "./validation.mjs";

/** Shared integer editor geometry. Values are grid units; UI previews use the same rules as GM. */
export const EDITOR = Object.freeze({
  quarterTurn: 90,
  fullTurn: 360,
  initialSize: 10,
  initialScale: 3,
  minimumScale: 0.5,
  maximumScale: 64,
  zoomFactor: 1.2,
  handles: Object.freeze(["n", "ne", "e", "se", "s", "sw", "w", "nw"]),
});

/** Exclude immediate publication flags from draft conflict/dirty detection.
 * @param {object[]} maps Complete geometry, including all seven floors. */
export function geometryKey(maps) {
  return JSON.stringify(maps.map(({ public: visibility, ...geometry }) => geometry)); // visibility is deliberately excluded; geometry retains stable asset/placement identities.
}

/** @param {object[]} maps Existing full-scene rectangles. @param {object} map New identity, asset, size and floor. */
export function firstPosition(maps, map) {
  integer(map.width, 1, LIMITS.gridSize);
  integer(map.height, 1, LIMITS.gridSize);
  integer(map.floor, LIMITS.floorMin, LIMITS.floorMax);
  requireCondition(maps.length < LIMITS.mapsPerScene, "CAPACITY");
  for (let y = 0; y <= LIMITS.gridSize - map.height; y++) {
    // y advances only after the whole row.
    for (let x = 0; x <= LIMITS.gridSize - map.width; x++) {
      // x selects the first legal column.
      const candidate = { ...map, x, y }; // Transparent pixels still occupy this entire rectangle.
      if (!maps.some((existing) => mapsOverlap(existing, candidate))) return candidate; // existing is an occupied map.
    }
  }
  requireCondition(false, "MAP_FULL");
}

/** @param {object} map Original rectangle. @param {string} handle One of eight edges/corners, or move.
 * @param {number} dx Integer horizontal delta. @param {number} dy Integer vertical delta. */
export function transformMap(map, handle, dx, dy) {
  integer(dx, -LIMITS.gridSize, LIMITS.gridSize);
  integer(dy, -LIMITS.gridSize, LIMITS.gridSize);
  requireCondition(handle === "move" || EDITOR.handles.includes(handle));
  const next = { ...map }; // Preview never mutates the pre-drag snapshot.
  if (handle === "move") {
    next.x += dx;
    next.y += dy;
  } else {
    if (handle.includes("w")) {
      next.x += dx;
      next.width -= dx;
    }
    if (handle.includes("e")) next.width += dx;
    if (handle.includes("n")) {
      next.y += dy;
      next.height -= dy;
    }
    if (handle.includes("s")) next.height += dy;
  }
  return next;
}

/** @param {object} map Original rectangle; top-left remains fixed. */
export function rotateMap(map) {
  return {
    ...map,
    width: map.height,
    height: map.width,
    rotation: ((map.rotation ?? 0) + EDITOR.quarterTurn) % EDITOR.fullTurn,
  };
}

/** @param {object[]} maps Draft before an edit. @param {object} replacement Candidate rectangle. */
export function replaceMap(maps, replacement) {
  const next = maps.map((map) => (map.mapId === replacement.mapId ? replacement : map)); // map preserves other floors and placements.
  validateMaps(next);
  return next;
}
