import { sandboxImage } from "./image-sandbox.mjs";
import { RemoteStorage } from "./remote-storage.mjs";
import { validateTokenCard } from "../shared/tokens.mjs";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { decodeImage, imageHash } from "./assets.mjs";
import { decodeCardFile, readCardFile } from "./card-file.mjs";
import { exactObject, entityId } from "../shared/validation.mjs";
import { requireCondition, publicError, DomainError } from "../shared/errors.mjs";
import { validateCardRequest } from "../shared/cards.mjs";

/** Shared precommit pixel guard, including hidden scenes; chapter21 attaches geometry to the same callback.
 * @param {object} assets GM registry. @param {object} next Candidate card. @param {object} state Current world. @param {object[]} records Optional proposed image registry. */
export function validateCardScenes(assets, next, state, records) {
  validateTokenCard(state, next); // Geometry must pass even for the PL image-failure import exception.
  const conflicts = []; // Safe scene display names; no card values, paths or private data sent to unauthorized peers.
  for (const scene of state.scenes) {
    // scene is any affected scene, regardless of visibility.
    if (!scene.tokens.some((token) => token.cardId === next.cardId)) continue; // token shares this card's image/size.
    try {
      assets.validateWorldBudgets(
        {
          ...state,
          scenes: [scene],
          cards: state.cards.map((card) => (card.cardId === next.cardId ? next : card)),
        },
        records,
      );
    } catch (error) {
      // card is replaced only in the validation candidate.
      if (error.code !== "IMAGE_BUDGET") throw error;
      conflicts.push(scene.name);
    } // Only the GM local error may include these names; remote failures are sanitized at the transport boundary.
  }
  if (conflicts.length)
    throw new DomainError("CARD_SCENE_BUDGET", { scenes: conflicts.join(", ") });
}

