import { randomUUID } from "node:crypto";
import { AssetService } from "./assets.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { DomainError, publicError, requireCondition } from "../shared/errors.mjs";
import { exactObject, entityId, integer, nextRevision } from "../shared/validation.mjs";
import { validateMaps } from "../shared/scene-geometry.mjs";
import {
  geometryKey,
  firstPosition,
  transformMap,
  rotateMap,
  replaceMap,
} from "../shared/map-editing.mjs";

/** Fail closed until the token/object chapters install their footprint adapters.
 * @param {object} scene Current authoritative entities. @param {object[]} maps Proposed geometry.
 * @param {Function[]} validators Trusted synchronous adapters returning {kind,mapId,floor,count} conflicts. */
export function validateAssociations(scene, maps, validators) {
  const conflicts = validators.flatMap((validate) => validate(scene, maps)); // validate is a trusted footprint provider, never browser code.
  if (!validators.length && (scene.tokens.length || scene.objects.length))
    throw new DomainError("MAP_DEPENDENCY", {
      conflicts: [{ kind: "pending", count: scene.tokens.length + scene.objects.length }],
    });
  if (conflicts.length) throw new DomainError("MAP_DEPENDENCY", { conflicts });
}

/** One GM-owned in-memory draft per scene. No draft, history or lock enters world serialization. */
export class MapEditorService {
  /** @param {object} rooms Existing room manager. @param {object} files Managed UserData capability. */
  constructor(rooms, files) {
    this.rooms = rooms; // Only this local core may acquire a GM capability.
    this.assets = new AssetService(files); // Shared serialized image service for scans/imports/reads.
    this.drafts = new Map(); // Per-scene draft/history persists across temporary closes and scene switches.
    this.world = null; // Identity of the authority/world/generation owning all drafts.
    this.validators = []; // Chapter21/26 register trusted association validators, excluded from wire requests.
    this.files = files; // Reopen the validated registry after other trusted core consumers update it.
    this.lifecycle = null; // One cleanup subscription per host, never per browser request.
  }
  context() {
    requireCondition(this.rooms.phase === "hosting", "FORBIDDEN");
    const host = this.rooms.host; // Sole local GM authority and sync pipeline.
    const world = `${host.authority.worldId}/${host.authority.generation}`; // Reset invalidates old editor capabilities.
    if (world !== this.world) {
      this.clear();
      this.world = world;
      this.lifecycle?.();
      this.lifecycle = host.sync.lifecycle.register((event) => {
        if (["reset", "close"].includes(event.type)) this.clear();
      }); // event is an authority-owned world boundary.
    }
    for (const [id, draft] of this.drafts) {
      // id/draft prune deleted scenes and cancel their asynchronous workers.
      if (!host.authority.state.scenes.some((scene) => scene.sceneId === id)) {
        draft.work?.controller.abort();
        this.drafts.delete(id);
      } // scene is an authoritative member.
    }
    return host;
  }
  clear() {
    for (const draft of this.drafts.values()) draft.work?.controller.abort(); // draft owns its current scan/import lifetime.
    this.drafts.clear();
  }
  /** @param {string} sceneId Local GM cancels scan/import; accepted draft geometry remains intact. */
  cancel(sceneId) {
    entityId(sceneId);
    this.context();
    this.drafts.get(sceneId)?.work?.controller.abort();
    return { cancelled: true };
  }
  /** @param {object[]} records Candidate local image registry; only referenced originals enter the world. */
  candidateWorld(records) {
    const host = this.context(); // Read current world at the synchronous precommit boundary, after decoder awaits.
    const state = host.authority.state; // Concurrent scene/settings changes are included, never overwritten.
    const assets = state.assets.map((reference) => {
      // reference is an existing persistent dependency.
      const record = records.find((entry) => entry.id === reference.id); // entry provides trusted new metadata.
      return record
        ? {
            id: record.id,
            category: record.category,
            relativePath: record.relativePath,
            hash: record.original.hash,
            bytes: record.original.bytes,
          }
        : reference;
    });
    const scenes = state.scenes.map((scene) => {
      // scene increments only if a map or object image changes content; live creates do not reload maps.
      const changed = [...scene.maps, ...scene.objects].some((map) => {
        // map identifies a scene dependency.
        const before = state.assets.find((entry) => entry.id === map.assetId),
          after = assets.find((entry) => entry.id === map.assetId); // before/after are safe persistent references.
        return before?.hash !== after?.hash;
      });
      return changed ? { ...scene, revision: nextRevision(scene.revision) } : scene;
    });
    const candidate = { ...state, assets, scenes }; // Complete candidate for bytes, geometry and pixel checks.
    host.authority.measure(candidate);
    this.assets.validateWorldBudgets(candidate, records);
    nextRevision(host.authority.catalogRevision);
    nextRevision(host.sync.sequence); // Reserve overflow checks before a registry commit can change content.
    return candidate;
  }
  /** Preallocate/freeze all fallible work before AssetService writes its registry.
   * @param {object[]} records Candidate authoritative image metadata; never client-supplied dimensions. */
  prepareAssetCommit(records) {
    const host = this.context(),
      candidate = this.candidateWorld(records); // host/candidate include all concurrent world changes at this synchronous boundary.
    if (JSON.stringify(candidate.assets) === JSON.stringify(host.authority.state.assets)) return;
    const committed = deepFreeze(candidate),
      catalogRevision = nextRevision(host.authority.catalogRevision),
      sequence = nextRevision(host.sync.sequence); // committed/catalogRevision/sequence are fully validated before disk publication.
    return () => {
      host.authority.state = committed;
      host.authority.catalogRevision = catalogRevision;
      host.authority.commitSerial++;
      host.sync.publish("scene.mapVisibility", sequence);
    };
  }
  /** @param {string} sceneId Authoritative target. @param {number} floor Independent initial editor floor. */
  async open(sceneId, floor) {
    entityId(sceneId);
    integer(floor, LIMITS.floorMin, LIMITS.floorMax);
    const host = this.context(),
      scene = host.authority.state.scenes.find((entry) => entry.sceneId === sceneId); // host/scene bind a local GM scene before async scan.
    requireCondition(Boolean(scene), "NOT_FOUND");
    let draft = this.drafts.get(sceneId); // Existing history survives reopens.
    requireCondition(!draft?.editorId, "BUSY");
    requireCondition(!this.assets.busy, "BUSY");
    this.assets = new AssetService(this.files);
    if (!draft) {
      draft = {
        sceneId,
        maps: structuredClone(scene.maps),
        base: geometryKey(scene.maps),
        history: [],
        floor,
      };
      this.drafts.set(sceneId, draft);
    }
    draft.editorId = randomUUID(); // Unpredictable local editing capability, not a role claim.
    draft.availableAssetIds = new Set(); // No choices before this opening has validated the current sources.
    draft.scanError = null; // A retained draft must acquire a fresh scan result on every open.
    try {
      return await this.scan(draft, host);
    } catch (error) {
      // Fatal scan failures release acquisition but preserve prior geometry and history.
      draft.editorId = null;
      throw error;
    }
  }
  /** @param {object} draft Active local draft. @param {object} host Authority owning the cancellable scan. */
  async scan(draft, host) {
    const work = host.authority.beginWork(host.gm); // Authority reset/disconnect cancels native decode.
    const controller = new AbortController(); // Local close cancels without waiting for decode.
    draft.work = { controller };
    try {
      const result = await this.assets.scan("Maps", {
        signal: AbortSignal.any([work.signal, controller.signal]),
        validate: (records) => this.prepareAssetCommit(records), // records stage the matching synchronous world publication before index commit.
      });
      draft.availableAssetIds = new Set(result.available.map((record) => record.id)); // record passed this opening's scan; draft owns the picker snapshot.
      draft.scanError = null; // Clear the mutation guard only after the registry and world validation commit.
      return { ...this.view(draft), warnings: [...result.errors, ...result.cacheCleanup.errors] };
    } catch (error) {
      if (work.signal.aborted || controller.signal.aborted) throw new DomainError("CANCELLED");
      if (error instanceof DomainError && error.code === "SANDBOX") {
        // Keep the draft capability for inspection, while the failed scan publishes no candidate assets.
        draft.availableAssetIds.clear();
        draft.scanError = publicError(error);
        return { ...this.view(draft), warnings: [] };
      }
      throw error;
    } finally {
      work.dispose();
      draft.work = null;
    }
  }
  /** @param {object} draft Service-owned scene draft. */
  view(draft) {
    const scene = this.context().authority.state.scenes.find(
      (entry) => entry.sceneId === draft.sceneId,
    ); // entry supplies live publication and scene name.
    return {
      editorId: draft.editorId,
      sceneId: draft.sceneId,
      name: scene.name,
      maps: structuredClone(draft.maps),
      floor: draft.floor,
      history: draft.history.length,
      dirty: geometryKey(draft.maps) !== geometryKey(scene.maps),
      assets: this.assets.list("Maps").map((record) => ({ id: record.id, name: record.name })),
      availableAssetIds: [...draft.availableAssetIds], // New placements only. Existing map previews still resolve the full list above.
      scanError: draft.scanError, // Sanitized local failure keeps this session in inspection mode.
    }; // record excludes local paths and image bytes.
  }
  /** @param {object[]} maps Previous geometry. @param {object} draft History owner. */
  remember(maps, draft) {
    draft.history.push(structuredClone(maps));
    if (draft.history.length > LIMITS.undoEntries) draft.history.shift();
  }
  /** Exact local editing API; actions cannot change asset, identity or floor of an existing map.
   * @param {object} input Untrusted local request. */
  async request(input) {
    exactObject(input, ["editorId", "action", "payload"]);
    entityId(input.editorId);
    const host = this.context(),
      draft = [...this.drafts.values()].find((entry) => entry.editorId === input.editorId); // host/draft bind current world and live lock.
    requireCondition(Boolean(draft), "STALE");
    const scene = host.authority.state.scenes.find((entry) => entry.sceneId === draft.sceneId); // entry resolves the original scene, independent of navigation.
    const payload = input.payload; // Only exact action-specific fields accepted below.
    if (input.action === "close") {
      exactObject(payload, ["mode"]);
      requireCondition(["cancel", "discard", "clean", "suspend"].includes(payload.mode));
      if (payload.mode === "cancel") return this.view(draft);
      if (payload.mode === "discard" && geometryKey(draft.maps) !== geometryKey(scene.maps)) {
        requireCondition(!draft.scanError, "EDITOR_SCAN_REQUIRED");
        this.remember(draft.maps, draft);
        draft.maps = structuredClone(scene.maps);
        draft.base = geometryKey(scene.maps); // Approved D11 A: abandoning is undoable and consumes one of 25 entries.
      }
      requireCondition(
        payload.mode === "suspend" || geometryKey(draft.maps) === geometryKey(scene.maps),
        "CONFLICT",
      );
      draft.work?.controller.abort();
      draft.editorId = null;
      return { closed: true };
    }
    requireCondition(!draft.work, "BUSY");
    if (input.action === "rescan") {
      exactObject(payload, []);
      requireCondition(Boolean(draft.scanError), "INVALID");
      return this.scan(draft, host); // Same GM lock and original transaction/cancellation rules as opening.
    }
    if (input.action === "floor") {
      exactObject(payload, ["floor"]);
      integer(payload.floor, LIMITS.floorMin, LIMITS.floorMax);
      draft.floor = payload.floor;
      return this.view(draft);
    }
    requireCondition(!draft.scanError, "EDITOR_SCAN_REQUIRED");
    if (input.action === "import") {
      exactObject(payload, ["name", "base64"]);
      requireCondition(
        typeof payload.base64 === "string" &&
          payload.base64.length <= Math.ceil(LIMITS.mapOriginalBytes / 3) * 4 &&
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload.base64),
        "IMAGE_LIMIT",
      );
      const work = host.authority.beginWork(host.gm),
        controller = new AbortController(); // work/controller cover room reset and local close cancellation respectively.
      draft.work = { controller };
      try {
        const imported = await this.assets.importBytes(
          "Maps",
          payload.name,
          Buffer.from(payload.base64, "base64"),
          {
            signal: AbortSignal.any([work.signal, controller.signal]),
            validate: (records) => this.prepareAssetCommit(records),
          },
        ); // imported passed native validation; records uses the same world guard as scanning.
        draft.availableAssetIds.add(imported.id);
        return this.view(draft);
      } catch (error) {
        // error retains stable cancellation classification across decoder and synchronous signal checks.
        if (work.signal.aborted || controller.signal.aborted) throw new DomainError("CANCELLED");
        throw error;
      } finally {
        work.dispose();
        draft.work = null;
      }
    }
    if (input.action === "apply") {
      exactObject(payload, []);
      requireCondition(draft.base === geometryKey(scene.maps), "STALE");
      const maps = draft.maps.map((map) => ({
        ...map,
        public: scene.maps.find((current) => current.mapId === map.mapId)?.public ?? map.public,
      })); // map/current merge live immediate publication, including restored deletions.
      validateMaps(maps);
      validateAssociations(scene, maps, this.validators);
      const references = new Map(
        host.authority.state.assets.map((reference) => [reference.id, reference]),
      ); // reference retains unrelated assets, never deletes originals.
      for (const map of maps) {
        // map can only reference a registered Maps asset.
        const record = this.assets.record(map.assetId); // Trusted metadata for budget and persistent relative reference.
        requireCondition(record.category === "Maps");
        references.set(record.id, this.assets.reference(record.id));
      }
      const revision = nextRevision(scene.revision),
        catalogRevision = nextRevision(host.authority.catalogRevision); // revision/catalogRevision validated before any assignment.
      const candidate = {
        ...host.authority.state,
        assets: [...references.values()],
        scenes: host.authority.state.scenes.map((entry) =>
          entry === scene ? { ...scene, maps, revision, fog: pruneFog(scene, maps) } : entry,
        ),
      }; // entry preserves unrelated scenes.
      host.authority.measure(candidate);
      this.assets.validateWorldBudgets(candidate);
      nextRevision(host.sync.sequence); // Publication cannot fail because of sequence overflow after commit.
      host.authority.state = deepFreeze(candidate);
      host.authority.catalogRevision = catalogRevision;
      host.authority.commitSerial++;
      draft.maps = structuredClone(maps);
      draft.base = geometryKey(maps);
      host.sync.publish("scene.mapVisibility"); // Existing atomic configuration projection; chapter16 adds the resource rebuild protocol.
      return this.view(draft);
    }
    let maps = draft.maps; // Candidate remains separate until action, geometry and capacity validation succeed.
    if (input.action === "undo") {
      exactObject(payload, []);
      requireCondition(draft.history.length > 0, "NOT_FOUND");
      draft.maps = draft.history.pop();
      return this.view(draft);
    } else if (input.action === "add") {
      exactObject(payload, ["assetId", "width", "height"]);
      entityId(payload.assetId);
      requireCondition(draft.availableAssetIds.has(payload.assetId), "NOT_FOUND");
      const record = this.assets.record(payload.assetId); // Recheck the original if it changed since the picker scan.
      requireCondition(record.category === "Maps");
      this.assets.read(record, "original").fill(0);
      maps = [
        ...maps,
        firstPosition(maps, {
          mapId: randomUUID(),
          ...payload,
          floor: draft.floor,
          public: true,
          rotation: 0,
        }),
      ];
    } else {
      exactObject(
        payload,
        input.action === "transform" ? ["mapId", "handle", "dx", "dy"] : ["mapId"],
      );
      entityId(payload.mapId);
      const map = maps.find((entry) => entry.mapId === payload.mapId); // entry identifies a placement, never arbitrary replacement geometry.
      requireCondition(Boolean(map) && map.floor === draft.floor, "NOT_FOUND");
      if (input.action === "delete")
        maps = maps.filter((entry) => entry !== map); // entry removes configuration only.
      else if (input.action === "rotate") maps = replaceMap(maps, rotateMap(map));
      else if (input.action === "transform")
        maps = replaceMap(maps, transformMap(map, payload.handle, payload.dx, payload.dy));
      else requireCondition(false);
    }
    validateMaps(maps);
    if (geometryKey(maps) !== geometryKey(draft.maps)) {
      this.remember(draft.maps, draft);
      draft.maps = maps;
    }
    return this.view(draft);
  }
}

/** @param {object} value Validated JSON candidate; freeze preserves authority ownership after atomic assignment. */
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  } // child is an owned nested JSON value.
  return value;
}
import { pruneFog } from "../shared/fog.mjs";
