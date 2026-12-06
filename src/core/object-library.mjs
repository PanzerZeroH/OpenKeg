import { AssetService } from "./assets.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId } from "../shared/validation.mjs";
import { requireCondition, DomainError } from "../shared/errors.mjs";

/** Local GM library. Shared AssetService serializes imports with map/card native decoding. */
export class ObjectLibrary {
  /** @param {object} rooms Current core room manager. @param {object} maps Existing shared asset/world transaction owner. */
  constructor(rooms, maps) {
    this.rooms = rooms; // No remote inventory capability.
    this.maps = maps; // One registry and synchronous asset precommit guard.
  }
  /** @param {string} action Closed local action. @param {object} input Exact JSON. @param {AbortSignal} signal HTTP lifetime. */
  async request(action, input, signal) {
    requireCondition(this.rooms.phase === "hosting", "FORBIDDEN");
    const host = this.maps.context(); // Captures world before asynchronous decoding.
    if (action === "preview") {
      exactObject(input, ["assetId"]);
      entityId(input.assetId);
      const record = this.maps.assets.record(input.assetId); // Safe registered ID only.
      requireCondition(record.category === "ObjectImages", "FORBIDDEN");
      return this.maps.assets.resolve(record.id, {});
    }
    requireCondition(["library", "import"].includes(action));
    exactObject(input, action === "import" ? ["name", "base64"] : []);
    requireCondition(!this.maps.assets.busy, "BUSY");
    this.maps.assets = new AssetService(this.maps.files); // Refresh other trusted offline changes before any write.
    const work = host.authority.beginWork(host.gm); // Reset/close aborts workers even if HTTP remains open.
    const combined = AbortSignal.any([work.signal, signal]); // Native job and HTTP cancellation have one cleanup path.
    let result; // Full scan diagnostics or imported record, never a false success.
    try {
      const options = {
        signal: combined,
        validate: (records) => this.maps.prepareAssetCommit(records),
      }; // records validate current world at commit, including concurrent objects.
      if (action === "import") {
        requireCondition(
          typeof input.base64 === "string" &&
            input.base64.length <= Math.ceil(LIMITS.objectOriginalBytes / 3) * 4 &&
            /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64),
          "IMAGE_LIMIT",
        );
        const bytes = Buffer.from(input.base64, "base64"); // Temporary original copy; managed import validates actual container and dimensions.
        try {
          result = await this.maps.assets.importBytes("ObjectImages", input.name, bytes, options);
        } finally {
          bytes.fill(0);
        }
      } else result = await this.maps.assets.scan("ObjectImages", options);
      combined.throwIfAborted();
      return {
        entries: (action === "import" ? [result] : result.available).map((record) => ({
          id: record.id,
          name: record.name,
        })), // record passed this scan or import. Import returns only the validated addition.
        importedId: action === "import" ? result.id : null,
        warnings: action === "library" ? [...result.errors, ...result.cacheCleanup.errors] : [],
      }; // record projects only the local material picker fields.
    } catch (error) {
      if (combined.aborted) throw new DomainError("CANCELLED");
      throw error;
    } finally {
      work.dispose();
    }
  }
}
