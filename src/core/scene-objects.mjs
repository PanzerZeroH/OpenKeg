import { randomUUID } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId, integer, revision } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import {
  objectFits,
  objectVisible,
  validateObjectSize,
  objectOccupiedCells,
} from "../shared/scene-objects.mjs";
import { fullyFogged } from "../shared/fog.mjs";

/** Common view/resource/interaction policy. @param {object} authority World/grants owner. @param {object} session Trusted recipient. @param {object} scene Owner. @param {object} object Target. */
export function canSeeObject(authority, session, scene, object) {
  return objectVisible(
    scene,
    object,
    session.role === "gm",
    authority.authenticated(session).editObjects.has(objectLockKey(scene.sceneId, object.objectId)),
  );
}
import { OPERATION, operationAngle } from "../shared/token-operation.mjs";

/** Explicit object intent allow-list; each mutation rechecks its live connection grant. */
export const OBJECT_COMMANDS = Object.freeze([
  "object.create",
  "object.lock",
  "object.cancel",
  "object.move",
  "object.resize",
  "object.rotate",
  "object.mode",
  "object.delete",
  "object.image",
  "object.display",
  "object.grant",
]);

/** @param {string} sceneId Scene namespace. @param {string} objectId Entity identity. */
export function objectLockKey(sceneId, objectId) {
  return JSON.stringify(["object", sceneId, objectId]);
}

/** Scene deletion must not accumulate orphan connection grants across repeated create/delete cycles.
 * @param {object} authority Sole current world and live sessions owner. */
export function pruneObjectGrants(authority) {
  const live = new Set(
    authority.state.scenes.flatMap((scene) =>
      scene.objects.map((object) => objectLockKey(scene.sceneId, object.objectId)),
    ),
  ); // scene/object derive keys from the current committed world only.
  for (const member of authority.sessions.values())
    // member holds bounded live connection grants, never saved data.
    for (const key of member.editObjects) if (!live.has(key)) member.editObjects.delete(key); // key cannot be inherited by a future scene/entity identity.
}

/** Grant belongs to a live connection, never to a name, saved entity or reconnecting player.
 * @param {object} authority State owner. @param {object} session Authenticated actor. @param {object} scene Owning scene. @param {object} object Target. */
export function objectEditable(authority, session, scene, object) {
  const member = authority.authenticated(session); // Current grant source.
  return (
    member.role === "gm" ||
    Boolean(
      canSeeObject(authority, session, scene, object) &&
      member.editObjects.has(objectLockKey(scene.sceneId, object.objectId)),
    )
  );
}

/** @param {object} authority Sole authority. @param {object} context Server-captured lease context. */
export function objectLockValid(authority, context) {
  const member = authority.sessions.get(context.owner); // Disconnection destroys the capability and its grants.
  const scene = authority.state.scenes.find((entry) => entry.sceneId === context.sceneId); // entry is current owner.
  const object = scene?.objects.find((entry) => entry.objectId === context.objectId); // entry cannot be replaced mid-gesture.
  return Boolean(
    member &&
    scene &&
    object &&
    authority.worldId === context.worldId &&
    authority.generation === context.generation &&
    scene.revision === context.revision &&
    member.navigation.sceneId === scene.sceneId &&
    member.navigation.revision === context.navigationRevision &&
    objectEditable(authority, member.capability, scene, object) &&
    JSON.stringify(object) === context.start,
  );
}

/** @param {object} authority Sole world owner. @param {object} session Authenticated capability. @param {object} scene Owning scene. */
export function projectObjects(authority, session, scene) {
  authority.authenticated(session);
  return scene.objects
    .filter((object) => canSeeObject(authority, session, scene, object))
    .map((object) => ({
      ...object,
      editable: objectEditable(authority, session, scene, object),
      fogged: fullyFogged(scene, objectOccupiedCells(object)),
      ...(session.role === "gm"
        ? {
            editors: [...authority.sessions.entries()]
              .filter(
                ([, member]) =>
                  member.role === "pl" &&
                  member.editObjects.has(objectLockKey(scene.sceneId, object.objectId)),
              )
              .map(([id]) => id),
          }
        : {}),
    })); // object/member/id are filtered before serialization; PL never receives other players' grants.
}

