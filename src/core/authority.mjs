import { createHash, randomUUID } from "node:crypto";
import { validateDistance } from "../shared/scene-tools.mjs";
import { projectFog } from "../shared/fog.mjs";
import { checkFogCommand, prepareFogCommand } from "./fog.mjs";
import { snapshotHash } from "./templates.mjs";
import { isValidatedSave } from "./save-codec.mjs";
export { snapshotHash } from "./templates.mjs";
import { ENGINE, LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import {
  canonicalJson,
  exactObject,
  entityId,
  revision,
  nextRevision,
  parseJson,
  boundedText,
  integer,
} from "../shared/validation.mjs";
import { validatePersistent } from "../shared/models.mjs";
import { validateChatText } from "../shared/chat.mjs";
import { ChatHistory } from "./chat-history.mjs";
import { validateRollRequest } from "../shared/dice.mjs";
import { RollHistory } from "./roll-history.mjs";
import { SCENE_COMMANDS, validateSceneCommand, prepareSceneCommand } from "./scene-directory.mjs";
import {
  TOKEN_COMMANDS,
  checkTokenCommand,
  prepareTokenCommand,
  projectTokens,
  tokenLockValid,
} from "./tokens.mjs";
import {
  OBJECT_COMMANDS,
  checkObjectCommand,
  prepareObjectCommand,
  projectObjects,
  objectLockValid,
  pruneObjectGrants,
} from "./scene-objects.mjs";
import { OperationLocks } from "./operation-locks.mjs";
import { Cards, CARD_COMMANDS } from "./cards.mjs";
import { CARD_COMMAND_BYTES, validateLargeCardCommand } from "./card-command-transfer.mjs";

/** @param {unknown} value Validated JSON tree; freeze prevents accidental post-validation mutations. */
function freezeTree(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    // child is a nested immutable JSON value.
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

/** Trusted transport creates sessions only after authentication; wire data never supplies role. */
export class Authority {
  /** @param {object} initial Explicit validated fixture or loaded state; does not choose initial-scene product defaults.
   * @param {object} options Test-only room-byte ceiling override.
   */
  constructor(initial, options = {}) {
    this.options = options; // Trusted integration guards and local display locale only.
    this.maximum = options.maximum ?? LIMITS.roomBytes; // Fixed in production; small in boundary tests.
    this.state = freezeTree(structuredClone(initial)); // Authority-owned committed state.
    this.worldId = randomUUID(); // New world identity, distinct from room/connection.
    this.generation = "1"; // Lossless decimal generation counter.
    this.settingsRevision = "1"; // Shared settings have an independent optimistic revision.
    this.catalogRevision = "1"; // Atomic scene membership/order revision, independent of scene configuration.
    this.commitSerial = 0n; // Internal commit receipt counter includes future transient commands; never serialized or used as entity revision.
    this.sessions = new Map(); // Server-issued session capabilities keyed by opaque ID.
    this.pending = new Set(); // Cancellation controllers for asynchronous work.
    this.chat = new ChatHistory(options.now); // Memory-only ring, never part of persistent state.
    this.rolls = new RollHistory(options.draw); // GM-only result generation; mixed history is never persistent state.
    this.cards = new Cards(this); // Fixed snapshots and transient revisions.
    this.operationLocks = new OperationLocks(
      (context) =>
        context.objectId ? objectLockValid(this, context) : tokenLockValid(this, context),
      options.now,
    ); // context is server-captured, never persisted or broadcast.
    this.measure(this.state);
  }
  /** @param {object} state Proposed next state. */
  measure(state) {
    const capacity = validatePersistent(state, this.maximum); // Pure structural/capacity check.
    // snapshot is content-addressed data; mismatch cannot enter the authority.
    for (const snapshot of state.snapshots)
      requireCondition(snapshot.hash === snapshotHash(snapshot.template), "INTEGRITY");
    return capacity;
  }
  /** @param {'gm'|'pl'} role Trusted authenticated transport role, never request payload.
   * @param {string} displayName Validated server-owned name retained in historical messages. */
  connect(role, displayName = role === "gm" ? "GM" : "PL") {
    requireCondition(["gm", "pl"].includes(role));
    boundedText(displayName, LIMITS.displayNameCharacters, 1);
    requireCondition(
      role === "gm"
        ? ![...this.sessions.values()].some((entry) => entry.role === "gm")
        : [...this.sessions.values()].filter((entry) => entry.role === "pl").length <
            LIMITS.players,
      "CAPACITY",
    ); // entry is an authenticated connection.
    const session = Object.freeze({ connectionId: randomUUID(), role }); // Object identity is an unforgeable in-process capability.
    this.sessions.set(session.connectionId, {
      capability: session,
      role,
      displayName,
      commands: new Map(),
      viewCards: new Set(),
      editCards: new Set(),
      editObjects: new Set(), // Live scene/entity grants; destroyed on disconnect and world reset.
      navigation: { sceneId: null, revision: "1" }, // Per-connection destination; joining always starts in waiting.
      sceneOnline: role === "gm", // PL becomes summonable only after the acknowledged joined barrier.
    });
    return session;
  }
  /** @param {object} session Authenticated connection capability. */
  authenticated(session) {
    const entry = this.sessions.get(session?.connectionId); // Existing connection state.
    requireCondition(entry && entry.capability === session, "AUTH");
    return entry;
  }
  /** @param {object} session Authenticated connection to revoke. */
  disconnect(session) {
    this.authenticated(session);
    this.sessions.delete(session.connectionId);
    this.operationLocks.sweep();
    this.chat.disconnect(session.connectionId);
    // work is owned by a disconnected connection or by the whole GM room.
    for (const work of this.pending)
      if (work.connectionId === session.connectionId || session.role === "gm") {
        work.controller.abort();
        this.pending.delete(work);
      }
    if (session.role === "gm") {
      this.operationLocks.clear();
      this.sessions.clear();
      this.chat.clear();
      this.rolls.clear();
      this.cards.clear();
    }
  }
  /** @param {object} session Authenticated owner. Returns a cleanup responsibility and generation-bound signal. */
  beginWork(session) {
    this.authenticated(session);
    const work = { connectionId: session.connectionId, controller: new AbortController() }; // Session-scoped cancel handle.
    this.pending.add(work);
    return {
      signal: work.controller.signal,
      worldId: this.worldId,
      generation: this.generation,
      dispose: () => this.pending.delete(work),
    };
  }
  /** @param {object} session Connected caller. @param {string} action Policy action. @param {object} entity Target card if needed. */
  allows(session, action, entity) {
    const entry = this.authenticated(session); // Authority-sourced role and grants.
    if (entry.role === "gm") return true;
    if (["chat.send", "dice.roll"].includes(action)) return true;
    if (["scene.enter", "scene.leave"].includes(action)) return true;
    if (action === "card.view") return entity.public;
    if (action === "card.edit") return entity.public && entry.editCards.has(entity.cardId);
    if (TOKEN_COMMANDS.includes(action)) return true; // Exact target policy runs before dedup and commit.
    if (OBJECT_COMMANDS.includes(action)) return true; // Per-object policy runs before dedup and commit.
    if (CARD_COMMANDS.includes(action)) return true; // Target policy runs before commit.
    return false;
  }
  /** Detailed pure-domain projection for authorized card consumers/tests. Bootstrap MUST use metadata(), not this body projection.
   * @param {object} session Recipient connection capability.
   */
  project(session) {
    this.authenticated(session);
    const cards = this.state.cards.filter((card) => this.allows(session, "card.view", card)); // No secret card reaches PL.
    const hashes = new Set(cards.map((card) => card.templateSnapshotHash)); // Only dependencies of visible cards.
    return structuredClone({
      worldId: this.worldId,
      generation: this.generation,
      settings: this.state.settings,
      scenes: this.state.scenes
        .filter((scene) => session.role === "gm" || scene.public)
        .map((scene) => ({ sceneId: scene.sceneId, name: scene.name, revision: scene.revision })), // scene projects only allowed metadata.
      cards,
      snapshots: this.state.snapshots.filter((snapshot) => hashes.has(snapshot.hash)), // snapshot is visible-card dependency only.
    });
  }
  /** Bootstrap manifests never inline templates, card values, image paths or unvisited scene resources.
   * @param {object} session Recipient capability; filtering happens before serialization.
   */
  metadata(session) {
    this.authenticated(session);
    this.operationLocks.sweep();
    const selected = this.state.scenes.find(
      (scene) => scene.sceneId === this.authenticated(session).navigation.sceneId,
    ); // Only current authorized geometry travels; no unvisited image manifests or filenames.
    const floorVisibility =
      selected?.floorVisibility ??
      Array.from({ length: LIMITS.floorMax - LIMITS.floorMin + 1 }, () => true); // Legacy public-floor default.
    const cards = this.state.cards.filter((card) => this.allows(session, "card.view", card)); // Only visible card identities/dependencies.
    const hashes = new Set(cards.map((card) => card.templateSnapshotHash)); // Allowed template dependency hashes.
    return {
      worldId: this.worldId,
      generation: this.generation,
      settingsRevision: this.settingsRevision,
      catalogRevision: this.catalogRevision,
      cardPermissionRevision: this.cards.permissionRevision,
      navigation: { ...this.authenticated(session).navigation },
      currentScene: selected
        ? {
            sceneId: selected.sceneId,
            revision: selected.revision,
            floorVisibility: [...floorVisibility],
            fog: projectFog(
              selected,
              selected.maps.filter(
                (map) =>
                  session.role === "gm" ||
                  (selected.public && map.public && floorVisibility[map.floor - LIMITS.floorMin]),
              ),
            ), // map filters fog before serialization.
            objects: projectObjects(this, session, selected),
            tokens: projectTokens(this, session, selected),
            tokenCards: selected.tokens
              .filter((token) => cards.some((card) => card.cardId === token.cardId))
              .map((token) => token.cardId), // token/card disclose existence only to authorized card readers, never hidden coordinates.
            maps: selected.maps
              .filter(
                (map) =>
                  session.role === "gm" ||
                  (selected.public && floorVisibility[map.floor - LIMITS.floorMin] && map.public),
              )
              .map((map) => ({ ...map })),
          }
        : null, // map is filtered BEFORE serialization; private geometry/asset IDs never reach PL.
      settings: { ...this.state.settings },
      scenes: this.state.scenes
        .filter((scene) => session.role === "gm" || scene.public)
        .map((scene) => ({
          sceneId: scene.sceneId,
          name: scene.name,
          revision: scene.revision,
          ...(session.role === "gm" ? { public: scene.public } : {}),
        })), // scene contributes only permitted navigation metadata; PL sees no hidden status or absolute index.
      cards: this.cards.metadata(session), // Bodies remain on demand.
      snapshots: this.state.snapshots
        .filter((snapshot) => hashes.has(snapshot.hash))
        .map((snapshot) => ({
          id: snapshot.template.templateId,
          type: "template",
          hash: snapshot.hash,
          bytes: Buffer.byteLength(canonicalJson(snapshot.template)),
          version: ENGINE.formatVersion,
        })), // snapshot contributes a bounded manifest, never its body.
      statusLibrary: this.statusIcons?.manifests() ?? [], // Public types only; no hidden-token positions.
      statusLibraryRevision: this.statusIcons?.revision ?? "1", // Same-world refresh cursor, independent of scenes and persistence.
      resources: [], // Scene/image access is demand-driven; chapter11/15 add permitted manifests here.
      histories: { chat: this.chat.snapshot(), rolls: this.rolls.snapshot(session.role === "gm") }, // Secrets filtered before serialization.
    };
  }
  /** Executable foundation command: rename an existing scene. Later chapters extend this explicit dispatch.
   * @param {object} session Trusted authenticated capability. @param {Buffer|string} input Untrusted control JSON.
   * @param {object} template Optional validated local-GM template capability, never supplied by a PL.
   * @param {boolean} large True only for separately bounded and verified optional-name transfers.
   */
  execute(session, input, template, large = false) {
    const entry = this.authenticated(session); // Caller authority never read from payload.
    this.operationLocks.sweep();
    const command = parseJson(input, large ? CARD_COMMAND_BYTES : LIMITS.controlBytes); // Large names use a separately verified, bounded stage only.
    if (large) validateLargeCardCommand({ windowId: "internal", command });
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
    requireCondition(command.protocolVersion === ENGINE.protocolVersion, "VERSION");
    entityId(command.commandId);
    entityId(command.worldId);
    entityId(command.entityId);
    revision(command.generation);
    revision(command.revision);
    requireCondition(
      command.worldId === this.worldId && command.generation === this.generation,
      "STALE",
    );
    requireCondition(
      [
        ...SCENE_COMMANDS,
        ...CARD_COMMANDS,
        ...TOKEN_COMMANDS,
        ...OBJECT_COMMANDS,
        "fog.edit",
        "room.settings",
        "chat.send",
        "dice.roll",
      ].includes(command.kind),
    );
    if (command.kind === "fog.edit") {
      checkFogCommand(this, session, command);
    } else if (OBJECT_COMMANDS.includes(command.kind)) {
      checkObjectCommand(this, session, command);
    } else if (TOKEN_COMMANDS.includes(command.kind)) {
      checkTokenCommand(this, session, command);
    } else if (SCENE_COMMANDS.includes(command.kind)) {
      validateSceneCommand(command);
    } else if (CARD_COMMANDS.includes(command.kind)) {
      requireCondition(command.payload && typeof command.payload === "object");
      if (command.kind !== "card.create" && entry.role !== "gm") {
        const card = this.cards.get(command.entityId, session); // Revoke even replayed receipts immediately.
        requireCondition(
          this.allows(
            session,
            ["card.edit", "card.roll", "card.image", "card.import"].includes(command.kind)
              ? "card.edit"
              : "card.manage",
            card,
          ),
          "FORBIDDEN",
        );
      } else requireCondition(entry.role === "gm", "FORBIDDEN");
    } else if (command.kind === "room.settings") {
      if (Object.hasOwn(command.payload, "floorSpacing")) {
        exactObject(command.payload, ["floorSpacing"]);
        integer(command.payload.floorSpacing, LIMITS.floorSpacingMin, LIMITS.floorSpacingMax);
      } else if (Object.hasOwn(command.payload, "distancePerGrid")) {
        exactObject(command.payload, ["distancePerGrid"]);
        validateDistance(command.payload.distancePerGrid);
      } else if (Object.hasOwn(command.payload, "tokenMode")) {
        exactObject(command.payload, ["tokenMode"]);
        requireCondition(["standing", "flat"].includes(command.payload.tokenMode));
      } else {
        exactObject(command.payload, ["allowDownloads"]);
        requireCondition(typeof command.payload.allowDownloads === "boolean");
      }
    } else if (command.kind === "dice.roll") {
      validateRollRequest(command.payload);
      requireCondition(!command.payload.secret || entry.role === "gm", "FORBIDDEN");
    } else {
      exactObject(command.payload, ["text"]);
      validateChatText(command.payload.text);
    }
    requireCondition(
      CARD_COMMANDS.includes(command.kind) || this.allows(session, command.kind),
      "FORBIDDEN",
    ); // Cards were target-authorized above and are fully validated before commit below.
    const fingerprint = createHash("sha256").update(canonicalJson(command)).digest("hex"); // Detect changed payload reusing same command ID.
    const previous = entry.commands.get(command.commandId); // Connection-local dedup, no cross-player leakage.
    if (previous) {
      requireCondition(previous.fingerprint === fingerprint, "CONFLICT");
      return structuredClone(previous.result);
    }
    requireCondition(entry.commands.size < ENGINE.dedupEntries, "DEDUP_FULL"); // Never evict and accidentally reapply old commands.
    if (
      command.kind === "fog.edit" ||
      TOKEN_COMMANDS.includes(command.kind) ||
      OBJECT_COMMANDS.includes(command.kind)
    ) {
      const transaction =
        command.kind === "fog.edit"
          ? prepareFogCommand(this, session, command)
          : OBJECT_COMMANDS.includes(command.kind)
            ? prepareObjectCommand(this, session, command)
            : prepareTokenCommand(this, session, command); // Synchronous, fully checked live scene transaction.
      const capacity = this.measure(transaction.state); // Failure leaves state, order and ledger unchanged.
      const result = {
        commandId: command.commandId,
        revision: command.revision,
        ...capacity,
        ...transaction.result,
      }; // Stable retry receipt.
      const committed = freezeTree(transaction.state); // Complete validation/allocation before mutating transient leases.
      Object.assign(result, transaction.commit?.());
      this.state = committed;
      this.operationLocks.sweep();
      entry.commands.set(command.commandId, { fingerprint, result });
      if (transaction.changed) this.commitSerial++;
      return structuredClone(result);
    }
    if (CARD_COMMANDS.includes(command.kind)) {
      const transaction = this.cards.prepare(session, command, template); // Field-level operation against current values.
      const capacity = this.measure(transaction.state); // Shared snapshots count once.
      const committed = freezeTree(transaction.state); // Complete allocation before mutation or drawing.
      if (transaction.roll) this.rolls.append(session, entry.displayName, transaction.roll);
      const result = {
        commandId: command.commandId,
        cardId: transaction.cardId,
        revision: transaction.resultRevision,
        ...capacity,
        ...(template?.imageError ? { imageError: template.imageError } : {}),
      }; // Exact retry receipt.
      this.state = committed;
      transaction.commit();
      this.operationLocks.sweep();
      entry.commands.set(command.commandId, { fingerprint, result });
      this.commitSerial++;
      return structuredClone(result);
    }
    if (SCENE_COMMANDS.includes(command.kind)) {
      const transaction = prepareSceneCommand(this, session, command); // All destination changes remain staged until persistent capacity succeeds.
      const capacity = this.measure(transaction.state); // Failure leaves scene catalog, sessions, revisions and ledger unchanged.
      const committed = freezeTree(transaction.state); // Freeze before any state assignment.
      const result = {
        commandId: command.commandId,
        revision: transaction.resultRevision,
        ...capacity,
      }; // Standard retry receipt.
      this.state = committed;
      this.catalogRevision = transaction.catalogRevision;
      pruneObjectGrants(this); // Scene deletion removes otherwise-unbounded orphan object grants.
      for (const [recipient, navigation] of transaction.navigation)
        recipient.navigation = navigation; // recipient/navigation commit the validated session transition only.
      this.operationLocks.sweep();
      entry.commands.set(command.commandId, { fingerprint, result });
      this.commitSerial++;
      return structuredClone(result);
    }
    if (command.kind === "dice.roll") {
      requireCondition(command.entityId === this.worldId && command.revision === "1", "STALE");
      this.rolls.append(session, entry.displayName, command.payload);
      const result = {
        commandId: command.commandId,
        revision: command.payload.secret ? this.rolls.revision : this.rolls.publicRevision,
        bytes: 0,
        nearCapacity: false,
      }; // PL receipts never expose the mixed-history cursor.
      entry.commands.set(command.commandId, { fingerprint, result });
      this.commitSerial++;
      return structuredClone(result);
    }
    if (command.kind === "chat.send") {
      requireCondition(command.entityId === this.worldId && command.revision === "1", "STALE"); // Append targets the immutable world stream, not the last message revision; concurrent senders must not conflict.
      const message = this.chat.append(session, entry.displayName, command.payload.text); // All failure checks precede ring mutation.
      const result = {
        commandId: command.commandId,
        revision: message.revision,
        bytes: 0,
        nearCapacity: false,
      }; // No persistent-state capacity is reserved by a transient message.
      entry.commands.set(command.commandId, { fingerprint, result });
      this.commitSerial++;
      return structuredClone(result);
    }
    if (command.kind === "room.settings") {
      requireCondition(
        command.entityId === this.worldId && command.revision === this.settingsRevision,
        "STALE",
      );
      const next = { ...this.state, settings: { ...this.state.settings, ...command.payload } }; // Copy-on-write shared settings.
      const nextSettingsRevision = nextRevision(this.settingsRevision); // Overflow checked before commit.
      const capacity = this.measure(next); // All validation precedes publication.
      const result = { commandId: command.commandId, revision: nextSettingsRevision, ...capacity }; // Retry receipt.
      this.state = freezeTree(next);
      this.settingsRevision = nextSettingsRevision;
      entry.commands.set(command.commandId, { fingerprint, result });
      this.commitSerial++;
      return structuredClone(result);
    }
  }

  /** @param {object} session GM capability. @param {object} next Fully validated loaded state. */
  reset(session, next) {
    requireCondition(this.allows(session, "world.reset"), "FORBIDDEN");
    if (!isValidatedSave(next) || this.maximum !== LIMITS.roomBytes) this.measure(next); // Codec admission already checks the production schema/hash/capacity; avoid repeating a large traversal at the atomic swap.
    const generation = nextRevision(this.generation); // Validate overflow before cancellation/commit.
    const replacement = isValidatedSave(next) ? next : freezeTree(structuredClone(next)); // Only deeply frozen, validated codec roots transfer ownership; other trusted callers retain copy isolation.
    const worldId = randomUUID(); // Allocate identity before any cancellation or state mutation.
    const permissionRevision = nextRevision(this.cards.permissionRevision); // Revoke all old grants with a fresh authorization epoch, checked before commit.
    // work belongs to the old world, regardless of its connection owner.
    for (const work of this.pending) work.controller.abort();
    this.pending.clear();
    this.operationLocks.clear();
    this.state = replacement;
    this.worldId = worldId;
    this.generation = generation;
    this.settingsRevision = "1";
    this.catalogRevision = "1";
    this.cards.clear();
    this.cards.permissionRevision = permissionRevision;
    this.chat.clear();
    this.rolls.clear();
    // entry is an ongoing connection; grants and commands never survive world reset.
    for (const entry of this.sessions.values()) {
      entry.commands.clear();
      entry.viewCards.clear();
      entry.editCards.clear();
      entry.editObjects.clear();
      entry.navigation = { sceneId: null, revision: "1" };
    }
  }
}
