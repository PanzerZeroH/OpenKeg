import { validateStatusIcons } from "../shared/status-icons.mjs";
import { healthView, adjustHealth } from "../shared/token-health.mjs";
import { nextRevision } from "../shared/validation.mjs";
import { randomUUID } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId, integer, revision } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { tokenVisible, tokenFits } from "../shared/tokens.mjs";
import { tokenFogged } from "../shared/fog.mjs";

/** Common view/resource/interaction policy. @param {object} authority World/grants owner. @param {object} session Trusted recipient. @param {object} scene Owner. @param {object} token Target. */
export function canSeeToken(authority, session, scene, token) {
  const card = authority.state.cards.find((entry) => entry.cardId === token.cardId); // entry supplies the authoritative footprint and card visibility.
  return Boolean(
    card &&
    tokenVisible(
      scene,
      token,
      session.role === "gm",
      card.base.tokenSize,
      authority.allows(session, "card.view", card), // A readable card keeps its token visible in fog. Mutations check card.edit separately.
    ),
  );
}
import { operationAngle, OPERATION } from "../shared/token-operation.mjs";

/** Explicit allow-list; every mutation uses the same authority and scene barrier. */
export const TOKEN_COMMANDS = Object.freeze([
  "token.create",
  "token.find",
  "token.delete",
  "token.visibility",
  "token.lock",
  "token.cancel",
  "token.move",
  "token.rotate",
  "token.health",
  "token.status",
]);

/** @param {string} sceneId Owning scene. @param {string} tokenId Entity ID. */
export function tokenLockKey(sceneId, tokenId) {
  return JSON.stringify(["token", sceneId, tokenId]);
}

/** Authority adapter shared by lease acquisition, every command and lifecycle sweeps.
 * @param {object} authority Sole world/grants owner. @param {object} context Server-captured context. */
export function tokenLockValid(authority, context) {
  const member = authority.sessions.get(context.owner); // Current authenticated connection; no reconnection inheritance.
  const scene = authority.state.scenes.find((entry) => entry.sceneId === context.sceneId); // entry owns configuration revision.
  const token = scene?.tokens.find((entry) => entry.tokenId === context.tokenId); // entry must still exist and retain its starting state.
  const card = authority.state.cards.find((entry) => entry.cardId === token?.cardId); // entry supplies the sole size/control authority.
  return Boolean(
    member &&
    scene &&
    token &&
    card &&
    authority.worldId === context.worldId &&
    authority.generation === context.generation &&
    scene.revision === context.revision &&
    member.navigation.sceneId === scene.sceneId &&
    member.navigation.revision === context.navigationRevision &&
    authority.allows(member.capability, "card.edit", card) &&
    canSeeToken(authority, member.capability, scene, token) &&
    card.base.tokenSize === context.size &&
    JSON.stringify({ ...token, statusIcons: [] }) === context.start,
  );
}

/** The sole visual projection. Image/size are derived from the card, never stored on the token.
 * @param {object} authority GM authority. @param {object} session Authenticated recipient. @param {object} scene Current scene. */
export function projectTokens(authority, session, scene) {
  return scene.tokens
    .filter((token) => canSeeToken(authority, session, scene, token))
    .map((token) => {
      const card = authority.state.cards.find((entry) => entry.cardId === token.cardId); // entry resolves shared data without projecting values or names.
      return {
        tokenId: token.tokenId,
        cardId: token.cardId,
        mapId: token.mapId,
        floor: token.floor,
        x: token.x,
        y: token.y,
        rotation: token.rotation,
        public: token.public,
        size: card.base.tokenSize,
        imageId: card.base.tokenImage,
        imageRevision: authority.cards.revision(card.cardId),
        editable: authority.allows(session, "card.edit", card),
        fogged: tokenFogged(scene, token, card.base.tokenSize),
        statusIcons: [...token.statusIcons], // Filtered by token visibility independently of private numeric values.
        health: authority.allows(session, "card.view", card)
          ? healthView(authority.cards.plan(card), card.values)
          : null,
      };
    }); // token is already filtered through every visibility ancestor.
}