/** Rechecked before dedup and immediately before commit; captured target cannot follow a moved camera.
 * @param {object} authority Sole world owner. @param {object} session Trusted actor. @param {object} command Exact intent. */
export function checkObjectCommand(authority, session, command) {
  const member = authority.authenticated(session); // Role and navigation never come from payload.
  if (command.kind !== "object.create") return checkAdjustment(authority, session, command);
  requireCondition(member.role === "gm", "FORBIDDEN");
  const payload = command.payload; // Width/height are integers, rotation always starts at zero.
  exactObject(payload, ["assetId", "floor", "width", "height", "mode", "navigationRevision"]);
  entityId(payload.assetId);
  revision(payload.navigationRevision);
  integer(payload.floor, LIMITS.floorMin, LIMITS.floorMax);
  validateObjectSize({ ...payload, rotation: 0 });
  const scene = authority.state.scenes.find((entry) => entry.sceneId === command.entityId); // entry is the captured scene.
  requireCondition(
    scene &&
      member.navigation.sceneId === scene.sceneId &&
      member.navigation.revision === payload.navigationRevision &&
      scene.revision === command.revision,
    "STALE",
  );
  return scene;
}

/** Stage every allocation/budget check before mutation. The trusted asset capability is mandatory.
 * @param {object} authority Sole world owner. @param {object} session Trusted GM. @param {object} command Validated intent. */
export function prepareObjectCommand(authority, session, command) {
  if (command.kind !== "object.create") return prepareAdjustment(authority, session, command);
  const scene = checkObjectCommand(authority, session, command); // Current configuration/navigation checked twice.
  const payload = command.payload; // Captured values, independent of subsequent local form edits.
  requireCondition(scene.objects.length < LIMITS.objectsPerScene, "OBJECT_LIMIT");
  const assets = authority.options.objectAssets?.(); // Trusted server-only AssetService; absent capability fails closed.
  requireCondition(Boolean(assets), "FORBIDDEN");
  const record = assets.record(payload.assetId); // Registry metadata, never browser-supplied pixels/hash/path.
  requireCondition(record.category === "ObjectImages", "FORBIDDEN");
  assets.read(record, "original").fill(0); // Creation needs a valid source; later missing files retain committed geometry.
  const object = {
    objectId: randomUUID(),
    assetId: record.id,
    mapId: "pending",
    floor: payload.floor,
    x: 0,
    y: 0,
    width: payload.width,
    height: payload.height,
    rotation: 0,
    mode: payload.mode,
    public: true,
    fogHidden: true,
  }; // New entity defaults; opacity/fog state are separate policies.
  const map = scene.maps
    .filter((entry) => entry.floor === payload.floor)
    .toSorted((left, right) => left.y - right.y || left.x - right.x)
    .find((entry) => objectFits({ ...object, x: entry.x, y: entry.y }, entry)); // entry/left/right implement GridY then GridX, no collisions.
  requireCondition(Boolean(map), "OBJECT_NO_MAP");
  Object.assign(object, { mapId: map.mapId, x: map.x, y: map.y });
  const reference = assets.reference(record.id); // Stable original reference for future save/backup chapters.
  const state = {
    ...authority.state,
    assets: [...authority.state.assets.filter((entry) => entry.id !== record.id), reference],
    scenes: authority.state.scenes.map((entry) =>
      entry === scene ? { ...scene, objects: [...scene.objects, object] } : entry,
    ),
  }; // entry preserves every unrelated scene and live token delta.
  assets.validateWorldBudgets(state); // Counts hidden entities and deduplicates only within object pixels, atomically.
  return { state, changed: true, result: { objectId: object.objectId } };
}

/** Exact schemas are checked before dedup as well as before mutation.
 * @param {object} authority World owner. @param {object} session Trusted actor. @param {object} command Untrusted command. */
