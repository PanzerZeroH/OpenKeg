import { validateStatusIcons } from "./status-icons.mjs";
import { validateHealthView } from "./token-health.mjs";
import { LIMITS } from "./limits.mjs";
import { exactObject, entityId, integer, revision } from "./validation.mjs";
import { requireCondition, DomainError } from "./errors.mjs";

/** Rendering constants in grid units; product limits remain in LIMITS. */
export const TOKEN = Object.freeze({
  defaultMode: "standing", // D05: explicitly selected by the user on 2026-10-24.
  modes: Object.freeze(["standing", "flat"]), // Exactly the two room-wide modes in 2.19.6.
  heightRatio: 0.9, // Specification 2.19.6:4, relative to floor spacing.
  radians: Math.PI / 180, // Mathematical conversion from persisted degrees.
  offset: 0.025, // Grid units above the owning map to avoid coplanar flicker.
  stackOffset: 0.0001, // Bounded per-token depth separation; array order is overlap order.
  outline: 0xffec83, // Matches the viewport's accessible hover border.
  placeholder: 0x800080, // Missing-image purple, distinct from an intentionally empty image.
  visibleColor: 0xffffff, // Preserve original image color for published contents.
  hiddenColor: 0x8c8c8c, // GM-only dimming, without changing PL projection rules.
  translucent: 0.28, // Same local whole-floor opacity as the map renderer.
  alphaTest: 0.001, // Fully transparent texels never write depth; RayCast still uses the full rectangle.
  planeRotation: -Math.PI / 2, // Mathematical XY-to-XZ conversion.
});

/** @param {object} token Scene entity. @param {object|undefined} map Original owning map. @param {number} size Card-owned square footprint. */
export function tokenFits(token, map, size) {
  return Boolean(
    map &&
    map.floor === token.floor &&
    token.x >= map.x &&
    token.y >= map.y &&
    token.x + size <= map.x + map.width &&
    token.y + size <= map.y + map.height,
  );
}

/** Uses the same geometry for imports, ordinary edits and map apply. Hidden scenes participate.
 * @param {object} state Current world. @param {object} next Proposed card. */
export function validateTokenCard(state, next) {
  const conflicts = state.scenes
    .filter((scene) =>
      scene.tokens.some(
        (token) =>
          token.cardId === next.cardId &&
          !tokenFits(
            token,
            scene.maps.find((map) => map.mapId === token.mapId),
            next.base.tokenSize,
          ),
      ),
    )
    .map((scene) => scene.name); // scene/token/map inspect only original ownership, never adjacent maps.
  if (conflicts.length) throw new DomainError("TOKEN_CARD_FIT", { scenes: conflicts.join(", ") });
}

/** Pure adapter installed into the existing map editor; groups invalid entities for actionable errors.
 * @param {object} scene Current scene. @param {object[]} maps Proposed maps. @param {object[]} cards Current bound cards. */
export function tokenMapConflicts(scene, maps, cards) {
  const conflicts = new Map(); // Original map identity to grouped count; never reassign a token to a neighbour.
  for (const token of scene.tokens) {
    const card = cards.find((entry) => entry.cardId === token.cardId); // entry is a current authoritative card.
    if (
      tokenFits(
        token,
        maps.find((map) => map.mapId === token.mapId),
        card.base.tokenSize,
      )
    )
      continue; // map retains the same stable identity.
    const key = `${token.floor}/${token.mapId}`; // Grouping only, not a persisted identity.
    const conflict = conflicts.get(key) ?? {
      kind: "token",
      mapId: token.mapId,
      floor: token.floor,
      count: 0,
    };
    conflict.count++;
    conflicts.set(key, conflict);
  }
  return [...conflicts.values()];
}

/** Visibility requires public ancestry for PL. Card reading permission exempts an otherwise visible token from full fog concealment.
 * @param {object} scene Owning scene. @param {object} token Bound entity. @param {boolean} gm Trusted role. @param {number} size Card-owned footprint side. @param {boolean} readable Authenticated card reading permission. */
