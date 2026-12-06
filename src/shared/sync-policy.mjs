/** Internal synchronization bounds in bytes/counts; resource bodies keep chapter15's separate 256 KB protocol. */
export const SYNC = Object.freeze({
  snapshotBytes: 8 * 1024 ** 2,
  chunkBytes: 24000,
  journalEntries: 64,
  journalBytes: 256000,
  attempts: 3,
  framesPerSecond: 1024,
  pendingRequests: 8,
  requestMs: 10000,
  cleanupHandlers: 128,
});