function checkAdjustment(authority, session, command) {
  const payload = command.payload; // Only allow the fields used by this intent.
  const extra = {
    "object.lock": ["operation"],
    "object.cancel": ["lockId"],
    "object.move": ["lockId", "mapId", "floor", "x", "y"],
    "object.resize": ["lockId", "x", "y", "width", "height"],
    "object.rotate": ["lockId", "rotation", "free"],
    "object.mode": ["mode"],
    "object.image": ["assetId"],
    "object.display": ["public", "fogHidden"],
    "object.grant": ["editors"],
    "object.delete": [],
  }; // Fixed per-kind schema.
  exactObject(payload, ["objectId", "navigationRevision", ...extra[command.kind]]);
  entityId(payload.objectId);
  revision(payload.navigationRevision);
  const member = authority.authenticated(session); // Claimed role is never read from a payload.
  const scene = authority.state.scenes.find((entry) => entry.sceneId === command.entityId); // entry binds explicit scene.
  requireCondition(
    scene &&
      scene.revision === command.revision &&
      member.navigation.sceneId === scene.sceneId &&
      member.navigation.revision === payload.navigationRevision,
    "STALE",
  );
  const object = scene.objects.find((entry) => entry.objectId === payload.objectId); // entry must still exist.
  const replayDelete = command.kind === "object.delete" && member.commands.has(command.commandId); // A successful delete can replay only this connection's original receipt.
  requireCondition(
    (object && objectEditable(authority, session, scene, object)) || replayDelete,
    "FORBIDDEN",
  );
  if (["object.image", "object.display", "object.grant"].includes(command.kind))
    requireCondition(member.role === "gm", "FORBIDDEN");
  if (payload.lockId !== undefined) entityId(payload.lockId);
  if (command.kind === "object.lock")
    requireCondition(["move", "resize", "rotate"].includes(payload.operation));
  if (command.kind === "object.move") {
    entityId(payload.mapId);
    integer(payload.floor, LIMITS.floorMin, LIMITS.floorMax);
  }
  if (["object.move", "object.resize"].includes(command.kind)) {
    integer(payload.x, 0, LIMITS.gridSize - 1);
    integer(payload.y, 0, LIMITS.gridSize - 1);
  }
  if (command.kind === "object.resize") {
    integer(payload.width, LIMITS.objectSizeMin, LIMITS.objectSizeMax);
    integer(payload.height, LIMITS.objectSizeMin, LIMITS.objectSizeMax);
  }
  if (command.kind === "object.rotate")
    requireCondition(
      typeof payload.free === "boolean" &&
        Number.isFinite(payload.rotation) &&
        payload.rotation >= 0 &&
        payload.rotation < OPERATION.turnDegrees,
    );
  if (command.kind === "object.mode") requireCondition(["flat", "standing"].includes(payload.mode));
  if (command.kind === "object.image") entityId(payload.assetId);
  if (command.kind === "object.display")
    requireCondition(typeof payload.public === "boolean" && typeof payload.fogHidden === "boolean");
  if (command.kind === "object.grant") {
    requireCondition(
      Array.isArray(payload.editors) &&
        payload.editors.length <= LIMITS.players &&
        new Set(payload.editors).size === payload.editors.length,
    );
    for (const id of payload.editors) {
      // id is a live authenticated PL, never a display name.
      entityId(id);
      requireCondition(
        authority.sessions.get(id)?.role === "pl" && authority.sessions.get(id).sceneOnline,
        "FORBIDDEN",
      );
    }
  }
  return { scene, object };
}

/** Stage state, capacity and asset checks before touching either leases or grants.
 * @param {object} authority State owner. @param {object} session Trusted actor. @param {object} command Exact validated intent. */
