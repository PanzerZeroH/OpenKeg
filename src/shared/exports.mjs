import { exactObject, entityId, revision } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";

/** Explicit-save choices are derived solely from the current recipient projection, including fog filtering.
 * @param {object} projection Validated recipient metadata. Never pass a complete persistent world here.
 * @param {string} role Local presentation role; remote PL authorization always uses the default PL branch. */
export function exportEntries(projection, role = "pl") {
  const gm = role === "gm"; // GM local export is card-only and independent of PL publication/download permissions.
  if (!projection || (!gm && !projection.settings.allowDownloads)) return [];
  const entries = []; // Only current authorized IDs; no paths, original filenames or private card values.
  /** @param {string} kind Portable data class. @param {string} id Authorized entity.
   * @param {string} contentRevision Immutable content epoch. @param {string} label Safe display label. */
  function append(kind, id, contentRevision, label) {
    entries.push({
      label,
      input: {
        type: "saved",
        kind,
        id,
        worldId: projection.worldId,
        generation: projection.generation,
        permissionRevision: projection.cardPermissionRevision,
        revision: contentRevision,
        sceneId: ["card", "template"].includes(kind) ? null : projection.currentScene.sceneId,
        sceneRevision: ["card", "template"].includes(kind)
          ? null
          : projection.currentScene.revision,
      },
    });
  }
  for (const card of projection.cards) {
    // card is a public manifest, independent of edit permission or scene navigation.
    if (!gm && !card.public) continue;
    append("card", card.cardId, card.revision, card.label || card.cardId);
    if (!gm) append("template", card.cardId, card.revision, card.label || card.cardId);
  }
  if (gm) return entries; // This approved extension does not open GM bulk image/template/scene export.
  for (const map of projection.currentScene?.maps ?? [])
    // map is a visible, published placement.
    append("map", map.mapId, projection.currentScene.revision, map.mapId);
  for (const token of projection.currentScene?.tokens ?? [])
    // token's image permission does not imply permission to read its private card.
    if (token.imageId) append("character", token.tokenId, token.imageRevision, token.tokenId);
  for (const object of projection.currentScene?.objects ?? [])
    // object has already passed hierarchy/fog/individual visibility.
    append("object", object.objectId, projection.currentScene.revision, object.objectId);
  return entries;
}

/** PL material-panel presentation only; complete cards remain authorized for the direct card-window entry.
 * @param {object} projection Current recipient metadata. @param {string} role Actual local UI role. */
export function exportPanelEntries(projection, role) {
  return role === "pl"
    ? exportEntries(projection).filter((entry) => entry.input.kind !== "card")
    : []; // entry retains standalone template JSON and authorized originals.
}

/** @param {object} input Untrusted ID-only explicit-save request. */
export function validateExport(input) {
  exactObject(input, [
    "type",
    "kind",
    "id",
    "worldId",
    "generation",
    "permissionRevision",
    "revision",
    "sceneId",
    "sceneRevision",
  ]);
  requireCondition(
    input.type === "saved" &&
      ["card", "template", "map", "character", "object"].includes(input.kind),
  );
  for (const key of ["id", "worldId"]) entityId(input[key]); // key names a stable entity, never a local filename.
  for (const key of ["generation", "permissionRevision", "revision"]) revision(input[key]); // key names a decimal 64-bit epoch.
  if (["card", "template"].includes(input.kind))
    requireCondition(input.sceneId === null && input.sceneRevision === null);
  else {
    entityId(input.sceneId);
    revision(input.sceneRevision);
  }
}

/** Shared local preflight and per-fragment check; GM independently builds the same list from its authority.
 * @param {object} projection Current recipient metadata. @param {object} input Captured selection. */
export function authorizeExport(projection, input) {
  validateExport(input);
  requireCondition(projection?.settings.allowDownloads, "FORBIDDEN");
  requireCondition(
    projection.worldId === input.worldId && projection.generation === input.generation,
    "STALE",
  );
  requireCondition(
    exportEntries(projection).some((entry) =>
      Object.keys(input).every((key) => entry.input[key] === input[key]),
    ),
    "FORBIDDEN",
  ); // entry/key bind all context, not just an asset ID remembered from a previous scene.
  return { id: input.id, type: "saved", version: input.revision };
}

/** @param {object} client Authenticated ready PL core. @param {object} input Captured save selection. */
export function validatePlayerExport(client, input) {
  requireCondition(client.joined && client.replica.phase === "ready", "STALE");
  return authorizeExport(client.snapshot?.projection, input);
}

/** Core must establish its own GM capability before calling this local-only guard.
 * @param {object} projection Current GM authority metadata. @param {object} input Exact captured card selection. */
export function authorizeGmCardExport(projection, input) {
  validateExport(input);
  requireCondition(input.kind === "card", "FORBIDDEN");
  requireCondition(
    projection?.worldId === input.worldId && projection.generation === input.generation,
    "STALE",
  );
  requireCondition(
    exportEntries(projection, "gm").some((entry) =>
      Object.keys(input).every((key) => entry.input[key] === input[key]),
    ),
    "STALE",
  ); // entry/key bind the confirmed content and permission epoch without consulting allowDownloads.
}
