import { exactObject, entityId, revision, boundedText } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";
import { LIMITS } from "./limits.mjs";
/** Portable binary framing: eight ASCII magic bytes, four uint32 length bytes, 32 SHA-256 bytes. */
export const CARD_FILE_PREFIX_BYTES = 8 + 4 + 32;
/** Uncompressed container admission ceiling, derived from the unchanged original component limits. */
export const CARD_FILE_BYTES =
  LIMITS.templateBytes +
  LIMITS.cardBytes +
  LIMITS.controlBytes +
  LIMITS.tokenOriginalBytes +
  CARD_FILE_PREFIX_BYTES;
/** List-only label budget keeps 100 cards below the control-frame limit. Full names are never truncated in card data. */
export const CARD_LABEL_CHARACTERS = 40;
/** @param {object} input ID-only on-demand request. */
export function validateCardRequest(input) {
  exactObject(input, ["worldId", "generation", "cardId", "revision", "permissionRevision", "type"]);
  entityId(input.worldId);
  entityId(input.cardId);
  revision(input.generation);
  revision(input.revision);
  revision(input.permissionRevision);
  requireCondition(["card", "template", "token"].includes(input.type));
  return input;
}
/** @param {object} card Safe manifest. */
export function validateCardMetadata(card) {
  exactObject(card, ["cardId", "templateSnapshotHash", "label", "revision", "public", "editable"]);
  entityId(card.cardId);
  revision(card.revision);
  boundedText(card.label, CARD_LABEL_CHARACTERS);
  requireCondition(typeof card.public === "boolean" && typeof card.editable === "boolean");
}
/** @param {object} client Live PL replica. @param {object} input Resource request. */
export function validatePlayerCard(client, input) {
  validateCardRequest(input);
  const projection = client.snapshot?.projection; // Only a completely validated current snapshot grants access.
  requireCondition(
    client.replica.phase === "ready" &&
      projection &&
      projection.worldId === input.worldId &&
      projection.generation === input.generation,
    "STALE",
  );
  const card = projection.cards.find((item) => item.cardId === input.cardId); // item is a public manifest, never private data.
  requireCondition(card && card.public, "FORBIDDEN");
  requireCondition(
    input.permissionRevision === projection.cardPermissionRevision &&
      (input.type === "template" || input.revision === card.revision),
    "STALE",
  );
  return {
    id: input.type === "template" ? card.templateSnapshotHash.slice("sha256:".length) : card.cardId,
    type: input.type,
    version: input.type === "template" ? "1" : input.revision,
  };
}