/** Explicit local-file selection and GM-only native decoder/storage capability. No PL-received room resource is persisted locally. */
export class CardContent {
  /** @param {object} files Local managed filesystem, used for own Cards/CharacterImages selections. @param {Function} assets Current shared GM image service getter. */
  constructor(files, assets) {
    this.files = files;
    this.assets = assets; // Getter avoids a stale registry after map-editor rescans.
    this.handles = new Map(); // Opaque handles expose only enumerated local Cards files, never arbitrary browser paths.
    this.operations = new Map(); // At most one native content operation/controller per authenticated connection.
  }
  list() {
    this.handles.clear();
    const entries = []; // Current regular files only; final read rechecks links/size/hash.
    for (const name of fs.readdirSync(path.dirname(this.files.resolve("Cards/.enumeration")))) {
      if (!name.endsWith(".trpgcard")) continue; // name is one local component; ManagedFiles validates it before use.
      const filename = this.files.resolve(`Cards/${name}`); // No path from the remote room is ever accepted.
      if (!fs.lstatSync(filename).isFile()) continue;
      const id = randomUUID(); // Disposable selection capability, not a persistent entity ID.
      this.handles.set(id, filename);
      entries.push({ id, name });
    }
    return entries;
  }
  /** @param {string} id Opaque local selector. @param {AbortSignal} signal Local request lifetime. */
  read(id, signal) {
    requireCondition(this.handles.has(id), "NOT_FOUND");
    return readCardFile(this.handles.get(id), signal);
  }
  /** Recheck world/window/permission at allocation, every fragment, after every await and immediately before commit.
   * @param {object} host Current owning host. @param {object} session Authenticated capability. @param {object} envelope Compact immutable operation identity. */
  guard(host, session, envelope) {
    exactObject(envelope, ["windowId", "command"]);
    const command = envelope.command; // No browser role, path, calculated values or asset ID grants permission.
    exactObject(command, [
      "protocolVersion",
      "commandId",
      "worldId",
      "generation",
      "entityId",
      "revision",
      "kind",
      "payload",
    ]);
    entityId(command.commandId);
    requireCondition(["card.image", "card.import"].includes(command.kind));
    exactObject(command.payload, ["hash"]);
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(command.payload.hash), "INTEGRITY");
    const authority = host.authority; // Single authority; closed/reset host cannot accept late worker completion.
    requireCondition(
      !host.closed &&
        command.protocolVersion === 1 &&
        command.worldId === authority.worldId &&
        command.generation === authority.generation &&
        command.revision === authority.cards.permissionRevision &&
        envelope.windowId === host.sync.window(session),
      "STALE",
    );
    const card = authority.cards.get(command.entityId, session); // Current card, never a captured stale copy.
    requireCondition(authority.allows(session, "card.edit", card), "FORBIDDEN");
    return card;
  }
  /** @param {object} host Authority owner. @param {object} session Capability. @param {object} envelope Compact command.
   * @param {Buffer} bytes Uploaded original/container. @param {AbortSignal} signal Upload lifetime. */
  async apply(host, session, envelope, bytes, signal) {
    const key = `${host.roomId}/${session.connectionId}`; // Prevent overlapping native decoder allocations by the same sender.
    requireCondition(!this.operations.has(key), "BUSY");
    const work = host.authority.beginWork(session); // Reset/close/disconnect cancels native work, including local GM uploads.
    const controller = new AbortController(); // Permission/card deletion cancellation independent of browser polling.
    this.operations.set(key, { host, session, envelope, controller });
    try {
      return await this.applyPrepared(
        host,
        session,
        envelope,
        bytes,
        AbortSignal.any([signal, work.signal, controller.signal]),
      );
    } finally {
      work.dispose();
      this.operations.delete(key);
    }
  }
  /** @param {object} host Authority that just committed a change. */
  observe(host) {
    for (const operation of this.operations.values()) {
      // operation remains owned until its native worker settles and is disposed.
      if (operation.host !== host) continue;
      try {
        this.guard(host, operation.session, operation.envelope);
      } catch {
        operation.controller.abort();
      }
    }
  }
  /** @param {object} host Owner. @param {object} session Capability. @param {object} envelope Compact command. @param {Buffer} bytes Bounded content. @param {AbortSignal} signal Combined world/HTTP lifetime. */
  async applyPrepared(host, session, envelope, bytes, signal) {
    let card = this.guard(host, session, envelope); // Mutable binding is refreshed after native decoding.
    requireCondition(!signal.aborted, "CANCELLED");
    requireCondition(imageHash(bytes) === envelope.command.payload.hash, "INTEGRITY");
    if (host.authority.authenticated(session).commands.has(envelope.command.commandId))
      return host.sync.command(session, envelope); // Exact ledger fingerprint validates retries; no duplicate import/storage work.
    const importing = envelope.command.kind === "card.import"; // Explicit whole-content replacement, not card creation.
    const decoded = importing ? decodeCardFile(bytes) : null; // All non-image data must validate before any write or partial exception.
    if (decoded)
      requireCondition(
        decoded.header.templateSnapshotHash === card.templateSnapshotHash,
        "CARD_TEMPLATE",
      );
    const capability = {
      contentHash: envelope.command.payload.hash,
      imageId: card.base.tokenImage,
      ...(decoded
        ? {
            snapshotHash: decoded.header.templateSnapshotHash,
            base: decoded.header.base,
            values: decoded.header.values,
          }
        : {}),
    }; // Trusted core-only validated input, never passed over TLS.
    if (decoded) {
      host.authority.measure(
        host.authority.cards.prepare(session, envelope.command, capability).state,
      ); // Validate text/size/formulas/capacity before attempting dependency import.
    }
    let imageError = decoded?.imageError ?? null; // Only the optional image may fail while a PL import still commits legal text.
    const image = importing ? decoded.image : bytes; // Bounded raw image view, without another full copy.
    const needsImage = !importing || Boolean(decoded.header.image); // No image in saved card explicitly clears the current image.
    if (!needsImage) capability.imageId = null;
    else if (!imageError) {
      try {
        const metadata =
          session.role === "pl"
            ? await sandboxImage("CharacterImages", image, signal, { sanitize: true })
            : await decodeImage("CharacterImages", image, signal); // Actual static container, dimensions/area/bytes and complete decode.
        this.guard(host, session, envelope);
        requireCondition(!signal.aborted, "CANCELLED");
        if (decoded)
          requireCondition(
            metadata.original.format === decoded.header.image.format,
            "IMAGE_FORMAT",
          );
        const storedImage = session.role === "pl" ? metadata.sanitized : image; // Remote original is reconstructed; local originals remain unchanged.
        host.remoteStorage ??= new RemoteStorage(); // Room-wide quota survives peer reconnections.
        const assets = this.assets(); // Current core-owned registry, shared with map editing.
        const name = `${randomUUID()}.${metadata.original.format}`; // Neither malicious original filename nor source suffix controls disk path.
        const record = await assets.importBytes("CharacterImages", name, storedImage, {
          signal,
          remoteAdmission: session.role === "pl" ? host.remoteStorage.forPeer(session) : undefined,
          validate: (records) => {
            // records contain the proposed registered image; validate every affected scene before its index becomes visible.
            const candidateRecord = records.find(
              (entry) =>
                entry.original.hash === imageHash(storedImage) &&
                entry.category === "CharacterImages",
            ); // entry is trusted decoded metadata.
            const previous = this.guard(host, session, envelope); // Recheck after worker IO, never trust allocation-time permission.
            const next = {
              ...previous,
              base: { ...(decoded?.header.base ?? previous.base), tokenImage: candidateRecord.id },
            }; // Prospective shared card values.
            const state = {
              ...host.authority.state,
              cards: host.authority.state.cards.map((entry) =>
                entry.cardId === previous.cardId ? next : entry,
              ),
            }; // entry retains all unrelated cards.
            validateCardScenes(assets, next, state, records);
            host.authority.options.validateCardChange?.(previous, next, state, records);
          },
        });
        card = this.guard(host, session, envelope);
        requireCondition(!signal.aborted, "CANCELLED");
        capability.imageId = record.id;
        capability.reference = assets.reference(record.id);
        const candidate = host.authority.cards.prepare(session, envelope.command, capability); // Also covers same-content reuse paths that do not rewrite the registry.
        host.authority.measure(candidate.state);
      } catch (error) {
        card = this.guard(host, session, envelope);
        requireCondition(!signal.aborted, "CANCELLED"); // Revocation/reset/disconnect never become a partial success.
        if (!importing || session.role !== "pl") throw error;
        imageError = publicError(
          error.code === "CARD_SCENE_BUDGET" ? new DomainError("CARD_IMAGE_BUDGET") : error,
        );
        capability.imageId = card.base.tokenImage;
        delete capability.reference;
      }
    }
    if (imageError) {
      host.options.security?.report(imageError);
      requireCondition(importing && session.role === "pl", imageError.code);
      capability.imageError = imageError; // Stored with the deduplicated receipt so uncertain retries preserve the warning.
    }
    this.guard(host, session, envelope);
    requireCondition(!signal.aborted, "CANCELLED");
    return host.sync.command(session, envelope, capability);
  }
  /** @param {object} host Local host. @param {object} envelope GM selection command. @param {string|null} id Registered character image or explicit clear. */
  select(host, envelope, id) {
    this.guard(host, host.gm, envelope);
    const assets = this.assets(); // Shared local GM capability only.
    const record = id === null ? null : assets.record(id); // No remote path or PL asset ID selection allowed.
    requireCondition(!record || record.category === "CharacterImages", "FORBIDDEN");
    if (record) assets.read(record, "original");
    requireCondition(
      envelope.command.kind === "card.image" &&
        envelope.command.payload.hash === (record?.original.hash ?? imageHash(Buffer.alloc(0))),
      "INTEGRITY",
    );
    return host.sync.command(host.gm, envelope, {
      contentHash: envelope.command.payload.hash,
      imageId: id,
      reference: record ? assets.reference(id) : null,
    });
  }
  /** @param {object} host Current room. @param {object} session Current editor. @param {object} envelope Explicit null-image command. */
  clearImage(host, session, envelope) {
    this.guard(host, session, envelope);
    requireCondition(
      envelope.command.kind === "card.image" &&
        envelope.command.payload.hash === imageHash(Buffer.alloc(0)),
      "INTEGRITY",
    );
    return host.sync.command(session, envelope, {
      contentHash: envelope.command.payload.hash,
      imageId: null,
    });
  }
  /** @param {object} host Current GM owner. @param {object} session Reader. @param {object} input Card-bound game image request, rechecked by ResourceSender each fragment. */
  resource(host, session, input) {
    validateCardRequest(input);
    requireCondition(input.type === "token");
    const card = host.authority.cards.get(input.cardId, session); // Only authorized card content; future public private-card tokens use a separate scene adapter.
    requireCondition(
      input.worldId === host.authority.worldId &&
        input.generation === host.authority.generation &&
        input.permissionRevision === host.authority.cards.permissionRevision &&
        input.revision === host.authority.cards.revision(card.cardId),
      "STALE",
    ); // Same card epoch guard without allocating/serializing its full potentially 4MiB body on each image ACK.
    requireCondition(card.base.tokenImage !== null, "IMAGE_MISSING");
    const assets = this.assets(); // Originals remain GM-managed.
    const record = assets.record(card.base.tokenImage);
    const bytes = assets.read(record); // Missing original never masked by a PL cache hit.
    return {
      descriptor: {
        id: card.cardId,
        type: "token",
        hash: record.game.hash,
        bytes: bytes.length,
        version: input.revision,
      },
      name: "",
      read: () => Buffer.from(bytes),
    };
  }
}
