import { WorkBudget } from "./receiver-security.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { RESOURCE } from "../shared/resource-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId, integer } from "../shared/validation.mjs";
import { DomainError, publicError, requireCondition } from "../shared/errors.mjs";

/** Per-room bounded sender. A provider rechecks trusted session/context before every fragment.
 * Provider interface is symmetric: a future authorized upload host can use the same sender/receiver.
 */
export class ResourceSender {
  /** @param {Function} provider Trusted (session,input) => {descriptor,name,read}; never a remote path resolver. */
  constructor(provider) {
    this.budget = new WorkBudget(SECURITY.roomResourceStarts, SECURITY.roomResourceRefillPerSecond); // Aggregate provider work, retained across cancel/reconnect.
    this.provider = provider; // Domain adapter owns type-specific visibility validation.
    this.active = new Map(); // One stop-and-wait upload per authenticated peer.
    this.bytes = 0; // Sum of admitted full compressed payloads, capped before disk reads.
  }
  /** @param {object} record Authenticated transport owner. @param {object} message Bounded resource control. */
  receive(record, message) {
    entityId(message.requestId);
    if (message.type === "resource.request") {
      exactObject(message, ["type", "requestId", "input"]);
      let name = ""; // A filename is disclosed only after the provider confirms current visibility.
      let started = false; // Rejecting overlap must preserve the peer's already-active legitimate transfer.
      try {
        requireCondition(record.ready && !this.active.has(record), "BUSY");
        record.resourceBudget ??= new WorkBudget(
          SECURITY.resourceStarts,
          SECURITY.resourceRefillPerSecond,
        ); // Bound to the authenticated socket.
        record.resourceBudget.take();
        this.budget.take();
        const source = this.provider(record.session, message.input); // Permission and context checked before exposing even a descriptor.
        name = source.name;
        source.verify?.(); // Even a subsequent cache-hit cancel must not mask a missing original.
        const transfer = {
          requestId: message.requestId,
          input: message.input,
          source,
          offset: 0,
          bytes: null,
          timer: null,
        }; // Single live transfer and ACK deadline.
        this.active.set(record, transfer);
        started = true;
        if (source.eager) {
          transfer.bytes = source.read(); // Explicit saves retain one admitted buffer, without a game-cache copy.
          this.bytes += transfer.bytes.length;
        }
        this.arm(record, transfer);
        record.channel.send({
          type: "resource.begin",
          requestId: transfer.requestId,
          input: transfer.input,
          descriptor: source.descriptor,
          name: source.name,
        });
      } catch (error) {
        // error is a domain code only; filesystem paths never go on the wire.
        if (started) this.release(record);
        this.error(record, message.requestId, error, name);
      }
    } else if (message.type === "resource.cancel") {
      exactObject(message, ["type", "requestId"]);
      if (this.active.get(record)?.requestId === message.requestId) this.release(record);
    } else {
      exactObject(message, ["type", "requestId", "offset"]);
      requireCondition(message.type === "resource.ack");
      const transfer = this.active.get(record); // A late ACK for a canceled request cannot restart it.
      if (!transfer || transfer.requestId !== message.requestId) return;
      try {
        integer(message.offset, 0, transfer.source.descriptor.bytes);
        requireCondition(message.offset === transfer.offset && !transfer.writing, "INTEGRITY");
        const source = transfer.source.revalidate
          ? (transfer.source.revalidate(), transfer.source)
          : this.provider(record.session, transfer.input); // Keep immutable export bytes; independently recheck live authorization.
        requireCondition(
          JSON.stringify(source.descriptor) === JSON.stringify(transfer.source.descriptor),
          "STALE",
        );
        if (transfer.offset === source.descriptor.bytes) {
          if (transfer.input.type === "saved")
            record.channel.send({ type: "resource.complete", requestId: transfer.requestId }); // Final ACK rechecks GM permission before local publication.
          this.release(record);
          return;
        }
        if (!transfer.bytes) {
          requireCondition(
            this.bytes + (this.reservedBytes?.() ?? 0) + source.descriptor.bytes <=
              RESOURCE.uploadBytes,
            "BUSY",
          ); // Optional authenticated reverse-upload reservation shares this GM memory ceiling.
          transfer.bytes = source.read(); // Provider verifies local original/game hashes; bounded reservation checked first.
          this.bytes += transfer.bytes.length;
          requireCondition(transfer.bytes.length === source.descriptor.bytes, "INTEGRITY");
        }
        const end = Math.min(transfer.offset + LIMITS.resourceChunkBytes, source.descriptor.bytes); // Only the last fragment may be shorter than 256 KB.
        const metadata = {
          requestId: transfer.requestId,
          ...transfer.input,
          resourceId: source.descriptor.id,
          totalBytes: source.descriptor.bytes,
          offset: transfer.offset,
        }; // Every binary fragment binds context, identity, total and position.
        transfer.writing = true;
        this.arm(record, transfer); // A stalled native write is bounded even if unrelated controls keep the connection alive.
        void record.channel
          .sendBinary(metadata, transfer.bytes.subarray(transfer.offset, end))
          .then(
            () => {
              if (this.active.get(record) !== transfer) return;
              transfer.offset = end;
              transfer.writing = false;
              this.arm(record, transfer);
            },
            (error) => {
              // error belongs to the bounded native write; invalidate only this transfer.
              if (this.active.get(record) === transfer) {
                this.release(record);
                this.error(record, transfer.requestId, error);
              }
            },
          );
      } catch (error) {
        this.release(record);
        this.error(record, message.requestId, error);
      }
    }
  }
  /** @param {object} record Connection owner. @param {object} transfer Current ACK state. */
  arm(record, transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => {
      this.release(record);
      this.error(record, transfer.requestId, new DomainError("IMAGE_TRANSFER"));
    }, RESOURCE.timeoutMs);
  }
  /** @param {object} record Connection owner. @param {string} requestId Failed attempt. @param {unknown} error Sanitized public failure. @param {string} name Authorized display-only filename. */
  error(record, requestId, error, name = "") {
    if (["SECURITY_RATE", "INVALID", "INTEGRITY", "CAPACITY"].includes(error.code))
      record.channel.onViolation?.(error); // Local corruption and permission revocation are not evidence of malformed received data.
    try {
      record.channel.send({
        type: "resource.error",
        requestId,
        code: publicError(error).code,
        name,
      });
    } catch {
      record.socket.destroy();
    }
  }
  /** @param {object} record Peer whose payload/deadline are being revoked. */
  release(record) {
    const transfer = this.active.get(record); // May already have been canceled by disconnect/reset.
    if (!transfer) return;
    clearTimeout(transfer.timer);
    if (transfer.bytes) {
      this.bytes -= transfer.bytes.length;
      transfer.bytes.fill(0);
    }
    transfer.source.release?.(); // Also wipe an eager original cancelled before its first ACK.
    this.active.delete(record);
  }
  /** Revoke obsolete explicit saves at the authority commit rather than waiting for another PL ACK. */
  observe() {
    for (const [record, transfer] of this.active) {
      // record/transfer own one current admitted buffer.
      if (!transfer.source.revalidate) continue;
      try {
        transfer.source.revalidate();
      } catch (error) {
        this.release(record);
        this.error(record, transfer.requestId, error);
      } // error is sanitized before transport.
    }
  }
  clear() {
    for (const record of this.active.keys()) this.release(record); // record belongs to this room only.
  }
}
