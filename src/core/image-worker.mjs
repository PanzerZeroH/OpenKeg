import sharp from "sharp";
import {
  IMAGE_ENGINE,
  imageRule,
  validateImageSize,
  gameDimensions,
} from "../shared/image-policy.mjs";
import { DomainError, requireCondition, publicError } from "../shared/errors.mjs";
import { validateGamePng } from "../shared/png-validation.mjs";

sharp.cache(false);
sharp.concurrency(1);

/** Reject unsupported containers before they reach native loaders, and reject animation chunks
 * even if a decoder would quietly read only its first frame.
 * @param {Buffer} bytes Bounded original input. */
function containerFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    let offset = 8; // PNG signature length; chunks are length/type/data/CRC.
    let ended = false; // Require a complete IEND and no trailing foreign payload.
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset); // Big endian data length, bounded before slicing.
      const kind = bytes.toString("ascii", offset + 4, offset + 8); // Four-byte PNG chunk type.
      requireCondition(offset + 12 + length <= bytes.length, "IMAGE_CORRUPT");
      requireCondition(!["acTL", "fcTL", "fdAT"].includes(kind), "IMAGE_ANIMATED");
      offset += 12 + length;
      if (kind === "IEND") {
        ended = true;
        break;
      }
    }
    requireCondition(ended && offset === bytes.length, "IMAGE_CORRUPT");
    return "png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    requireCondition(bytes.readUInt32LE(4) + 8 === bytes.length, "IMAGE_CORRUPT");
    let offset = 12; // RIFF header length; chunks are padded to even byte boundaries.
    while (offset + 8 <= bytes.length) {
      const kind = bytes.toString("ascii", offset, offset + 4); // RIFF chunk identity.
      const length = bytes.readUInt32LE(offset + 4); // Little endian chunk data length.
      requireCondition(offset + 8 + length <= bytes.length, "IMAGE_CORRUPT");
      requireCondition(
        !["ANIM", "ANMF"].includes(kind) && !(kind === "VP8X" && bytes[offset + 8] & 2),
        "IMAGE_ANIMATED",
      );
      offset += 8 + length + (length % 2);
    }
    requireCondition(offset === bytes.length, "IMAGE_CORRUPT");
    return "webp";
  }
  throw new DomainError("IMAGE_FORMAT");
}

/** @param {object} request Bounded bytes, fixed category and local-only processing mode. */
export async function processImage(request) {
  // request is parent-owned bounded bytes/category, never a filename or decoder option supplied by a client.
  try {
    const rule = imageRule(request.category); // Hard product bounds precede native decoding.
    const bytes = request.bytes; // IPC advanced serialization retains Buffer identity.
    requireCondition(
      Buffer.isBuffer(bytes) &&
        bytes.length > 0 &&
        bytes.length <=
          (request.gameOnly
            ? rule.gamePixels * IMAGE_ENGINE.channels + IMAGE_ENGINE.encodedOverheadBytes
            : rule.bytes),
      "IMAGE_LIMIT",
    );
    const format = containerFormat(bytes); // Allow-list actual content, independent of suffix.
    if (request.gameOnly) validateGamePng(bytes, rule.gameEdge, rule.gamePixels);
    if (format === "png") {
      requireCondition(
        bytes.length >= 33 &&
          bytes.readUInt32BE(8) === 13 &&
          bytes.toString("ascii", 12, 16) === "IHDR",
        "IMAGE_CORRUPT",
      );
      if (!request.gameOnly)
        validateImageSize(
          request.category,
          bytes.length,
          bytes.readUInt32BE(16),
          bytes.readUInt32BE(20),
        );
    }
    const options = {
      limitInputPixels: request.gameOnly ? rule.gamePixels : rule.pixels,
      failOn: "warning",
    }; // No unlimited decoding or tolerant corrupt input.
    const metadata = await sharp(bytes, options).metadata(); // Header only, before allocating full raster.
    requireCondition(metadata.format === format, "IMAGE_FORMAT");
    requireCondition((metadata.pages ?? 1) === 1, "IMAGE_ANIMATED");
    if (!request.gameOnly)
      validateImageSize(request.category, bytes.length, metadata.width, metadata.height);
    const decoded = await sharp(bytes, options)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true }); // Force full decode; resize alone could skip corrupt pixels.
    const dimensions = gameDimensions(request.category, metadata.width, metadata.height); // Preserves original raster orientation and aspect ratio.
    const game = await sharp(decoded.data, {
      raw: {
        width: decoded.info.width,
        height: decoded.info.height,
        channels: decoded.info.channels,
      },
    })
      .resize(dimensions.width, dimensions.height, { fit: "fill", withoutEnlargement: true })
      .png({ compressionLevel: IMAGE_ENGINE.pngCompression })
      .toBuffer(); // Lossless deterministic game encoding, alpha retained, metadata stripped.
    let sanitized = Buffer.alloc(0); // Optional full-resolution reconstruction for explicit remote persistence only.
    if (request.sanitize) {
      const encoder = sharp(decoded.data, {
        raw: {
          width: decoded.info.width,
          height: decoded.info.height,
          channels: decoded.info.channels,
        },
      }); // Raw pixels remove all source metadata and trailing content.
      sanitized = await (
        format === "jpeg"
          ? encoder.jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
          : format === "webp"
            ? encoder.webp({ lossless: true })
            : encoder.png({ compressionLevel: IMAGE_ENGINE.pngCompression })
      ).toBuffer();
      requireCondition(sanitized.length <= rule.bytes, "IMAGE_LIMIT"); // Never lower resolution/quality silently to fit an original limit.
    }
    return {
      original: { format, width: metadata.width, height: metadata.height },
      game,
      dimensions,
      sanitized,
    };
  } catch (error) {
    // Native diagnostic strings may contain private data; only stable public codes leave this worker.
    return {
      error: publicError(error instanceof DomainError ? error : new DomainError("IMAGE_CORRUPT")),
    };
  }
}
