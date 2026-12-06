import { LIMITS } from "/limits.mjs";
import { MUSIC } from "/music.mjs";

/** Finite PCM player independent of tabs/scenes; both GM and PL use the authenticated local core source. */
export class MusicPlayer {
  /** @param {object} source Async authenticated demand source, never a media URL. @param {Function} changed Reports local status/metrics only. */
  constructor(source, changed) {
    this.source = source; // Authenticated finite source adapter shared by GM and PL local APIs.
    this.changed = changed; // Local-only status/metrics callback; never a room control.
    this.context = null; // Page-owned native AudioContext, null before unlock/after leave.
    this.gain = null; // Personal gain node, independent of shared playback state.
    this.module = null; // One in-flight/cached worklet module load for this context.
    this.ready = false; // True only after the worklet processor is registered.
    this.run = null; // One cancellable stream/worklet lifetime, or null while stopped.
    this.target = null; // Latest authority view, used when the user unlocks audio.
    this.failedRevision = null; // World/generation/revision key requiring explicit retry after local failure.
    this.volume = LIMITS.volumeDefault / LIMITS.volumeMax; // Personal linear gain from the persisted 0..100 percent preference.
    this.status = "stopped"; // Local device/playback status, distinct from authority status.
    this.metrics = null; // Observed queued/peak/consumed frames, never retained PCM.
    this.error = null; // Stable last transport/device error, visible only in music UI.
    this.unlockSerial = 0; // Invalidates delayed resume/module completion after leave or pagehide.
    this.retryKey = null; // Automatic retry budget belongs to one world/playback revision.
    this.retryCount = 0; // At most three transport retries, never reset by each received chunk.
    this.retryTimer = null; // One cancellable delayed recovery, always reopening at current room progress.
    this.observedAt = 0; // Local monotonic receipt time; never compares clocks from different machines.
  }
  /** Call synchronously in the actual join/enter/play/enable click handler. */
  async enable() {
    const serial = this.unlockSerial; // Only this audio lifecycle may accept completion.
    if (!this.context) {
      this.context = new AudioContext({ sampleRate: MUSIC.rate });
      const context = this.context; // This callback cannot affect a replacement lifecycle.
      context.onstatechange = () => {
        if (
          this.context === context &&
          context.state !== "running" &&
          this.target?.status === "playing"
        ) {
          this.stop();
          this.setStatus("blocked");
        }
      };
      this.gain = this.context.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.context.destination);
    }
    const context = this.context; // Native context captured before any await.
    const resumed = context.resume(); // Invoke under user activation, before loading the worklet.
    let timer; // Timeout belongs only to this unlock attempt.
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, MUSIC.idleMs);
    }); // resolve bounds browser policy that leaves resume pending.
    try {
      await Promise.race([resumed, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (serial !== this.unlockSerial || context !== this.context) return false;
    if (context.state !== "running") {
      this.setStatus("blocked");
      return false;
    }
    this.module ??= context.audioWorklet.addModule("/music-worklet.mjs");
    await this.module;
    if (serial !== this.unlockSerial || context !== this.context) return false;
    this.ready = true;
    this.failedRevision = null;
    this.retryCount = 0; // Explicit local enable/retry may start a fresh finite attempt budget.
    this.observe(this.target);
    return true;
  }
  /** @param {number} percent Validated personal 0..100 percent. */
  setVolume(percent) {
    this.volume = percent / LIMITS.volumeMax;
    if (this.gain) this.gain.gain.value = this.volume;
  }
  /** @param {string} status Local-only blocked/buffering/failed or authority playback state. */
  setStatus(status) {
    this.status = status;
    this.changed(status, this.metrics);
  }
  /** @param {object|null} state Latest authority view; stale state is discarded by the caller. */
  observe(state) {
    this.target = state;
    this.observedAt = performance.now();
    if (!state || state.status !== "playing") {
      this.stop();
      this.setStatus(state?.status ?? "stopped");
      return;
    }
    const key = `${state.worldId}:${state.generation}:${state.revision}`; // Includes world lifetime, so old same-number revisions cannot resume.
    if (this.retryKey !== key) {
      this.retryKey = key;
      this.retryCount = 0;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.retryTimer) return;
    if (this.run?.key === key || this.failedRevision === key) return;
    this.stop();
    if (!this.context || this.context.state !== "running" || !this.ready) {
      this.setStatus("blocked");
      return;
    }
    const controller = new AbortController(); // Cancels fetches, waits, worklet and core lease together.
    const node = new AudioWorkletNode(this.context, "music-pcm", {
      outputChannelCount: [MUSIC.channels],
      processorOptions: { maximumFrames: MUSIC.bufferFrames, channels: MUSIC.channels },
    }); // Worklet independently enforces the ceiling.
    const run = { key, controller, node, waiter: null, nextId: 1, lease: null, skippedFrames: 0 }; // Exactly one outstanding exchange/request; skippedFrames tracks late startup trimming.
    this.error = null;
    this.run = run;
    node.connect(this.gain);
    node.onprocessorerror = () => {
      run.waiter?.reject({ textId: "error.MUSIC_AUDIO" });
      run.waiter = null;
      if (this.run === run) {
        this.failedRevision = run.key;
        this.stop();
        this.setStatus("failed");
      }
    }; // Native worklet failures cannot orphan a pending exchange.
    node.port.onmessage = (event) => {
      // event reports accepted PCM or current render metrics.
      if (event.data.id === 0) {
        if (this.run === run && !run.ended) {
          this.metrics = event.data;
          this.setStatus("buffering");
        }
        return;
      } // Native empty-queue transition is independent of an outstanding network read.
      if (run.waiter?.id !== event.data.id) return;
      const waiter = run.waiter; // Captured single correlation slot.
      run.waiter = null;
      if (event.data.error) waiter.reject({ textId: `error.${event.data.error}` });
      else {
        this.metrics = event.data;
        waiter.resolve(event.data);
      }
    };
    this.setStatus("buffering");
    void this.consume(run, state).catch((error) => {
      // error is local transport/decode/device status, never chat history.
      if (this.run !== run || controller.signal.aborted) return;
      this.error = error;
      const code =
        error?.name === "TypeError"
          ? "NETWORK"
          : (error?.code ?? error?.textId?.replace("error.", "")); // Fetch failures retry finitely; corrupt/unsupported media cannot.
      if (code === "NETWORK") this.error = { code, textId: "error.NETWORK", params: {} }; // A raw browser fetch exception never becomes an untranslated UI error.
      if (code === "STALE") {
        this.stop();
        this.setStatus("buffering");
        return;
      }
      if (
        ["NETWORK", "BUSY", "SYNC", "INTEGRITY"].includes(code) &&
        this.retryCount < MUSIC.retries
      ) {
        this.retryCount++;
        this.stop();
        this.setStatus("buffering");
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.observe(this.target);
        }, MUSIC.retryMs);
        return;
      }
      this.failedRevision = key;
      this.stop();
      this.setStatus(error?.name === "NotAllowedError" ? "blocked" : "failed");
    });
  }
  /** @param {object} run Current worklet/stream lifetime. @param {Float32Array|undefined} samples Optional short transfer. */
  exchange(run, samples) {
    run.controller.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      // resolve/reject correspond to exactly one worklet reply.
      const id = run.nextId++; // Per-port correlation; no unbounded map.
      run.waiter = { id, resolve, reject };
      run.node.port.postMessage(
        { id, ...(samples ? { samples } : {}) },
        samples ? [samples.buffer] : [],
      );
    });
  }
  /** @param {object} run Current cancellable playback. */
  delay(run) {
    return new Promise((resolve, reject) => {
      // resolve/reject settle a short backpressure delay.
      const abort = () => {
        clearTimeout(timer);
        reject(new DOMException("Cancelled", "AbortError"));
      }; // Cleans the timer on stop.
      const timer = setTimeout(() => {
        run.controller.signal.removeEventListener("abort", abort);
        resolve();
      }, MUSIC.queuePollMs); // timer is owned only by this await.
      run.controller.signal.addEventListener("abort", abort, { once: true });
    });
  }
  /** @param {object} run Stream/worklet lifetime. @param {object} state Captured authority playback identity. */
  async consume(run, state) {
    const identity = {
      worldId: state.worldId,
      generation: state.generation,
      revision: state.revision,
      assetId: state.assetId,
      contentVersion: state.contentVersion,
    }; // Every demand is bound to one immutable playback version.
    const lease = await this.source.open(identity, run.controller.signal); // Source chooses latest authority progress.
    if (this.run !== run) {
      void this.source.release(lease.streamId);
      return;
    }
    run.lease = lease;
    let offset = 0; // Exact byte offset within this demand stream, independent of song time.
    while (!run.controller.signal.aborted) {
      let stats = await this.exchange(run); // Query independently enforced worklet capacity.
      while (
        stats.queuedFrames + MUSIC.rate * MUSIC.chunkSeconds >
        MUSIC.rate * MUSIC.targetSeconds
      ) {
        await this.delay(run);
        stats = await this.exchange(run);
      }
      const chunk = await this.source.read(
        { streamId: lease.streamId, offset },
        identity,
        run.controller.signal,
      ); // At most 250ms and one in-flight request.
      run.controller.signal.throwIfAborted(); // A delayed old fragment cannot touch a replacement worklet or target.
      const target = this.target; // Latest polled authority progress, extrapolated only with the local receipt clock.
      const expected = target.positionSeconds + (performance.now() - this.observedAt) / 1000;
      const actual =
        lease.positionSeconds + (stats.consumedFrames + run.skippedFrames) / MUSIC.rate; // Native worklet consumption is the observed audible cursor.
      const drift = expected - actual; // Positive means this listener is behind; never pauses the room.
      this.metrics = { ...stats, driftSeconds: drift, positionSeconds: actual };
      if (stats.consumedFrames && Math.abs(drift) > MUSIC.syncToleranceSeconds) {
        this.stop();
        this.setStatus("buffering");
        this.observe(this.target); // Discard stale queue and reopen with latest authority-selected position.
        return;
      }
      if (chunk.bytes.byteLength) {
        const length = chunk.bytes.byteLength; // Full segment length advances source offset even if late startup samples are discarded.
        const skip =
          stats.consumedFrames === 0
            ? Math.min(
                length / MUSIC.frameBytes,
                Math.max(
                  0,
                  Math.floor(
                    (expected - lease.positionSeconds - offset / MUSIC.frameBytes / MUSIC.rate) *
                      MUSIC.rate,
                  ),
                ),
              )
            : 0; // Startup trims only already-expired frames; no old buffered prefix is played.
        const samples = new Float32Array(chunk.bytes.slice(skip * MUSIC.frameBytes)); // Short aligned copy only when startup needs trimming.
        if (!samples.length) throw { code: "NETWORK", textId: "error.NETWORK", params: {} }; // A whole expired startup segment is insufficient throughput; bounded recovery uses latest progress, never claims silent playback.
        run.skippedFrames += skip;
        if (samples.length) stats = await this.exchange(run, samples);
        offset += length;
        this.setStatus("playing");
      }
      if (chunk.ended) {
        run.ended = true; // Natural drain should not display a false network-underflow warning.
        while (stats.queuedFrames > 0) {
          await this.delay(run);
          stats = await this.exchange(run);
        }
        return;
      }
    }
  }
  stop() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const run = this.run; // Invalidate before abort/reply completion.
    this.run = null;
    this.metrics = null; // Old stream counters cannot be mistaken for consumption by a replacement track.
    if (!run) return;
    run.controller.abort();
    run.waiter?.reject(new DOMException("Cancelled", "AbortError"));
    run.waiter = null;
    run.node.disconnect();
    run.node.port.close();
    if (run.lease) void this.source.release(run.lease.streamId);
  }
  clear() {
    this.unlockSerial++;
    this.target = null;
    this.failedRevision = null;
    this.error = null;
    this.stop();
    const context = this.context;
    /* Release the actual native context on leave/reset/pagehide. */ this.context = null;
    this.gain = null;
    this.module = null;
    this.ready = false;
    if (context) void context.close();
    this.metrics = null;
    this.setStatus("stopped");
  }
}
