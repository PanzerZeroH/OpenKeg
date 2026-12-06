import { LIMITS } from "./limits.mjs";
import { focusFloor, mapCenter, mapBounds, SCENE } from "./scene-geometry.mjs";

/** Reversible prototype tuning (ADR0012); grid/floor/angle limits still come from the specification. */
export const CAMERA = Object.freeze({
  elevation: 55, // Initial degrees above the horizontal plane.
  azimuth: 0, // Initial GridX right / GridY down orientation.
  span: 30, // Initial orthographic extent at the reference aspect, grid units.
  viewportAspect: 2, // Reference width/height; fixed horizontal extent lets taller viewports reveal more world.
  minimumSpan: 4, // Zoom-in limit in grid units.
  boundsMargin: 12, // Shared horizontal margin beyond all visible maps, grid units.
  zoomMargin: 2, // Largest visible dimension times this factor is maximum span.
  clearance: 1, // Camera remains at least one unit above focused floor.
  minimumDistance: 400, // Along-view distance; orthographic framing is independent of this value.
  clipMargin: 600, // Covers 200-square board and seven floors at maximum spacing.
  near: 0.1, // Positive clipping plane, engine units.
  panSpeed: 0.65, // View spans per second.
  heightSpeed: 4, // Grid units per second; continuous, no snapping.
  rotateSpeed: 90, // Degrees per second for Q/E.
  dragDegrees: 0.3, // Degrees per CSS pixel for right drag.
  zoomSpeed: 1, // Exponential span change per second for C/V.
  wheelSpeed: 0.0015, // Exponential span change per normalized wheel pixel.
  wheelLine: 16, // CSS pixels per DOM_DELTA_LINE.
  maxWheel: 1000, // Bound per input event before exponential conversion.
  maxFrame: 0.05, // Clamp seconds after stalls; prevents a resumed tab from jumping.
  milliseconds: 1000, // Frame timestamps are milliseconds.
});
/** @param {number} value Requested scalar. @param {number} minimum Inclusive low. @param {number} maximum Inclusive high. */
export function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}
/** @param {object[]} maps Authorized geometry, including locally translucent floors. */
export function initialCamera(maps) {
  const center = mapCenter(maps, 0) ?? { x: 0, y: 0 }; // First entry never searches another floor.
  return {
    x: center.x,
    y: center.y,
    height: 0,
    azimuth: CAMERA.azimuth,
    elevation: CAMERA.elevation,
    span: CAMERA.span,
    top: false,
    restore: null,
    translucent: [],
    coordinates: false,
  };
}
/** @param {object} state Local camera. @param {number} spacing Current shared floor spacing. @param {number} direction +1/-1 quick floor jump. */
export function stepFloor(state, spacing, direction) {
  const current = focusFloor(state.height, spacing); // Uses actual height, not formatted text.
  const target = current + direction; // Empty/hidden floors are deliberately not skipped.
  if (target >= LIMITS.floorMin && target <= LIMITS.floorMax) state.height = target * spacing;
}
/** @param {object} state Local camera. */
export function toggleTop(state) {
  if (state.top) {
    state.azimuth = state.restore.azimuth;
    state.elevation = state.restore.elevation;
    state.restore = null;
  } else {
    state.restore = { azimuth: state.azimuth, elevation: state.elevation };
    state.elevation = LIMITS.cameraAngleMax;
  }
  state.top = !state.top;
}
/** Local presentation only: preserve authority, translucency and whole bottom-floor entities.
 * @param {object} state Current local camera; only the top toggle enables exclusion.
 * @param {number} spacing Shared floor spacing in grid units. @param {number} floor Entity/map bottom floor. */
