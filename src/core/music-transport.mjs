import { createHash, randomUUID } from "node:crypto";
import { MUSIC, musicPosition, validateMusicView } from "../shared/music.mjs";
import { exactObject, entityId } from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";

/** Explicit error allow-list: untrusted remote text never becomes a UI ID. */
const ERRORS = new Set([
  "INVALID",
  "FORBIDDEN",
  "STALE",
  "BUSY",
  "CANCELLED",
  "DISCONNECTED",
  "NETWORK",
  "INTEGRITY",
  "MUSIC_MISSING",
  "MUSIC_CORRUPT",
  "CAPACITY",
]);

/** One independent demand stream per authenticated peer; no PCM retained between requests here. */
export class MusicSender {
  /** @param {object} host Real room authority and its existing encrypted channels. */
  constructor(host) {
    this.host = host; // Owns native capabilities and playback.
    this.active = new Map(); // One pending decode/open per connection; state/release remain immediately available.
    host.sync.lifecycle.register((event) => {
      // event is a trusted synchronous lifecycle notification.
      for (const [record, work] of this.active) {
        // record/work bind cancellation to actual connection identity.
        if (event.type !== "disconnect" || record.session.connectionId === event.connectionId)
          work.controller.abort();
      }
    });
  }
  broadcast() {
    const state = this.host.music.view(); // Current-track metadata only, never the library or managed paths.
    for (const record of this.host.records.values()) {
      // record is an already-authenticated connected peer.
      if (!record.member) continue; // Already-joined listeners keep music during scene snapshot resynchronization.
      try {
        record.channel.send({ type: "music.state", state });
      } catch {
        /* Poll recovers missed metadata; data admission always checks live authority. */
      }
    }
  }
  /** @param {object} record Native session/channel. @param {object} message Bounded untrusted control. */
  async receive(record, message) {
    let work; // Only a successfully admitted data request owns this cancellation slot.
    try {
      exactObject(message, ["type", "requestId", "input"]);
      entityId(message.requestId);
      requireCondition(record.member, "BUSY");
      this.host.music.listen(record.session);
      if (message.type === "music.cancel") {
        exactObject(message.input, []);
        if (this.active.get(record)?.requestId === message.requestId)
          this.active.get(record).controller.abort();
        const stream = this.host.music.streams.get(record.session.connectionId); // A completed open can race local HTTP cancellation.
        if (stream?.requestId === message.requestId)
          this.host.music.cancelStream(record.session.connectionId);
        return;
      }
      requireCondition(
        ["music.state", "music.open", "music.chunk", "music.release"].includes(message.type),
        "FORBIDDEN",
      );
      let result; // Small control response, or one verified PCM fragment.
      if (message.type === "music.state") {
        exactObject(message.input, []);
        result = this.host.music.view();
      } else if (message.type === "music.release") {
        this.host.music.release(record.session, message.input);
        result = { released: true };
      } else {
        requireCondition(!this.active.has(record), "BUSY");
        work = { requestId: message.requestId, controller: new AbortController() };
        this.active.set(record, work);
        result = await this.host.music[message.type === "music.open" ? "open" : "chunk"](
          record.session,
          message.input,
          work.controller.signal,
        );
        if (message.type === "music.open")
          this.host.music.streams.get(record.session.connectionId).requestId = message.requestId; // Late cancellation is bound only to this admitted lease.
        work.controller.signal.throwIfAborted();
      }
      if (message.type === "music.chunk" && result.bytes.length) {
        const { bytes, ...metadata } = result; // bytes is bounded PCM; metadata contains exact playback identity/range/hash.
        await record.channel.sendBinary(
          { type: "music.chunk", requestId: message.requestId, ...metadata },
          bytes,
          "music",
        );
      } else {
        if (message.type === "music.chunk") {
          const { bytes, ...metadata } = result;
          result = metadata;
        } // Empty final segment uses a small control response.
        record.channel.send({ type: "music.result", requestId: message.requestId, result });
      }
    } catch (error) {
      record.channel.onViolation?.(error);
      // error is sanitized; music failures never close a functioning room.
      try {
        entityId(message.requestId);
        record.channel.send({
          type: "music.error",
          requestId: message.requestId,
          code: ERRORS.has(error.code) ? error.code : "NETWORK",
        });
      } catch {
        /* Disconnected peer has no response recipient. */
      }
    } finally {
      if (work && this.active.get(record) === work) this.active.delete(record);
    }
  }
}

