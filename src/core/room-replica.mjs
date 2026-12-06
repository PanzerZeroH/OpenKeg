import { WorkBudget } from "./receiver-security.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { validateHealthView } from "../shared/token-health.mjs";
import { OPERATION } from "../shared/token-operation.mjs";
import { createHash, randomUUID } from "node:crypto";
import { SYNC } from "../shared/sync-policy.mjs";
import { validateSnapshot } from "../shared/room-protocol.mjs";
import {
  exactObject,
  entityId,
  integer,
  parseJson,
  revision,
  nextRevision,
} from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { RoomLifecycle } from "./room-lifecycle.mjs";
import { validateChatEntry } from "../shared/chat.mjs";
import { validateRollResult } from "../shared/dice.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { CARD_FILE_BYTES } from "../shared/cards.mjs";
import { validateSceneConfiguration } from "../shared/scene-loading.mjs";

/** Validated memory-only replica; staged bytes never reach UI until complete and verified. */
export class RoomReplica {
  /** @param {object} client Owning pinned TLS client. @param {string} roomId Expected pinned room. */
  constructor(client, roomId) {
    this.budget = new WorkBudget(SECURITY.syncStarts, SECURITY.syncRefillPerSecond); // Full snapshot CPU/allocation admission.
    this.client = client;
    this.roomId = roomId; // Transport owner and expected room identity.
    this.resetSerial = "0"; // Local UI invalidation signal arrives before a slow replacement snapshot.
    this.stage = null; // Single contiguous, bounded bootstrap allocation.
    this.phase = "snapshot"; // snapshot/ack/ready/resync; mutations only permitted in ready.
    this.identity = null; // Cannot change during an established TLS connection.
    this.requests = new Map(); // At most eight outstanding command receipts.
    this.resyncs = 0; // Bounded repair attempts for missing events.
    this.lifecycle = new RoomLifecycle(); // Features release caches/work on reset or disconnect.
  }
  /** @param {object} message Strict decrypted protocol object. Returns true on joined barrier. */
  receive(message) {
    if (message.type === "sync.wait") {
      exactObject(message, ["type"]);
      requireCondition(this.identity && this.client.joined, "SYNC");
      this.stage?.bytes.fill(0);
      this.stage = null;
      this.client.snapshot = null;
      this.phase = "snapshot";
      this.rejectPending("STALE", true); // Revoke the old view while GM waits for snapshot work capacity.
    } else if (message.type === "sync.begin") {
      exactObject(message, ["type", "syncId", "totalBytes", "hash"]);
      entityId(message.syncId);
      integer(message.totalBytes, 1, SYNC.snapshotBytes);
      requireCondition(
        typeof message.hash === "string" && /^[a-f0-9]{64}$/.test(message.hash),
        "SYNC",
      );
      this.budget.take();
      this.stage?.bytes.fill(0);
      this.stage = { ...message, offset: 0, bytes: Buffer.alloc(message.totalBytes) };
      this.client.snapshot = null;
      this.phase = "snapshot";
      this.rejectPending("STALE", true); // A same-world snapshot can be the result of the caller's own committed large edit.
      this.client.channel.send({ type: "sync.ack", syncId: message.syncId, offset: 0 });
    } else if (message.type === "sync.chunk") {
      exactObject(message, ["type", "syncId", "offset", "data"]);
      requireCondition(
        this.stage &&
          message.syncId === this.stage.syncId &&
          message.offset === this.stage.offset &&
          typeof message.data === "string",
        "SYNC",
      );
      const bytes = Buffer.from(message.data, "base64"); // One bounded temporary frame, never saved.
      requireCondition(
        bytes.length > 0 &&
          bytes.length <= SYNC.chunkBytes &&
          bytes.toString("base64") === message.data &&
          bytes.length + this.stage.offset <= this.stage.totalBytes,
        "SYNC",
      );
      bytes.copy(this.stage.bytes, this.stage.offset);
      this.stage.offset += bytes.length;
      bytes.fill(0);
      this.client.channel.send({
        type: "sync.ack",
        syncId: message.syncId,
        offset: this.stage.offset,
      });
    } else if (message.type === "sync.end") {
      exactObject(message, ["type", "syncId"]);
      requireCondition(
        this.stage &&
          message.syncId === this.stage.syncId &&
          this.stage.offset === this.stage.totalBytes,
        "SYNC",
      );
      requireCondition(
        createHash("sha256").update(this.stage.bytes).digest("hex") === this.stage.hash,
        "INTEGRITY",
      );
      const snapshot = validateSnapshot(
        parseJson(this.stage.bytes, SYNC.snapshotBytes),
        this.roomId,
      ); // Structure/visibility envelope is checked before publication.
      requireCondition(!this.identity || this.identity === snapshot.connectionId, "SYNC");
      requireCondition(
        snapshot.participants.some(
          (person) => person.connectionId === snapshot.connectionId && person.role === "pl",
        ),
        "SYNC",
      ); // person is a public roster row, never authority.
      this.identity = snapshot.connectionId;
      this.client.snapshot = snapshot;
      this.stage.bytes.fill(0);
      this.stage = null;
      this.phase = "ack";
      this.client.channel.send({
        type: "ready",
        syncId: message.syncId,
        sequence: snapshot.sequence,
      });
    } else if (message.type === "event") {
      exactObject(message, [
        "type",
        "sequence",
        "worldId",
        "generation",
        "change",
        ...(message.replay === true ? ["replay"] : []),
      ]);
      revision(message.sequence);
      revision(message.generation);
      entityId(message.worldId);
      if (this.phase === "resync") return false; // Ignore in-flight old stream after a bounded repair request.
      requireCondition(this.client.snapshot && ["ack", "ready"].includes(this.phase), "SYNC");
      const current = this.client.snapshot; // Last fully validated recipient state.
      requireCondition(
        message.worldId === current.projection.worldId &&
          message.generation === current.projection.generation,
        "STALE",
      );
      if (BigInt(message.sequence) <= BigInt(current.sequence)) {
        if (message.replay)
          this.client.channel.send({ type: "event.ack", sequence: message.sequence });
        return false;
      }
      if (message.sequence !== nextRevision(current.sequence)) {
        requireCondition(++this.resyncs <= SYNC.attempts && this.phase === "ready", "SYNC");
        this.phase = "resync";
        this.client.snapshot = null;
        this.rejectPending("STALE");
        this.client.channel.send({ type: "resync" });
        return false;
      }
      const next = structuredClone(current); // Validate a candidate before replacing visible memory.
      const change = message.change; // Explicit event schema; future feature events extend this dispatch.
      if (Object.hasOwn(change, "participants")) {
        exactObject(change, ["participants"]);
        next.participants = change.participants;
      } else if (Object.hasOwn(change, "statusLibrary")) {
        exactObject(change, ["statusLibrary", "statusLibraryRevision"]);
        requireCondition(
          change.statusLibraryRevision === nextRevision(current.projection.statusLibraryRevision),
          "SYNC",
        ); // Ordered room events may replace the catalog only at the next same-world revision.
        next.projection.statusLibrary = change.statusLibrary; // The complete snapshot validator checks every manifest before publication.
        next.projection.statusLibraryRevision = change.statusLibraryRevision;
      } else if (Object.hasOwn(change, "cardChange")) {
        exactObject(change, [
          "cardChange",
          "cardPermissionRevision",
          ...(Object.hasOwn(change, "tokens") ? ["tokens", "tokenCards"] : []),
        ]);
        if (next.projection.currentScene && Object.hasOwn(change, "tokens")) {
          next.projection.currentScene.tokens = change.tokens;
          next.projection.currentScene.tokenCards = change.tokenCards;
        }
        if (change.cardChange !== null) {
          const delta = change.cardChange; // At most one manifest/template descriptor, never 100 full metadata rows in one control.
          exactObject(delta, ["cardId", "card", "index", "snapshot"]);
          entityId(delta.cardId);
          next.projection.cards = next.projection.cards.filter(
            (card) => card.cardId !== delta.cardId,
          ); // card is the previous visible version.
          if (delta.card !== null) {
            requireCondition(
              delta.card.cardId === delta.cardId &&
                delta.snapshot?.hash === delta.card.templateSnapshotHash,
              "SYNC",
            );
            integer(delta.index, 0, next.projection.cards.length);
            next.projection.cards.splice(delta.index, 0, delta.card);
            if (
              !next.projection.snapshots.some((snapshot) => snapshot.hash === delta.snapshot.hash)
            )
              next.projection.snapshots.push(delta.snapshot);
          } else requireCondition(delta.snapshot === null, "SYNC");
          next.projection.snapshots = next.projection.snapshots.filter((snapshot) =>
            next.projection.cards.some((card) => card.templateSnapshotHash === snapshot.hash),
          ); // snapshot/card release unreferenced manifests.
        }
        next.projection.cardPermissionRevision = change.cardPermissionRevision;
      } else if (Object.hasOwn(change, "fog")) {
        exactObject(change, ["fog", "tokens", "objects", "tokenCards"]);
        if (next.projection.currentScene) Object.assign(next.projection.currentScene, change);
        else
          requireCondition(
            change.fog === null &&
              change.tokens === null &&
              change.objects === null &&
              change.tokenCards === null,
            "SYNC",
          );
      } else if (Object.hasOwn(change, "objects")) {
        exactObject(change, ["objects"]);
        if (next.projection.currentScene) next.projection.currentScene.objects = change.objects;
        else requireCondition(change.objects === null, "SYNC");
      } else if (Object.hasOwn(change, "tokens")) {
        exactObject(change, ["tokens", "tokenCards"]);
        if (next.projection.currentScene) {
          next.projection.currentScene.tokens = change.tokens;
          next.projection.currentScene.tokenCards = change.tokenCards;
        } else requireCondition(change.tokens === null, "SYNC");
      } else if (Object.hasOwn(change, "scenes")) {
        exactObject(change, ["scenes", "catalogRevision", "navigation", "currentScene"]);
        next.projection.scenes = change.scenes;
        next.projection.catalogRevision = change.catalogRevision;
        next.projection.navigation = change.navigation;
        next.projection.currentScene = change.currentScene;
      } else if (Object.hasOwn(change, "chat")) {
        exactObject(change, ["chat"]);
        validateChatEntry(change.chat);
        requireCondition(
          change.chat.revision === nextRevision(current.projection.histories.chat.revision),
          "SYNC",
        );
        next.projection.histories.chat = {
          revision: change.chat.revision,
          entries: [...current.projection.histories.chat.entries, change.chat].slice(
            -LIMITS.chatHistory,
          ),
        };
      } else if (Object.hasOwn(change, "roll")) {
        exactObject(change, ["roll", "rollRevision", "retainedRollIds"]);
        validateRollResult(change.roll);
        requireCondition(
          change.rollRevision === nextRevision(current.projection.histories.rolls.revision),
          "SYNC",
        );
        requireCondition(
          Array.isArray(change.retainedRollIds) &&
            change.retainedRollIds.length > 0 &&
            change.retainedRollIds.at(-1) === change.roll.rollId &&
            change.retainedRollIds.length <= LIMITS.diceHistory &&
            new Set(change.retainedRollIds).size === change.retainedRollIds.length,
          "SYNC",
        );
        const entries = [...current.projection.histories.rolls.entries, change.roll].filter(
          (entry) => change.retainedRollIds.includes(entry.rollId),
        ); // entry survives only if still retained by GM's mixed ring.
        requireCondition(
          entries.length === change.retainedRollIds.length &&
            entries.every((entry, index) => entry.rollId === change.retainedRollIds[index]),
          "SYNC",
        ); // entry/index verify authoritative order without accepting unknown identities.
        next.projection.histories.rolls = { revision: change.rollRevision, entries };
      } else {
        exactObject(change, ["settings", "settingsRevision"]);
        next.projection.settings = change.settings;
        next.projection.settingsRevision = change.settingsRevision;
      }
      next.sequence = message.sequence;
      this.client.snapshot = validateSnapshot(next, this.roomId);
      if (message.replay)
        this.client.channel.send({ type: "event.ack", sequence: message.sequence });
    } else if (message.type === "joined") {
      exactObject(message, ["type", "sequence"]);
      requireCondition(
        this.phase === "ack" && this.client.snapshot?.sequence === message.sequence,
        "SYNC",
      );
      this.phase = "ready";
      for (const pending of this.requests.values()) {
        // A small command receipt may precede the final snapshot ACK. Validate at the ready barrier.
        if (pending.deferredReceipt) {
          requireCondition(
            pending.input.command.worldId === this.client.snapshot.projection.worldId &&
              pending.input.command.generation === this.client.snapshot.projection.generation,
            "SYNC",
          );
          this.receive(pending.deferredReceipt);
        }
      }
      return true;
    } else if (message.type === "reset") {
      exactObject(message, ["type"]);
      this.resetSerial = String(BigInt(this.resetSerial) + 1n);
      this.stage?.bytes.fill(0);
      this.stage = null;
      this.client.snapshot = null;
      this.phase = "snapshot";
      this.resyncs = 0;
      this.rejectPending("STALE");
      this.lifecycle.emit({ type: "reset" });
    } else if (message.type === "result") {
      exactObject(message, [
        "type",
        "requestId",
        ...(Object.hasOwn(message, "error") ? ["error"] : ["result"]),
      ]);
      entityId(message.requestId);
      const pending = this.requests.get(message.requestId); // Stale receipt after reset/timeout cannot resurrect work.
      if (!pending) return false;
      if (pending.type === "command" && this.phase !== "ready") {
        requireCondition(!pending.deferredReceipt, "SYNC");
        pending.deferredReceipt = message; // At most one bounded response per already-admitted command.
        clearTimeout(pending.timer);
        pending.timer = setTimeout(() => {
          this.requests.delete(message.requestId);
          pending.reject(new DomainError("SYNC"));
        }, LIMITS.joinTimeoutMs); // Bound the wait for this already received outcome's replacement snapshot.
        return false;
      }
      if (message.error) {
        exactObject(message.error, ["code", "textId", "params"]);
        const allowed = [
          "INVALID",
          "CAPACITY",
          "VERSION",
          "STALE",
          "FORBIDDEN",
          "AUTH",
          "CONFLICT",
          "DEDUP_FULL",
          "NOT_FOUND",
          "INTEGRITY",
          "CHAT_RATE",
          "FORMULA_DIV_ZERO",
          "FORMULA_NONFINITE",
          "FORMULA_DEPENDENCY",
          "FORMULA_BUDGET",
          "ROLL_RANGE",
          "BUSY",
          "CARD_TEMPLATE",
          "CARD_IMAGE_BUDGET",
          "OBJECT_NO_MAP",
          "OBJECT_FIT",
          "OBJECT_LIMIT",
          "TOKEN_NO_MAP",
          "TOKEN_DUPLICATE",
          "TOKEN_LOCATE",
          "TOKEN_FIT",
          "TOKEN_CARD_FIT",
          "HEALTH_UNAVAILABLE",
          "STATUS_UNAVAILABLE",
          "STATUS_DUPLICATE",
          "STATUS_LIMIT",
          "OPERATION_LOCKED",
          "OPERATION_EXPIRED",
          "IMAGE_FORMAT",
          "IMAGE_LIMIT",
          "IMAGE_CORRUPT",
          "IMAGE_ANIMATED",
          "IMAGE_TIMEOUT",
          "IMAGE_MISSING",
          "IO",
          "PATH",
          "IMAGE_BUDGET",
          "DISTANCE",
        ]; // No remote text IDs become UI markup or translations.
        pending.reject(
          new DomainError(
            allowed.includes(message.error.code) ||
              (pending.type === "tools" && message.error.code === "RATE")
              ? message.error.code
              : "SYNC", // A tool sample rejected by the GM throttle has a known outcome.
            message.error.code === "TOKEN_CARD_FIT" ? { scenes: "" } : {},
          ),
        );
      } else {
        if (pending.type === "scene.configuration") {
          try {
            validateSceneConfiguration(
              message.result,
              pending.input,
              this.client.snapshot?.projection,
            );
          } catch (error) {
            pending.reject(error); // Invalid configuration fails this scene request, not unrelated room/chat traffic.
            this.requests.delete(message.requestId);
            clearTimeout(pending.timer);
            return false;
          }
        } else if (pending.type === "scene.report" || pending.type === "tools") {
          exactObject(message.result, ["accepted"]);
          requireCondition(message.result.accepted === true, "SYNC");
        } else if (["card.command.begin", "card.upload.begin"].includes(pending.type)) {
          exactObject(message.result, ["uploadId"]);
          entityId(message.result.uploadId);
        } else if (["card.command.chunk", "card.upload.chunk"].includes(pending.type)) {
          exactObject(message.result, ["offset"]);
          integer(message.result.offset, 1, CARD_FILE_BYTES);
        } else if (["card.command.cancel", "card.upload.cancel"].includes(pending.type)) {
          exactObject(message.result, ["cancelled"]);
          requireCondition(message.result.cancelled === true);
        } else if (pending.type === "rotate") {
          exactObject(message.result, ["windowId"]);
          entityId(message.result.windowId);
          requireCondition(this.client.snapshot, "SYNC");
          this.client.snapshot.windowId = message.result.windowId;
        } else {
          exactObject(message.result, ["result", "sequence"]);
          revision(message.result.sequence);
          exactObject(message.result.result, [
            "commandId",
            "revision",
            "bytes",
            "nearCapacity",
            ...(Object.hasOwn(message.result.result, "cardId") ? ["cardId"] : []),
            ...(Object.hasOwn(message.result.result, "imageError") ? ["imageError"] : []),
            ...(Object.hasOwn(message.result.result, "objectId") ? ["objectId"] : []),
            ...(Object.hasOwn(message.result.result, "tokenId") ? ["tokenId"] : []),
            ...(Object.hasOwn(message.result.result, "position") ? ["position"] : []),
            ...(["token.lock", "object.lock"].includes(pending.input.command?.kind)
              ? ["lockId", "leaseMs"]
              : []),
            ...(pending.input.command?.kind === "token.health" ? ["health"] : []),
          ]);
          if (["token.lock", "object.lock"].includes(pending.input.command?.kind)) {
            entityId(message.result.result.lockId);
            requireCondition(message.result.result.leaseMs === OPERATION.leaseMs, "SYNC");
          }
          if (pending.input.command?.kind === "token.health") {
            const health = message.result.result.health; // Caller-only derived values; never a broadcast history entry.
            exactObject(health, ["amount", "values", "overMaximum"]);
            integer(health.amount, LIMITS.integerMin, LIMITS.integerMax);
            requireCondition(typeof health.overMaximum === "boolean", "SYNC");
            validateHealthView({ values: health.values, errors: [] });
            requireCondition(
              Object.hasOwn(health.values, "hp") && Object.hasOwn(health.values, "maxHp"),
              "SYNC",
            );
          }
          if (Object.hasOwn(message.result.result, "objectId")) {
            requireCondition(pending.input.command.kind.startsWith("object."), "SYNC");
            entityId(message.result.result.objectId);
          }
          if (Object.hasOwn(message.result.result, "tokenId")) {
            requireCondition(pending.input.command.kind.startsWith("token."), "SYNC");
            entityId(message.result.result.tokenId);
          }
          if (Object.hasOwn(message.result.result, "position")) {
            requireCondition(pending.input.command.kind === "token.find", "SYNC");
            const position = message.result.result.position; // Server-projected find result; no arbitrary extra fields accepted.
            exactObject(position, ["x", "y", "floor"]);
            integer(position.floor, LIMITS.floorMin, LIMITS.floorMax);
            for (const coordinate of [position.x, position.y])
              requireCondition(
                Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= LIMITS.gridSize,
                "SYNC",
              ); // coordinate is an occupied square center in grid units.
          }
          if (Object.hasOwn(message.result.result, "cardId"))
            entityId(message.result.result.cardId);
          entityId(message.result.result.commandId);
          revision(message.result.result.revision);
          integer(message.result.result.bytes, 0, Number.MAX_SAFE_INTEGER);
          requireCondition(typeof message.result.result.nearCapacity === "boolean", "SYNC");
          if (message.result.result.imageError) {
            exactObject(message.result.result.imageError, ["code", "textId", "params"]);
            requireCondition(
              typeof message.result.result.imageError.code === "string" &&
                message.result.result.imageError.textId ===
                  `error.${message.result.result.imageError.code}`,
            );
          }
        }
        pending.resolve(message.result);
      }
      this.requests.delete(message.requestId);
      clearTimeout(pending.timer);
    } else {
      exactObject(message, ["type"]);
      requireCondition(message.type === "pong", "SYNC");
    }
    return false;
  }
  /** @param {string} type Explicit operation. @param {object} input Exact domain request. @param {AbortSignal} signal Optional scene/HTTP lifetime. */
  request(type, input, signal, bytes) {
    requireCondition(!signal?.aborted, "CANCELLED");
    requireCondition(this.phase === "ready" && this.client.joined, "SYNC");
    requireCondition(
      this.requests.size < SYNC.pendingRequests && (type !== "rotate" || this.requests.size === 0),
      "BUSY",
    );
    const requestId = randomUUID(); // Correlates receipt only, never authorizes a role.
    return new Promise((resolve, reject) => {
      // resolve/reject belong only to this bounded pending operation.
      const timer = setTimeout(() => {
        this.requests.get(requestId)?.reject(new DomainError("SYNC"));
        this.requests.delete(requestId);
      }, SYNC.requestMs); // Outcome may be unknown; caller retries the SAME commandId/window.
      const abort = () => {
        clearTimeout(this.requests.get(requestId)?.timer);
        this.requests.delete(requestId);
        reject(new DomainError("CANCELLED"));
      }; // Cancellation forgets the nonce; late receipts cannot restore it.
      const settle = (callback, value) => {
        signal?.removeEventListener("abort", abort);
        callback(value);
      }; // callback/value settle and detach one optional scene cancellation listener.
      signal?.addEventListener("abort", abort, { once: true });
      this.requests.set(requestId, {
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
        timer,
        type,
        input,
      }); // value/error are one validated receipt or stable failure.
      try {
        if (bytes) this.client.channel.sendBinary({ type, requestId, input }, bytes);
        else this.client.channel.send({ type, requestId, input });
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.requests.delete(requestId);
        reject(error);
      }
    });
  }
  /** @param {string} code Stable reason shared by canceled pending operations.
   * @param {boolean} keepCommands Preserve only same-world command receipts during snapshot replacement. */
  rejectPending(code, keepCommands = false) {
    for (const [id, pending] of this.requests) {
      // id identifies the individual waiter; keepCommands applies only to a snapshot, never reset/disconnect.
      if (keepCommands && pending.type === "command") continue;
      clearTimeout(pending.timer);
      pending.reject(new DomainError(code));
      this.requests.delete(id);
    } // pending owns exactly one promise/timer.
  }
  /** Idempotent disconnection release; no persistence or automatic reconnect. */
  close() {
    if (this.phase === "closed") return;
    this.stage?.bytes.fill(0);
    this.stage = null;
    this.client.snapshot = null;
    this.phase = "closed";
    this.rejectPending("DISCONNECTED");
    this.lifecycle.emit({ type: "close" });
  }
}
