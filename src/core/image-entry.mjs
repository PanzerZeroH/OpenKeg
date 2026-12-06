import { processImage } from "./image-worker.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { IMAGE_ENGINE, imageRule } from "../shared/image-policy.mjs";
import { exactObject, parseJson } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";

// Static imports, including sharp, must load before the parent can classify subsequent failures as image errors.
process.stdout.write(Buffer.from([IMAGE_ENGINE.workerReady]));

/** Sandbox stdin is a fixed header, small JSON request and bounded image bytes, never a path/command. */
let prefix = Buffer.alloc(4),
  prefixUsed = 0,
  header = null,
  headerUsed = 0,
  request = null,
  input = null,
  used = 0;
process.stdin.on("data", (chunk) => {
  // chunk is a broker-owned anonymous pipe, not an additional network listener.
  try {
    let offset = 0; // Cursor in the current native input block.
    while (offset < chunk.length) {
      const target = !header ? prefix : !request ? header : input; // One allocation for each bounded protocol phase.
      const written = !header ? prefixUsed : !request ? headerUsed : used; // Phase-local contiguous bytes.
      const count = Math.min(target.length - written, chunk.length - offset); // Copy only remaining capacity.
      requireCondition(count > 0, "INVALID");
      chunk.copy(target, written, offset, offset + count);
      offset += count;
      if (!header) {
        prefixUsed += count;
        if (prefixUsed === prefix.length) {
          const size = prefix.readUInt32BE(); // Metadata length validated before allocation.
          requireCondition(size > 0 && size <= SECURITY.workerHeaderBytes, "CAPACITY");
          header = Buffer.alloc(size);
        }
      } else if (!request) {
        headerUsed += count;
        if (headerUsed === header.length) {
          request = parseJson(header, SECURITY.workerHeaderBytes);
          exactObject(request, ["category", "bytes", "gameOnly", "sanitize"]);
          const rule = imageRule(request.category); // Category selects authored limits only.
          requireCondition(
            typeof request.gameOnly === "boolean" && typeof request.sanitize === "boolean",
          );
          requireCondition(
            Number.isSafeInteger(request.bytes) &&
              request.bytes > 0 &&
              request.bytes <=
                (request.gameOnly
                  ? rule.gamePixels * IMAGE_ENGINE.channels + IMAGE_ENGINE.encodedOverheadBytes
                  : rule.bytes),
            "CAPACITY",
          );
          input = Buffer.alloc(request.bytes);
        }
      } else used += count;
    }
  } catch {
    process.exitCode = 2;
    process.stdin.destroy();
  } finally {
    chunk.fill(0);
  }
});
process.stdin.once("end", async () => {
  try {
    requireCondition(input && used === input.length, "INVALID");
    const result = await processImage({ ...request, bytes: input }); // Only the sandbox sees encoded media in native code.
    input.fill(0);
    const { game = Buffer.alloc(0), sanitized = Buffer.alloc(0), ...metadata } = result; // Binary outputs remain separate from bounded metadata.
    const json = Buffer.from(
      JSON.stringify({ ...metadata, gameBytes: game.length, sanitizedBytes: sanitized.length }),
    ); // Small result frame.
    const length = Buffer.alloc(4); // Fixed header prefix, followed by exact binary spans.
    length.writeUInt32BE(json.length);
    process.stdout.write(length);
    process.stdout.write(json);
    process.stdout.write(game);
    process.stdout.end(sanitized);
  } catch {
    process.exitCode = 2;
  }
});
