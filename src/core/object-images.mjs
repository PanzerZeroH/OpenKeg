import { AssetService } from "./assets.mjs";
import { validateObjectRequest } from "../shared/scene-objects.mjs";
import { canSeeObject } from "./scene-objects.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Re-resolve scene ownership/publication at begin and every chunk ACK through ResourceSender.
 * @param {object} authority GM owner. @param {object} files GM managed files. @param {object} session Authenticated actor. @param {object} input Exact scene image request. */
export function objectResource(authority, files, session, input) {
  validateObjectRequest(input);
  const member = authority.authenticated(session); // Navigation is a server-owned capability.
  requireCondition(
    authority.worldId === input.worldId && authority.generation === input.generation,
    "STALE",
  );
  requireCondition(member.navigation.sceneId === input.sceneId, "FORBIDDEN");
  const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry resolves committed owner.
  requireCondition(scene?.revision === input.revision, "STALE");
  const object = scene.objects.find((entry) => entry.objectId === input.objectId); // entry must be visible through every ancestor.
  requireCondition(object && canSeeObject(authority, session, scene, object), "FORBIDDEN");
  const assets = new AssetService(files); // Current safe registry, no PL-controlled paths.
  const record = assets.record(object.assetId); // Trusted stable object reference only.
  requireCondition(record.category === "ObjectImages", "FORBIDDEN");
  return {
    descriptor: {
      id: record.id,
      type: "object",
      hash: record.game.hash,
      bytes: record.game.bytes,
      version: scene.revision,
    },
    name: record.name,
    verify: () => assets.read(record, "original").fill(0),
    read: () => assets.read(record),
  };
}

/** @param {object} client PL core. @param {object} input Scene-bound image request. */
export function validatePlayerObject(client, input) {
  validateObjectRequest(input);
  const projection = client.snapshot?.projection; // Only fully ordered replica state authorizes bytes.
  requireCondition(
    client.joined &&
      client.replica.phase === "ready" &&
      projection?.worldId === input.worldId &&
      projection.generation === input.generation &&
      projection.currentScene?.sceneId === input.sceneId &&
      projection.currentScene.revision === input.revision,
    "STALE",
  );
  const object = projection.currentScene.objects?.find(
    (entry) => entry.objectId === input.objectId,
  ); // entry was filtered on GM before serialization.
  requireCondition(Boolean(object), "FORBIDDEN");
  return { id: object.assetId, type: "object", version: input.revision };
}
