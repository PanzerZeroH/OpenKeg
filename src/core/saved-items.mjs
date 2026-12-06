import { sandboxImage } from "./image-sandbox.mjs";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { exportEntries, validatePlayerExport } from "../shared/exports.mjs";
import { exactObject, canonicalJson, parseJson, serializedBytes } from "../shared/validation.mjs";
import { requireCondition, publicError, DomainError } from "../shared/errors.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { decodeImage, imageHash } from "./assets.mjs";
import { decodeCardFile, encodeCardFile } from "./card-file.mjs";
import { loadTemplate } from "./templates.mjs";
import { saveGmCard } from "./gm-card-save.mjs";

/** Content-addressed portable files register their stable content ID, managed relative path and SHA256.
 * Image originals instead use the existing image registry, with its UUID paths and content deduplication. */
const REGISTRY = "Settings/saved-items.json";

/** Local metadata remains untrusted on restart; constrain every identity/path even though entries never authorize room access.
 * @param {object} registry Parsed managed registry. */
function validateRegistry(registry) {
  exactObject(registry, ["formatVersion", "items"]);
  requireCondition(registry.formatVersion === 1 && Array.isArray(registry.items), "VERSION");
  serializedBytes(registry, LIMITS.templateBytes);
  const identities = new Set(); // Duplicate content IDs must not silently select another entry.
  for (const item of registry.items) {
    // item is metadata from disk, not a capability supplied by the GM.
    exactObject(item, ["id", "kind", "hash", "relativePath", "name"]);
    requireCondition(
      typeof item.id === "string" && /^[a-f0-9]{64}$/.test(item.id) && !identities.has(item.id),
      "INTEGRITY",
    );
    requireCondition(
      ["card", "template"].includes(item.kind) && item.hash === `sha256:${item.id}`,
      "INTEGRITY",
    );
    requireCondition(
      item.name === `saved-${item.id}.${item.kind === "card" ? "trpgcard" : "json"}` &&
        item.relativePath === `${item.kind === "card" ? "Cards" : "CardTemplates"}/${item.name}`,
      "PATH",
    );
    identities.add(item.id);
  }
}

