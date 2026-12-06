import fs from "node:fs";
import { createHash } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import {
  exactObject,
  integer,
  canonicalJson,
  parseJson,
  serializedBytes,
} from "../shared/validation.mjs";
import { requireCondition, publicError } from "../shared/errors.mjs";
import { compileTemplate, calculateTemplate } from "../shared/templates.mjs";
import { validateCard } from "../shared/models.mjs";
import { snapshotHash, readSelectedJson } from "./templates.mjs";
import { imageHash } from "./assets.mjs";
import { CARD_FILE_BYTES, CARD_FILE_PREFIX_BYTES } from "../shared/cards.mjs";

/** Portable .trpgcard v1: magic, uint32 header length, SHA256 header, UTF8 header, optional original image.
 * Limits derive from the unchanged individual template/card/original-image ceilings. No compression or archive paths. */
export const CARD_FILE = Object.freeze({
  magic: "TRPGCARD",
  prefix: CARD_FILE_PREFIX_BYTES,
  headerBytes: LIMITS.templateBytes + LIMITS.cardBytes + LIMITS.controlBytes,
  bytes: CARD_FILE_BYTES,
});

/** @param {object} header Untrusted portable metadata; formula results and room permissions are forbidden. */
function validateHeader(header) {
  exactObject(header, [
    "formatVersion",
    "templateSnapshotHash",
    "template",
    "base",
    "values",
    "image",
  ]);
  requireCondition(header.formatVersion === 1, "VERSION");
  const plan = compileTemplate(header.template); // Same schema and canonical identity as room cards.
  requireCondition(snapshotHash(plan.template) === header.templateSnapshotHash, "INTEGRITY");
  requireCondition(header.base?.tokenImage === null); // Portable dependencies never contain a room asset ID or path.
  validateCard(
    {
      cardId: "portable-card",
      templateSnapshotHash: header.templateSnapshotHash,
      base: header.base,
      values: header.values,
      public: false,
    },
    new Map([[header.templateSnapshotHash, plan.template]]),
  );
  calculateTemplate(plan, header.values); // Reject invalid value/formula inputs before attempting any image work.
  if (header.image !== null) {
    exactObject(header.image, ["hash", "bytes", "format"]);
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(header.image.hash), "INTEGRITY");
    integer(header.image.bytes, 1, LIMITS.tokenOriginalBytes);
    requireCondition(["png", "jpeg", "webp"].includes(header.image.format), "IMAGE_FORMAT");
  }
  return plan;
}

/** @param {object} template Fixed validated snapshot. @param {object} card Authorized card content.
 * @param {object|null} image Original {bytes,format} obtained by the authorized export owner. */
export function encodeCardFile(template, card, image = null) {
  requireCondition(Boolean(card.base.tokenImage) === Boolean(image), "IMAGE_MISSING");
  const header = {
    formatVersion: 1,
    templateSnapshotHash: snapshotHash(template),
    template,
    base: { ...card.base, tokenImage: null },
    values: card.values,
    image: image
      ? { hash: imageHash(image.bytes), bytes: image.bytes.length, format: image.format }
      : null,
  }; // Only portable data, no source identities/grants.
  validateHeader(header);
  const body = Buffer.from(canonicalJson(header)); // Bounded canonical header; whitespace/key order do not change snapshot identity.
  serializedBytes(header, CARD_FILE.headerBytes);
  const prefix = Buffer.alloc(CARD_FILE.prefix); // Fixed magic/length/hash before any untrusted allocation.
  prefix.write(CARD_FILE.magic);
  prefix.writeUInt32BE(body.length, CARD_FILE.magic.length);
  createHash("sha256")
    .update(body)
    .digest()
    .copy(prefix, CARD_FILE.magic.length + 4);
  return Buffer.concat([prefix, body, ...(image ? [image.bytes] : [])]);
}

/** Validate all non-image data atomically. Dependency failures remain separately reportable for the explicit PL import exception.
 * @param {Buffer} bytes Bounded complete container. */
export function decodeCardFile(bytes) {
  requireCondition(
    Buffer.isBuffer(bytes) && bytes.length >= CARD_FILE.prefix && bytes.length <= CARD_FILE.bytes,
    "CAPACITY",
  );
  requireCondition(
    bytes.subarray(0, CARD_FILE.magic.length).toString() === CARD_FILE.magic,
    "VERSION",
  );
  const length = bytes.readUInt32BE(CARD_FILE.magic.length); // Header byte count, validated before slicing/parsing.
  integer(length, 1, CARD_FILE.headerBytes);
  requireCondition(CARD_FILE.prefix + length <= bytes.length, "INTEGRITY");
  const body = bytes.subarray(CARD_FILE.prefix, CARD_FILE.prefix + length); // Bounded immutable header view.
  requireCondition(
    createHash("sha256")
      .update(body)
      .digest()
      .equals(bytes.subarray(CARD_FILE.magic.length + 4, CARD_FILE.prefix)),
    "INTEGRITY",
  );
  const header = parseJson(body, CARD_FILE.headerBytes); // Strict UTF8/JSON/depth checks inherited from the shared parser.
  validateHeader(header);
  const image = bytes.subarray(CARD_FILE.prefix + length); // No untrusted filesystem paths in this format.
  let imageError = null; // PL may keep existing image while applying the already validated non-image data.
  try {
    requireCondition(
      header.image
        ? image.length === header.image.bytes && imageHash(image) === header.image.hash
        : image.length === 0,
      "INTEGRITY",
    );
  } catch (error) {
    imageError = publicError(error);
  } // error belongs solely to the optional dependency, never the header.
  return { header, image, imageError };
}

/** Core-only reader for an explicitly resolved managed Cards file. @param {string} filename Safe local path. @param {AbortSignal} signal Owner cancellation. */
export function readCardFile(filename, signal) {
  return readSelectedJson(filename, CARD_FILE.bytes, signal);
}

/** Reusable chapter34 writer: caller must already own download permission and destination selection.
 * @param {object} files ManagedFiles owner. @param {string} name Safe .trpgcard component. @param {Buffer} bytes Complete encoded file. @param {AbortSignal} signal Export lifetime. */
export function writeCardFile(files, name, bytes, signal) {
  requireCondition(name.endsWith(".trpgcard"), "PATH");
  const relativePath = `Cards/${name}`; // ManagedFiles rejects traversal, links and invalid Windows names.
  requireCondition(!fs.existsSync(files.resolve(relativePath)), "CONFLICT");
  files.writeAtomic(
    relativePath,
    bytes,
    (content) => {
      const decoded = decodeCardFile(content);
      requireCondition(!decoded.imageError, "INTEGRITY");
    },
    signal,
  ); // content/decoded verify the staged full file before publication.
  return relativePath;
}
