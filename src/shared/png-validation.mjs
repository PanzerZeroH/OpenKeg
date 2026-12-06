import { requireCondition } from "./errors.mjs";

/** IEEE PNG CRC lookup; generated once from the fixed format polynomial. */
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  // value is the table byte; bit walks its eight polynomial steps.
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

/** Validate PNG framing, CRC and pre-decode dimensions, never inflate attacker-controlled pixels.
 * @param {Uint8Array} bytes Whole image. @param {number} edge Maximum axis. @param {number} pixels Maximum area.
 * @returns {{width:number,height:number}} Verified header dimensions; native decode remains sandboxed. */
export function validateGamePng(bytes, edge, pixels, canonical = false) {
  // canonical is trusted parent-side enforcement for the fixed raw-pixel PNG encoder.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); // Bounded view without copying image data.
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]; // PNG format signature from the format definition.
  requireCondition(
    bytes.length >= 33 && signature.every((value, index) => bytes[index] === value),
    "IMAGE_FORMAT",
  ); // value/index identify fixed signature positions.
  let offset = 8,
    width = 0,
    height = 0,
    ended = false,
    dataSeen = false; // Container cursor and single-image state.
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset); // Length before any slice/allocation.
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)); // Four-byte ASCII chunk type.
    requireCondition(
      !canonical || ["IHDR", "IDAT", "IEND", "pHYs"].includes(kind),
      "IMAGE_CORRUPT",
    );
    requireCondition(offset + length + 12 <= bytes.length, "IMAGE_CORRUPT");
    requireCondition(!["acTL", "fcTL", "fdAT"].includes(kind), "IMAGE_ANIMATED");
    if (offset === 8) {
      requireCondition(kind === "IHDR" && length === 13, "IMAGE_CORRUPT");
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      requireCondition(
        width > 0 && height > 0 && width <= edge && height <= edge && width * height <= pixels,
        "IMAGE_LIMIT",
      );
    } else requireCondition(kind !== "IHDR", "IMAGE_CORRUPT");
    let crc = 0xffffffff; // IEEE CRC32 over the chunk type and data; format constant, not authentication.
    for (let index = offset + 4; index < offset + 8 + length; index++) {
      // index visits each bounded encoded byte once.
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]) & 0xff];
    }
    requireCondition(
      (crc ^ 0xffffffff) >>> 0 === view.getUint32(offset + 8 + length),
      "IMAGE_CORRUPT",
    );
    if (kind === "IDAT") dataSeen = true;
    offset += length + 12;
    if (kind === "IEND") {
      requireCondition(length === 0 && dataSeen, "IMAGE_CORRUPT");
      ended = true;
      break;
    }
  }
  requireCondition(ended && offset === bytes.length, "IMAGE_CORRUPT");
  return { width, height };
}
