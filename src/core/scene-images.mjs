import { AssetService } from "./assets.mjs";
import { imagePlaceholder } from "../shared/image-policy.mjs";
import { exactObject, entityId, revision } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { validateImageRequest, validateDescriptor } from "../shared/resource-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";

/** Remote resource adapter: re-resolves trusted authority state on every ACK, never accepts a path.
 * @param {object} authority GM world owner. @param {object} files GM managed filesystem.
 * @param {object} session Authenticated transport capability. @param {object} input Version-bound map request. */
export function sceneResource(authority, files, session, input) {
  validateImageRequest(input);
  const member = authority.authenticated(session); // Server-issued session, not a claimed role.
  requireCondition(
    authority.worldId === input.worldId && authority.generation === input.generation,
    "STALE",
  );
  requireCondition(member.navigation.sceneId === input.sceneId, "FORBIDDEN");
  const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry is current committed state.
  requireCondition(scene?.revision === input.revision, "STALE");
  const map = scene.maps.find((entry) => entry.mapId === input.mapId); // entry is an actual placement in this scene.
  requireCondition(
    Boolean(map) &&
      scene.public &&
      map.public &&
      scene.floorVisibility[map.floor - LIMITS.floorMin],
    "FORBIDDEN",
  );
  const assets = new AssetService(files); // Read latest registry; same-name replacement cannot retain a stale cached record.
  const record = assets.record(map.assetId); // Only authorized IDs reach filesystem resolution.
  requireCondition(record.category === "Maps", "FORBIDDEN");
  return {
    descriptor: validateDescriptor({
      id: record.id,
      type: "map",
      hash: record.game.hash,
      bytes: record.game.bytes,
      version: scene.revision,
    }),
    name: record.name,
    verify: () => assets.read(record, "original").fill(0), // Missing/corrupt originals must also invalidate a PL's otherwise reusable compressed cache hit.
    read: () => assets.read(record),
  };
}

/** Local replica guard used before allocation, cache lookup and publication.
 * @param {object} client Current room client. @param {object} input Exact map request. */
export function validatePlayerImage(client, input) {
  validateImageRequest(input);
  const projection = client.snapshot?.projection; // No state is usable during reset/resynchronization.
  requireCondition(client.joined && client.replica.phase === "ready" && projection, "STALE");
  requireCondition(
    projection.worldId === input.worldId &&
      projection.generation === input.generation &&
      projection.currentScene?.sceneId === input.sceneId &&
      projection.currentScene.revision === input.revision,
    "STALE",
  );
  const map = projection.currentScene.maps.find((entry) => entry.mapId === input.mapId); // entry was already projected by GM.
  requireCondition(Boolean(map), "FORBIDDEN");
  return { id: map.assetId, type: "map", version: input.revision };
}

/** Only local GM may read disk. PL image delivery remains the chapter15 single-TLS resource interface.
 * @param {object} rooms Existing core room manager. @param {object} files Managed UserData capability.
 * @param {object} input Exact generation/revision-bound map reference. */
export function sceneImage(rooms, files, input) {
  exactObject(input, ["worldId", "generation", "sceneId", "revision", "mapId"]);
  entityId(input.worldId);
  entityId(input.sceneId);
  entityId(input.mapId);
  revision(input.generation);
  revision(input.revision);
  requireCondition(rooms.phase === "hosting", "FORBIDDEN");
  const authority = rooms.host.authority; // Sole state owner, independent of browser claims.
  requireCondition(
    authority.worldId === input.worldId && authority.generation === input.generation,
    "STALE",
  );
  requireCondition(
    authority.authenticated(rooms.host.gm).navigation.sceneId === input.sceneId,
    "FORBIDDEN",
  );
  const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry must still be current, not a prior scene request.
  requireCondition(scene?.revision === input.revision, "STALE");
  const map = scene.maps.find((entry) => entry.mapId === input.mapId); // entry is a configured placement, never an arbitrary file path.
  requireCondition(Boolean(map), "NOT_FOUND");
  const reference = authority.state.assets.find((entry) => entry.id === map.assetId); // entry supplies the original safe filename if its local registry disappeared.
  const assets = new AssetService(files); // Read the current validated registry without keeping a stale per-browser copy.
  try {
    return assets.resolve(map.assetId, map);
  } catch (error) {
    // error preserves IO/path failures; only an absent registry record becomes a missing-image placeholder.
    if (error.code !== "NOT_FOUND") throw error;
    return imagePlaceholder(map, reference.relativePath.split("/").at(-1), "IMAGE_MISSING");
  }
}
