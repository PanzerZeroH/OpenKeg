import { ENGINE, LIMITS } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";
import { exactObject, entityId, revision } from "./validation.mjs";

/** Stereo 48 kHz Float32 demand transport. Four seconds bounds our queue, not total OS/browser memory. */
export const MUSIC = Object.freeze({
  rate: ENGINE.audioSampleRate,
  channels: 2,
  sampleBytes: Float32Array.BYTES_PER_ELEMENT,
  chunkSeconds: ENGINE.audioChunkSeconds,
  bufferSeconds: ENGINE.audioBufferSeconds,
  pollMs: 250,
  queuePollMs: 50,
  requestMs: 5000, // Independent short-segment deadline; timeout never closes the room.
  retries: 3, // D06: first attempt plus three automatic transport retries.
  retryMs: 250, // Bounded recovery delay; each recovery opens at current authority position.
  syncToleranceSeconds: 0.75, // Background audio tolerance, includes decode/transport/device startup.
  targetSeconds: 1, // Nominal queue target; four seconds remains the independent hard ceiling.
  idleMs: 15000,
  validationMs: 120000,
  headerBytes: 65536,
  indexBytes: 4194304,
  ioBytes: 65536,
  get frameBytes() {
    return this.channels * this.sampleBytes;
  },
  get chunkBytes() {
    return this.rate * this.chunkSeconds * this.frameBytes;
  },
  get bufferFrames() {
    return this.rate * this.bufferSeconds;
  },
});
/** @param {object} state Authority state/view. @param {number} nowMs Same-core monotonic milliseconds. */
export function musicPosition(state, nowMs) {
  if (!state.assetId || state.status === "stopped") return 0;
  const elapsed = state.status === "playing" ? Math.max(0, nowMs - state.baselineTimeMs) / 1000 : 0; // Elapsed authority seconds.
  const position = state.baselinePositionSeconds + elapsed; // Unwrapped position in seconds.
  return state.loop ? position % state.durationSeconds : Math.min(position, state.durationSeconds);
}
/** @param {object} input Untrusted control; permission is checked independently. */
export function validateMusicControl(input) {
  exactObject(input, [
    "windowId",
    "commandId",
    "worldId",
    "generation",
    "revision",
    "action",
    "payload",
  ]);
  for (const name of ["windowId", "commandId", "worldId"]) entityId(input[name]); // name selects an opaque identity.
  for (const name of ["generation", "revision"]) revision(input[name]); // name selects a lossless counter.
  requireCondition(["play", "pause", "stop", "loop"].includes(input.action));
  if (input.action === "play") {
    exactObject(input.payload, ["assetId"]);
    entityId(input.payload.assetId);
  } else if (input.action === "loop") {
    exactObject(input.payload, ["loop"]);
    requireCondition(typeof input.payload.loop === "boolean");
  } else exactObject(input.payload, []);
}
/** @param {unknown} value Current-track public view; no path or library listing. */
export function validateMusicView(value) {
  exactObject(value, [
    "worldId",
    "generation",
    "assetId",
    "contentVersion",
    "name",
    "durationSeconds",
    "revision",
    "status",
    "loop",
    "baselineTimeMs",
    "baselinePositionSeconds",
    "positionSeconds",
  ]);
  entityId(value.worldId);
  revision(value.generation);
  revision(value.revision);
  requireCondition(
    ["stopped", "playing", "paused"].includes(value.status) && typeof value.loop === "boolean",
  );
  for (const name of [
    "durationSeconds",
    "baselineTimeMs",
    "baselinePositionSeconds",
    "positionSeconds",
  ])
    requireCondition(Number.isFinite(value[name]) && value[name] >= 0); // name selects a non-negative time.
  requireCondition(
    value.durationSeconds <= LIMITS.musicDurationSeconds &&
      value.positionSeconds <= value.durationSeconds,
  );
  if (value.assetId !== null) {
    entityId(value.assetId);
    requireCondition(
      /^sha256:[a-f0-9]{64}$/.test(value.contentVersion) &&
        typeof value.name === "string" &&
        value.name.length <= 255 &&
        value.durationSeconds > 0,
    );
  } else
    requireCondition(
      value.contentVersion === null &&
        value.name === null &&
        value.durationSeconds === 0 &&
        value.status === "stopped",
    );
  return value;
}
