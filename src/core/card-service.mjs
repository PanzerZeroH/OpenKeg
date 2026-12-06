import { exactObject, parseJson } from "../shared/validation.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { validatePlayerCard } from "../shared/cards.mjs";
import { sendCardCommand, validateLargeCardCommand } from "./card-command-transfer.mjs";
import { sendCardUpload } from "./card-upload.mjs";
import { imageHash } from "./assets.mjs";

/** HTTP adapter owns cancellable body delivery; domain commits remain synchronous. */
export class CardService {
  /** @param {object} rooms Local authenticated room manager. @param {object} templates Local original library. */
  constructor(rooms, templates, content) {
    this.rooms = rooms;
    this.templates = templates;
    this.content = content; // Local file enumeration and GM-only decoder/storage adapter.
  } // Both are core capabilities.
  /** @param {object} input Stable envelope. @param {AbortSignal} signal HTTP cancellation. */
  async command(input, signal) {
    requireCondition(!signal.aborted, "CANCELLED");
    if (Buffer.byteLength(JSON.stringify(input)) <= LIMITS.controlBytes)
      return this.rooms.command(input);
    validateLargeCardCommand(input);
    if (this.rooms.phase === "hosting")
      return this.rooms.host.sync.command(this.rooms.host.gm, input, undefined, true);
    requireCondition(this.rooms.phase === "joined", "DISCONNECTED");
    return sendCardCommand(this.rooms.client, input, signal);
  }
  /** @param {object} input Local source selection and compact mutation. @param {AbortSignal} signal HTTP lifetime. */
  async replace(input, signal) {
    requireCondition(["hosting", "joined"].includes(this.rooms.phase), "DISCONNECTED");
    exactObject(input, ["envelope", "source"]);
    const owner = this.rooms.phase === "hosting" ? this.rooms.host : this.rooms.client; // Captured room prevents late HTTP work reaching a new room.
    const envelope = input.envelope; // Content hash binds retries to exactly the selected bytes.
    if (this.rooms.phase === "hosting") this.content.guard(owner, owner.gm, envelope);
    else {
      const projection = owner.snapshot?.projection; // PL local check saves work; GM independently rechecks every fragment.
      requireCondition(
        projection?.cards.some(
          (card) => card.cardId === envelope.command.entityId && card.editable,
        ) && projection.cardPermissionRevision === envelope.command.revision,
        "FORBIDDEN",
      ); // card is a current public manifest.
    }
    let bytes; // Local original or own explicitly saved card; never a received room-resource cache.
    if (envelope.command.kind === "card.import") {
      exactObject(input.source, ["id"]);
      bytes = this.content.read(input.source.id, signal);
    } else {
      exactObject(input.source, ["base64"]);
      requireCondition(
        typeof input.source.base64 === "string" &&
          input.source.base64.length <= Math.ceil(LIMITS.tokenOriginalBytes / 3) * 4,
        "IMAGE_LIMIT",
      );
      bytes = Buffer.from(input.source.base64, "base64");
      requireCondition(
        bytes.toString("base64") === input.source.base64 &&
          bytes.length > 0 &&
          bytes.length <= LIMITS.tokenOriginalBytes,
        "IMAGE_LIMIT",
      );
    }
    try {
      requireCondition(imageHash(bytes) === envelope.command.payload.hash, "INTEGRITY");
      return this.rooms.phase === "hosting"
        ? await this.content.apply(owner, owner.gm, envelope, bytes, signal)
        : await sendCardUpload(owner, envelope, bytes, signal);
    } finally {
      bytes.fill(0);
    } // Discard private local file content after completion/cancel, including PL memory.
  }
  /** @param {object} input Current card request. @param {AbortSignal} signal HTTP owner. */
  async image(input, signal) {
    requireCondition(input.type === "token");
    if (this.rooms.phase === "hosting")
      return {
        bytes: this.content.resource(this.rooms.host, this.rooms.host.gm, input).read(),
        release: () => {},
      };
    requireCondition(this.rooms.phase === "joined", "DISCONNECTED");
    return this.rooms.client.resources.request(input, signal);
  }
  /** @param {object} input Full ledger envelope with an opaque library handle, never a filesystem path. */
  create(input) {
    requireCondition(this.rooms.phase === "hosting", "FORBIDDEN");
    exactObject(input, ["windowId", "command"]);
    requireCondition(input.command.kind === "card.create");
    exactObject(input.command.payload, ["templateId"]);
    if (
      this.rooms.host.authority
        .authenticated(this.rooms.host.gm)
        .commands.has(input.command.commandId)
    )
      return this.rooms.host.sync.command(this.rooms.host.gm, input); // A committed create receipt survives subsequent original-file deletion; sync still checks exact fingerprint/window/world.
    const template = this.templates.open(input.command.payload.templateId).template; // Synchronous read/validation fixes exactly this file version.
    return this.rooms.host.sync.command(this.rooms.host.gm, input, template);
  }
  /** @param {object} input Card resource context. @param {AbortSignal} signal HTTP lifetime. */
  async read(input, signal) {
    requireCondition(!signal.aborted, "CANCELLED");
    if (this.rooms.phase === "hosting") {
      const source = this.rooms.host.authority.cards.resource(this.rooms.host.gm, input); // Authoritative local read.
      return parseJson(
        source.read(),
        input.type === "template" ? LIMITS.templateBytes : LIMITS.cardBytes,
      );
    }
    requireCondition(this.rooms.phase === "joined", "DISCONNECTED");
    const client = this.rooms.client; // Captured owner prevents late work reaching a replacement room.
    const lease = await client.resources.request(input, signal); // Same TLS binary lane as images.
    try {
      validatePlayerCard(client, input);
      requireCondition(this.rooms.client === client && !signal.aborted, "CANCELLED");
      return parseJson(
        lease.bytes,
        input.type === "template" ? LIMITS.templateBytes : LIMITS.cardBytes,
      );
    } catch (error) {
      if (!error.remoteReported) this.rooms.security?.report(error);
      throw error;
    } finally {
      lease.release();
    }
  }
  /** @param {object} input Target ID only. GM-only deletion preview and current editor roster. */
  details(input) {
    exactObject(input, ["cardId"]);
    requireCondition(this.rooms.phase === "hosting", "FORBIDDEN");
    const authority = this.rooms.host.authority; // Sole grants owner.
    authority.cards.get(input.cardId, this.rooms.host.gm);
    return {
      ...authority.cards.impacts(input.cardId),
      editors: [...authority.sessions]
        .filter(([, entry]) => entry.editCards.has(input.cardId))
        .map(([id]) => id),
    }; // entry/id are current authenticated capabilities.
  }
}
