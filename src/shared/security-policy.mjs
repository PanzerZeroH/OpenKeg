/** Receiver-local engineering limits. These do not enlarge any product image or packet limit. */
export const SECURITY = Object.freeze({
  maxCount: 1000000, // Saturating count prevents event-flood growth.
  popupCooldownMs: 10000, // Coalesce a continuing incident instead of repeatedly stealing focus.
  resourceStarts: 96, // Burst accommodates a complete room icon library plus visible images.
  resourceRefillPerSecond: 4, // Sustained expensive original verification work per peer.
  roomResourceStarts: 384, // Shared burst for eight peers joining an ordinary scene.
  roomResourceRefillPerSecond: 16, // Global expensive-work refill.
  syncStarts: 6, // Local receiver full-snapshot replacement burst.
  syncRefillPerSecond: 0.1, // One further full snapshot every ten seconds after a burst.
  uploadStarts: 8, // Original image/container validations per peer burst.
  uploadRefillPerSecond: 0.1, // Sustained accepted original uploads.
  decoderConcurrency: 2, // Aggregate native jobs in one core, including local and remote consumers.
  decoderQueue: 16, // Bounded cancellable jobs waiting without additional IPC copies.
  workerHeaderBytes: 4096, // Fixed binary worker framing metadata cap.
  frameDeadlineMs: 15000, // Absolute completion deadline; partial trickles cannot extend it.
  receivedBytesPerSecond: 80000000, // Per-socket byte budget; ordinary LAN transfers remain possible.
  peerStoredBytes: 256 * 1024 ** 2, // Remote uploads per connection during a room.
  roomStoredBytes: 2 * 1024 ** 3, // Shared remote writes across reconnects/world resets in one room.
  diskStoredBytes: 4 * 1024 ** 3, // All managed original/game images are charged conservatively.
  diskReserveBytes: 1024 ** 3, // Free space kept available before remote publication.
});