function prepareAdjustment(authority, session, command) {
  const { scene, object } = checkAdjustment(authority, session, command); // Current grants and geometry.
  const payload = command.payload; // Captured transform only.
  const key = objectLockKey(scene.sceneId, object.objectId); // Separate namespace from token IDs.
  const locks = authority.operationLocks; // One exclusive lease table for both entity types.
  if (command.kind === "object.lock")
    return {
      state: authority.state,
      changed: false,
      result: { objectId: object.objectId },
      commit: () =>
        locks.acquire(key, {
          owner: session.connectionId,
          operation: payload.operation,
          worldId: authority.worldId,
          generation: authority.generation,
          sceneId: scene.sceneId,
          revision: scene.revision,
          navigationRevision: payload.navigationRevision,
          objectId: object.objectId,
          start: JSON.stringify(object),
        }),
    };
  if (payload.lockId)
    locks.require(
      key,
      payload.lockId,
      session.connectionId,
      command.kind === "object.cancel" ? undefined : command.kind.slice("object.".length),
    );
  if (command.kind === "object.cancel")
    return {
      state: authority.state,
      changed: false,
      result: { objectId: object.objectId },
      commit: () => {
        locks.release(key);
      },
    };
  // Revocation/hiding interrupts a lease immediately; every other editor must wait for the active gesture.
  if (!["object.grant", "object.display"].includes(command.kind) && !payload.lockId)
    requireCondition(!locks.entries.has(key), "OPERATION_LOCKED");
  let next = { ...object }; // Copy-on-write, persistent schema contains no edit flags/grants.
  let assets = authority.state.assets; // Changed only by a verified single-object image replacement.
  if (command.kind === "object.move")
    Object.assign(next, { mapId: payload.mapId, floor: payload.floor, x: payload.x, y: payload.y });
  if (command.kind === "object.resize")
    Object.assign(next, {
      x: payload.x,
      y: payload.y,
      width: payload.width,
      height: payload.height,
    });
  if (command.kind === "object.rotate")
    next.rotation = operationAngle(payload.rotation, payload.free);
  if (command.kind === "object.mode") next.mode = payload.mode;
  if (command.kind === "object.display")
    Object.assign(next, { public: payload.public, fogHidden: payload.fogHidden });
  if (command.kind === "object.image") {
    const service = authority.options.objectAssets?.(); // Trusted source required; never accept client pixels.
    requireCondition(service, "FORBIDDEN");
    const record = service.record(payload.assetId); // Managed original classification and hash.
    requireCondition(record.category === "ObjectImages", "FORBIDDEN");
    service.read(record, "original").fill(0);
    next.assetId = record.id;
    assets = [...assets.filter((entry) => entry.id !== record.id), service.reference(record.id)]; // entry preserves unrelated references, including old originals.
  }
  validateObjectSize(next);
  requireCondition(
    objectFits(
      next,
      scene.maps.find((entry) => entry.mapId === next.mapId),
    ),
    "OBJECT_FIT",
  ); // entry must be the same owning map except an explicit move.
  requireCondition(canSeeObject(authority, session, scene, next), "FORBIDDEN");
  const objects =
    command.kind === "object.delete"
      ? scene.objects.filter((entry) => entry !== object)
      : command.kind === "object.move"
        ? [...scene.objects.filter((entry) => entry !== object), next]
        : scene.objects.map((entry) => (entry === object ? next : entry)); // entry promotes only completed legal movement, even a same-cell drop.
  const state = {
    ...authority.state,
    assets,
    scenes: authority.state.scenes.map((entry) =>
      entry === scene ? { ...scene, objects } : entry,
    ),
  }; // entry keeps configuration revision and token order.
  authority.options.objectAssets?.().validateWorldBudgets(state);
  return {
    state,
    changed: true,
    result: { objectId: object.objectId },
    commit: () => {
      if (command.kind === "object.grant" || command.kind === "object.delete")
        for (const [id, member] of authority.sessions) {
          // id/member are current server connections only.
          if (command.kind === "object.grant" && payload.editors.includes(id))
            member.editObjects.add(key);
          else member.editObjects.delete(key);
        }
      if (payload.lockId || ["object.display", "object.delete"].includes(command.kind))
        locks.release(key);
    },
  };
}
