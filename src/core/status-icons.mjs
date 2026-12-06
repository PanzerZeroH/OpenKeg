import { ENGINE } from "../shared/limits.mjs";
import { validateIconRequest } from "../shared/status-icons.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Frozen, hash-deduplicated game bytes for one accepted version of the room catalog. */
export class StatusIconLibrary {
  constructor() {
    this.entries = []; // Selected private original metadata for later save/backup references.
    this.bytes = new Map(); // One immutable compressed game PNG per hash.
    this.warnings = []; // Sanitized invalid-source/cache-cleanup diagnostics, GM only.
    this.revision = "1"; // Incremented only by a GM refresh in the same world.
  }
  /** Capture before opening the listener; cancellation never installs a partial catalog.
   * @param {object} assets Existing AssetService. @param {AbortSignal} signal Room creation lifetime. */
  async capture(assets, signal) {
    const scanned = await assets.scan("StatusIcons", { roomIcons: true, signal }); // Only first 64 usable sources are decoded.
    const buffers = new Map(); // Transfer ownership only after every selected read verifies.
    try {
      for (const record of scanned.assets) {
        signal?.throwIfAborted(); // record has passed shared format/size/alpha validation.
        if (!buffers.has(record.game.hash)) buffers.set(record.game.hash, assets.read(record));
      }
      this.clear();
      this.entries = scanned.assets;
      this.bytes = buffers;
      this.warnings = [...scanned.errors, ...scanned.cacheCleanup.errors];
    } catch (error) {
      for (const bytes of buffers.values()) bytes.fill(0); // bytes never escape failed capture.
      throw error;
    }
  }
  manifests() {
    return this.entries.map((record) => ({
      descriptor: {
        id: record.id,
        type: "icon",
        hash: record.game.hash,
        bytes: record.game.bytes,
        version: String(ENGINE.formatVersion),
      },
      name: record.name,
      width: record.game.width,
      height: record.game.height,
    })); // record exposes only explicitly public game metadata.
  }
  /** @param {string} id Stable original ID. */
  reference(id) {
    const record = this.entries.find((entry) => entry.id === id); // entry never resolves by filename or position.
    requireCondition(record, "STATUS_UNAVAILABLE");
    return {
      id,
      category: "StatusIcons",
      relativePath: record.relativePath,
      hash: record.original.hash,
      bytes: record.original.bytes,
    };
  }
  /** Load hook preserves unavailable IDs and ordering.
   * @param {object} state Validated whole world including hidden tokens. */
  missing(state) {
    const available = new Set(this.entries.map((entry) => entry.id)); // entry belongs to the currently selected catalog.
    return [
      ...new Set(
        state.scenes
          .flatMap((scene) => scene.tokens.flatMap((token) => token.statusIcons))
          .filter((id) => !available.has(id)),
      ),
    ]; // scene/token/id never mutate loaded markers.
  }
  /** Recheck authentication/world per fragment; ordinary scene changes do not revoke public icons.
   * @param {object} authority Sole world/session owner. @param {object} session Authenticated recipient. @param {object} input Exact ID request. */
  resource(authority, session, input) {
    validateIconRequest(input);
    const revalidate = () => {
      // Sender calls this on each ACK and at refresh commit, before using old descriptors or buffers.
      authority.authenticated(session);
      requireCondition(
        authority.worldId === input.worldId &&
          authority.generation === input.generation &&
          authority.statusIcons === this &&
          this.revision === input.statusLibraryRevision,
        "STALE",
      );
    };
    revalidate();
    const manifest = this.manifests().find((icon) => icon.descriptor.id === input.iconId); // icon is public only after authentication.
    requireCondition(manifest, "NOT_FOUND");
    return {
      descriptor: manifest.descriptor,
      name: manifest.name,
      revalidate,
      read: () => Buffer.from(this.bytes.get(manifest.descriptor.hash)),
    }; // Sender owns its zeroable copy.
  }
  clear() {
    for (const bytes of this.bytes.values()) bytes.fill(0); // bytes are excluded from world persistence.
    this.bytes.clear();
    this.entries = [];
    this.warnings = [];
  }
}
/** @param {object} client Current PL core. @param {object} input Exact room icon request. */
export function validatePlayerIcon(client, input) {
  validateIconRequest(input);
  const projection = client.snapshot?.projection; // Browser claims cannot authorize resources.
  requireCondition(
    client.joined &&
      client.replica.phase === "ready" &&
      projection?.worldId === input.worldId &&
      projection.generation === input.generation &&
      projection.statusLibraryRevision === input.statusLibraryRevision,
    "STALE",
  );
  const icon = projection.statusLibrary.find((entry) => entry.descriptor.id === input.iconId); // entry has no token locations.
  requireCondition(icon, "FORBIDDEN");
  return { id: icon.descriptor.id, type: "icon", version: icon.descriptor.version };
}
