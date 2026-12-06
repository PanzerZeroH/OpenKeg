import { LIMITS } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";
import { exactObject, integer, entityId, revision, boundedText } from "./validation.mjs";
import { containsCell } from "./scene-geometry.mjs";

/** Approved D09 distance limits; other values are bounded transient transport/visual policy in ms/CSS px. */
export const TOOLS = Object.freeze({
  distanceMin: 0.01,
  distanceMax: 10000,
  decimals: 2,
  scale: 100,
  color: "#d99a32",
  labelOutline: "#24180e", // Dark outline keeps source text legible over maps.
  updateMs: 100,
  pollMs: 50,
  indicationMs: 1000,
  leaseMs: 2000,
  sweepMs: 100,
  cancelAttempts: 3,
  requestMs: 5000, // Bound one local transient receipt; expiry already removes a lost sender sooner.
  lineWidth: 3,
  rings: 3,
  ringRadius: 24,
  get pointsPerSender() {
    return Math.ceil(this.indicationMs / this.updateMs);
  }, // Derived live indication bound, preserving each accepted click's full second.
  get effectsMaximum() {
    return (LIMITS.players + 1) * this.pointsPerSender;
  }, // Nine sources times the rate/lifetime bound, not an arbitrary user-visible cap.
});
/** Key-code/action defaults also define the complete supported editable action set. */
export const DEFAULT_BINDINGS = Object.freeze({
  KeyW: "forward",
  KeyA: "left",
  KeyS: "back",
  KeyD: "right",
  KeyQ: "rotateLeft",
  KeyE: "rotateRight",
  KeyR: "rise",
  KeyF: "fall",
  KeyC: "zoomIn",
  KeyV: "zoomOut",
  PageUp: "floorUp",
  PageDown: "floorDown",
});
/** Supported physical keyboard codes exclude modifiers, Escape (cancel), browser/system keys and combinations. */
export const KEY_CODES = Object.freeze([
  ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => `Key${letter}`), // letter names a physical Latin key.
  ...Array.from("0123456789", (digit) => `Digit${digit}`), // digit names a physical number key.
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "Space",
  "BracketLeft",
  "BracketRight",
  "Comma",
  "Period",
  "Slash",
  "Semicolon",
  "Quote",
  "Minus",
  "Equal",
  "Backquote",
]);
/** @param {unknown} value GM decimal multiplier, checked before committing or accepting a snapshot. */
export function validateDistance(value) {
  requireCondition(
    typeof value === "number" &&
      Number.isFinite(value) &&
      value >= TOOLS.distanceMin &&
      value <= TOOLS.distanceMax &&
      Number(value.toFixed(TOOLS.decimals)) === value,
    "DISTANCE",
  );
  return value;
}
/** @param {object} start Grid start. @param {object} end Grid endpoint. @param {number} multiplier Shared GM setting. */
export function toolDistance(start, end, multiplier) {
  return (
    (Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y)) *
      Math.round(validateDistance(multiplier) * TOOLS.scale)) /
    TOOLS.scale
  );
}
/** @param {unknown} color User RGB value; never CSS or HTML. */
export function validateToolColor(color) {
  requireCondition(typeof color === "string" && /^#[a-fA-F0-9]{6}$/.test(color));
  return color.toLowerCase();
}
/** @param {object} bindings Physical code -> action; omitted actions are disabled. */
export function validateBindings(bindings) {
  requireCondition(bindings && typeof bindings === "object" && !Array.isArray(bindings));
  const actions = new Set(); // An action may have at most one binding; key collisions are rejected by the settings UI before constructing this map.
  for (const [code, action] of Object.entries(bindings)) {
    // code/action are untrusted local file fields.
    requireCondition(KEY_CODES.includes(code) && Object.values(DEFAULT_BINDINGS).includes(action));
    requireCondition(!actions.has(action), "KEY_CONFLICT");
    actions.add(action);
  }
  return bindings;
}
/** @param {object} cell Untrusted integer cell, without map identity or resource references. */
export function validateToolCell(cell) {
  exactObject(cell, ["x", "y", "floor"]);
  integer(cell.x, 0, LIMITS.gridSize - 1);
  integer(cell.y, 0, LIMITS.gridSize - 1);
  integer(cell.floor, LIMITS.floorMin, LIMITS.floorMax);
}
/** Shared visible-cell adapter for chapter28 to extend with fog. @param {object} authority Sole GM state. @param {object} session Authenticated capability. @param {string} sceneId Target scene. @param {object} cell Grid cell. */
export function canViewToolCell(authority, session, sceneId, cell) {
  const scene = authority.state.scenes.find((candidate) => candidate.sceneId === sceneId); // candidate is committed scene geometry.
  return Boolean(
    scene &&
    (session.role === "gm" || scene.public) &&
    scene.maps.some(
      (map) =>
        // map public flags do not reveal assets to a receiver.
        map.floor === cell.floor &&
        containsCell(map, cell.x, cell.y) &&
        (session.role === "gm" ||
          (map.public && (scene.floorVisibility?.[cell.floor - LIMITS.floorMin] ?? true))),
    ),
  );
}
/** @param {object} input Exact transient intent. */
export function validateToolInput(input) {
  exactObject(input, [
    "worldId",
    "generation",
    "sceneId",
    "revision",
    "navigationRevision",
    "serial",
    "kind",
    "color",
    "start",
    "end",
  ]);
  entityId(input.worldId);
  entityId(input.sceneId);
  revision(input.generation);
  revision(input.revision);
  revision(input.navigationRevision);
  integer(input.serial, 1, Number.MAX_SAFE_INTEGER);
  requireCondition(["measure", "point", "cancel"].includes(input.kind));
  validateToolColor(input.color);
  if (input.kind !== "cancel") {
    validateToolCell(input.start);
    validateToolCell(input.end);
    if (input.kind === "point")
      requireCondition(
        input.start.x === input.end.x &&
          input.start.y === input.end.y &&
          input.start.floor === input.end.floor,
      );
  } else requireCondition(input.start === null && input.end === null);
  return input;
}
/** @param {object} state Small authoritative transient state, independent of the persistent snapshot stream. */
export function validateToolState(state) {
  exactObject(state, [
    "worldId",
    "generation",
    "sceneId",
    "navigationRevision",
    "effects",
    "serial",
  ]);
  entityId(state.worldId);
  revision(state.generation);
  revision(state.navigationRevision);
  if (state.sceneId !== null) entityId(state.sceneId);
  integer(state.serial, 0, Number.MAX_SAFE_INTEGER);
  requireCondition(Array.isArray(state.effects) && state.effects.length <= TOOLS.effectsMaximum);
  const senders = new Map(),
    identities = new Set(); // senders/identities bound per-source effects and reject repeated event serials.
  for (const effect of state.effects) {
    // effect contains coordinates and safe identity only, never map IDs/resources.
    exactObject(effect, [
      "connectionId",
      "serial",
      "displayName",
      "kind",
      "color",
      "start",
      "end",
      "distance",
      "remainingMs",
    ]);
    entityId(effect.connectionId);
    integer(effect.serial, 1, Number.MAX_SAFE_INTEGER);
    const identity = `${effect.connectionId}:${effect.serial}`; // One accepted effect identity, stable across state refreshes.
    requireCondition(!identities.has(identity));
    identities.add(identity);
    const previous = senders.get(effect.connectionId); // Existing effects from this source must all be point events, unless there is just one measurement.
    requireCondition(!previous || (previous.kind === "point" && effect.kind === "point"));
    const count = (previous?.count ?? 0) + 1; // Point count bound follows accepted input rate and one-second duration.
    requireCondition(
      count <= TOOLS.pointsPerSender && (previous || senders.size < LIMITS.players + 1),
    );
    senders.set(effect.connectionId, { kind: effect.kind, count });
    boundedText(effect.displayName, LIMITS.displayNameCharacters, 1);
    requireCondition(["measure", "point"].includes(effect.kind));
    validateToolColor(effect.color);
    validateToolCell(effect.start);
    validateToolCell(effect.end);
    if (effect.kind === "point")
      requireCondition(
        effect.start.x === effect.end.x &&
          effect.start.y === effect.end.y &&
          effect.start.floor === effect.end.floor,
      );
    requireCondition(
      Number.isFinite(effect.distance) &&
        effect.distance >= 0 &&
        effect.distance <= (LIMITS.gridSize - 1) * TOOLS.distanceMax,
    );
    integer(effect.remainingMs, 0, TOOLS.leaseMs);
  }
  return state;
}
