import fs from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { MUSIC, musicPosition, validateMusicControl } from "../shared/music.mjs";
import { ENGINE } from "../shared/limits.mjs";
import { exactObject, nextRevision, canonicalJson, entityId } from "../shared/validation.mjs";
import { requireCondition, DomainError } from "../shared/errors.mjs";
import { decoderJob } from "./music-decoder.mjs";

/** Room-owned authority and independent authenticated listener streams. No field here belongs in saved world data. */
export class MusicPlayback {
  /** @param {object} host Existing authenticated GM room. @param {object} assets Managed library. @param {Function} now Monotonic injectable test clock. */
  constructor(host, assets, now = () => performance.now()) {
    this.host = host; // Native RoomHost providing actual capabilities, world and lifecycle.
    this.assets = assets; // Managed source library; absent only in unrelated pure room fixtures.
    this.now = now; // Same-core monotonic milliseconds; replaceable only in tests.
    this.streams = new Map(); // One bounded decoder/cursor per authenticated connection, at most GM plus eight PL.
    this.opening = new Set(); // At most one source preflight per listener.
    this.pending = new Set(); // In-flight source preflights, cancelled with room lifetime.
    this.timer = null; // Authority natural-end timer, independent of selected UI tab.
    this.track = null; // Prepared metadata plus verified file stamp; never serialized to PL.
    this.state = this.empty(); // Room-only current track/status/timing; excluded from persistent Authority.state.
    this.lastControlRevision = "1"; // Natural loop revisions may advance without any intervening user control. // Memory-only current track and timing baseline.
    host.sync.lifecycle.register((event) => {
      if (event.type !== "disconnect" || event.connectionId === host.gm.connectionId) this.clear();
      else this.cancelStream(event.connectionId);
    }); // event comes only from the room owner.
  }
  get stream() {
    return this.streams.get(this.host.gm.connectionId) ?? null;
  } // Compatibility: GM local lease only.
  /** @param {object} session Native authenticated listener; no scene restriction for room audio. */
  listen(session) {
    this.host.authority.authenticated(session);
    requireCondition(!this.host.closed, "DISCONNECTED");
  }
  notify() {
    this.host.musicTransport?.broadcast();
  } // State invalidation overtakes queued data on the same TLS socket.
  empty() {
    return {
      assetId: null,
      contentVersion: null,
      name: null,
      durationSeconds: 0,
      revision: "1",
      status: "stopped",
      loop: false,
      baselineTimeMs: this.now(),
      baselinePositionSeconds: 0,
    };
  }
  view() {
    this.finishDue();
    return {
      worldId: this.host.authority.worldId,
      generation: this.host.authority.generation,
      ...this.state,
      positionSeconds: musicPosition(this.state, this.now()),
    };
  }
  /** @param {object} session Core-issued capability, never a role string from wire input. */
  authorize(session) {
    requireCondition(this.host.authority.authenticated(session).role === "gm", "FORBIDDEN");
    requireCondition(!this.host.closed, "DISCONNECTED");
  }
  /** @param {object} session Authenticated actor. @param {object} input Exact validated intent. */
  check(session, input) {
    this.authorize(session);
    this.finishDue();
    requireCondition(
      input.worldId === this.host.authority.worldId &&
        input.generation === this.host.authority.generation &&
        input.windowId === this.host.sync.window(session),
      "STALE",
    );
  }
  /** Preflight only new play bytes, then recheck all identities/revision before synchronous commit.
   * The existing connection ledger/window gives exact retry receipts without a second eviction policy.
   * @param {object} session Native capability. @param {object} input Untrusted intent. @param {AbortSignal} signal HTTP request lifetime. */
  async control(session, input, signal) {
    this.authorize(session);
    validateMusicControl(input);
    this.check(session, input);
    const entry = this.host.authority.authenticated(session); // Existing bounded command ledger owner.
    const fingerprint = createHash("sha256")
      .update(`music:${canonicalJson(input)}`)
      .digest("hex"); // Namespace prevents collision with world commands.
    const previous = entry.commands.get(input.commandId); // Receipt reuse before doing asynchronous validation again.
    if (previous) {
      requireCondition(previous.fingerprint === fingerprint, "CONFLICT");
      return structuredClone(previous.result);
    }
    requireCondition(entry.commands.size < ENGINE.dedupEntries, "DEDUP_FULL");
    this.checkControlRevision(input);
    const work = new AbortController(); // Lifecycle can cancel a pending full-file hash/decode.
    this.pending.add(work);
    let track = this.track; // Candidate current track; original state remains intact if preflight fails.
    try {
      if (input.action === "play") {
        requireCondition(this.assets, "MUSIC_MISSING");
        track = await this.assets.prepare(
          input.payload.assetId,
          signal ? AbortSignal.any([signal, work.signal]) : work.signal,
        );
      }
      work.signal.throwIfAborted();
      signal?.throwIfAborted();
      this.check(session, input);
      const retried = entry.commands.get(input.commandId); // Concurrent same-ID work can only return the one committed receipt.
      if (retried) {
        requireCondition(retried.fingerprint === fingerprint, "CONFLICT");
        return structuredClone(retried.result);
      }
      requireCondition(entry.commands.size < ENGINE.dedupEntries, "DEDUP_FULL");
      this.checkControlRevision(input);
      const position = musicPosition(this.state, this.now()); // Progress captured only after all asynchronous checks.
      const next = {
        ...this.state,
        revision: nextRevision(this.state.revision),
        baselineTimeMs: this.now(),
        baselinePositionSeconds: position,
      }; // Complete candidate before committing.
      if (input.action === "play") {
        const same = this.state.assetId === track.id && this.state.contentVersion === track.hash; // Version changes force a new beginning.
        if (same && this.state.status === "playing") {
          const result = this.view();
          /* No restart or revision bump for repeated play. */ entry.commands.set(input.commandId, {
            fingerprint,
            result,
          });
          return structuredClone(result);
        }
        Object.assign(next, {
          assetId: track.id,
          contentVersion: track.hash,
          name: track.name,
          durationSeconds: track.durationSeconds,
          status: "playing",
          baselinePositionSeconds: same && this.state.status === "paused" ? position : 0,
        });
      } else if (input.action === "pause") {
        if (next.status === "playing") next.status = "paused";
      } else if (input.action === "stop")
        Object.assign(next, { status: "stopped", baselinePositionSeconds: 0 });
      else next.loop = input.payload.loop;
      this.cancelStream();
      this.state = next;
      this.lastControlRevision = next.revision; // An explicit stop/change invalidates every older control, including delayed play.
      this.track = track;
      this.schedule();
      this.notify();
      const result = this.view(); // Stable receipt; later polling uses fresh progress separately.
      entry.commands.set(input.commandId, { fingerprint, result });
      return structuredClone(result);
    } finally {
      this.pending.delete(work);
    }
  }
  /** A natural loop must not make Stop/Pause unusable between polls. Only non-starting controls
   * may cross revisions caused exclusively by natural completion; Play always requires exact freshness.
   * @param {object} input Schema-validated control, already checked against world/window/session. */
  checkControlRevision(input) {
    requireCondition(
      input.revision === this.state.revision ||
        (input.action !== "play" &&
          BigInt(input.revision) >= BigInt(this.lastControlRevision) &&
          BigInt(input.revision) < BigInt(this.state.revision)),
      "STALE",
    );
  }
  /** Natural completion is authority-owned even when no music panel/browser exists. */
  finishDue() {
    if (
      this.state.status !== "playing" ||
      musicPosition({ ...this.state, loop: false }, this.now()) < this.state.durationSeconds
    )
      return;
    const elapsed =
      this.state.baselinePositionSeconds + (this.now() - this.state.baselineTimeMs) / 1000; // Preserve overshoot at loop boundaries.
    const next = {
      ...this.state,
      revision: nextRevision(this.state.revision),
      status: this.state.loop ? "playing" : "stopped",
      baselineTimeMs: this.now(),
      baselinePositionSeconds: this.state.loop ? elapsed % this.state.durationSeconds : 0,
    }; // Allocate/check revision before invalidating audio.
    this.cancelStream();
    this.state = next;
    this.schedule();
    this.notify();
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.state.status !== "playing") return;
    this.timer = setTimeout(
      () => this.finishDue(),
      Math.max(1, (this.state.durationSeconds - musicPosition(this.state, this.now())) * 1000),
    );
    this.timer.unref();
  }
  /** @param {object} input Exact current playback identity. */
  match(input) {
    this.finishDue();
    exactObject(input, ["worldId", "generation", "revision", "assetId", "contentVersion"]);
    requireCondition(
      input.worldId === this.host.authority.worldId &&
        input.generation === this.host.authority.generation &&
        input.revision === this.state.revision &&
        input.assetId === this.state.assetId &&
        input.contentVersion === this.state.contentVersion &&
        this.state.status === "playing",
      "STALE",
    );
  }
  /** @param {object} session Real GM/PL listener capability. @param {object} input Playback identity. @param {AbortSignal} signal Request cancellation. */
  async open(session, input, signal) {
    this.listen(session);
    this.match(input);
    requireCondition(!this.opening.has(session.connectionId), "BUSY");
    this.opening.add(session.connectionId);
    const captured = this.state.revision; // An intervening pause/stop must defeat late preflight.
    const work = new AbortController(); // Room reset/close cancels source hashing.
    this.pending.add(work);
    try {
      const track = this.track; // Play already verified the full hash. Recheck the pinned source stamp at admission and every chunk.
      fs.closeSync(this.assets.openPrepared(track));
      work.signal.throwIfAborted();
      signal?.throwIfAborted();
      this.listen(session);
      this.match(input);
      requireCondition(
        captured === this.state.revision && track.hash === this.state.contentVersion,
        "STALE",
      );
      const positionSeconds = musicPosition(this.state, this.now()); // Only authority decides start progress.
      const job = decoderJob(this.assets.openPrepared(track), track.format, {
        positionSeconds,
        playback: true,
      }); // Demand/backpressure limits decoded output.
      this.cancelStream(session.connectionId);
      const stream = {
        connectionId: session.connectionId, // Native owner prevents another listener releasing this cursor.
        identity: { ...input }, // Immutable world, generation, track, content and revision.
        positionSeconds, // Authority-selected container seek position.
        id: randomUUID(),
        track, // Source stamp is rechecked before every handed-off PCM segment.
        revision: captured,
        job,
        iterator: job.output[Symbol.asyncIterator](),
        carry: Buffer.alloc(0),
        offset: 0,
        busy: false,
        ended: false,
        timer: null,
      }; // Stream owns bounded carry and one native process.
      this.streams.set(session.connectionId, stream);
      this.touch(stream);
      return {
        streamId: stream.id,
        ...input,
        positionSeconds,
        sampleRate: MUSIC.rate,
        channels: MUSIC.channels,
        chunkBytes: MUSIC.chunkBytes,
      };
    } finally {
      this.opening.delete(session.connectionId);
      this.pending.delete(work);
    }
  }
  /** @param {object} stream Current demand lease. */
  touch(stream) {
    clearTimeout(stream.timer);
    stream.timer = setTimeout(() => {
      if (this.streams.get(stream.connectionId) === stream) this.cancelStream(stream.connectionId);
    }, MUSIC.idleMs);
    stream.timer.unref();
  }
  /** One request at a time and one 250 ms chunk. No full track crosses HTTP ahead of demand.
   * @param {object} session Native GM/PL listener capability. @param {object} input Exact lease/byte offset.
   * @param {AbortSignal} signal Cancels native work when its current HTTP consumer disappears. */
  async chunk(session, input, signal) {
    this.listen(session);
    exactObject(input, ["streamId", "offset"]);
    entityId(input.streamId);
    this.finishDue();
    const stream = this.streams.get(session.connectionId); // Only this authenticated listener can consume its lease.
    requireCondition(
      stream &&
        stream.id === input.streamId &&
        stream.revision === this.state.revision &&
        this.state.status === "playing",
      "STALE",
    );
    requireCondition(Number.isSafeInteger(input.offset) && input.offset === stream.offset, "STALE");
    requireCondition(!stream.busy, "BUSY");
    stream.busy = true;
    this.touch(stream);
    const cancel = () => {
      if (this.streams.get(stream.connectionId) === stream) this.cancelStream(stream.connectionId);
    }; // Current request cancellation releases the decoder.
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      fs.closeSync(this.assets.openPrepared(stream.track)); // Source edits/deletion fail before any more PCM, then the catch cancels this decoder.
      const parts = []; // At most one short output block plus bounded carry.
      let bytes = 0; // Count toward exactly one transport chunk.
      if (stream.carry.length) {
        parts.push(stream.carry);
        bytes = stream.carry.length;
        stream.carry = Buffer.alloc(0);
      }
      while (bytes < MUSIC.chunkBytes && !stream.ended) {
        const next = await stream.iterator.next(); // Child stdout remains paused between demands.
        if (next.done) {
          stream.ended = true;
          await stream.job.done;
          break;
        }
        parts.push(next.value);
        bytes += next.value.length;
      }
      this.listen(session);
      this.finishDue();
      requireCondition(
        this.streams.get(session.connectionId) === stream &&
          stream.revision === this.state.revision,
        "STALE",
      );
      signal?.throwIfAborted();
      const combined = Buffer.concat(parts, bytes); // Maximum chunkBytes plus one pipe read, never full PCM.
      const result = combined.subarray(0, MUSIC.chunkBytes); // Transported short segment.
      stream.carry = Buffer.from(combined.subarray(result.length));
      requireCondition(
        result.length % MUSIC.frameBytes === 0 && stream.carry.length <= MUSIC.ioBytes,
        "MUSIC_CORRUPT",
      );
      stream.offset += result.length;
      return {
        bytes: result,
        identity: stream.identity,
        positionSeconds: stream.positionSeconds + input.offset / MUSIC.frameBytes / MUSIC.rate,
        length: result.length,
        hash: `sha256:${createHash("sha256").update(result).digest("hex")}`,
        revision: stream.revision,
        offset: input.offset,
        ended: stream.ended && stream.carry.length === 0,
      };
    } catch (error) {
      cancel();
      if (signal?.aborted) throw new DomainError("CANCELLED");
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      stream.busy = false;
    }
  }
  /** @param {string|undefined} connectionId One native listener, or all listeners for authoritative control/reset. */
  cancelStream(connectionId) {
    for (const [owner, stream] of this.streams) {
      // owner is a native connection ID; stream owns one decoder/carry/timer.
      if (connectionId !== undefined && owner !== connectionId) continue;
      this.streams.delete(owner);
      clearTimeout(stream.timer);
      stream.job.cancel();
      stream.carry.fill(0);
    }
  }
  /** @param {object} session Actual listener capability. @param {object} input Exact owned lease cancellation. */
  release(session, input) {
    this.listen(session);
    exactObject(input, ["streamId"]);
    entityId(input.streamId);
    if (this.streams.get(session.connectionId)?.id === input.streamId)
      this.cancelStream(session.connectionId);
  }
  clear() {
    clearTimeout(this.timer);
    this.timer = null;
    for (const work of this.pending) work.abort();
    /* work owns a source preflight. */ this.pending.clear();
    this.cancelStream();
    this.track = null;
    this.state = this.empty();
    this.notify();
  }
}
