import { LIMITS } from "./limits.mjs";
import { exactObject, entityId, integer, revision } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";

/** Rendering/geometry policy; dimensions and capacities remain the fixed specification limits. */
export const OBJECT = Object.freeze({
  modes: Object.freeze(["flat", "standing"]), // Per-object, independent of room token mode.
  previewEdge: 256, // Local material-picker thumbnail edge in pixels; game/original images are unchanged.
  defaultMode: "flat", // First use of each material, specification 2.20.1:6.
  radians: Math.PI / 180, // Degrees to mathematical radians.
  turn: 360, // One complete turn in degrees.
  epsilon: 1e-9, // Only compensates for trigonometric rounding at map edges.
  anchorDepth: 0.5, // Standing baseline passes through the center of the snapped anchor row.
  offset: 0.025, // Grid units above a map; depth testing still occludes higher floors.
  stackOffset: 0.00001, // Bounded depth separation for the 200 ordered flat images.
  opacity: 0.28, // Whole bottom-floor translucency, same as maps/tokens.
  controlHeight: 0.05, // Grid units above owning floor; depth testing still occludes higher maps.
  controlColor: 0xffe6a0, // Warm high-contrast selected-object handles/ring.
  handleRatio: 0.014, // Handle grid size relative to orthographic reference span.
  menuGap: 12, // CSS pixel clearance below actual projected artwork/handles.
  hiddenColor: 0x8c8c8c, // GM unpublished-content cue.
  color: 0xffffff, // Preserve artwork colors.
  placeholder: 0x800080, // Purely virtual missing artwork, never saved to disk.
  alphaTest: 0.001, // Transparent pixels do not occlude upper artwork.
});

/** Shared size/mode validation for creation, imports and future transformations.
 * @param {object} object Candidate geometry; height is the second dimension (depth in flat mode). */
export function validateObjectSize(object) {
  integer(object.width, LIMITS.objectSizeMin, LIMITS.objectSizeMax);
  integer(object.height, LIMITS.objectSizeMin, LIMITS.objectSizeMax);
  requireCondition(OBJECT.modes.includes(object.mode));
  requireCondition(
    Number.isFinite(object.rotation) && object.rotation >= 0 && object.rotation < OBJECT.turn,
  );
}

/** Center/pivot and rotated horizontal bounds. Standing height never contributes to map ownership.
 * Continuous bounds govern same-map fit; objectOccupiedCells applies the approved conservative fog envelope.
 * @param {object} object Snapped unrotated upper-left anchor, dimensions, mode and angle. */
export function objectBounds(object) {
  const angle = object.rotation * OBJECT.radians; // Same clockwise GridX/GridY angle as the renderer.
  const cosine = Math.abs(Math.cos(angle)),
    sine = Math.abs(Math.sin(angle)); // Axis-aligned extents after rotation.
  const halfWidth = object.width / 2; // Flat center or standing bottom center.
  const halfDepth = object.mode === "flat" ? object.height / 2 : 0; // Standing horizontal projection is a line.
  const centerX = object.x + halfWidth; // Grid-space pivot X.
  const centerY = object.y + (object.mode === "flat" ? halfDepth : OBJECT.anchorDepth); // Grid-space pivot Y.
  const radiusX = halfWidth * cosine + halfDepth * sine; // Rotated half extent along GridX.
  const radiusY = halfWidth * sine + halfDepth * cosine; // Rotated half extent along GridY.
  return {
    centerX,
    centerY,
    minX: centerX - radiusX,
    maxX: centerX + radiusX,
    minY: centerY - radiusY,
    maxY: centerY + radiusY,
  };
}

/** Same original map must contain the full rotated image/projection; neighbours cannot subsidize it.
 * @param {object} object Candidate object. @param {object|undefined} map Original map. */
export function objectFits(object, map) {
  if (!map || object.floor !== map.floor) return false;
  const bounds = objectBounds(object); // Continuous geometry, no sampled alpha or collision test.
  return (
    bounds.minX >= map.x - OBJECT.epsilon &&
    bounds.minY >= map.y - OBJECT.epsilon &&
    bounds.maxX <= map.x + map.width + OBJECT.epsilon &&
    bounds.maxY <= map.y + map.height + OBJECT.epsilon
  );
}

/** @param {object} scene Owning scene. @param {object} object Scene object. @param {boolean} gm Trusted role. @param {boolean} editable Live object adjustment grant. */
export function objectVisible(scene, object, gm = false, editable = false) {
  const map = scene.maps.find((entry) => entry.mapId === object.mapId); // entry resolves original bottom-floor ownership.
  return (
    gm ||
    Boolean(
      scene.public &&
      object.public &&
      (!object.fogHidden || editable || !fullyFogged(scene, objectOccupiedCells(object))) &&
      map?.public &&
      (scene.floorVisibility?.[object.floor - LIMITS.floorMin] ?? true),
    )
  );
}

/** Exact persistent entity; no filename, grants, previews or GPU state.
 * @param {object} object Untrusted entity. @param {object[]} maps Owning scene maps. */
