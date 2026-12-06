import { createHash } from "node:crypto";
import { LIMITS, ENGINE } from "./limits.mjs";
import { exactObject, parseJson, entityId, revision, integer } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";
import { ROOM, validatePassword } from "./room-protocol.mjs";
import { boundedText } from "./validation.mjs";

/** Login is separately bounded and may only be consumed after TLS pin verification.
 * @param {Buffer|string} input Untrusted decrypted login payload.
 */
export function parseLogin(input) {
  const login = parseJson(input, LIMITS.loginBytes); // Check bytes before parse.
  exactObject(login, ["protocolVersion", "appVersion", "roomId", "password", "displayName"]);
  requireCondition(
    login.protocolVersion === ENGINE.protocolVersion && login.appVersion === ROOM.appVersion,
    "VERSION",
  );
  entityId(login.roomId);
  validatePassword(login.password);
  boundedText(login.displayName, ROOM.displayNameCharacters);
  return login; // Authentication caller must discard plaintext promptly; never log this object.
}

/** Resource body stays outside the JSON control envelope; snapshots must use chunk transport.
 * @param {object} metadata Fragment header. @param {Buffer} bytes Actual body.
 * @param {object} expected Active request identities and totalBytes from validated resource manifest.
 */
export function validateResourceChunk(metadata, bytes, expected) {
  exactObject(metadata, [
    "requestId",
    "worldId",
    "generation",
    "sceneId",
    "sceneRevision",
    "resourceId",
    "offset",
    "length",
    "hash",
  ]);
  // key is an identity that must match the current request.
  for (const key of ["requestId", "worldId", "sceneId", "resourceId"]) {
    entityId(metadata[key]);
    requireCondition(metadata[key] === expected[key], "STALE");
  }
  // key is a lossless revision or generation field.
  for (const key of ["generation", "sceneRevision"]) {
    revision(metadata[key]);
    requireCondition(metadata[key] === expected[key], "STALE");
  }
  requireCondition(Buffer.isBuffer(bytes) && bytes.length <= LIMITS.resourceChunkBytes, "CAPACITY");
  integer(metadata.length, 1, LIMITS.resourceChunkBytes);
  integer(metadata.offset, 0, expected.totalBytes);
  requireCondition(
    metadata.length === bytes.length && metadata.offset + metadata.length <= expected.totalBytes,
    "CAPACITY",
  );
  requireCondition(/^sha256:[a-f0-9]{64}$/.test(metadata.hash));
  requireCondition(
    metadata.hash === `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    "INTEGRITY",
  );
  return metadata;
}
