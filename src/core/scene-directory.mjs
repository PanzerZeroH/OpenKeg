import { randomUUID, createHash } from "node:crypto";
import catalog from "../catalog.json" with { type: "json" }; // Single catalog supplies the shared room-data prefix.
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import {
  boundedText,
  entityId,
  exactObject,
  nextRevision,
  integer,
} from "../shared/validation.mjs";

/** Scene commands share the authority's dedup, generation and atomic publication boundary. */
export const SCENE_COMMANDS = Object.freeze([
  "scene.create",
  "scene.rename",
  "scene.visibility",
  "scene.delete",
  "scene.reorder",
  "scene.enter",
  "scene.leave",
  "scene.summon",
  "scene.floorVisibility",
  "scene.mapVisibility",
]);

/** Bind a deletion confirmation to the current associated entities, including live token additions.
 * @param {object} scene Current authoritative scene. */
export function sceneDeletionImpact(scene) {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify([
        scene.revision,
        scene.maps.map((map) => map.mapId),
        scene.tokens.map((token) => token.tokenId),
      ]),
    )
    .digest("hex")}`; // map/token IDs bind counts to the actual displayed associations without card data.
}

/** Build the same empty hidden scene for new-room initialization and the GM add command.
 * Caller owns capacity/transaction checks; loading or resetting a world must never call this constructor.
 * @param {object[]} scenes Validated current directory, used only for the smallest unused default name. */
export function createEmptyScene(scenes) {
  const prefix = catalog["scene.defaultNamePrefix"].en; // Fixed catalog column keeps the persisted name independent of each viewer's language.
  const usedNames = new Set(scenes.map((scene) => scene.name)); // All committed scene names reserve exact matches, including manually assigned names.
  let suffix = 1; // Start at the smallest positive integer, per specification 2.10:7.
  let name = `${prefix}${suffix}`; // Use one candidate for the collision check and the committed name.
  while (usedNames.has(name)) {
    suffix += 1;
    name = `${prefix}${suffix}`;
  }
  return {
    sceneId: randomUUID(),
    name,
    public: false, // Scene publication remains independent of its seven floor permissions.
    revision: "1",
    floorVisibility: Array.from({ length: LIMITS.floorMax - LIMITS.floorMin + 1 }, () => true),
    maps: [],
    tokens: [],
    objects: [],
    fog: [],
  };
}

/** Validate the exact payload before checking or mutating any shared state.
 * @param {object} command Untrusted, already validated command envelope. */
export function validateSceneCommand(command) {
  if (command.kind === "scene.delete" && Object.hasOwn(command.payload, "impactHash")) {
    exactObject(command.payload, ["impactHash"]);
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(command.payload.impactHash));
  } else if (command.kind === "scene.floorVisibility" || command.kind === "scene.mapVisibility") {
    exactObject(command.payload, [
      command.kind === "scene.floorVisibility" ? "floor" : "mapId",
      "public",
    ]);
    requireCondition(typeof command.payload.public === "boolean");
    if (command.kind === "scene.floorVisibility")
      integer(command.payload.floor, LIMITS.floorMin, LIMITS.floorMax);
    else entityId(command.payload.mapId);
  } else if (command.kind === "scene.rename") {
    exactObject(command.payload, ["name"]);
    boundedText(command.payload.name, LIMITS.sceneNameCharacters, 1);
    requireCondition(command.payload.name.trim().length > 0);
  } else if (command.kind === "scene.visibility") {
    exactObject(command.payload, ["public"]);
    requireCondition(typeof command.payload.public === "boolean");
  } else if (command.kind === "scene.reorder") {
    exactObject(command.payload, ["sceneIds"]);
    requireCondition(
      Array.isArray(command.payload.sceneIds) && command.payload.sceneIds.length <= LIMITS.scenes,
    );
    for (const sceneId of command.payload.sceneIds) entityId(sceneId); // sceneId is an opaque ordered member.
  } else exactObject(command.payload, []);
}

/** Compute a complete transaction; caller measures/freezes persistent state before applying navigation.
 * @param {object} authority Sole GM authority, with authenticated session records.
 * @param {object} session Trusted capability.
 * @param {object} command Validated intent, never trusted role data. */
export function prepareSceneCommand(authority, session, command) {
  const caller = authority.authenticated(session); // Only this connection may choose its own scene.
  const navigation = new Map(); // Staged session transitions; never persisted or broadcast to other players.
  let scenes = authority.state.scenes; // Copy on write preserves geometry and original assets.
  let catalogRevision = authority.catalogRevision; // Independent revision prevents concurrent creates/reorders from overwriting one another.
  let resultRevision = "1"; // Navigation receipts do not claim a configuration mutation.
  /** @param {object} entry Authenticated session state. @param {string|null} sceneId Authorized destination or waiting. */
  function move(entry, sceneId) {
    navigation.set(entry, { sceneId, revision: nextRevision(entry.navigation.revision) });
  }
  if (["scene.create", "scene.reorder"].includes(command.kind)) {
    requireCondition(
      command.entityId === authority.worldId && command.revision === catalogRevision,
      "STALE",
    );
    if (command.kind === "scene.create") {
      requireCondition(scenes.length < LIMITS.scenes, "CAPACITY");
      const created = createEmptyScene(scenes); // Same approved seven public floors and hidden scene as the initial room scene.
      scenes = [...scenes, created];
      move(caller, created.sceneId);
    } else {
      const ordered = command.payload.sceneIds; // Complete permutation, not an arbitrary subset or duplicate insertion.
      requireCondition(
        ordered.length === scenes.length &&
          new Set(ordered).size === scenes.length &&
          ordered.every((sceneId) => scenes.some((scene) => scene.sceneId === sceneId)),
        "CONFLICT",
      ); // sceneId/scene compare membership only.
      scenes = ordered.map((sceneId) => scenes.find((scene) => scene.sceneId === sceneId)); // sceneId/scene preserve entity bodies.
    }
  } else if (command.kind === "scene.leave") {
    requireCondition(command.entityId === authority.worldId && command.revision === "1", "STALE");
    move(caller, null);
  } else {
    const scene = scenes.find((item) => item.sceneId === command.entityId); // item is a current scene, never a path.
    requireCondition(Boolean(scene) && (session.role === "gm" || scene.public), "NOT_FOUND");
    requireCondition(command.revision === scene.revision, "STALE");
    if (
      command.kind === "scene.delete" &&
      (scene.tokens.length || Object.hasOwn(command.payload, "impactHash"))
    )
      requireCondition(command.payload.impactHash === sceneDeletionImpact(scene), "STALE"); // A new token after the modal requires a fresh confirmation.
    resultRevision = scene.revision;
    if (command.kind === "scene.enter") move(caller, scene.sceneId);
    else if (command.kind === "scene.summon") {
      requireCondition(scene.public && caller.navigation.sceneId === scene.sceneId, "FORBIDDEN");
      for (const entry of authority.sessions.values()) {
        if (entry.role === "pl" && entry.sceneOnline) move(entry, scene.sceneId); // entry has completed joining; bootstrap-only sessions must still start in waiting.
      }
    } else {
      if (command.kind === "scene.rename")
        requireCondition(
          !scenes.some((item) => item !== scene && item.name === command.payload.name),
          "CONFLICT",
        ); // item tests room-wide uniqueness, including hidden scenes.
      resultRevision = nextRevision(scene.revision);
      let replacement = { ...scene, ...command.payload, revision: resultRevision }; // Exact supported mutations below never copy UI-only floor/map selectors into persistent data.
      if (command.kind === "scene.floorVisibility") {
        const floorVisibility = scene.floorVisibility
          ? [...scene.floorVisibility]
          : Array.from({ length: LIMITS.floorMax - LIMITS.floorMin + 1 }, () => true); // Copy flags without overwriting each map's individual public value.
        floorVisibility[command.payload.floor - LIMITS.floorMin] = command.payload.public;
        replacement = { ...scene, floorVisibility, revision: resultRevision };
      } else if (command.kind === "scene.mapVisibility") {
        requireCondition(
          scene.maps.some((map) => map.mapId === command.payload.mapId),
          "NOT_FOUND",
        ); // map belongs to this revision of this scene.
        replacement = {
          ...scene,
          revision: resultRevision,
          maps: scene.maps.map((map) =>
            map.mapId === command.payload.mapId ? { ...map, public: command.payload.public } : map,
          ),
        }; // map keeps geometry/assets intact.
      }
      scenes =
        command.kind === "scene.delete"
          ? scenes.filter((item) => item !== scene)
          : scenes.map((item) => (item === scene ? replacement : item)); // item retains all unrelated configuration.
      if (
        command.kind === "scene.delete" ||
        (command.kind === "scene.visibility" && !command.payload.public)
      ) {
        for (const entry of authority.sessions.values()) {
          if (
            entry.navigation.sceneId === scene.sceneId &&
            (command.kind === "scene.delete" || entry.role === "pl")
          )
            move(entry, null); // entry loses access before the next projection.
        }
      }
    }
  }
  if (scenes !== authority.state.scenes) catalogRevision = nextRevision(catalogRevision);
  if (["scene.create", "scene.reorder"].includes(command.kind)) resultRevision = catalogRevision;
  return { state: { ...authority.state, scenes }, navigation, catalogRevision, resultRevision };
}
