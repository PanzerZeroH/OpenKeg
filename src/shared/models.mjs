import { validateObject } from "./scene-objects.mjs";
import { SAVE } from "./save-policy.mjs";
import { validateDistance } from "./scene-tools.mjs";
import { validateStatusIcons } from "./status-icons.mjs";
import { tokenFits } from "./tokens.mjs";
import { isWritableField, validateFieldValue, validateTemplate } from "./templates.mjs";
export { validateTemplate } from "./templates.mjs";
import { LIMITS, ENGINE } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";
import { validateMaps } from "./scene-geometry.mjs";
import {
  exactObject,
  boundedText,
  entityId,
  integer,
  revision,
  serializedBytes,
} from "./validation.mjs";

/** @param {unknown} value Strict boolean. */
function boolean(value) {
  requireCondition(typeof value === "boolean");
}
/** @param {unknown} value SHA-256 content identity. */
function hash(value) {
  requireCondition(typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value));
}
/** @param {unknown} value Array. @param {number} maximum Item bound. @param {Function} validate Per-item schema. */
function list(value, maximum, validate) {
  requireCondition(Array.isArray(value) && value.length <= maximum, "CAPACITY");
  // item is a single typed collection entry.
  for (const item of value) validate(item);
}
/** @param {object[]} values Typed collection. @param {string} key Stable identity field. */
function unique(values, key) {
  requireCondition(new Set(values.map((item) => item[key])).size === values.length);
} // item supplies its stable ID.