/** PL explicit file owner and GM saved-card creation adapter; no normal resource request calls this service. */
export class SavedItems {
  /** @param {object} rooms Current local room manager. @param {object} files Local managed disk.
   * @param {Function} assets Current shared AssetService getter. @param {object} content Existing local card selector. */
  constructor(rooms, files, assets, content) {
    this.rooms = rooms; // Current core-owned room manager; captures are rechecked before publication.
    this.files = files; // Local portable UserData capability, never supplied by the browser.
    this.assets = assets; // Getter for the shared mutable image service, avoiding a stale registry.
    this.content = content; // Existing safe local Cards enumeration and read capability.
    this.active = null; // One explicitly requested save, including disk validation, per local core.
    this.importing = false; // At most one GM saved-card native validation/import; reset cancellation retains this slot until its worker settles.
    this.last = null; // Last completed local artifact receipt only; never private content.
    this.error = null; // Last sanitized failure; page status is never persisted to disk.
  }
  list() {
    if (this.rooms.phase === "hosting")
      return exportEntries(this.rooms.host.authority.metadata(this.rooms.host.gm), "gm"); // GM local list includes private cards, never PL-hidden data on the network.
    requireCondition(this.rooms.phase === "joined", "FORBIDDEN");
    const client = this.rooms.client; // Owner must still be completely joined.
    requireCondition(client.replica.phase === "ready", "STALE");
    return exportEntries(client.snapshot.projection);
  }
  state() {
    return {
      busy: Boolean(this.active),
      completed: this.active?.completed ?? 0,
      total: this.active?.total ?? 0,
      last: this.last,
      error: this.error,
    };
  }
  cancel() {
    this.active?.controller.abort(new DomainError("CANCELLED"));
    return { cancelled: true };
  }
  /** @param {object} input Current ID-only save choice. @param {AbortSignal} signal HTTP/page lifetime. */
  async save(input, signal) {
    if (this.rooms.phase === "hosting") return saveGmCard(this, input, signal); // Distinct authenticated local path; PL guards remain unchanged below.
    requireCondition(this.rooms.phase === "joined", "FORBIDDEN");
    requireCondition(!this.active, "BUSY");
    const client = this.rooms.client; // Old callbacks cannot save into another joined room.
    const controller = new AbortController(); // Explicit cancellation plus replica reset/disconnect.
    const combined = AbortSignal.any([signal, controller.signal]); // Bounded native work shares this lifetime.
    const job = { client, controller, completed: 0, total: 0 }; // Only received byte counts, never private content in status.
    const guard = () => {
      requireCondition(
        !combined.aborted && this.rooms.client === client && this.rooms.phase === "joined",
        "CANCELLED",
      );
      return validatePlayerExport(client, input);
    }; // Rechecked after every await and again inside the atomic rename guard.
    guard();
    this.active = job;
    this.last = null;
    this.error = null;
    const observe = () => {
      try {
        guard();
      } catch {
        controller.abort(new DomainError("CANCELLED"));
      }
    }; // Permission/fog changes also cancel work after transport while native decoding is in flight.
    client.observeSave = observe;
    const unregister = client.replica.lifecycle.register(() =>
      controller.abort(new DomainError("CANCELLED")),
    ); // Reset/leave cancels decoder and staging immediately.
    let lease = null; // Explicit originals never enter ResourceMemory or browser blobs/storage.
    try {
      lease = await client.resources.request(input, combined, (completed, total) => {
        job.completed = completed;
        job.total = total;
      }); // completed/total are validated receiver counts.
      guard();
      let documentBytes = lease.bytes; // Rebuilt portable container changes only its embedded remote image and hashes.
      if (["card", "template"].includes(input.kind)) {
        if (input.kind === "card") {
          const decoded = decodeCardFile(lease.bytes); // All dependencies must validate; the PL edit-only partial-image exception does not apply to saving.
          requireCondition(!decoded.imageError, "INTEGRITY");
          if (decoded.header.image) {
            const metadata = await sandboxImage("CharacterImages", decoded.image, combined, {
              sanitize: true,
            }); // Validate actual format, pixel limits and decode, not merely image SHA.
            requireCondition(
              metadata.original.format === decoded.header.image.format,
              "IMAGE_FORMAT",
            );
            documentBytes = encodeCardFile(
              decoded.header.template,
              {
                base: { ...decoded.header.base, tokenImage: "rebuilt" },
                values: decoded.header.values,
              },
              { bytes: metadata.sanitized, format: metadata.original.format },
            );
          }
        } else loadTemplate(lease.bytes, combined);
        guard();
        this.last = this.writeDocument(input.kind, documentBytes, combined, guard);
      } else {
        const category = { map: "Maps", character: "CharacterImages", object: "ObjectImages" }[
          input.kind
        ]; // Fixed category mapping; no remote path.
        const metadata = await sandboxImage(category, lease.bytes, combined, { sanitize: true }); // Native validation precedes any publication.
        guard();
        const record = await this.assets().importBytes(
          category,
          `saved-${imageHash(metadata.sanitized).slice("sha256:".length)}.${metadata.original.format}`,
          metadata.sanitized,
          {
            signal: combined,
            validate: () => {
              guard();
            }, // Check authority again at the image-index publication barrier.
          },
        ); // record is a verified original with content deduplication; no filename overwrite.
        guard();
        this.last = {
          id: record.id,
          hash: record.original.hash,
          relativePath: record.relativePath,
          name: record.name,
        };
      }
      this.last = { ...this.last, safetyProcessed: input.kind !== "template" }; // Local receipt labels remote image/container reconstruction; never a wire trust claim.
      return this.last;
    } catch (error) {
      const failure = combined.aborted ? new DomainError("CANCELLED") : error; // AbortSignal may carry a native AbortError; expose the stable cancellation code.
      if (!failure.remoteReported) this.rooms.security?.report(failure);
      this.error = publicError(failure);
      throw failure;
    } finally {
      // error never logs private content or host filesystem paths.
      lease?.release();
      unregister();
      if (client.observeSave === observe) client.observeSave = null;
      if (this.active === job) this.active = null;
    }
  }
  /** @param {string} kind card/template. @param {Buffer} bytes Fully validated container/JSON.
   * @param {AbortSignal} signal Explicit save lifetime. @param {Function} guard Current authority barrier. */
  writeDocument(kind, bytes, signal, guard) {
    const hash = imageHash(bytes); // Stable content identity independent of room/card/source filename.
    const id = hash.slice("sha256:".length); // Content ID is never used as a room cardId.
    const name = `saved-${id}.${kind === "card" ? "trpgcard" : "json"}`; // Same-name different content is impossible for generated names; malicious pre-existing mismatches fail.
    const relativePath = `${kind === "card" ? "Cards" : "CardTemplates"}/${name}`; // Managed two-component path.
    const target = this.files.resolve(relativePath); // Recheck junction/link/hardlink protections.
    const registry = this.files.readJson(
      REGISTRY,
      { formatVersion: 1, items: [] },
      LIMITS.templateBytes,
    ); // Local registration metadata only.
    validateRegistry(registry);
    const existed = fs.existsSync(target); // Rollback only the new file owned by this operation.
    const verify = (content) => requireCondition(imageHash(content) === hash, "INTEGRITY"); // content is the atomic writer's staged full file.
    if (existed) verify(fs.readFileSync(target));
    const receipt = { id, kind, hash, relativePath, name }; // Explicit persisted metadata excludes original authority and permissions.
    const candidate = {
      formatVersion: 1,
      items: [...registry.items.filter((item) => item.id !== id), receipt],
    }; // item is prior registration, never a path to write.
    serializedBytes(candidate, LIMITS.templateBytes);
    try {
      guard();
      if (!existed)
        this.files.writeAtomic(relativePath, bytes, verify, signal, () => {
          guard();
          requireCondition(!fs.existsSync(this.files.resolve(relativePath)), "CONFLICT");
        });
      this.files.writeAtomic(
        REGISTRY,
        Buffer.from(canonicalJson(candidate)),
        (content) => validateRegistry(parseJson(content, LIMITS.templateBytes)), // content is the complete staged metadata, checked before rename.
        signal,
        guard,
      );
      return receipt;
    } catch (error) {
      if (!existed && fs.existsSync(target)) fs.unlinkSync(this.files.resolve(relativePath));
      throw error;
    } // Never remove a previously saved artifact.
  }
  /** GM list operation creates a new private card atomically, separately from importing values into an existing card.
   * @param {object} input {id,envelope} local file handle plus ledger command. @param {AbortSignal} signal HTTP lifetime. */
  async importCard(input, signal) {
    exactObject(input, ["id", "envelope"]);
    requireCondition(this.rooms.phase === "hosting", "FORBIDDEN");
    const host = this.rooms.host; // Captured world owner; reset/close cannot commit late.
    const envelope = input.envelope; // Standard immutable command identity enables safe uncertain-outcome retries.
    exactObject(envelope, ["windowId", "command"]);
    exactObject(envelope.command, [
      "protocolVersion",
      "commandId",
      "worldId",
      "generation",
      "entityId",
      "revision",
      "kind",
      "payload",
    ]);
    exactObject(envelope.command.payload, ["hash"]);
    requireCondition(envelope.command.protocolVersion === 1, "VERSION");
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(envelope.command.payload.hash), "INTEGRITY");
    const guard = () => {
      requireCondition(!signal.aborted && this.rooms.host === host && !host.closed, "CANCELLED");
      requireCondition(
        envelope.windowId === host.sync.window(host.gm) &&
          envelope.command.kind === "card.restore" &&
          envelope.command.worldId === host.authority.worldId &&
          envelope.command.entityId === host.authority.worldId &&
          envelope.command.revision === "1" &&
          envelope.command.generation === host.authority.generation,
        "STALE",
      );
    };
    guard();
    if (host.authority.authenticated(host.gm).commands.has(envelope.command.commandId))
      return host.sync.command(host.gm, envelope);
    requireCondition(!this.importing && !this.active, "BUSY"); // Save/import share one bounded local native operation slot.
    const bytes = this.content.read(input.id, signal); // Enumerated local Cards only; no browser/remote path.
    const work = host.authority.beginWork(host.gm); // Reset/close cancels native dependency validation.
    const combined = AbortSignal.any([signal, work.signal]); // Same operation ownership as online card/image import.
    this.importing = true;
    try {
      requireCondition(imageHash(bytes) === envelope.command.payload.hash, "INTEGRITY");
      const decoded = decodeCardFile(bytes); // Header/template/values and image dependency hashes first.
      requireCondition(!decoded.imageError, "INTEGRITY");
      const capability = {
        contentHash: imageHash(bytes),
        template: decoded.header.template,
        base: decoded.header.base,
        values: decoded.header.values,
        imageId: null,
        reference: null,
      }; // Core-only validated capability; never accepted from wire.
      host.authority.measure(
        host.authority.cards.prepare(host.gm, envelope.command, capability).state,
      ); // Card count/value/room capacity checks before writing an image.
      if (decoded.header.image) {
        const metadata = await decodeImage("CharacterImages", decoded.image, combined); // Actual original format/size/decode validation is mandatory.
        guard();
        requireCondition(metadata.original.format === decoded.header.image.format, "IMAGE_FORMAT");
        const record = await this.assets().importBytes(
          "CharacterImages",
          `${randomUUID()}.${metadata.original.format}`,
          decoded.image,
          {
            signal: combined,
            validate: (records) => {
              guard();
              const candidate = records.find(
                (entry) =>
                  entry.category === "CharacterImages" &&
                  entry.original.hash === decoded.header.image.hash,
              ); // entry is proposed validated dependency.
              capability.imageId = candidate.id;
              capability.reference = {
                id: candidate.id,
                category: candidate.category,
                relativePath: candidate.relativePath,
                hash: candidate.original.hash,
                bytes: candidate.original.bytes,
              };
              host.authority.measure(
                host.authority.cards.prepare(host.gm, envelope.command, capability).state,
              ); // No partial card if dependency or latest capacity fails.
            },
          },
        ); // Only successful verified dependency storage can reach card creation.
        capability.imageId = record.id;
        capability.reference = this.assets().reference(record.id);
      }
      guard();
      requireCondition(!combined.aborted, "CANCELLED");
      return host.sync.command(host.gm, envelope, capability);
    } finally {
      bytes.fill(0);
      work.dispose();
      this.importing = false; // The slot belongs to this sole operation, including cancellation/failure.
    }
  }
}
