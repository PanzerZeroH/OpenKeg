/** Chapter33 v1 has no compression: stored and expanded sizes are identical, eliminating decompression bombs. */
export const BACKUP = Object.freeze({
  signature: "TRPGBACKUP:1\n", // Unknown versions require an explicit future migration.
  lengthBytes: 4, // Big-endian unsigned index byte length.
  indexBytes: 8388608, // Bounded UTF-8 index, independent of the 1GiB ordinary save ceiling.
  totalBytes: 17179869184, // 16GiB complete file ceiling, including index and originals.
  entries: 65536, // Payload count; alias references remain bounded by the same ceiling.
  chunkBytes: 65536, // Streaming disk/upload working buffer.
  uploadBytes: 1048576, // Each native HTTP upload request stays within the existing request deadline.
  uploadIdleMs: 60000, // Abandoned selected-file sessions release staging and both mutexes after one idle minute.
});
