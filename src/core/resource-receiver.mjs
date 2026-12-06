import { createHash, randomUUID } from "node:crypto";
import { ResourceMemory } from "./resource-memory.mjs";
import { RESOURCE, validateDescriptor, validateResourceName } from "../shared/resource-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId } from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";

/** One receive/verify allocation, one bounded request queue and one verified compressed LRU. */
export class ResourceReceiver {
  /** @param {object} channel Existing authenticated TLS channel. @param {Function} validateCurrent Domain-specific context guard.
   * @param {object} policy Trusted tests may reduce timeout/delay; product defaults are fixed. */
  constructor(channel, validateCurrent, policy = RESOURCE) {
    this.channel = channel; // Existing socket only; no HTTP download host.
    this.validateCurrent = validateCurrent; // Rechecked on begin, fragment, cache hit and publication.
    this.policy = policy; // Explicit retry policy supports deterministic fault tests.
    this.memory = new ResourceMemory(); // Owned and wiped on reset/disconnect.
    this.queue = []; // Pending local requests without receive buffers.
    this.active = null; // Sole receive allocation and attempt owner.
    this.closed = false; // Close rejects future local requests.
    this.deliveries = new Map(); // Browser decode/upload leases; bounded, explicit release or context/reset/close revocation.
    this.cardBodies = new Map(); // Content hash to card request; revoked private values must be wiped, not merely left unpinned in LRU.
  }
  /** @param {object} input Revision-bound domain request. @param {AbortSignal} signal Caller lifetime. @param {Function} onProgress Optional core-owned received-byte observer. */
  request(input, signal, onProgress) {
    requireCondition(!this.closed && !signal?.aborted, "CANCELLED");
    this.validateCurrent(input);
    requireCondition(this.queue.length < RESOURCE.pendingRequests, "BUSY");
    return new Promise((resolve, reject) => {
      // resolve/reject are settled once, with a leased immutable buffer or stable domain error.
      const job = {
        input,
        signal,
        resolve,
        reject,
        attempts: 0,
        bytes: null,
        timer: null,
        requestId: null,
        offset: 0,
        onProgress, // Explicit-save UI progress never controls transport offsets.
      }; // No allocation until validated begin.
      job.abort = () => {
        if (this.active === job) this.finish(new DomainError("CANCELLED"));
        else {
          this.queue = this.queue.filter((entry) => entry !== job); // entry is an unstarted request, never a fragment.
          signal?.removeEventListener("abort", job.abort);
          reject(new DomainError("CANCELLED"));
        }
      };
      signal?.addEventListener("abort", job.abort, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }
  pump() {
    if (this.active || !this.queue.length || this.closed) return;
    this.active = this.queue.shift();
    this.start();
  }
  start() {
    const job = this.active; // New attempt always starts from zero and has a distinct nonce.
    try {
      this.validateCurrent(job.input);
      requireCondition(!job.signal?.aborted, "CANCELLED");
      job.requestId = randomUUID();
      job.attempts++;
      job.offset = 0;
      job.verified = false; // Retry cannot reuse the previous attempt's completion barrier.
      job.descriptor = null;
      this.arm();
      this.channel.send({ type: "resource.request", requestId: job.requestId, input: job.input });
    } catch (error) {
      this.finish(error);
    }
  }
  arm() {
    const job = this.active; // A silence timeout restarts only this resource, not the room.
    clearTimeout(job.timer);
    job.timer = setTimeout(
      () => this.fail(new DomainError("IMAGE_TRANSFER")),
      this.policy.timeoutMs,
    );
  }
  /** @param {object} message Server begin/error; no remote filename is used as a path. */
  receive(message) {
    entityId(message.requestId);
    const job = this.active; // Ignore canceled/old-attempt responses without allocating.
    if (!job || message.requestId !== job.requestId) return;
    try {
      this.validateCurrent(job.input);
      if (message.type === "resource.complete") {
        exactObject(message, ["type", "requestId"]);
        requireCondition(
          job.input.type === "saved" && job.verified && job.offset === job.bytes?.length,
          "INTEGRITY",
        );
        const bytes = job.bytes; // Transfer ownership only after the final GM authorization barrier; never enter game LRU.
        job.bytes = null;
        this.finish(null, {
          bytes,
          descriptor: job.descriptor,
          name: job.name,
          release: () => bytes.fill(0),
        });
        return;
      }
      if (message.type === "resource.error") {
        exactObject(message, ["type", "requestId", "code", "name"]);
        validateResourceName(message.name);
        const allowed = [
          "STALE",
          "FORBIDDEN",
          "NOT_FOUND",
          "IMAGE_MISSING",
          "IMAGE_CORRUPT",
          "IMAGE_LIMIT",
          "BUSY",
          "INTEGRITY",
          "CAPACITY",
          "SECURITY_RATE", // A classified remote admission refusal must not become three additional automatic requests.
        ]; // Unknown remote strings cannot select arbitrary UI IDs.
        return this.fail(
          new DomainError(allowed.includes(message.code) ? message.code : "IMAGE_TRANSFER", {
            name: job.name ?? message.name,
          }),
          false,
        ); // A valid remote failure response does not itself prove a local receive violation.
      }
      exactObject(message, ["type", "requestId", "input", "descriptor", "name"]);
      requireCondition(message.type === "resource.begin" && !job.descriptor, "INTEGRITY");
      requireCondition(JSON.stringify(message.input) === JSON.stringify(job.input), "STALE");
      validateDescriptor(message.descriptor);
      const expected = this.validateCurrent(job.input); // Domain guard binds descriptor type/ID/version to the authorized placement.
      requireCondition(
        message.descriptor.id === expected.id &&
          message.descriptor.type === expected.type &&
          message.descriptor.version === expected.version,
        "STALE",
      );
      validateResourceName(message.name);
      job.descriptor = message.descriptor;
      job.name = message.name;
      const cached = job.input.type === "saved" ? null : this.memory.acquire(job.descriptor.hash); // Explicit saving always asks GM for fresh bytes, even after a prior save.
      if (cached) {
        if (cached.sourceBytes !== job.descriptor.bytes) cached.release(); // A dishonest size must not leak a cache pin across retries.
        requireCondition(cached.sourceBytes === job.descriptor.bytes, "INTEGRITY");
        try {
          this.verifyCached?.(job.input, { ...cached, hash: job.descriptor.hash });
        } catch (error) {
          cached.release();
          throw error;
        } // Recheck category and scene budget even across shared content hashes.
        this.finish(null, { ...cached, descriptor: job.descriptor, name: job.name });
        return;
      }
      job.bytes = Buffer.alloc(job.descriptor.bytes);
      this.ack();
    } catch (error) {
      this.fail(error);
    }
  }
  /** @param {object} metadata Fragment context. @param {Buffer} bytes Temporary channel-owned payload, copied once into staging. */
  fragment(metadata, bytes) {
    const job = this.active; // Old fragments after cancellation are harmless and cannot revive state.
    if (!job || metadata.requestId !== job.requestId) return;
    try {
      exactObject(metadata, [
        "requestId",
        ...Object.keys(job.input),
        "resourceId",
        "totalBytes",
        "offset",
      ]); // The trusted domain guard fixes input keys; future card contexts use the same transport.
      this.validateCurrent(job.input);
      requireCondition(job.bytes && job.descriptor, "INTEGRITY");
      for (const key of Object.keys(job.input))
        requireCondition(metadata[key] === job.input[key], "STALE"); // key binds every contextual field, including the map reference.
      requireCondition(
        metadata.resourceId === job.descriptor.id && metadata.totalBytes === job.descriptor.bytes,
        "INTEGRITY",
      );
      requireCondition(
        metadata.offset === job.offset &&
          bytes.length === Math.min(LIMITS.resourceChunkBytes, job.bytes.length - job.offset),
        "INTEGRITY",
      );
      bytes.copy(job.bytes, job.offset);
      job.offset += bytes.length;
      job.onProgress?.(job.offset, job.bytes.length); // Core-owned progress; never trusts a browser-reported count.
      if (job.offset === job.bytes.length) {
        requireCondition(
          `sha256:${createHash("sha256").update(job.bytes).digest("hex")}` === job.descriptor.hash,
          "INTEGRITY",
        );
        this.validateCurrent(job.input);
        if (job.input.type === "saved") {
          job.verified = true;
          this.ack(); // Wait for resource.complete; the last fragment alone is insufficient to commit a local file.
          return;
        }
        if (this.verifyContent) {
          const verification = new AbortController(); // Attempt-specific identity prevents old callbacks from affecting a retry.
          job.verification = verification; // Cancellation owns the decoder and forbids late publication.
          clearTimeout(job.timer); // Native decoder has its own absolute deadline.
          void this.verifyContent(job.input, job.bytes, verification.signal).then(
            (verified) => {
              // verified owns canonical bytes; the original wire hash remains only a source identity.
              if (this.active !== job || verification.signal.aborted) {
                verified.bytes.fill(0);
                return;
              }
              try {
                this.validateCurrent(job.input);
                this.memory.put(
                  job.descriptor.hash,
                  verified.bytes,
                  job.descriptor.bytes,
                  verified.category,
                );
                const lease = this.memory.acquire(job.descriptor.hash); // Validated cache lease survives source-buffer cleanup.
                this.finish(null, { ...lease, descriptor: job.descriptor, name: job.name });
              } catch (error) {
                verified.bytes.fill(0);
                this.fail(error);
              }
            },
            (error) => {
              if (this.active === job && !verification.signal.aborted) this.fail(error);
            },
          ); // error is a local validation result.
        } else {
          this.memory.put(job.descriptor.hash, job.bytes);
          job.bytes = null; // Non-image transport fixtures retain their original ownership contract.
          const lease = this.memory.acquire(job.descriptor.hash); // Protect through HTTP delivery.
          this.finish(null, { ...lease, descriptor: job.descriptor, name: job.name });
        }
      } else this.ack();
    } catch (error) {
      this.fail(error);
    }
  }
  ack() {
    this.arm();
    this.channel.send({
      type: "resource.ack",
      requestId: this.active.requestId,
      offset: this.active.offset,
    });
  }
  cancelAttempt() {
    const job = this.active; // Any unverified bytes are immediately wiped, never retained for resume.
    clearTimeout(job.timer);
    job.verification?.abort();
    job.bytes?.fill(0);
    job.bytes = null;
    try {
      if (job.requestId) this.channel.send({ type: "resource.cancel", requestId: job.requestId });
    } catch {
      // Teardown still settles callers; socket owner handles transport failure.
    }
    job.requestId = null;
  }
  /** @param {unknown} error Validation/transport failure from the active attempt. */
  fail(error, report = true) {
    // report distinguishes locally detected bad data from an otherwise valid remote failure response.
    if (report) this.channel.onViolation?.(error);
    else error.remoteReported = true; // Internal provenance only; downstream local save errors must not turn a valid peer error into a local incident.
    const job = this.active; // There is never more than one retry timer.
    if (!job) return;
    this.cancelAttempt();
    if (
      ["INTEGRITY", "IMAGE_TRANSFER", "BUSY"].includes(error.code) &&
      job.attempts < this.policy.attempts &&
      !job.signal?.aborted
    ) {
      job.timer = setTimeout(() => this.start(), this.policy.retryMs);
    } else
      this.finish(
        ["INTEGRITY", "IMAGE_TRANSFER", "BUSY"].includes(error.code)
          ? new DomainError("IMAGE_TRANSFER", { name: job.name ?? "" })
          : error,
      );
  }
  /** @param {unknown} error Final error or null. @param {object} result Verified leased bytes, descriptor and safe display name. */
  finish(error, result) {
    const job = this.active; // Settle before servicing another local request.
    if (!job) return;
    this.cancelAttempt();
    job.signal?.removeEventListener("abort", job.abort);
    this.active = null;
    if (error) job.reject(error);
    else {
      if (["card", "template", "token"].includes(job.input.type))
        this.cardBodies.set(result.descriptor.hash, job.input);
      job.resolve({ ...result, input: job.input });
    }
    this.pump();
  }
  /** Cancel obsolete context while retaining verified LRU bytes for this room only. */
  observe() {
    for (let [hash, input] of this.cardBodies) {
      // hash/input bind sensitive cached bytes to a live card permission/revision.
      if (!this.memory.entries.has(hash)) {
        this.cardBodies.delete(hash);
        continue;
      }
      try {
        const projection = this.cardProjection?.(); // Optional owner hook preserves still-authorized shared templates across unrelated permission epochs.
        if (projection?.worldId === input.worldId && projection.generation === input.generation) {
          const card = projection.cards.find((item) =>
            input.type === "template"
              ? item.templateSnapshotHash === hash
              : item.cardId === input.cardId,
          ); // item may be another public owner of the same template.
          if (card)
            input = {
              ...input,
              cardId: card.cardId,
              permissionRevision: projection.cardPermissionRevision,
            };
        }
        this.validateCurrent(input);
        this.cardBodies.set(hash, input);
      } catch {
        this.memory.remove(hash);
        this.cardBodies.delete(hash);
      }
    }
    for (const [id, delivery] of this.deliveries) {
      // id/delivery retain a pin only while the original authorized scene context remains valid.
      try {
        this.validateCurrent(delivery.input);
      } catch {
        this.releaseDelivery(id);
      }
    }
    if (!this.active) return;
    try {
      this.validateCurrent(this.active.input);
    } catch (error) {
      this.finish(error);
    }
  }
  /** @param {boolean} close True on leaving; false on same-room world reset. */
  clear(close = false) {
    this.closed = true;
    for (const job of this.queue.splice(0)) {
      // job has no receive buffer but must release its abort listener and promise.
      job.signal?.removeEventListener("abort", job.abort);
      job.reject(new DomainError("CANCELLED"));
    }
    this.finish(new DomainError("CANCELLED"));
    this.memory.clear();
    this.cardBodies.clear();
    for (const id of this.deliveries.keys()) this.releaseDelivery(id); // id is a local opaque capability, never sent to GM.
    this.closed = close;
  }
  /** @param {object} lease Verified HTTP result. Returns an opaque browser-release capability. */
  holdDelivery(lease) {
    requireCondition(this.deliveries.size < RESOURCE.pendingRequests, "BUSY");
    const id = randomUUID(); // Local-only lease identity; cannot grant remote resource access.
    this.deliveries.set(id, { release: lease.release, input: lease.input }); // No timer may evict bytes while a native decoder is still building a texture.
    return id;
  }
  /** @param {string} id Local browser decode/texture completion capability. */
  releaseDelivery(id) {
    const delivery = this.deliveries.get(id); // Missing/late release is harmless.
    if (!delivery) return;
    delivery.release();
    this.deliveries.delete(id);
  }
}