/** Validate again before dedup so a previously successful find can never reveal a now-hidden position.
 * @param {object} authority Sole state owner. @param {object} session Trusted capability. @param {object} command Fixed target and navigation cursor. */
export function checkTokenCommand(authority, session, command) {
  const payload = command.payload; // Exact schema excludes claimed owner, size, image, position and values.
  const creating = command.kind === "token.create",
    finding = command.kind === "token.find"; // Distinct access rules.
  exactObject(payload, [
    creating || finding ? "cardId" : "tokenId",
    "navigationRevision",
    ...(creating ? ["floor"] : []),
    ...(command.kind === "token.visibility" ? ["public"] : []),
    ...(command.kind === "token.lock" ? ["operation"] : []),
    ...(command.kind === "token.health" ? ["delta"] : []),
    ...(command.kind === "token.status" ? ["action", "iconId"] : []),
    ...(["token.cancel", "token.move", "token.rotate"].includes(command.kind) ? ["lockId"] : []),
    ...(command.kind === "token.move" ? ["mapId", "floor", "x", "y"] : []),
    ...(command.kind === "token.rotate" ? ["rotation", "free"] : []),
  ]);
  revision(payload.navigationRevision);
  entityId(payload.cardId ?? payload.tokenId);
  if (command.kind === "token.health")
    requireCondition(typeof payload.delta === "number" && Number.isFinite(payload.delta));
  if (command.kind === "token.status") {
    requireCondition(["add", "remove"].includes(payload.action));
    entityId(payload.iconId);
  }
  if (creating) integer(payload.floor, LIMITS.floorMin, LIMITS.floorMax);
  if (command.kind === "token.visibility") requireCondition(typeof payload.public === "boolean");
  if (command.kind === "token.lock")
    requireCondition(["move", "rotate"].includes(payload.operation));
  if (payload.lockId !== undefined) entityId(payload.lockId);
  if (command.kind === "token.move") {
    entityId(payload.mapId);
    integer(payload.floor, LIMITS.floorMin, LIMITS.floorMax);
    integer(payload.x, 0, LIMITS.gridSize - 1);
    integer(payload.y, 0, LIMITS.gridSize - 1);
  }
  if (command.kind === "token.rotate") {
    requireCondition(
      typeof payload.free === "boolean" &&
        Number.isFinite(payload.rotation) &&
        payload.rotation >= 0 &&
        payload.rotation < OPERATION.turnDegrees,
    );
  }
  const member = authority.authenticated(session); // Current server-owned navigation, including return-to-same-scene nonce.
  const scene = authority.state.scenes.find((entry) => entry.sceneId === command.entityId); // entry resolves explicit captured destination.
  requireCondition(
    scene &&
      member.navigation.sceneId === scene.sceneId &&
      member.navigation.revision === payload.navigationRevision &&
      command.revision === scene.revision,
    "STALE",
  );
  const token = scene.tokens.find((entry) =>
    creating || finding ? entry.cardId === payload.cardId : entry.tokenId === payload.tokenId,
  ); // entry cannot come from another scene.
  const card = authority.state.cards.find(
    (entry) =>
      entry.cardId ===
      (payload.cardId ??
        token?.cardId ??
        authority.authenticated(session).commands.get(command.commandId)?.result.cardId),
  ); // entry is authoritative, never PL-provided data.
  if (finding) {
    requireCondition(card && authority.allows(session, "card.view", card), "FORBIDDEN");
    requireCondition(token && canSeeToken(authority, session, scene, token), "TOKEN_LOCATE");
  } else {
    requireCondition(card && authority.allows(session, "card.edit", card), "FORBIDDEN");
    if (!creating)
      requireCondition(
        (token && canSeeToken(authority, session, scene, token)) ||
          (command.kind === "token.delete" &&
            authority.authenticated(session).commands.has(command.commandId)),
        "FORBIDDEN",
      );
    if (command.kind === "token.visibility") requireCondition(session.role === "gm", "FORBIDDEN");
  }
  return { scene, card, token };
}

/** Stage a synchronous transaction. Array order is persistent overlap order; creation appends.
 * @param {object} authority GM authority. @param {object} session Caller capability. @param {object} command Validated intent. */
