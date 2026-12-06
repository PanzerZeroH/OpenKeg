import fs from "node:fs";
import promises from "node:fs/promises";
import { createHash } from "node:crypto";
import { BACKUP } from "../shared/backup-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { exactObject, parseJson, integer } from "../shared/validation.mjs";
import { validateAsset } from "../shared/models.mjs";

/** @param {string} filename Trusted safe file. @param {AbortSignal} signal Owner cancellation.
 * @param {number} start Inclusive payload offset. @param {number} end Exclusive payload end. */
export async function hashFile(filename, signal, start = 0, end = fs.statSync(filename).size) {
  const digest = createHash("sha256"); // One hash accumulator, never a complete payload buffer.
  if (end > start) {
    const stream = fs.createReadStream(filename, {
      start,
      end: end - 1,
      highWaterMark: BACKUP.chunkBytes,
      signal,
    }); // Auto-closes on error/cancel.
    for await (const chunk of stream) digest.update(chunk); // chunk is one bounded disk segment.
  }
  signal?.throwIfAborted();
  return `sha256:${digest.digest("hex")}`;
}

/** Validate before offsets can allocate or address any payload. @param {object} index Untrusted parsed index.
 * @param {number} fileBytes Physical container size. @param {number} dataStart First payload byte. */
export function validateBackupIndex(index, fileBytes, dataStart) {
  exactObject(index, [
    "formatVersion",
    "compression",
    "storedBytes",
    "expandedBytes",
    "entries",
    "assets",
  ]);
  requireCondition(index.formatVersion === 1, "VERSION");
  requireCondition(index.compression === "none", "VERSION");
  integer(index.storedBytes, 1, BACKUP.totalBytes);
  requireCondition(
    index.expandedBytes === index.storedBytes && dataStart + index.storedBytes === fileBytes,
    "INTEGRITY",
  );
  requireCondition(
    Array.isArray(index.entries) &&
      index.entries.length > 0 &&
      index.entries.length <= BACKUP.entries,
    "CAPACITY",
  );
  requireCondition(Array.isArray(index.assets) && index.assets.length < BACKUP.entries, "CAPACITY");
  let offset = 0; // Contiguous exact coverage excludes overlaps, gaps and trailing hidden content.
  const identities = new Set(); // Unique logical extraction paths; never used as filesystem destinations.
  for (const [position, entry] of index.entries.entries()) {
    // position requires exactly one save as the first entry; entry is one bounded payload descriptor.
    exactObject(entry, ["path", "hash", "bytes", "offset"]);
    requireCondition(
      typeof entry.hash === "string" && /^sha256:[a-f0-9]{64}$/.test(entry.hash),
      "INTEGRITY",
    );
    requireCondition(
      entry.path ===
        (position === 0 ? "world.trpgsave" : `originals/${entry.hash.slice("sha256:".length)}`),
      "PATH",
    );
    integer(entry.bytes, 1, position === 0 ? LIMITS.roomBytes : LIMITS.mapOriginalBytes);
    requireCondition(entry.offset === offset && !identities.has(entry.path), "INTEGRITY");
    identities.add(entry.path);
    offset += entry.bytes;
  }
  requireCondition(offset === index.storedBytes, "INTEGRITY");
  const assetIds = new Set(); // An asset alias cannot be overwritten by a later index record.
  for (const asset of index.assets) {
    // asset is the existing five-field safe original reference, not a file write instruction.
    validateAsset(asset);
    requireCondition(!assetIds.has(asset.id), "CONFLICT");
    assetIds.add(asset.id);
    requireCondition(
      index.entries.some(
        (entry) =>
          entry.path !== "world.trpgsave" &&
          entry.hash === asset.hash &&
          entry.bytes === asset.bytes,
      ),
      "INTEGRITY",
    ); // entry links one alias to verified deduplicated bytes.
  }
  requireCondition(
    index.entries.length === new Set(index.assets.map((asset) => asset.hash)).size + 1,
    "INTEGRITY",
  ); // asset ensures no unreferenced payload can hide in the container.
  return index;
}

/** @param {string} filename Safe staged container. @param {AbortSignal} signal Cancellation. */
export async function readBackupIndex(filename, signal) {
  const size = fs.statSync(filename).size; // Check physical size before index allocation.
  integer(size, 1, BACKUP.totalBytes);
  const headerBytes = Buffer.byteLength(BACKUP.signature) + BACKUP.lengthBytes; // Fixed v1 preamble.
  const handle = await promises.open(filename, "r"); // Descriptor closed on every exit.
  try {
    const header = Buffer.alloc(headerBytes); // Constant-size version/length buffer.
    requireCondition(
      (await handle.read(header, 0, header.length, 0)).bytesRead === header.length,
      "INVALID",
    );
    requireCondition(
      header.subarray(0, -BACKUP.lengthBytes).toString() === BACKUP.signature,
      "VERSION",
    );
    const length = header.readUInt32BE(headerBytes - BACKUP.lengthBytes); // Untrusted length admitted before allocation.
    integer(length, 1, BACKUP.indexBytes);
    const bytes = Buffer.alloc(length); // At most the centralized index ceiling.
    requireCondition(
      (await handle.read(bytes, 0, length, headerBytes)).bytesRead === length,
      "INVALID",
    );
    signal?.throwIfAborted();
    const start = headerBytes + length; // Safe contiguous payload base.
    return { index: validateBackupIndex(parseJson(bytes, BACKUP.indexBytes), size, start), start };
  } finally {
    await handle.close();
  }
}

/** Copy one bounded extent with backpressure and hash verification. No archive path reaches disk.
 * @param {string} source Safe original/container. @param {string} target Exclusive private output.
 * @param {AbortSignal} signal Cancellation. @param {number} start Inclusive source offset.
 * @param {number} bytes Exact extent size. @param {string} hash Required sha256 identity. */
export async function copyExtent(source, target, signal, start, bytes, hash) {
  const handle = await promises.open(target, "wx"); // No planted destination can be followed/overwritten.
  const digest = createHash("sha256"); // Verifies the exact copied bytes, including concurrent source changes.
  let count = 0; // Detect source truncation as well as incorrect hash.
  try {
    for await (const chunk of fs.createReadStream(source, {
      start,
      end: start + bytes - 1,
      highWaterMark: BACKUP.chunkBytes,
      signal,
    })) {
      // chunk is bounded even for near-1GiB saves and multi-GiB backups.
      signal?.throwIfAborted();
      await handle.writeFile(chunk);
      digest.update(chunk);
      count += chunk.length;
    }
    requireCondition(count === bytes && `sha256:${digest.digest("hex")}` === hash, "INTEGRITY");
    await handle.sync();
  } finally {
    await handle.close();
  }
}
