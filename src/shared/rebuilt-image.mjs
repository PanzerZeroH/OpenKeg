import { validateGamePng } from "./png-validation.mjs";
import { validateImageSize, imageRule } from "./image-policy.mjs";
import { requireCondition } from "./errors.mjs";

/** Independently constrain sandbox output to static encoder containers without metadata/attachments.
 * This parser never decompresses pixels or invokes a native image library.
 * @param {Buffer} bytes Worker output. @param {object} original Bounded dimensions/format.
 * @param {string} category Trusted product policy. */
export function validateRebuiltImage(bytes, original, category) {
  const rule = imageRule(category); // Original-size policy remains unchanged after reconstruction.
  let width = 0,
    height = 0; // Independently extracted dimensions must agree with the worker's metadata.
  if (original.format === "png") {
    ({ width, height } = validateGamePng(bytes, rule.edge, rule.pixels, true));
  } else if (original.format === "jpeg") {
    requireCondition(bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8, "IMAGE_CORRUPT");
    let offset = 2,
      ended = false,
      scan = false; // JPEG marker walker; only entropy data allows escaped FF bytes.
    while (offset < bytes.length) {
      requireCondition(bytes[offset++] === 0xff && offset < bytes.length, "IMAGE_CORRUPT");
      const marker = bytes[offset++]; // Fixed marker byte; arbitrary APP/COM metadata is refused.
      if (marker === 0xd9) {
        ended = true;
        break;
      }
      requireCondition(
        [0xdb, 0xc0, 0xc1, 0xc2, 0xc4, 0xdd, 0xda].includes(marker),
        "IMAGE_CORRUPT",
      );
      requireCondition(offset + 2 <= bytes.length, "IMAGE_CORRUPT");
      const length = bytes.readUInt16BE(offset); // Includes its two-byte length, checked before offsets.
      requireCondition(length >= 2 && offset + length <= bytes.length, "IMAGE_CORRUPT");
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        requireCondition(length >= 8 && width === 0, "IMAGE_CORRUPT");
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
      }
      offset += length;
      if (marker === 0xda) {
        scan = true;
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xff) {
            offset++;
            continue;
          }
          requireCondition(offset + 1 < bytes.length, "IMAGE_CORRUPT");
          const next = bytes[offset + 1]; // Stuffed entropy FF or restart marker stays within scan.
          if (next === 0 || (next >= 0xd0 && next <= 0xd7)) offset += 2;
          else break;
        }
      }
    }
    requireCondition(ended && scan && offset === bytes.length, "IMAGE_CORRUPT");
  } else {
    requireCondition(
      original.format === "webp" &&
        bytes.length >= 20 &&
        bytes.toString("ascii", 0, 4) === "RIFF" &&
        bytes.readUInt32LE(4) + 8 === bytes.length &&
        bytes.toString("ascii", 8, 12) === "WEBP",
      "IMAGE_CORRUPT",
    );
    let offset = 12,
      image = false; // Exact RIFF boundary; one static VP8L bitstream from the lossless rebuild encoder.
    while (offset + 8 <= bytes.length) {
      const kind = bytes.toString("ascii", offset, offset + 4),
        length = bytes.readUInt32LE(offset + 4); // Fixed FourCC and bounded chunk data length.
      requireCondition(
        offset + 8 + length + (length % 2) <= bytes.length &&
          kind === "VP8L" &&
          !image &&
          length >= 5,
        "IMAGE_CORRUPT",
      );
      requireCondition(bytes[offset + 8] === 0x2f, "IMAGE_CORRUPT");
      const bits = bytes.readUInt32LE(offset + 9); // VP8L lossless packed dimensions, 14 bits per axis.
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      image = true;
      offset += 8 + length + (length % 2);
    }
    requireCondition(image && offset === bytes.length, "IMAGE_CORRUPT");
  }
  validateImageSize(category, bytes.length, width, height);
  requireCondition(width === original.width && height === original.height, "IMAGE_CORRUPT");
}