/** @param {object} asset Original asset reference; never arbitrary OS paths or raw image bytes. */
export function validateAsset(asset) {
  exactObject(asset, ["id", "category", "relativePath", "hash", "bytes"]);
  entityId(asset.id);
  hash(asset.hash);
  requireCondition(
    ["Maps", "CharacterImages", "ObjectImages", "StatusIcons"].includes(asset.category),
  );
  // Chapter11 supports originals dropped directly into a category; legacy UUID.asset references remain valid.
  const filename =
    typeof asset.relativePath === "string"
      ? asset.relativePath.slice(asset.category.length + 1)
      : ""; // One Windows-safe source component, never an absolute path.
  boundedText(filename, ENGINE.fileNameCharacters, 1);
  requireCondition(asset.relativePath === `${asset.category}/${filename}`, "PATH");
  requireCondition(
    !/[<>:"/\\|?*\x00-\x1f]/.test(filename) &&
      !/[. ]$/.test(filename) &&
      !filename.includes(".transaction-"),
    "PATH",
  );
  requireCondition(!/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(filename), "PATH");
  const byteLimits = {
    Maps: LIMITS.mapOriginalBytes,
    CharacterImages: LIMITS.tokenOriginalBytes,
    ObjectImages: LIMITS.objectOriginalBytes,
    StatusIcons: LIMITS.iconOriginalBytes,
  }; // Category-specific original file ceilings.
  integer(asset.bytes, 0, byteLimits[asset.category]);
}

/** @param {object} card Card data. @param {Map} snapshots Validated immutable snapshot lookup. */
export function validateCard(card, snapshots) {
  serializedBytes({ base: card.base, values: card.values }, LIMITS.cardBytes); // Spec excludes identity, permissions and shared snapshot.
  exactObject(card, ["cardId", "templateSnapshotHash", "base", "values", "public"]);
  entityId(card.cardId);
  hash(card.templateSnapshotHash);
  boolean(card.public);
  requireCondition(snapshots.has(card.templateSnapshotHash));
  exactObject(card.base, ["name", "tokenImage", "tokenSize"]);
  boundedText(card.base.name, LIMITS.cardBytes); // Serialized byte gate provides the actual product limit.
  if (card.base.tokenImage !== null) entityId(card.base.tokenImage);
  requireCondition(LIMITS.tokenSizes.includes(card.base.tokenSize));
  const fields = snapshots.get(card.templateSnapshotHash).rows.flatMap((row) => row.columns); // row supplies ordered fields.
  const writable = fields.filter(isWritableField); // Use the same filled shape as live calculations.
  exactObject(
    card.values,
    writable.map((field) => field.fieldId),
  ); // No client-submitted formula results.
  // field is a writable schema field; value comes from untrusted card data.
  for (const field of writable) {
    const value = card.values[field.fieldId];
    validateFieldValue(field, value);
    // Persisted token values must already be normalized, even though live edits can normalize drafts.
    if (["hp", "tempHp", "maxHp", "ac"].includes(field.special))
      integer(
        value,
        field.special === "maxHp" ? 1 : field.special === "tempHp" ? 0 : LIMITS.integerMin,
        LIMITS.integerMax,
      );
  }
}

/** @param {object} placement Common grid placement from future validated commands. */
function placement(placement) {
  integer(placement.floor, LIMITS.floorMin, LIMITS.floorMax);
  integer(placement.x, 0, LIMITS.gridSize - 1);
  integer(placement.y, 0, LIMITS.gridSize - 1);
}

/** Basic world model validates relationships and capacity without defining unapproved defaults.
 * @param {object} state Complete persistent state proposed for commit.
 * @param {number} maximum Serialized room ceiling, injectable only in pure-core tests.
 */
export function validatePersistent(state, maximum = LIMITS.roomBytes) {
  const steps = validatePersistentSteps(state, maximum); // Shared rules: synchronous commands drain without interleaving their atomic validation.
  let step = steps.next(); // Generator completion carries the exact capacity result.
  while (!step.done) step = steps.next();
  return step.value;
}

/** Cooperative counterpart uses identical validation rules; the file reader yields between bounded units.
 * @param {object} state Complete candidate tree. @param {number} maximum Exact room byte ceiling. */
export function* validatePersistentSteps(state, maximum = LIMITS.roomBytes) {
  const bytes =
    (yield* persistentSizeSteps(state, maximum - SAVE.overheadBytes)) + SAVE.overheadBytes; // No whole-world JSON or blocking whole-tree size traversal.
  exactObject(state, ["formatVersion", "settings", "scenes", "assets", "snapshots", "cards"]);
  requireCondition(state.formatVersion === ENGINE.formatVersion, "VERSION");
  exactObject(state.settings, [
    "floorSpacing",
    "allowDownloads",
    "distancePerGrid",
    ...(Object.hasOwn(state.settings, "tokenMode") ? ["tokenMode"] : []),
  ]);
  if (Object.hasOwn(state.settings, "tokenMode"))
    requireCondition(["standing", "flat"].includes(state.settings.tokenMode));
  integer(state.settings.floorSpacing, LIMITS.floorSpacingMin, LIMITS.floorSpacingMax);
  boolean(state.settings.allowDownloads);
  validateDistance(state.settings.distancePerGrid);
  requireCondition(
    Array.isArray(state.assets) && state.assets.length <= ENGINE.jsonNodes,
    "CAPACITY",
  );
  for (const asset of state.assets) {
    validateAsset(asset);
    yield;
  } // asset is one bounded reference.
  unique(state.assets, "id");
  const snapshots = new Map(); // Content hash to immutable template; shared snapshots count once.
  requireCondition(
    Array.isArray(state.snapshots) && state.snapshots.length <= LIMITS.cards,
    "CAPACITY",
  );
  for (const snapshot of state.snapshots) {
    // snapshot is one content-addressed template record.
    exactObject(snapshot, ["hash", "template"]);
    hash(snapshot.hash);
    validateTemplate(snapshot.template);
    requireCondition(!snapshots.has(snapshot.hash));
    snapshots.set(snapshot.hash, snapshot.template);
    yield;
  }
  requireCondition(Array.isArray(state.cards) && state.cards.length <= LIMITS.cards, "CAPACITY");
  for (const card of state.cards) {
    validateCard(card, snapshots);
    yield;
  } // card is a bounded 4MiB validation unit, not the whole room.
  unique(state.cards, "cardId");
  const cards = new Set(state.cards.map((card) => card.cardId)); // card is one valid instance.
  requireCondition(Array.isArray(state.scenes) && state.scenes.length <= LIMITS.scenes, "CAPACITY");
  for (const scene of state.scenes) {
    // scene is an ordered world scene.
    exactObject(scene, [
      "sceneId",
      "name",
      "public",
      "revision",
      "maps",
      "tokens",
      "objects",
      "fog",
      ...(Object.hasOwn(scene, "floorVisibility") ? ["floorVisibility"] : []),
    ]);
    if (scene.floorVisibility !== undefined) {
      requireCondition(
        Array.isArray(scene.floorVisibility) &&
          scene.floorVisibility.length === LIMITS.floorMax - LIMITS.floorMin + 1,
      );
      for (const visible of scene.floorVisibility) boolean(visible); // visible controls the floor indexed by floor - floorMin; legacy scenes default to public.
    }
    entityId(scene.sceneId);
    boundedText(scene.name, LIMITS.sceneNameCharacters, 1);
    boolean(scene.public);
    revision(scene.revision);
    list(scene.maps, LIMITS.mapsPerScene, (map) => {
      // map is a layout referencing a managed original.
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
      placement(map);
      boolean(map.public);
      integer(map.width, 1, LIMITS.gridSize - map.x);
      integer(map.height, 1, LIMITS.gridSize - map.y);
      requireCondition(
        state.assets.some((asset) => asset.id === map.assetId && asset.category === "Maps"),
      ); // asset is the referenced original.
    });
    unique(scene.maps, "mapId");
    validateMaps(scene.maps); // Rotation defaults to zero for older worlds; occupied rectangles cannot overlap.
    list(scene.tokens, LIMITS.tokensPerScene, (token) => {
      // token is one card-bound scene entity.
      exactObject(token, [
        "tokenId",
        "cardId",
        "mapId",
        "floor",
        "x",
        "y",
        "rotation",
        "public",
        "statusIcons",
      ]);
      entityId(token.tokenId);
      requireCondition(cards.has(token.cardId));
      entityId(token.mapId);
      placement(token);
      boolean(token.public);
      requireCondition(Number.isFinite(token.rotation));
      const card = state.cards.find((entry) => entry.cardId === token.cardId); // entry supplies the sole footprint size.
      requireCondition(
        tokenFits(
          token,
          scene.maps.find((map) => map.mapId === token.mapId),
          card.base.tokenSize,
        ),
        "TOKEN_FIT",
      ); // map must retain original ownership.
      validateStatusIcons(token.statusIcons);
    });
    unique(scene.tokens, "tokenId");
    unique(scene.tokens, "cardId");
    list(scene.objects, LIMITS.objectsPerScene, (object) => {
      // object uses the same same-map geometry as creation and future transforms.
      validateObject(object, scene.maps);
      requireCondition(
        state.assets.some(
          (asset) => asset.id === object.assetId && asset.category === "ObjectImages",
        ),
      ); // asset must be a registered object original.
    });
    unique(scene.objects, "objectId");
    const fogCells = new Set(); // Reject duplicated or off-map persistent coordinates before loading/saving.
    requireCondition(
      Array.isArray(scene.fog) &&
        scene.fog.length <=
          LIMITS.gridSize * LIMITS.gridSize * (LIMITS.floorMax - LIMITS.floorMin + 1),
      "CAPACITY",
    );
    for (const cell of scene.fog) {
      // cell is persistent absolute floor geometry, never a map-relative offset.
      exactObject(cell, ["floor", "x", "y"]);
      placement(cell);
      requireCondition(!fogCells.has(fogKey(cell)) && mappedCell(scene.maps, cell));
      fogCells.add(fogKey(cell));
      yield;
    }
    yield;
  }
  unique(state.scenes, "sceneId");
  unique(state.scenes, "name");
  // card is a validated card; optional image must reference a managed character original.
  for (const card of state.cards)
    if (card.base.tokenImage !== null)
      requireCondition(
        state.assets.some(
          (asset) => asset.id === card.base.tokenImage && asset.category === "CharacterImages",
        ),
      );
  return { bytes, nearCapacity: bytes >= maximum * ENGINE.warningRatio };
}

/** Count the same canonical JSON bytes as serializedBytes, yielding at each bounded scalar/container.
 * @param {unknown} root JSON candidate. @param {number} maximum Payload allowance excluding header/hash. */
function* persistentSizeSteps(root, maximum) {
  let total = 0; // Exact UTF-8 and escaping count across all fields, not source-file whitespace.
  /** @param {unknown} value Next JSON node. @param {number} depth Bounded recursion depth. */
  function* visit(value, depth) {
    requireCondition(depth <= ENGINE.jsonDepth, "DEPTH");
    if (value && typeof value === "object") {
      requireCondition(
        Array.isArray(value) ||
          Object.getPrototypeOf(value) === Object.prototype ||
          Object.getPrototypeOf(value) === null,
      );
      const keys = Object.keys(value); // Only bounded own keys, never a copied subtree.
      total += 2 + Math.max(0, keys.length - 1);
      for (const key of keys) {
        if (!Array.isArray(value)) total += serializedBytes(key) + 1; // key adds JSON string and colon.
        yield* visit(value[key], depth + 1);
      }
    } else total += serializedBytes(value); // One already schema-bounded scalar; canonical number/escape rules stay centralized.
    requireCondition(total <= maximum, "CAPACITY");
    yield;
  }
  yield* visit(root, 0);
  return total;
}

/** Persistent registry: later chapters extend schemas here before adding a feature's writes. */
export const LIFECYCLE = Object.freeze({
  persistent: Object.freeze(["settings", "scenes", "assets", "snapshots", "cards"]),
  transient: Object.freeze([
    "fogGesture", // Local locked floor/submode/preview and unknown command receipt; committed cells live inside scenes.
    "sceneTools", // One bounded effect group per authenticated sender; individual indications retain their own second, never saved/replayed.
    "connections",
    "grants",
    "locks",
    "chat",
    "rolls",
    "music",
    "transfers",
    "cardUploads", // Bounded reverse buffers/timers are wiped on cancel, revocation, disconnect or reset.
    "cardContentJobs", // Native worker lifetimes; no incomplete image/container bytes in persistent state.
    "camera",
    "sceneNavigation",
    "sceneLoads", // Configuration nonces, readiness reports and bounded departed roster are session-only.
    "undo",
    "mapDrafts",
    "objectMaterialPreferences", // Local page-only next-generation dimensions/mode; never world or browser storage.
    "objectJobs", // Library/preview/creation HTTP, native decoding and GPU work cancel on their owning lifetime.
    "objectSelection", // Per-user selected ID and object-priority switch, never shared/persisted.
    "objectOperations", // Local gesture preview, bounded lease and exact uncertain receipt.
    "mapEditorSessions",
    "playerCache",
  ]),
  local: Object.freeze([
    "language",
    "volume",
    "autosave",
    "autosaveMinutes",
    "toolColor",
    "bindings",
  ]),
});
import { fogKey, mappedCell } from "./fog.mjs";