export function cameraAllowsFloor(state, spacing, floor) {
  return !state.top || floor * spacing <= state.height; // Inclusive slab boundary; never use rounded focusFloor or artwork offsets.
}
/** @param {object} state Local camera. @param {number} right Screen-right displacement, grid units. @param {number} up Screen-up displacement, grid units. */
export function panCamera(state, right, up) {
  const angle = state.azimuth * SCENE.radians; // Horizontal screen basis projected to a constant-height plane.
  state.x += right * Math.cos(angle) - up * Math.sin(angle);
  state.y += -right * Math.sin(angle) - up * Math.cos(angle);
}
/** @param {object} state Local camera. @param {object[]} maps Authorized geometry across every floor. @param {number} spacing Shared spacing. */
export function constrainCamera(state, maps, spacing) {
  const bounds = mapBounds(maps); // Stable across focus boundaries; hidden-to-PL maps do not affect limits.
  state.x = clamp(
    state.x,
    Math.min(0, bounds.minX - CAMERA.boundsMargin),
    bounds.maxX + CAMERA.boundsMargin,
  );
  state.y = clamp(
    state.y,
    Math.min(0, bounds.minY - CAMERA.boundsMargin),
    bounds.maxY + CAMERA.boundsMargin,
  );
  state.height = clamp(state.height, LIMITS.floorMin * spacing, LIMITS.floorMax * spacing);
  state.span = clamp(
    state.span,
    CAMERA.minimumSpan,
    Math.max(
      CAMERA.span,
      Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * CAMERA.zoomMargin,
    ),
  );
  state.elevation = state.top
    ? LIMITS.cameraAngleMax
    : clamp(state.elevation, LIMITS.cameraAngleMin, LIMITS.cameraAngleMax);
}
/** Actual vertical extent preserves horizontal scale on resize without rewriting per-scene zoom.
 * @param {object} state Local canonical zoom. @param {number} width Viewport CSS width. @param {number} height Viewport CSS height. */
export function viewportSpan(state, width, height) {
  return (state.span * CAMERA.viewportAspect * Math.max(1, height)) / Math.max(1, width);
}
/** @param {object} state Local camera. @param {number} spacing Shared floor spacing. Returns derived physical camera without saved-height mutation. */
export function cameraPose(state, spacing) {
  const elevation = state.elevation * SCENE.radians,
    azimuth = state.azimuth * SCENE.radians; // Angular conversion only.
  const floorHeight = focusFloor(state.height, spacing) * spacing; // Camera body constraint; target may remain below this slab.
  const distance = Math.max(
    CAMERA.minimumDistance,
    (floorHeight + CAMERA.clearance - state.height) / Math.sin(elevation),
  ); // Move along the sight line without changing orthographic composition.
  return {
    position: {
      x: state.x + Math.sin(azimuth) * Math.cos(elevation) * distance,
      y: state.height + Math.sin(elevation) * distance,
      z: state.y + Math.cos(azimuth) * Math.cos(elevation) * distance,
    },
    target: { x: state.x, y: state.height, z: state.y },
    up: {
      x: -Math.sin(azimuth) * Math.sin(elevation),
      y: Math.cos(elevation),
      z: -Math.cos(azimuth) * Math.sin(elevation),
    },
    near: CAMERA.near,
    far: distance + CAMERA.clipMargin,
  };
}
/** @param {object} state Camera to integrate. @param {Set<string>} keys Currently held configured actions. @param {number} seconds Bounded frame delta. @param {number} spacing Shared spacing. */
export function integrateCamera(state, keys, seconds, spacing) {
  const delta = Math.min(seconds, CAMERA.maxFrame); // Never integrate a whole background-tab stall.
  panCamera(
    state,
    (Number(keys.has("right")) - Number(keys.has("left"))) * state.span * CAMERA.panSpeed * delta,
    (Number(keys.has("forward")) - Number(keys.has("back"))) * state.span * CAMERA.panSpeed * delta,
  );
  state.height = clamp(
    state.height +
      (Number(keys.has("rise")) - Number(keys.has("fall"))) * CAMERA.heightSpeed * delta,
    LIMITS.floorMin * spacing,
    LIMITS.floorMax * spacing,
  );
  state.azimuth +=
    (Number(keys.has("rotateRight")) - Number(keys.has("rotateLeft"))) * CAMERA.rotateSpeed * delta;
  state.span *= Math.exp(
    (Number(keys.has("zoomOut")) - Number(keys.has("zoomIn"))) * CAMERA.zoomSpeed * delta,
  );
}
