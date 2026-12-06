import { validateIconLibrary } from "./status-icons.mjs";
import { validateDistance } from "./scene-tools.mjs";
import { isIP } from "node:net";
import { validateCardMetadata } from "./cards.mjs";
import { ENGINE, LIMITS } from "./limits.mjs";
import { exactObject, boundedText, entityId, integer, parseJson, revision } from "./validation.mjs";
import { DomainError, requireCondition } from "./errors.mjs";
import { NETWORK, validateCandidate } from "./network-policy.mjs";
import { validateChatHistory } from "./chat.mjs";
import { validateRollHistory } from "./dice.mjs";
import { validateSceneView } from "./scene-geometry.mjs";

/** Named wire/resource policy. Defaults from 1.2; internal bounds prevent unbounded work. */
export const ROOM = Object.freeze({
  appVersion: "1.0.3",
  codePrefix: "TRPG1.",
  codeCharacters: 2048,
  displayNameCharacters: LIMITS.displayNameCharacters,
  generatedPasswordBytes: 24,
  saltBytes: 32,
  derivedBytes: 32,
  frameHeaderBytes: 4,
  portMax: 65535,
  minuteMs: 60000,
  rateSources: 1024,
  controlsPerSecond: 20,
  secondMs: 1000,
  queuedBytes: 128000,
  heartbeatMs: 10000,
  idleTimeoutMs: 45000,
  concurrentDerivations: 2,
});

/** @param {unknown} value User-supplied password. No product minimum beyond nonempty. */
export function validatePassword(value) {
  requireCondition(typeof value === "string" && /^[\x21-\x7e]+$/.test(value), "PASSWORD_FORMAT");
  requireCondition(value.length <= LIMITS.loginBytes, "CAPACITY");
  return value;
}

/** @param {object} endpoint Explicit direct address; no central lookup or local file references. */
export function encodeCode(endpoint) {
  return ROOM.codePrefix + Buffer.from(JSON.stringify(endpoint)).toString("base64url");
}