export function tokenVisible(scene, token, gm = false, size = token.size, readable = false) {
  const map = scene.maps.find((entry) => entry.mapId === token.mapId); // entry resolves the original parent only.
  return (
    gm ||
    Boolean(
      scene.public &&
      token.public &&
      map?.public &&
      (scene.floorVisibility?.[token.floor - LIMITS.floorMin] ?? true) &&
      (readable || !tokenFogged(scene, token, size)),
    )
  );
}

/** Aspect-preserving dimensions. Flat rotated bounding box must fit the square even at arbitrary angles.
 * @param {number} width Raster width. @param {number} height Raster height. @param {number} size Card footprint.
 * @param {number} spacing Floor spacing. @param {string} mode Room mode. @param {number} rotation Shared degrees. */
export function tokenDimensions(width, height, size, spacing, mode, rotation) {
  const angle = rotation * TOKEN.radians; // Common direction, positive GridX at zero.
  const cosine = Math.abs(Math.cos(angle)),
    sine = Math.abs(Math.sin(angle)); // Rotated rectangular extents.
  const scale =
    mode === "standing"
      ? Math.min(size / width, (spacing * TOKEN.heightRatio) / height)
      : Math.min(size / (width * cosine + height * sine), size / (width * sine + height * cosine));
  return { width: width * scale, height: height * scale };
}

/** @param {object} input Scene-authorized image request. */
export function validateTokenRequest(input) {
  exactObject(input, ["worldId", "generation", "sceneId", "revision", "tokenId", "imageRevision"]);
  for (const key of ["worldId", "sceneId", "tokenId"]) entityId(input[key]); // key is an opaque capability-bound identity.
  for (const key of ["generation", "revision", "imageRevision"]) revision(input[key]); // key is an exact 64-bit cursor.
  return input;
}

/** @param {object[]} tokens Recipient-filtered visual entities, without any private card values. @param {object[]} maps Authorized map projection. @param {boolean} gm Recipient role. */
export function validateTokenViews(tokens, maps, gm) {
  requireCondition(Array.isArray(tokens) && tokens.length <= LIMITS.tokensPerScene);
  const ids = new Set(),
    cards = new Set(); // Reject duplicate entities and same-card scene copies.
  for (const token of tokens) {
    exactObject(token, [
      "tokenId",
      "cardId",
      "mapId",
      "floor",
      "x",
      "y",
      "rotation",
      "public",
      "size",
      "imageId",
      "imageRevision",
      "editable",
      "health",
      "statusIcons",
      ...(Object.hasOwn(token, "fogged") ? ["fogged"] : []),
    ]);
    for (const key of ["tokenId", "cardId", "mapId"]) entityId(token[key]); // key names a scene identity only.
    if (token.imageId !== null) entityId(token.imageId);
    revision(token.imageRevision);
    validateHealthView(token.health);
    validateStatusIcons(token.statusIcons);
    if (token.fogged !== undefined) requireCondition(typeof token.fogged === "boolean");
    integer(token.floor, LIMITS.floorMin, LIMITS.floorMax);
    integer(token.x, 0, LIMITS.gridSize - 1);
    integer(token.y, 0, LIMITS.gridSize - 1);
    requireCondition(LIMITS.tokenSizes.includes(token.size) && Number.isFinite(token.rotation));
    requireCondition(typeof token.public === "boolean" && typeof token.editable === "boolean");
    requireCondition(
      (gm || token.public) &&
        tokenFits(
          token,
          maps.find((map) => map.mapId === token.mapId),
          token.size,
        ),
      "SYNC",
    ); // map belongs to this projection.
    requireCondition(!ids.has(token.tokenId) && !cards.has(token.cardId), "SYNC");
    ids.add(token.tokenId);
    cards.add(token.cardId);
  }
}
import { tokenFogged } from "./fog.mjs";