export function prepareTokenCommand(authority, session, command) {
  const { scene, card, token } = checkTokenCommand(authority, session, command); // All permission checks happen again at commit boundary.
  if (command.kind === "token.health") {
    const adjustment = adjustHealth(authority.cards.plan(card), card.values, command.payload.delta); // Relative arithmetic uses this commit's current values, never a client's old card copy.
    const revision = adjustment.changed
      ? nextRevision(authority.cards.revision(card.cardId))
      : authority.cards.revision(card.cardId); // No-op does not invalidate resources or emit history.
    const next = { ...card, values: adjustment.values }; // Preserve image, permissions, fixed snapshot and every unrelated field.
    const state = adjustment.changed
      ? {
          ...authority.state,
          cards: authority.state.cards.map((entry) =>
            entry.cardId === card.cardId ? next : entry,
          ),
        }
      : authority.state; // entry: all scene token arrays retain their exact order.
    return {
      state,
      changed: adjustment.changed,
      result: {
        tokenId: token.tokenId,
        cardId: card.cardId,
        health: {
          amount: adjustment.amount,
          values: adjustment.health,
          overMaximum: adjustment.overMaximum,
        },
      },
      commit: () => {
        if (adjustment.changed) authority.cards.revisions.set(card.cardId, revision);
      },
    };
  }
  if (command.kind === "token.status") {
    const { action, iconId } = command.payload; // Relative intent retains concurrent additions from other editors.
    const exists = token.statusIcons.includes(iconId); // Current committed markers only.
    const reference = action === "add" ? authority.statusIcons?.reference(iconId) : null; // Saved unavailable IDs may be removed, never newly assigned.
    if (action === "add") {
      requireCondition(reference, "STATUS_UNAVAILABLE");
      const stored = authority.state.assets.find((entry) => entry.id === iconId); // entry/stored must not redirect a stable ID to another original in malformed loaded state.
      requireCondition(
        !stored ||
          Object.keys(reference)
            .filter((key) => key !== "relativePath")
            .every((key) => stored[key] === reference[key]),
        "INTEGRITY",
      ); // key compares semantic reference fields independently of JSON property order.
      requireCondition(!exists, "STATUS_DUPLICATE");
      requireCondition(token.statusIcons.length < LIMITS.iconsPerToken, "STATUS_LIMIT");
    } else requireCondition(exists, "STATUS_UNAVAILABLE");
    const statusIcons =
      action === "add"
        ? [...token.statusIcons, iconId]
        : token.statusIcons.filter((id) => id !== iconId); // id retains remaining order.
    validateStatusIcons(statusIcons);
    const state = {
      ...authority.state,
      assets:
        reference && !authority.state.assets.some((entry) => entry.id === iconId)
          ? [...authority.state.assets, reference]
          : reference
            ? authority.state.assets.map((entry) => (entry.id === iconId ? reference : entry))
            : authority.state.assets, // entry refreshes a verified renamed source without changing its identity/content.
      scenes: authority.state.scenes.map((entry) =>
        entry === scene
          ? {
              ...scene,
              tokens: scene.tokens.map((item) =>
                item === token ? { ...item, statusIcons } : item,
              ),
            }
          : entry,
      ),
    }; // entry/item preserve revision, geometry, overlap order and values; Authority applies the existing whole-room capacity gate.
    return { state, changed: true, result: { tokenId: token.tokenId, cardId: card.cardId } };
  }
  const key = tokenLockKey(scene.sceneId, token?.tokenId); // Namespaced reusable lease key; create/find do not acquire it.
  if (command.kind === "token.lock") {
    return {
      state: authority.state,
      changed: false,
      result: { tokenId: token.tokenId, cardId: card.cardId },
      commit: () =>
        authority.operationLocks.acquire(key, {
          owner: session.connectionId,
          operation: command.payload.operation,
          worldId: authority.worldId,
          generation: authority.generation,
          sceneId: scene.sceneId,
          revision: scene.revision,
          navigationRevision: command.payload.navigationRevision,
          tokenId: token.tokenId,
          size: card.base.tokenSize,
          start: JSON.stringify({ ...token, statusIcons: [] }), // Marker changes do not cancel geometry leases.
        }),
    };
  }
  if (["token.cancel", "token.move", "token.rotate"].includes(command.kind)) {
    authority.operationLocks.require(
      key,
      command.payload.lockId,
      session.connectionId,
      command.kind === "token.cancel" ? undefined : command.kind.slice("token.".length),
    );
    if (command.kind === "token.cancel")
      return {
        state: authority.state,
        changed: false,
        result: { tokenId: token.tokenId, cardId: card.cardId },
        commit: () => {
          authority.operationLocks.release(key);
        },
      };
  }
  if (command.kind === "token.find")
    return {
      state: authority.state,
      result: {
        tokenId: token.tokenId,
        position: {
          x: token.x + card.base.tokenSize / 2,
          y: token.y + card.base.tokenSize / 2,
          floor: token.floor,
        },
      },
      changed: false,
    };
  let tokens = scene.tokens; // Copy-on-write, never mutate committed arrays.
  let tokenId = token?.tokenId; // Receipt identity of created/deleted/visibility-changed entity.
  if (command.kind === "token.create") {
    requireCondition(!token, "TOKEN_DUPLICATE");
    requireCondition(tokens.length < LIMITS.tokensPerScene, "CAPACITY");
    const maps = scene.maps
      .filter(
        (map) =>
          map.floor === command.payload.floor &&
          (session.role === "gm" ||
            (scene.public &&
              map.public &&
              (scene.floorVisibility?.[map.floor - LIMITS.floorMin] ?? true))),
      )
      .toSorted((left, right) => left.y - right.y || left.x - right.x); // map/left/right order by GridY then GridX, excluding inaccessible candidates.
    const map = maps.find((entry) =>
      tokenFits({ floor: entry.floor, x: entry.x, y: entry.y }, entry, card.base.tokenSize),
    ); // entry skips small maps rather than combining neighbours.
    requireCondition(map, "TOKEN_NO_MAP");
    tokenId = randomUUID();
    tokens = [
      ...tokens,
      {
        tokenId,
        cardId: card.cardId,
        mapId: map.mapId,
        floor: map.floor,
        x: map.x,
        y: map.y,
        rotation: 0,
        public: true,
        statusIcons: [],
      },
    ];
  } else if (command.kind === "token.move") {
    const { mapId, floor, x, y } = command.payload; // Only final integer placement is proposed; size/role remain authoritative.
    const moved = { ...token, mapId, floor, x, y }; // Preview is never committed before full parent/permission/occupancy validation.
    const map = scene.maps.find((entry) => entry.mapId === mapId); // entry must belong to this scene, never a different scene.
    requireCondition(tokenFits(moved, map, card.base.tokenSize), "TOKEN_FIT");
    requireCondition(canSeeToken(authority, session, scene, moved), "FORBIDDEN");
    tokens = [...tokens.filter((entry) => entry.tokenId !== tokenId), moved]; // entry: same-cell drops also promote, without collision/path checks.
  } else if (command.kind === "token.rotate") {
    tokens = tokens.map((entry) =>
      entry.tokenId === tokenId
        ? { ...entry, rotation: operationAngle(command.payload.rotation, command.payload.free) }
        : entry,
    );
    // entry preserves overlap order; only completed drags promote.
  } else if (command.kind === "token.delete")
    tokens = tokens.filter((entry) => entry.tokenId !== tokenId); // entry retains unrelated cards/tokens.
  else
    tokens = tokens.map((entry) =>
      entry.tokenId === tokenId ? { ...entry, public: command.payload.public } : entry,
    ); // entry preserves shared direction and geometry.
  const state = {
    ...authority.state,
    scenes: authority.state.scenes.map((entry) => (entry === scene ? { ...scene, tokens } : entry)),
  }; // entry retains configuration revision: live deltas do not reload maps.
  authority.options.validateTokenChange?.(state); // Real game-image pixel budget, including hidden entities.
  return {
    state,
    result: { tokenId, cardId: card.cardId },
    changed: true,
    commit: () => {
      if (["token.move", "token.rotate"].includes(command.kind))
        authority.operationLocks.release(key);
    },
  };
}