/** @param {unknown} code Untrusted opaque connection code. Version checked only inside pinned TLS. */
export function decodeCode(code) {
  try {
    boundedText(code, ROOM.codeCharacters, ROOM.codePrefix.length + 1);
    requireCondition(code.startsWith(ROOM.codePrefix));
    const encoded = code.slice(ROOM.codePrefix.length); // Canonical base64url without padding.
    requireCondition(/^[A-Za-z0-9_-]+$/.test(encoded));
    const bytes = Buffer.from(encoded, "base64url"); // Bounded code content.
    requireCondition(bytes.toString("base64url") === encoded);
    const endpoint = parseJson(bytes, ROOM.codeCharacters); // Only endpoint fields, never credentials.
    exactObject(endpoint, [
      "host",
      "port",
      "protocolVersion",
      "roomId",
      "fingerprint",
      ...(Object.hasOwn(endpoint, "candidates") ? ["candidates"] : []),
    ]);
    if (endpoint.candidates !== undefined) {
      requireCondition(
        Array.isArray(endpoint.candidates) &&
          endpoint.candidates.length > 0 &&
          endpoint.candidates.length <= NETWORK.candidates,
      );
      const seen = new Set(); // No duplicate work inside a bounded multi-address code.
      for (const candidate of endpoint.candidates) {
        validateCandidate(candidate);
        const key = `${candidate.host}:${candidate.port}`; // Canonical endpoint identity.
        requireCondition(!seen.has(key));
        seen.add(key);
      }
      requireCondition(
        endpoint.host === endpoint.candidates[0].host &&
          endpoint.port === endpoint.candidates[0].port,
      );
    }
    boundedText(endpoint.host, ENGINE.idCharacters, 1);
    requireCondition(
      isIP(endpoint.host) !== 0 ||
        /^(?=.{1,128}$)[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/.test(endpoint.host),
    );
    integer(endpoint.port, 1, ROOM.portMax);
    integer(endpoint.protocolVersion, 1, Number.MAX_SAFE_INTEGER);
    entityId(endpoint.roomId);
    requireCondition(
      typeof endpoint.fingerprint === "string" && /^[a-f0-9]{64}$/.test(endpoint.fingerprint),
    );
    return endpoint;
  } catch {
    throw new DomainError("CODE_FORMAT");
  }
}

/** Validate the recipient-specific bootstrap; later features explicitly extend schemas, never accept arbitrary state.
 * @param {object} value Decrypted remote snapshot. @param {string} roomId Expected pinned room identity.
 */
export function validateSnapshot(value, roomId) {
  exactObject(value, [
    "type",
    "roomId",
    "connectionId",
    "participants",
    "projection",
    "sequence",
    "windowId",
  ]);
  requireCondition(value.type === "snapshot" && value.roomId === roomId, "SYNC");
  entityId(value.connectionId);
  entityId(value.windowId);
  revision(value.sequence);
  requireCondition(
    Array.isArray(value.participants) && value.participants.length <= LIMITS.players + 1,
    "SYNC",
  );
  const identities = new Set(); // Reject ambiguous duplicate session identities.
  let gmCount = 0; // Exactly one server-issued GM entry is required.
  for (const person of value.participants) {
    // person is public display metadata, never a capability.
    exactObject(person, ["connectionId", "role", "displayName", "online"]);
    entityId(person.connectionId);
    requireCondition(!identities.has(person.connectionId), "SYNC");
    identities.add(person.connectionId);
    requireCondition(["gm", "pl"].includes(person.role), "SYNC");
    if (person.role === "gm") gmCount++;
    boundedText(person.displayName, ROOM.displayNameCharacters, 1);
    requireCondition(person.online === true, "SYNC");
  }
  requireCondition(gmCount === 1 && identities.has(value.connectionId), "SYNC");
  const projection = value.projection; // Authority's recipient-filtered minimal world.
  exactObject(projection, [
    "worldId",
    "generation",
    "settingsRevision",
    "catalogRevision",
    "cardPermissionRevision",
    "navigation",
    "currentScene",
    "settings",
    "scenes",
    "cards",
    "snapshots",
    "resources",
    "statusLibrary",
    "statusLibraryRevision",
    "histories",
  ]);
  validateIconLibrary(projection.statusLibrary);
  revision(projection.statusLibraryRevision);
  entityId(projection.worldId);
  revision(projection.generation);
  revision(projection.settingsRevision);
  revision(projection.catalogRevision);
  revision(projection.cardPermissionRevision);
  exactObject(projection.navigation, ["sceneId", "revision"]);
  revision(projection.navigation.revision);
  exactObject(projection.settings, [
    "floorSpacing",
    "allowDownloads",
    "distancePerGrid",
    ...(Object.hasOwn(projection.settings, "tokenMode") ? ["tokenMode"] : []),
  ]);
  if (Object.hasOwn(projection.settings, "tokenMode"))
    requireCondition(["standing", "flat"].includes(projection.settings.tokenMode));
  integer(projection.settings.floorSpacing, LIMITS.floorSpacingMin, LIMITS.floorSpacingMax);
  requireCondition(typeof projection.settings.allowDownloads === "boolean", "SYNC");
  validateDistance(projection.settings.distancePerGrid);
  for (const [key, maximum] of [
    ["scenes", LIMITS.scenes],
    ["cards", LIMITS.cards],
    ["snapshots", LIMITS.cards],
  ]) {
    // key selects a permitted metadata list; maximum is its original product count bound.
    requireCondition(Array.isArray(projection[key]) && projection[key].length <= maximum, "SYNC");
  }
  const sceneIds = new Set(); // Unique navigation identities, never geometry.
  for (const scene of projection.scenes) {
    exactObject(scene, [
      "sceneId",
      "name",
      "revision",
      ...(Object.hasOwn(scene, "public") ? ["public"] : []),
    ]);
    if (Object.hasOwn(scene, "public")) {
      requireCondition(
        value.participants.find((person) => person.connectionId === value.connectionId)?.role ===
          "gm" && typeof scene.public === "boolean",
        "SYNC",
      ); // person resolves recipient role from authenticated snapshot identity.
    }
    entityId(scene.sceneId);
    revision(scene.revision);
    boundedText(scene.name, LIMITS.sceneNameCharacters, 1);
    requireCondition(!sceneIds.has(scene.sceneId), "SYNC");
    sceneIds.add(scene.sceneId);
  }
  requireCondition(
    projection.navigation.sceneId === null || sceneIds.has(projection.navigation.sceneId),
    "SYNC",
  );
  const hashes = new Set(); // Required formats are content-addressed and unique.
  validateSceneView(
    projection.currentScene,
    projection.navigation.sceneId,
    value.participants.find((person) => person.connectionId === value.connectionId)?.role === "gm",
  ); // person resolves the authenticated recipient; reject hidden rectangles before committing replica.
  if (projection.currentScene)
    requireCondition(
      projection.scenes.find((scene) => scene.sceneId === projection.currentScene.sceneId)
        ?.revision === projection.currentScene.revision,
      "SYNC",
    ); // scene revision and geometry must describe one committed configuration.
  for (const snapshot of projection.snapshots) {
    exactObject(snapshot, ["id", "type", "hash", "bytes", "version"]);
    entityId(snapshot.id);
    requireCondition(
      snapshot.type === "template" &&
        /^sha256:[a-f0-9]{64}$/.test(snapshot.hash) &&
        !hashes.has(snapshot.hash),
      "SYNC",
    );
    integer(snapshot.bytes, 1, LIMITS.templateBytes);
    requireCondition(snapshot.version === ENGINE.formatVersion, "VERSION");
    hashes.add(snapshot.hash);
  }
  const cardIds = new Set(); // No duplicate or dangling card dependencies.
  for (const card of projection.cards) {
    validateCardMetadata(card);
    requireCondition(!cardIds.has(card.cardId) && hashes.has(card.templateSnapshotHash), "SYNC");
    cardIds.add(card.cardId);
  }
  requireCondition(
    Array.isArray(projection.resources) && projection.resources.length === 0,
    "SYNC",
  );
  exactObject(projection.histories, ["chat", "rolls"]); // Independent chat/roll histories; PL schema rejects secrets.
  validateChatHistory(projection.histories.chat);
  validateRollHistory(projection.histories.rolls);
  return value;
}
