import { SECURITY } from "../shared/security-policy.mjs";
import { ROOM } from "../shared/room-protocol.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { RESOURCE } from "../shared/resource-policy.mjs";

/** Length-prefixed encrypted controls and explicitly enabled binary fragments.
 * One receive frame plus two bounded outgoing data lanes; synchronous control dispatch retains priority.
 */
export class RoomChannel {
  /** @param {import('node:tls').TLSSocket} socket Verified/encrypted socket.
   * @param {number} maximum Current receive cap. @param {Function} receive Complete frame callback.
   */
  constructor(socket, maximum, receive) {
    this.socket = socket; // Channel owns error/close teardown; caller owns session revocation.
    this.maximum = maximum; // Login cap promoted only after successful authentication.
    this.receive = receive; // Synchronous strict protocol dispatch, never arbitrary remote actions.
    this.header = Buffer.alloc(ROOM.frameHeaderBytes); // Fixed prefix storage.
    this.headerUsed = 0; // Bytes accumulated in prefix.
    this.payload = null; // At most one bounded frame allocation.
    this.payloadUsed = 0; // Received payload bytes.
    this.windowStart = Date.now(); // Per-connection rate window in milliseconds.
    this.receivedBytes = 0;
    this.byteWindow = performance.now();
    this.frameTimer = null; // Byte window and absolute incomplete-frame deadline.
    this.messages = 0; // Frames consumed in this second.
    this.resourceMessages = 0; // Independent flood budget; resource ACKs do not consume chat/control allowance.
    this.binaryReceive = null; // Installed only by an authenticated resource receiver.
    this.binary = false; // Current prefix selects binary data, never relaxes JSON maximum.
    this.pendingBinary = new Map(); // At most one resource and one future music fragment; controls write first.
    this.binaryTask = null; // Deferred pump lets synchronous control messages overtake queued data.
    this.lastLane = "resource"; // Alternate queued image/music fragments; neither lane may starve the other.
    this.controlQueued = 0; // Counts control writes independently of the one allowed native binary write.
    this.binaryQueued = 0; // Native binary bytes excluded from the independent control backpressure ceiling.
    this.rateMaximum = ROOM.controlsPerSecond; // Only strict ACK bootstrap phase temporarily permits more frames.
    socket.on("error", () => {}); // Public owner observes close; raw network errors never escape.
    socket.on("close", () => {
      clearTimeout(this.frameTimer);
      this.payload?.fill(0);
      this.payload = null;
      clearImmediate(this.binaryTask);
      for (const pending of this.pendingBinary.values()) {
        pending.frame.fill(0);
        pending.reject(new DomainError("DISCONNECTED"));
      } // pending owns one bounded fragment.
      this.pendingBinary.clear();
    });
    socket.on("data", (chunk) => {
      // chunk is TLS plaintext, consumed and wiped after synchronous dispatch.
      try {
        if (performance.now() - this.byteWindow >= ROOM.secondMs) {
          this.byteWindow = performance.now();
          this.receivedBytes = 0;
        }
        this.receivedBytes += chunk.length;
        requireCondition(this.receivedBytes <= SECURITY.receivedBytesPerSecond, "SECURITY_RATE");
        this.consume(chunk);
      } catch (error) {
        this.onViolation?.(error instanceof DomainError ? error : new DomainError("INVALID"));
        socket.destroy();
      } finally {
        chunk.fill(0);
      }
    });
  }
  /** @param {Buffer} chunk TLS-decrypted fragment. Prefix checked before allocating payload. */
  consume(chunk) {
    let offset = 0; // Cursor within this bounded native read.
    while (offset < chunk.length && !this.socket.destroyed) {
      if (!this.frameTimer)
        this.frameTimer = setTimeout(() => {
          this.onViolation?.(new DomainError("SECURITY_FRAME"));
          this.socket.destroy();
        }, SECURITY.frameDeadlineMs);
      if (!this.payload) {
        const count = Math.min(ROOM.frameHeaderBytes - this.headerUsed, chunk.length - offset); // Available prefix bytes.
        chunk.copy(this.header, this.headerUsed, offset, offset + count);
        this.headerUsed += count;
        offset += count;
        if (this.headerUsed < ROOM.frameHeaderBytes) return;
        const prefix = this.header.readUInt32BE(); // High bit is a binary discriminator, not part of the size.
        this.binary = prefix >= RESOURCE.binaryFlag;
        const length = this.binary ? prefix - RESOURCE.binaryFlag : prefix; // Untrusted size checked before allocation.
        requireCondition(!this.binary || this.binaryReceive, "FORBIDDEN");
        requireCondition(
          length > 0 &&
            length <=
              (this.binary
                ? LIMITS.resourceChunkBytes + RESOURCE.metadataBytes + RESOURCE.prefixBytes
                : this.maximum),
          "CAPACITY",
        );
        this.payload = Buffer.alloc(length);
        this.payloadUsed = 0;
      }
      const count = Math.min(this.payload.length - this.payloadUsed, chunk.length - offset); // Remaining payload span.
      chunk.copy(this.payload, this.payloadUsed, offset, offset + count);
      offset += count;
      this.payloadUsed += count;
      if (this.payloadUsed === this.payload.length) {
        if (Date.now() - this.windowStart >= ROOM.secondMs) {
          this.windowStart = Date.now();
          this.messages = 0;
          this.resourceMessages = 0;
        }
        clearTimeout(this.frameTimer);
        this.frameTimer = null;
        const frame = this.payload; // Handler must not retain plaintext buffers.
        this.payload = null;
        this.headerUsed = 0;
        try {
          const resource =
            this.binary ||
            /^(resource\.|music\.|card\.command\.(chunk|cancel)$)/.test(
              JSON.parse(frame.toString("utf8"))?.type,
            ); // Chunk stages have their own strict authorization/bounds; ordinary mutations keep the control rate.
          requireCondition(
            resource
              ? ++this.resourceMessages <= RESOURCE.framesPerSecond
              : ++this.messages <= this.rateMaximum,
            "SECURITY_RATE",
          );
          if (this.binary) {
            requireCondition(frame.length >= RESOURCE.prefixBytes, "INVALID");
            const metadataLength = frame.readUInt32BE(); // Length checked before parsing the small header.
            requireCondition(
              metadataLength > 0 &&
                metadataLength <= RESOURCE.metadataBytes &&
                RESOURCE.prefixBytes + metadataLength < frame.length,
              "CAPACITY",
            );
            this.binaryReceive(
              JSON.parse(
                frame
                  .subarray(RESOURCE.prefixBytes, RESOURCE.prefixBytes + metadataLength)
                  .toString("utf8"),
              ),
              frame.subarray(RESOURCE.prefixBytes + metadataLength),
            );
          } else this.receive(frame);
        } finally {
          frame.fill(0);
        }
      }
    }
  }
  /** One bounded fragment per lane. Music may interleave but never enters the image receiver/cache.
   * @param {object} metadata Strict transfer header. @param {Buffer} bytes Binary payload.
   * @param {'resource'|'music'} lane Scheduled lane; future music owner supplies its own validation. */
  sendBinary(metadata, bytes, lane = "resource") {
    requireCondition(!this.socket.destroyed, "DISCONNECTED");
    requireCondition(["resource", "music"].includes(lane) && !this.pendingBinary.has(lane), "BUSY");
    requireCondition(bytes.length > 0 && bytes.length <= LIMITS.resourceChunkBytes, "CAPACITY");
    const header = Buffer.from(JSON.stringify(metadata)); // Small bounded JSON metadata, never base64 body.
    requireCondition(header.length <= RESOURCE.metadataBytes, "CAPACITY");
    const frame = Buffer.alloc(
      ROOM.frameHeaderBytes + RESOURCE.prefixBytes + header.length + bytes.length,
    ); // Socket-owned copy is wiped on completion.
    frame.writeUInt32BE(RESOURCE.binaryFlag + frame.length - ROOM.frameHeaderBytes);
    frame.writeUInt32BE(header.length, ROOM.frameHeaderBytes);
    header.copy(frame, ROOM.frameHeaderBytes + RESOURCE.prefixBytes);
    bytes.copy(frame, ROOM.frameHeaderBytes + RESOURCE.prefixBytes + header.length);
    return new Promise((resolve, reject) => {
      // resolve/reject settle a single bounded write; no unbounded payload queue exists.
      this.pendingBinary.set(lane, { frame, resolve, reject });
      this.pumpBinary();
    });
  }
  pumpBinary() {
    if (this.binaryTask || !this.pendingBinary.size) return;
    this.binaryTask = setImmediate(() => {
      this.binaryTask = null;
      if (this.socket.destroyed) return;
      if (this.socket.writableLength) {
        return; // Every native write is owned here; its completion callback reschedules the pump without accumulating drain listeners.
      }
      const preferred = this.lastLane === "resource" ? "music" : "resource"; // Alternate only when both have pending work.
      const lane = this.pendingBinary.has(preferred)
        ? preferred
        : this.pendingBinary.keys().next().value;
      this.lastLane = lane;
      const pending = this.pendingBinary.get(lane); // Only one native write is allowed before yielding again.
      this.pendingBinary.delete(lane);
      this.binaryQueued = pending.frame.length;
      this.socket.write(pending.frame, (error) => {
        // error is a native write failure, sanitized before escaping.
        pending.frame.fill(0);
        this.binaryQueued = 0;
        if (error) pending.reject(new DomainError("NETWORK"));
        else pending.resolve();
        this.pumpBinary();
      });
    });
  }
  /** @param {object} value Strict protocol object, never raw errors/secrets in responses. */
  send(value) {
    const payload = Buffer.from(JSON.stringify(value)); // Temporary outgoing bytes; socket owns them until written.
    requireCondition(payload.length <= LIMITS.controlBytes, "CAPACITY");
    requireCondition(
      !this.socket.destroyed &&
        Math.max(this.controlQueued, this.socket.writableLength - this.binaryQueued) +
          payload.length <=
          ROOM.queuedBytes,
      "BUSY",
    );
    const frame = Buffer.alloc(ROOM.frameHeaderBytes + payload.length); // One bounded write avoids fragmented prefix ordering.
    frame.writeUInt32BE(payload.length);
    payload.copy(frame, ROOM.frameHeaderBytes);
    payload.fill(0);
    this.controlQueued += payload.length;
    this.socket.write(frame, () => {
      this.controlQueued -= frame.length - ROOM.frameHeaderBytes;
      frame.fill(0);
      this.pumpBinary();
    });
  }
  /** @param {string} code Allow-listed public failure; terminate after the bounded response write. */
  fail(code) {
    try {
      this.send({ type: "error", code });
      this.socket.end();
      this.socket.destroySoon();
    } catch {
      this.socket.destroy(new DomainError(code));
    }
  }
}
