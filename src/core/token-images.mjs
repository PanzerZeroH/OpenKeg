import { AssetService } from "./assets.mjs";
import { validateTokenRequest } from "../shared/tokens.mjs";
import { canSeeToken } from "./tokens.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Token artwork uses scene visibility, including the linked card's reading permission in full fog.
 * Each resource ACK resolves the current visibility and card revision again.
 * @param {object} authority GM authority. @param {object} files Managed GM files. @param {object} session Trusted session. @param {object} input Captured scene image request. */
export function tokenResource(authority, files, session, input) {
  validateTokenRequest(input);
  const member = authority.authenticated(session); // Navigation can never be supplied by the browser.
  requireCondition(
    authority.worldId === input.worldId && authority.generation === input.generation,
    "STALE",
  );
  requireCondition(member.navigation.sceneId === input.sceneId, "FORBIDDEN");
  const scene = authority.state.scenes.find((entry) => entry.sceneId === input.sceneId); // entry resolves current persistent state.
  requireCondition(scene?.revision === input.revision, "STALE");
  const token = scene.tokens.find((entry) => entry.tokenId === input.tokenId); // entry must belong to this scene.
  requireCondition(token && canSeeToken(authority, session, scene, token), "FORBIDDEN");
  const card = authority.state.cards.find((entry) => entry.cardId === token.cardId); // entry is used only for image identity, never values.
  requireCondition(authority.cards.revision(card.cardId) === input.imageRevision, "STALE");
  requireCondition(card.base.tokenImage !== null, "IMAGE_MISSING");
  const assets = new AssetService(files); // Latest registry, with safe original/path/hash validation.
  const record = assets.record(card.base.tokenImage); // Trusted card image, never arbitrary requested asset ID.
  requireCondition(record.category === "CharacterImages", "FORBIDDEN");
  return {
    descriptor: {
      id: record.id,
      type: "token",
      hash: record.game.hash,
      bytes: record.game.bytes,
      version: input.imageRevision,
    },
    name: "", // Private card names and filenames are not part of the public scene image contract.
    verify: () => assets.read(record, "original").fill(0),
    read: () => assets.read(record),
  };
}

/** @param {object} client Current PL core. @param {object} input Scene-bound image request. */
export function validatePlayerToken(client, input) {
  validateTokenRequest(input);
  const projection = client.snapshot?.projection; // Only completely validated replica state may authorize bytes.
  requireCondition(
    client.joined &&
      client.replica.phase === "ready" &&
      projection?.worldId === input.worldId &&
      projection.generation === input.generation &&
      projection.currentScene?.sceneId === input.sceneId &&
      projection.currentScene.revision === input.revision,
    "STALE",
  );
  const token = projection.currentScene.tokens?.find((entry) => entry.tokenId === input.tokenId); // entry was filtered by GM before serialization.
  requireCondition(token?.imageId && token.imageRevision === input.imageRevision, "FORBIDDEN");
  return { id: token.imageId, type: "token", version: input.imageRevision };
}