/** PL memory-only demand bridge: at most one metadata request and one short data request. */
export class MusicReceiver {
  /** @param {object} client Existing pinned TLS client. */
  constructor(client) {
    this.client = client; // Owns channel, validated projection, and disconnection lifecycle.
    this.pending = new Map(); // At most two promises/timers, no accumulated audio queue.
    this.state = null; // Current public track only, rebased to the local monotonic clock.
    this.lease = null; // One admitted local browser cursor.
  }
  /** @param {object} state Public GM view. @param {number} elapsedMs Request RTT used only for approximate transport correction. */
  accept(state, elapsedMs = 0) {
    validateMusicView(state);
    const projection = this.client.snapshot?.projection ?? this.state; // Keep same-world audio through scene resync; reset explicitly clears state first.
    if (state.worldId !== projection?.worldId || state.generation !== projection.generation) return;
    if (this.state && BigInt(state.revision) < BigInt(this.state.revision)) return;
    if (this.state?.revision !== state.revision) this.invalidate("STALE");
    this.state = {
      ...state,
      baselineTimeMs: performance.now(),
      baselinePositionSeconds:
        state.positionSeconds + (state.status === "playing" ? elapsedMs / 2000 : 0),
    };
    this.state.positionSeconds = musicPosition(this.state, performance.now());
  }
  /** @param {object} message Exact response or push. @param {Buffer|undefined} bytes Optional transport-owned PCM, copied only after validation. */
  receive(message, bytes) {
    try {
      if (message.type === "music.state") {
        exactObject(message, ["type", "state"]);
        this.accept(message.state);
        return;
      }
      const pending = this.pending.get(message.requestId); // Unknown/late replies cannot create a stream.
      if (!pending) return;
      if (message.type === "music.error") {
        exactObject(message, ["type", "requestId", "code"]);
        throw new DomainError(ERRORS.has(message.code) ? message.code : "NETWORK");
      }
      let result; // Validated return value; no response is published before all range/hash checks.
      if (bytes) {
        const { type, requestId, ...metadata } = message;
        result = metadata;
      } // type/requestId are routing only.
      else {
        exactObject(message, ["type", "requestId", "result"]);
        requireCondition(message.type === "music.result");
        result = message.result;
      }
      if (pending.type === "state") {
        this.accept(result, performance.now() - pending.started);
        result = this.view();
      } else if (pending.type === "open") {
        exactObject(result, [
          "streamId",
          "worldId",
          "generation",
          "revision",
          "assetId",
          "contentVersion",
          "positionSeconds",
          "sampleRate",
          "channels",
          "chunkBytes",
        ]);
        entityId(result.streamId);
        this.match(result, pending.input);
        requireCondition(
          Number.isFinite(result.positionSeconds) &&
            result.positionSeconds >= 0 &&
            result.positionSeconds <= this.state.durationSeconds &&
            result.sampleRate === MUSIC.rate &&
            result.channels === MUSIC.channels &&
            result.chunkBytes === MUSIC.chunkBytes,
          "INTEGRITY",
        );
        this.lease = { ...result, offset: 0 };
      } else {
        exactObject(result, [
          "identity",
          "positionSeconds",
          "length",
          "hash",
          "revision",
          "offset",
          "ended",
        ]);
        this.match(result.identity, this.lease);
        const length = bytes?.length ?? 0; // Transport cap checked before this exact short-PCM cap.
        requireCondition(
          this.lease.streamId === pending.input.streamId &&
            result.offset === this.lease.offset &&
            result.offset === pending.input.offset &&
            result.revision === this.lease.revision &&
            result.length === length &&
            length <= MUSIC.chunkBytes &&
            length % MUSIC.frameBytes === 0 &&
            typeof result.ended === "boolean" &&
            (length > 0 || result.ended),
          "INTEGRITY",
        );
        requireCondition(
          Math.abs(
            result.positionSeconds -
              (this.lease.positionSeconds + result.offset / MUSIC.frameBytes / MUSIC.rate),
          ) <
            1 / MUSIC.rate &&
            result.positionSeconds + length / MUSIC.frameBytes / MUSIC.rate <=
              this.state.durationSeconds + MUSIC.chunkSeconds,
          "INTEGRITY",
        );
        requireCondition(
          result.hash ===
            `sha256:${createHash("sha256")
              .update(bytes ?? Buffer.alloc(0))
              .digest("hex")}`,
          "INTEGRITY",
        );
        this.lease.offset += length;
        result = { ...result, bytes: Buffer.from(bytes ?? []) };
      }
      pending.resolve(result);
    } catch (error) {
      this.client.security?.report(error);
      // Only this request fails; a bad audio segment must not terminate chat or other peers.
      this.pending
        .get(message.requestId)
        ?.reject(error instanceof DomainError ? error : new DomainError("INTEGRITY"));
    }
  }
  /** @param {object} value Incoming identity. @param {object|null} expected Admitted request or lease. */
  match(value, expected) {
    requireCondition(value && typeof value === "object", "INTEGRITY");
    requireCondition(expected && this.state?.status === "playing", "STALE");
    for (const field of ["worldId", "generation", "revision", "assetId", "contentVersion"])
      requireCondition(
        value[field] === expected[field] && value[field] === this.state[field],
        "STALE",
      ); // field binds world, playback and content versions.
  }
  view() {
    return this.state
      ? { ...this.state, positionSeconds: musicPosition(this.state, performance.now()) }
      : null;
  }
  /** @param {string} type Closed state/open/chunk operation. @param {object} input Exact payload. @param {AbortSignal} signal HTTP lifetime. */
  request(type, input, signal) {
    requireCondition(this.client.joined, "DISCONNECTED"); // Scene snapshot work must not interrupt an already-joined listener.
    signal?.throwIfAborted();
    requireCondition(
      this.pending.size < 2 &&
        ![...this.pending.values()].some(
          (entry) => (entry.type === "state") === (type === "state"),
        ),
      "BUSY",
    ); // entry separates state and data slots.
    const requestId = randomUUID(); // Correlation is not an authorization capability.
    return new Promise((resolve, reject) => {
      // resolve/reject release the one pending slot on every outcome.
      const settle = (callback, value) => {
        // callback/value are the success or failure outcome.
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(requestId);
        callback(value);
      };
      const abort = () => {
        // Cancel native work over the same channel, then forget its nonce.
        try {
          this.client.channel.send({ type: "music.cancel", requestId, input: {} });
        } catch {
          /* Disconnection already owns cleanup. */
        }
        settle(reject, new DomainError(signal?.aborted ? "CANCELLED" : "NETWORK"));
      };
      const timer = setTimeout(abort, MUSIC.requestMs); // Timeout is bounded and affects music only.
      this.pending.set(requestId, {
        type,
        input,
        started: performance.now(),
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      }); // value/error settle exactly once.
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.client.channel.send({ type: `music.${type}`, requestId, input });
      } catch (error) {
        settle(reject, error);
      }
    });
  }
  /** @param {object} input Playback identity. @param {AbortSignal} signal Request lifetime. */
  open(input, signal) {
    this.match(input, this.state);
    return this.request("open", input, signal);
  }
  /** @param {object} input Lease and next offset. @param {AbortSignal} signal Request lifetime. */
  chunk(input, signal) {
    exactObject(input, ["streamId", "offset"]);
    requireCondition(
      this.lease?.streamId === input.streamId && this.lease.offset === input.offset,
      "STALE",
    );
    return this.request("chunk", input, signal);
  }
  /** @param {object} input Exact lease cancellation, never another listener's cursor. */
  release(input) {
    exactObject(input, ["streamId"]);
    entityId(input.streamId);
    if (this.lease?.streamId === input.streamId) this.lease = null;
    try {
      this.client.channel.send({ type: "music.release", requestId: randomUUID(), input });
    } catch {
      /* Disconnected source already releases its listener. */
    }
  }
  /** @param {string} code Lifecycle or revision cancellation reason. */
  invalidate(code) {
    this.lease = null;
    for (const pending of this.pending.values())
      if (pending.type !== "state") pending.reject(new DomainError(code)); // pending owns one bounded data request.
  }
  clear() {
    this.invalidate("CANCELLED");
    for (const pending of this.pending.values()) pending.reject(new DomainError("CANCELLED")); // pending includes a metadata poll on disconnect/reset.
    this.state = null;
  }
}