export function validateObject(object, maps) {
  exactObject(object, [
    "objectId",
    "assetId",
    "mapId",
    "floor",
    "x",
    "y",
    "width",
    "height",
    "rotation",
    "mode",
    "public",
    "fogHidden",
  ]);
  for (const key of ["objectId", "assetId", "mapId"]) entityId(object[key]); // key is an opaque ID, never a path.
  integer(object.floor, LIMITS.floorMin, LIMITS.floorMax);
  integer(object.x, 0, LIMITS.gridSize - 1);
  integer(object.y, 0, LIMITS.gridSize - 1);
  validateObjectSize(object);
  requireCondition(typeof object.public === "boolean" && typeof object.fogHidden === "boolean");
  requireCondition(
    objectFits(
      object,
      maps.find((map) => map.mapId === object.mapId),
    ),
    "OBJECT_FIT",
  ); // map cannot be changed implicitly.
}

/** @param {object[]} objects Recipient-filtered entities. @param {object[]} maps Authorized map projection. @param {boolean} gm Trusted role. */
export function validateObjectViews(objects, maps, gm) {
  requireCondition(Array.isArray(objects) && objects.length <= LIMITS.objectsPerScene);
  const ids = new Set(); // Reject duplicated identities before publication.
  for (const object of objects) {
    // object contains no private asset path or original metadata.
    const { editable, editors, fogged, ...persistent } = object; // Transient grants and derived fog tint never enter persistence.
    if (fogged !== undefined) requireCondition(typeof fogged === "boolean");
    if (editable !== undefined) requireCondition(typeof editable === "boolean");
    if (editors !== undefined) {
      requireCondition(
        gm &&
          Array.isArray(editors) &&
          editors.length <= LIMITS.players &&
          new Set(editors).size === editors.length,
      );
      for (const id of editors) entityId(id); // id is a GM-only online connection identity.
    }
    validateObject(persistent, maps);
    requireCondition(!ids.has(object.objectId) && (gm || object.public), "SYNC");
    ids.add(object.objectId);
  }
}

/** Atomic map-edit adapter includes hidden objects and preserves original ownership.
 * @param {object} scene Committed entities. @param {object[]} maps Proposed configuration. */
export function objectMapConflicts(scene, maps) {
  const groups = new Map(); // Original map/floor -> actionable conflict count.
  for (const object of scene.objects) {
    // object includes hidden and tall standing entities.
    if (
      objectFits(
        object,
        maps.find((map) => map.mapId === object.mapId),
      )
    )
      continue; // map must retain original identity.
    const key = JSON.stringify([object.mapId, object.floor]); // Group by original owner, never a neighbouring substitute.
    const group = groups.get(key) ?? {
      kind: "object",
      mapId: object.mapId,
      floor: object.floor,
      count: 0,
    }; // Report no private artwork or paths.
    group.count++;
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** User-approved 2026-10-26 fog policy: every cell covered by the rotated AABB, not the polygon.
 * Boundary-only contact does not expand a nonzero extent; a zero-width standing projection uses its cell,
 * or both sides when exactly on a grid line. Only the bottom floor is returned.
 * @param {object} object Validated committed geometry. */
export function objectOccupiedCells(object) {
  const bounds = objectBounds(object); // Same continuous projection as fit/render; conservative fog envelope by user choice.
  const cells = []; // Bounded by at most a rotated 50x50 footprint, clipped to the 200x200 board.
  const start = (minimum, maximum) =>
    Math.max(
      0,
      Math.floor(minimum + OBJECT.epsilon) -
        (Math.abs(maximum - minimum) < OBJECT.epsilon &&
        Math.abs(minimum - Math.round(minimum)) < OBJECT.epsilon
          ? 1
          : 0),
    ); // minimum/maximum are grid extents; gridline-only projection touches both sides.
  const end = (minimum, maximum) =>
    Math.min(
      LIMITS.gridSize - 1,
      Math.abs(maximum - minimum) < OBJECT.epsilon
        ? Math.floor(maximum + OBJECT.epsilon)
        : Math.ceil(maximum - OBJECT.epsilon) - 1,
    ); // minimum/maximum exclude boundary-only contact for nonzero spans.
  for (let y = start(bounds.minY, bounds.maxY); y <= end(bounds.minY, bounds.maxY); y++)
    // y is covered GridY.
    for (let x = start(bounds.minX, bounds.maxX); x <= end(bounds.minX, bounds.maxX); x++)
      // x is covered GridX.
      cells.push({ x, y, floor: object.floor });
  return cells;
}

/** @param {object} input Exact current-scene image capability, never an arbitrary asset request. */
export function validateObjectRequest(input) {
  exactObject(input, ["worldId", "generation", "sceneId", "revision", "objectId"]);
  for (const key of ["worldId", "sceneId", "objectId"]) entityId(input[key]); // key binds a world/scene/entity.
  revision(input.generation);
  revision(input.revision);
  return input;
}
import { fullyFogged } from "./fog.mjs";
