import { createHash, randomUUID } from "node:crypto";
import { exactObject, integer, parseJson } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { SYNC } from "../shared/sync-policy.mjs";

/** Large optional names still obey the original 4 MiB card limit, without enlarging control frames. */
export const CARD_COMMAND_BYTES = LIMITS.cardBytes + LIMITS.controlBytes;
/** @param {object} input Only base.name needs a bounded large-field transport; other commands stay ordinary controls. */
export function validateLargeCardCommand(input) {
  exactObject(input, ["windowId", "command"]);
  requireCondition(input.command.kind === "card.edit");
  exactObject(input.command.payload, ["section", "fieldId", "value"]);
  requireCondition(
    input.command.payload.section === "base" &&
      input.command.payload.fieldId === "name" &&
      typeof input.command.payload.value === "string",
  );
}

/** One bounded staging buffer per authenticated peer, no filesystem or persistent cache. */
export class CardCommandTransfer {
  /** @param {object} sync Sole commit/publication owner. */
  constructor(sync) {
    this.sync = sync;
    this.stages = new Map();
  } // Each stage has an explicit timer and cleanup owner.
  /** @param {object} session Authenticated PL. @param {string} type Stage operation. @param {object} input Bounded control. */
  receive(session, type, input) {
    const authority = this.sync.host.authority; // Live world, never payload role.
    if (type === "card.command.begin") {
      exactObject(input, ["bytes", "hash", "header"]);
      integer(input.bytes, 1, CARD_COMMAND_BYTES);
      requireCondition(typeof input.hash === "string" && /^[a-f0-9]{64}$/.test(input.hash));
      validateLargeCardCommand(input.header);
      requireCondition(input.header.command.payload.value === "");
      const card = authority.cards.get(input.header.command.entityId, session); // Reject unauthorized allocation before accepting any large data.
      requireCondition(authority.allows(session, "card.edit", card), "FORBIDDEN");
      requireCondition(
        input.header.command.worldId === authority.worldId &&
          input.header.command.generation === authority.generation &&
          input.header.command.revision === authority.cards.permissionRevision &&
          input.header.windowId === this.sync.window(session),
        "STALE",
      );
      requireCondition(!this.stages.has(session.connectionId), "BUSY");
      const stage = {
        id: randomUUID(),
        bytes: Buffer.alloc(input.bytes),
        offset: 0,
        hash: input.hash,
        header: input.header,
        timer: null,
      }; // Exact bounded allocation, owned by this connection only.
      this.stages.set(session.connectionId, stage);
      this.arm(session.connectionId, stage);
      return { uploadId: stage.id };
    }
    const stage = this.stages.get(session.connectionId); // An upload ID never grants access to another sender's buffer.
    if (type === "card.command.cancel") {
      exactObject(input, ["uploadId"]);
      if (stage?.id === input.uploadId) this.release(session.connectionId);
      return { cancelled: true };
    }
    requireCondition(stage && stage.id === input.uploadId, "STALE");
    try {
      const command = stage.header.command; // Original target/world/permission binds every chunk.
      const card = authority.cards.get(command.entityId, session);
      requireCondition(authority.allows(session, "card.edit", card), "FORBIDDEN");
      requireCondition(
        command.worldId === authority.worldId &&
          command.generation === authority.generation &&
          command.revision === authority.cards.permissionRevision,
        "STALE",
      );
      if (type === "card.command.chunk") {
        exactObject(input, ["uploadId", "offset", "data"]);
        requireCondition(typeof input.data === "string" && input.offset === stage.offset);
        const bytes = Buffer.from(input.data, "base64"); // One control-sized fragment, never the whole body as base64.
        requireCondition(
          bytes.toString("base64") === input.data &&
            bytes.length === Math.min(SYNC.chunkBytes, stage.bytes.length - stage.offset) &&
            bytes.length > 0,
          "INTEGRITY",
        );
        bytes.copy(stage.bytes, stage.offset);
        stage.offset += bytes.length;
        this.arm(session.connectionId, stage);
        return { offset: stage.offset };
      }
      exactObject(input, ["uploadId"]);
      requireCondition(
        type === "card.command.finish" &&
          stage.offset === stage.bytes.length &&
          createHash("sha256").update(stage.bytes).digest("hex") === stage.hash,
        "INTEGRITY",
      );
      const envelope = parseJson(stage.bytes, CARD_COMMAND_BYTES); // Complete parse only after exact length/hash.
      validateLargeCardCommand(envelope);
      const header = structuredClone(envelope);
      header.command.payload.value = ""; // Compare all fields except the staged name.
      requireCondition(JSON.stringify(header) === JSON.stringify(stage.header), "INTEGRITY");
      const result = this.sync.command(session, envelope, undefined, true); // Recheck ledger/permission/capacity at the actual commit point.
      this.release(session.connectionId);
      return result;
    } catch (error) {
      this.release(session.connectionId);
      throw error;
    }
  }
  /** @param {string} id Connection owner. @param {object} stage Current upload. */
  arm(id, stage) {
    clearTimeout(stage.timer);
    stage.timer = setTimeout(() => this.release(id), LIMITS.joinTimeoutMs);
  }
  /** @param {string} id Revoked connection. */
  release(id) {
    const stage = this.stages.get(id);
    if (!stage) return;
    clearTimeout(stage.timer);
    stage.bytes.fill(0);
    this.stages.delete(id);
  }
  clear() {
    for (const id of this.stages.keys()) this.release(id);
  } // id belongs to this world only.
  observe() {
    for (const [id, stage] of this.stages) {
      // id/stage are canceled immediately on permission epochs, not after an ACK.
      if (stage.header.command.revision !== this.sync.host.authority.cards.permissionRevision)
        this.release(id);
    }
  }
}

/** @param {object} client Joined local PL core. @param {object} input Full original envelope. @param {AbortSignal} signal HTTP lifetime. */
export async function sendCardCommand(client, input, signal) {
  validateLargeCardCommand(input);
  const bytes = Buffer.from(JSON.stringify(input)); // Local request already bounded; preserve exact command ID for uncertain retries.
  requireCondition(bytes.length <= CARD_COMMAND_BYTES, "CAPACITY");
  const header = structuredClone(input);
  header.command.payload.value = ""; // Permission checked before remote allocation.
  const started = await client.replica.request(
    "card.command.begin",
    { bytes: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"), header },
    signal,
  );
  try {
    for (let offset = 0; offset < bytes.length; offset += SYNC.chunkBytes) {
      // offset advances only after the previous fragment is acknowledged.
      await client.replica.request(
        "card.command.chunk",
        {
          uploadId: started.uploadId,
          offset,
          data: bytes.subarray(offset, offset + SYNC.chunkBytes).toString("base64"),
        },
        signal,
      );
    }
    return await client.replica.request(
      "card.command.finish",
      { uploadId: started.uploadId },
      signal,
    );
  } finally {
    bytes.fill(0);
    if (client.replica.phase === "ready") {
      try {
        await client.replica.request("card.command.cancel", { uploadId: started.uploadId });
      } catch {
        /* Teardown/timeout owner also wipes the bounded GM stage. */
      }
    }
  }
}
