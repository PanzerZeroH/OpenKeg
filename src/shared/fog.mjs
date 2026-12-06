import { LIMITS } from "./limits.mjs";
import { exactObject, integer } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";

/** Fixed grid encoding and user-approved 55% display brightness (2026-10-26). */
export const FOG = Object.freeze({
  brightness: 0.55, // Visible fogged artwork retains approximately 55% brightness.
  color: 0x8c8c8c, // sRGB tint for existing entity materials.
  placeholderColor: 0x460046, // Missing-image purple at approximately 55% displayed brightness.
  cells: LIMITS.gridSize * LIMITS.gridSize, // Cells per floor.
  nibble: 4, // Four cell bits per hexadecimal digit.
  byteMaximum: 255, // Normalized single-channel GPU byte maximum.
  previewStroke: "#fff5df", // Same light paper as toolbar selected feedback.
  previewFill: "#65402855", // Translucent brown rectangle; never committed fog artwork.
  previewLine: 2, // CSS pixel border, not scene geometry.
});
/** Immutable persistent arrays are indexed once; weak ownership releases old worlds. */
const indexes = new WeakMap();
/** @param {object} cell Integer floor/x/y. */
export function fogKey(cell) {
  return (cell.floor - LIMITS.floorMin) * FOG.cells + cell.y * LIMITS.gridSize + cell.x;
}
/** @param {object} cell Untrusted grid coordinate. */
export function validateFogCell(cell) {
  exactObject(cell, ["floor", "x", "y"]);
  integer(cell.floor, LIMITS.floorMin, LIMITS.floorMax);
  integer(cell.x, 0, LIMITS.gridSize - 1);
  integer(cell.y, 0, LIMITS.gridSize - 1);
}
/** @param {object[]} maps Authorized or authoritative maps. @param {object} cell Grid cell. */
export function mappedCell(maps, cell) {
  return maps.some(
    (map) =>
      map.floor === cell.floor &&
      cell.x >= map.x &&
      cell.y >= map.y &&
      cell.x < map.x + map.width &&
      cell.y < map.y + map.height,
  ); // map uses full rectangle, including transparent pixels.
}
/** @param {object[]} fog Immutable committed coordinate array. */
export function fogIndex(fog = []) {
  if (!indexes.has(fog)) indexes.set(fog, new Set(fog.map(fogKey)));
  return indexes.get(fog);
}
/** @param {object} scene Committed fog owner. @param {object[]} cells Nonempty complete footprint. */
export function fullyFogged(scene, cells) {
  const index = fogIndex(scene.fog); // Shared cached membership, never a per-entity full-world copy.
  return cells.length > 0 && cells.every((cell) => index.has(fogKey(cell))); // cell includes the bottom floor.
}
/** @param {object} scene Committed fog owner. @param {object} token Committed position. @param {number} size Card-owned footprint side. */
export function tokenFogged(scene, token, size) {
  const index = fogIndex(scene.fog); // Current immutable authority membership.
  for (let y = token.y; y < token.y + size; y++)
    // y traverses every occupied row.
    for (let x = token.x; x < token.x + size; x++)
      // x traverses every occupied column.
      if (!index.has(fogKey({ floor: token.floor, x, y }))) return false;
  return Number.isInteger(size) && size > 0;
}
/** @param {object} scene Current committed fog/maps. @param {object[]} maps Recipient-visible maps. */
export function projectFog(scene, maps) {
  const floors = new Map(); // Only nonempty visible floor bitplanes travel; at most seven 10KB strings.
  for (const cell of scene.fog) {
    // cell never reveals a hidden map's existence.
    if (!mappedCell(maps, cell)) continue;
    if (!floors.has(cell.floor)) floors.set(cell.floor, new Uint8Array(FOG.cells / FOG.nibble));
    const index = cell.y * LIMITS.gridSize + cell.x; // Floor-local linear bit index.
    floors.get(cell.floor)[Math.floor(index / FOG.nibble)] |= 1 << (index % FOG.nibble);
  }
  return [...floors]
    .sort(([left], [right]) => left - right)
    .map(([floor, bits]) => ({
      floor,
      bits: Array.from(bits, (value) => value.toString(16)).join(""),
    })); // floor/bits/value encode a bounded canonical nibble plane.
}
/** @param {object[]} planes Untrusted compact projection. @param {object[]} maps Recipient maps. */
export function validateFogView(planes, maps) {
  requireCondition(Array.isArray(planes) && planes.length <= LIMITS.floorMax - LIMITS.floorMin + 1);
  const seen = new Set(); // Duplicate floor bitplanes are invalid.
  for (const plane of planes) {
    // plane contains fixed-size lowercase hex, never arbitrary allocation dimensions.
    exactObject(plane, ["floor", "bits"]);
    integer(plane.floor, LIMITS.floorMin, LIMITS.floorMax);
    requireCondition(
      !seen.has(plane.floor) &&
        typeof plane.bits === "string" &&
        plane.bits.length === FOG.cells / FOG.nibble &&
        /^[0-9a-f]+$/.test(plane.bits),
    );
    seen.add(plane.floor);
    for (let index = 0; index < FOG.cells; index++)
      // index enumerates bounded bits before installing a remote projection.
      if (parseInt(plane.bits[Math.floor(index / FOG.nibble)], 16) & (1 << (index % FOG.nibble)))
        requireCondition(
          mappedCell(maps, {
            floor: plane.floor,
            x: index % LIMITS.gridSize,
            y: Math.floor(index / LIMITS.gridSize),
          }),
          "SYNC",
        );
  }
}
/** @param {object} scene Committed coordinates. @param {object[]} maps New atomically validated map geometry. */
export function pruneFog(scene, maps) {
  return scene.fog.filter((cell) => mappedCell(maps, cell)); // Remaining coordinates never follow moved artwork.
}
