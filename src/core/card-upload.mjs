import { WorkBudget } from "./receiver-security.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { randomUUID } from "node:crypto";
import { exactObject, entityId, integer } from "../shared/validation.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { RESOURCE } from "../shared/resource-policy.mjs";
import { requireCondition, publicError } from "../shared/errors.mjs";
import { CARD_FILE } from "./card-file.mjs";
import { imageHash } from "./assets.mjs";

/** One bounded reverse binary upload per authenticated PL, sharing the existing TLS scheduler and control priority. */
export class CardUpload {
  /** @param {object} host Sole room authority. */
  constructor(host) {
    this.budget = new WorkBudget(
      SECURITY.uploadStarts * LIMITS.players,
      SECURITY.uploadRefillPerSecond * LIMITS.players,
    ); // Aggregate upload starts survives reconnects.
    this.peerBudgets = new WeakMap(); // Session capabilities avoid retaining departed identities.
    this.host = host;
    this.stages = new Map();
  } // Map entries own buffer, timer and native-work AbortController.
  /** @param {object} session Transport capability. @param {object} envelope Original compact command. */
  guard(session, envelope) {
    requireCondition(this.host.options.cardContent, "NOT_FOUND");
    return this.host.options.cardContent.guard(this.host, session, envelope);
  }
  get bytes() {
    return [...this.stages.values()].reduce((sum, stage) => sum + stage.bytes.length, 0);
  } // sum/stage include finishing buffers until native cancellation settles.
  /** @param {object} record Authenticated channel owner. @param {object} message Exact control/binary metadata. @param {Buffer|null} bytes Optional current binary fragment. */
  async receive(record, message, bytes = null) {
    try {
      exactObject(message, ["type", "requestId", "input"]);
      entityId(message.requestId);
      requireCondition(record.ready && record.member && !this.host.closed, "STALE");
      const result = await this.operation(record.session, message.type, message.input, bytes); // Each fragment is acknowledged before another is sent.
      record.channel.send({ type: "result", requestId: message.requestId, result });
    } catch (error) {
      this.host.options.security?.report(error);
      if (!record.channel.socket.destroyed) {
        const failure =
          error.code === "TOKEN_CARD_FIT"
            ? { code: "TOKEN_CARD_FIT", textId: "error.TOKEN_CARD_FIT", params: { scenes: "" } }
            : error.code === "CARD_SCENE_BUDGET"
              ? { code: "CARD_IMAGE_BUDGET", textId: "error.CARD_IMAGE_BUDGET", params: {} }
              : publicError(error); // Never expose hidden scene identities in remote image-budget diagnostics.
        try {
          record.channel.send({ type: "result", requestId: message.requestId, error: failure });
        } catch {
          record.channel.fail("BUSY");
        } // Transport backpressure is terminal; never leave a rejected async dispatch unobserved.
      }
    }
  }
  /** @param {object} session Authenticated owner. @param {string} type Fixed operation. @param {object} input Bounded control. @param {Buffer|null} bytes Current binary fragment. */
  async operation(session, type, input, bytes = null) {
    if (type === "card.upload.clear") {
      exactObject(input, ["envelope"]);
      return this.host.options.cardContent.clearImage(this.host, session, input.envelope);
    }
    if (type === "card.upload.begin") {
      exactObject(input, ["envelope", "bytes"]);
      this.guard(session, input.envelope);
      integer(
        input.bytes,
        1,
        input.envelope.command.kind === "card.image" ? LIMITS.tokenOriginalBytes : CARD_FILE.bytes,
      );
      requireCondition(!this.stages.has(session.connectionId), "BUSY");
      if (!this.peerBudgets.has(session))
        this.peerBudgets.set(
          session,
          new WorkBudget(SECURITY.uploadStarts, SECURITY.uploadRefillPerSecond),
        );
      this.peerBudgets.get(session).take();
      this.budget.take();
      requireCondition(
        this.bytes + (this.host.resources?.bytes ?? 0) + input.bytes <= RESOURCE.uploadBytes,
        "BUSY",
      ); // Reverse uploads share the existing GM compressed-transfer budget with outgoing resources.
      const stage = {
        id: randomUUID(),
        envelope: structuredClone(input.envelope),
        bytes: Buffer.alloc(input.bytes),
        offset: 0,
        timer: null,
        controller: new AbortController(),
        finishing: false,
      }; // Exact allocation after world/permission/size admission.
      this.stages.set(session.connectionId, stage);
      this.arm(session.connectionId, stage);
      return { uploadId: stage.id };
    }
    const stage = this.stages.get(session.connectionId); // uploadId is scoped to the TLS identity, never a bearer write capability.
    if (type === "card.upload.cancel") {
      exactObject(input, ["uploadId"]);
      if (stage?.id === input.uploadId) this.release(session.connectionId);
      return { cancelled: true };
    }
    requireCondition(stage && stage.id === input.uploadId, "STALE");
    let accepted = false; // Only a successfully copied fragment may retain the stage after this operation.
    try {
      this.guard(session, stage.envelope);
      requireCondition(!stage.finishing, "BUSY");
      if (type === "card.upload.chunk") {
        exactObject(input, ["uploadId", "offset"]);
        requireCondition(
          Buffer.isBuffer(bytes) &&
            input.offset === stage.offset &&
            bytes.length > 0 &&
            bytes.length === Math.min(LIMITS.resourceChunkBytes, stage.bytes.length - stage.offset),
          "INTEGRITY",
        );
        bytes.copy(stage.bytes, stage.offset);
        stage.offset += bytes.length;
        this.arm(session.connectionId, stage);
        accepted = true;
        return { offset: stage.offset };
      }
      exactObject(input, ["uploadId"]);
      requireCondition(
        type === "card.upload.finish" &&
          stage.offset === stage.bytes.length &&
          imageHash(stage.bytes) === stage.envelope.command.payload.hash,
        "INTEGRITY",
      );
      stage.finishing = true;
      this.arm(session.connectionId, stage);
      return await this.host.options.cardContent.apply(
        this.host,
        session,
        stage.envelope,
        stage.bytes,
        stage.controller.signal,
      );
    } finally {
      if (!accepted) this.release(session.connectionId, stage);
    }
  }
  /** @param {string} id Connection owner. @param {object} stage Active allocation. */
  arm(id, stage) {
    clearTimeout(stage.timer);
    stage.timer = setTimeout(() => this.release(id, stage), LIMITS.joinTimeoutMs);
  }
  /** @param {string} id Revoked connection. @param {object} expected Optional race guard. */
  release(id, expected) {
    const stage = this.stages.get(id); // Old async completion cannot delete a newly started upload.
    if (!stage || (expected && stage !== expected)) return;
    clearTimeout(stage.timer);
    stage.controller.abort();
    stage.bytes.fill(0);
    this.stages.delete(id);
  }
  clear() {
    for (const id of this.stages.keys()) this.release(id);
  } // id owns only this room's memory.
  observe() {
    for (const [id, stage] of this.stages) {
      // id/stage are immediately revoked on permission commits, without waiting for another fragment.
      try {
        const session = this.host.authority.sessions.get(id)?.capability;
        this.guard(session, stage.envelope);
      } catch {
        // session is the unforgeable transport capability.
        this.release(id, stage);
      }
    }
  }
}

/** @param {object} client Joined PL owner. @param {object} envelope Immutable compact command. @param {Buffer} bytes Original/container. @param {AbortSignal} signal Local request lifetime. */
export async function sendCardUpload(client, envelope, bytes, signal) {
  const started = await client.replica.request(
    "card.upload.begin",
    { envelope, bytes: bytes.length },
    signal,
  ); // Guard before GM allocates.
  try {
    for (let offset = 0; offset < bytes.length; offset += LIMITS.resourceChunkBytes) {
      await client.replica.request(
        "card.upload.chunk",
        { uploadId: started.uploadId, offset },
        signal,
        bytes.subarray(offset, offset + LIMITS.resourceChunkBytes),
      ); // offset is contiguous acknowledged raw bytes.
    }
    return await client.replica.request(
      "card.upload.finish",
      { uploadId: started.uploadId },
      signal,
    );
  } finally {
    if (client.replica.phase === "ready") {
      try {
        await client.replica.request("card.upload.cancel", { uploadId: started.uploadId });
      } catch {
        /* Remote timeout/disconnect also owns final zeroing. */
      }
    }
  }
}
