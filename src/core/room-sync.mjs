import { randomUUID, createHash } from "node:crypto";
import { SYNC } from "../shared/sync-policy.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { ROOM } from "../shared/room-protocol.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, entityId, integer, revision, nextRevision } from "../shared/validation.mjs";
import { requireCondition, publicError } from "../shared/errors.mjs";
import { RoomLifecycle } from "./room-lifecycle.mjs";
import { SCENE_COMMANDS } from "./scene-directory.mjs";
import { OBJECT_COMMANDS } from "./scene-objects.mjs";
import { TOKEN_COMMANDS } from "./tokens.mjs";
import { CARD_COMMANDS } from "./cards.mjs";
import { CardCommandTransfer } from "./card-command-transfer.mjs";

/** One ordered publication boundary for the GM UI and all authenticated TLS peers.
 * Commands validate and commit synchronously; recipient projection is produced only afterward.
 */
export class RoomSync {
  /** @param {object} host Owning RoomHost; never supplied by browser or wire. */
  constructor(host) {
    this.host = host; // Sole authority/transport owner.
    this.sequence = "1"; // Room-wide lossless event order; independent of entity revisions.
    this.windows = new Map(); // Per-connection dedup window, never derived from a name/IP.
    this.lifecycle = new RoomLifecycle(); // Future features register disconnect/reset/close release here.
    this.cardCommands = new CardCommandTransfer(this); // Bounded large-field upload owner.
    this.lifecycle.register((event) =>
      event.type === "disconnect"
        ? this.cardCommands.release(event.connectionId)
        : this.cardCommands.clear(),
    ); // event cancels every obsolete stage synchronously.
    this.lifecycle.register((event) => {
      // event is emitted only by the owner; disconnected senders lose throttle state, not retained public history.
      if (event.type === "disconnect") this.host.authority.chat.disconnect(event.connectionId);
      else {
        this.host.authority.chat.clear();
        this.host.authority.rolls.clear();
      }
    });
  }
  /** @param {object} session Authenticated capability. */
  window(session) {
    this.host.authority.authenticated(session);
    if (!this.windows.has(session.connectionId))
      this.windows.set(session.connectionId, randomUUID());
    return this.windows.get(session.connectionId);
  }
  /** @param {object} session Authenticated caller. @param {object} input Exact same local/remote command envelope. */
  command(session, input, template, large = false) {
    exactObject(input, ["windowId", "command"]);
    requireCondition(input.windowId === this.window(session), "STALE");
    const next = nextRevision(this.sequence); // Sequence overflow cannot occur after committing a mutation.
    if (
      TOKEN_COMMANDS.includes(input.command.kind) &&
      input.command.kind !== "token.find" &&
      session.role === "pl"
    )
      requireCondition(this.host.loading.interactive(session), "STALE");
    if (input.command.kind === "fog.edit") {
      requireCondition(session.role === "gm", "FORBIDDEN");
      requireCondition(this.host.loading.interactive(session), "STALE");
    }
    if (OBJECT_COMMANDS.includes(input.command.kind)) {
      if (input.command.kind === "object.create")
        requireCondition(session.role === "gm", "FORBIDDEN");
      requireCondition(this.host.loading.interactive(session), "STALE");
    }
    const before = this.host.authority.commitSerial; // Explicit commit receipt also supports future memory-only history commands.
    const result = this.host.authority.execute(
      session,
      JSON.stringify(input.command),
      template,
      large,
    ); // Local-only template/staged-name capability.
    this.cardCommands.observe();
    this.host.uploads?.observe(); // Permission commits immediately cancel reverse uploads and native workers.
    this.host.options.cardContent?.observe(this.host); // Local GM native jobs obey the same authority cancellation, independent of HTTP polling.
    if (
      before !== this.host.authority.commitSerial &&
      !(["dice.roll", "card.roll"].includes(input.command.kind) && input.command.payload.secret)
    )
      this.publish(input.command.kind, next, result.cardId, session); // Secret rolls create no PL event, journal entry or room-sequence gap.
    return { result, sequence: this.sequence };
  }
  /** Explicit bounded-ledger rollover: stale-window commands can never execute again.
   * @param {object} session Capability. @param {object} input Expected current window.
   */
  rotate(session, input) {
    exactObject(input, ["windowId"]);
    requireCondition(input.windowId === this.window(session), "STALE");
    this.host.authority.authenticated(session).commands.clear();
    this.windows.set(session.connectionId, randomUUID());
    return { windowId: this.window(session) };
  }
  /** @param {string} kind Committed mutation category. @param {string} next Prevalidated next event sequence.
   * @param {string} cardId Optional changed card handle. @param {object} actor Authenticated initiator for caller-only navigation. */
  publish(kind = "participants", next = nextRevision(this.sequence), cardId, actor) {
    this.host.resources?.observe(); // Closure, visibility/fog, content and navigation changes revoke unfinished explicit saves immediately.
    this.host.tools?.observe(); // Permission/navigation changes remove obsolete previews before the next local poll.
    requireCondition(
      [
        "participants",
        "icons.refresh",
        ...SCENE_COMMANDS,
        ...CARD_COMMANDS,
        ...TOKEN_COMMANDS,
        ...OBJECT_COMMANDS,
        "fog.edit",
        "room.settings",
        "chat.send",
        "dice.roll",
      ].includes(kind),
    ); // Explicit recipient event schemas.
    this.sequence = next;
    for (const record of this.host.records.values()) {
      // record holds one bounded replay/outgoing queue; failures affect only that connection.
      if (!record.session) continue;
      try {
        const snapshot = this.host.snapshot(record.session); // Recipient projection excludes secrets before serialization.
        const card = snapshot.projection.cards.find((item) => item.cardId === cardId); // item/card resolve only the permitted changed manifest.
        const cardChange =
          card || record.cardIds?.has(cardId)
            ? {
                cardId,
                card: card ?? null,
                index: card ? snapshot.projection.cards.indexOf(card) : 0,
                snapshot: card
                  ? snapshot.projection.snapshots.find(
                      (item) => item.hash === card.templateSnapshotHash,
                    )
                  : null,
              }
            : null; // Invisible creates/edits reveal neither ID nor template.
        record.cardIds = new Set(snapshot.projection.cards.map((item) => item.cardId)); // item tracks only identities already published to this receiver.
        const change =
          kind === "fog.edit"
            ? {
                fog: snapshot.projection.currentScene?.fog ?? null,
                tokens: snapshot.projection.currentScene?.tokens ?? null,
                objects: snapshot.projection.currentScene?.objects ?? null,
                tokenCards: snapshot.projection.currentScene?.tokenCards ?? null,
              }
            : kind === "participants" ||
                (["scene.enter", "scene.leave"].includes(kind) && actor && record.session !== actor)
              ? { participants: snapshot.participants }
              : (CARD_COMMANDS.includes(kind) && kind !== "card.roll") || kind === "token.health"
                ? {
                    cardChange,
                    cardPermissionRevision: snapshot.projection.cardPermissionRevision,
                    tokens: snapshot.projection.currentScene?.tokens ?? null,
                    tokenCards: snapshot.projection.currentScene?.tokenCards ?? null,
                  }
                : OBJECT_COMMANDS.includes(kind)
                  ? { objects: snapshot.projection.currentScene?.objects ?? null }
                  : TOKEN_COMMANDS.includes(kind)
                    ? {
                        tokens: snapshot.projection.currentScene?.tokens ?? null,
                        tokenCards: snapshot.projection.currentScene?.tokenCards ?? null,
                      }
                    : SCENE_COMMANDS.includes(kind)
                      ? {
                          scenes: snapshot.projection.scenes,
                          catalogRevision: snapshot.projection.catalogRevision,
                          navigation: snapshot.projection.navigation,
                          currentScene: snapshot.projection.currentScene,
                        }
                      : kind === "chat.send"
                        ? { chat: this.host.authority.chat.latest }
                        : ["dice.roll", "card.roll"].includes(kind)
                          ? {
                              roll: this.host.authority.rolls.latest,
                              rollRevision: snapshot.projection.histories.rolls.revision,
                              retainedRollIds: snapshot.projection.histories.rolls.entries.map(
                                (entry) => entry.rollId,
                              ),
                            } // entry contributes only opaque public IDs; full 500-result bodies would exceed the control frame.
                          : kind === "icons.refresh"
                            ? {
                                statusLibrary: snapshot.projection.statusLibrary,
                                statusLibraryRevision: snapshot.projection.statusLibraryRevision,
                              } // Only public types and their cursor change in the current world.
                            : {
                                settings: snapshot.projection.settings,
                                settingsRevision: snapshot.projection.settingsRevision,
                              }; // Explicit future feature event dispatch point.
        const event = {
          type: "event",
          sequence: this.sequence,
          worldId: snapshot.projection.worldId,
          generation: snapshot.projection.generation,
          change,
        }; // Every peer receives an ordered event, even for invisible scene mutations.
        const eventBytes = Buffer.byteLength(JSON.stringify(event)); // Replayed events must also fit a control frame.
        if (record.ready && eventBytes > LIMITS.controlBytes) {
          record.syncAttempts = 0;
          this.begin(record); // Large complete scene geometry uses the existing bounded snapshot stream, never an oversized control frame.
        } else if (record.ready) record.channel.send(event);
        else if (record.sync && !record.sync.overflow) {
          record.sync.journal.push(event);
          record.sync.journalBytes += eventBytes;
          if (
            eventBytes + Buffer.byteLength(',"replay":true') > LIMITS.controlBytes ||
            record.sync.journal.length > SYNC.journalEntries ||
            record.sync.journalBytes > SYNC.journalBytes
          ) {
            record.sync.journal = [];
            record.sync.journalBytes = 0;
            record.sync.overflow = true;
          }
        }
      } catch {
        record.socket.destroy();
      }
    }
    this.host.tools?.publish(); // Settings and recipient navigation changes refresh the small transient projection after the ordered event.
  }
  /** Capture immutable snapshot/baseline before sending any bytes. One chunk in flight per PL.
   * @param {object} record Authenticated peer. */
  begin(record) {
    // Backpressure legitimate large edits and online resets before allocating the next snapshot.
    // Keep one receiver token in reserve for network jitter. The deadline field owns a single
    // wakeup per connection; reset replaces it and disconnect clears it along with the socket.
    const now = performance.now(); // Local monotonic time, independent of the remote clock.
    const interval = ROOM.secondMs / SECURITY.syncRefillPerSecond;
    const waitMs = (record.nextSnapshot ?? now) - now - (SECURITY.syncStarts - 2) * interval;
    if (waitMs > 0) {
      record.sync?.bytes.fill(0);
      record.sync = null;
      if (record.phase !== "waiting") record.channel.send({ type: "sync.wait" });
      record.phase = "waiting";
      record.ready = false;
      clearTimeout(record.deadline);
      record.deadline = setTimeout(() => {
        try {
          this.begin(record);
        } catch {
          record.socket.destroy();
        }
      }, Math.ceil(waitMs));
      return;
    }
    record.nextSnapshot = Math.max(now, record.nextSnapshot ?? now) + interval;
    record.syncAttempts = (record.syncAttempts ?? 0) + 1;
    requireCondition(record.syncAttempts <= SYNC.attempts, "SYNC");
    record.sync?.bytes.fill(0);
    record.ready = false;
    record.phase = "snapshot";
    record.toolsSignature = undefined; // The replica discards its transient projection on sync.begin.
    if (this.host.tools?.removeOwner(record.session.connectionId, "measure"))
      this.host.tools.publish(); // This player's held gesture ends at the readiness barrier.
    const snapshot = this.host.snapshot(record.session); // Capture one immutable baseline and its authorized card identities.
    record.cardIds = new Set((snapshot.projection.cards ?? []).map((card) => card.cardId)); // Malformed remote-snapshot fault fixtures must still reach the receiving validator, which reports SYNC.
    const bytes = Buffer.from(JSON.stringify(snapshot)); // At most one bounded staged snapshot per PL.
    requireCondition(bytes.length <= SYNC.snapshotBytes, "CAPACITY");
    record.sync = {
      id: randomUUID(),
      bytes,
      offset: 0,
      sequence: this.sequence,
      journal: [],
      journalBytes: 0,
      overflow: false,
      ended: false,
    };
    record.channel.maximum = LIMITS.controlBytes;
    record.channel.rateMaximum = SYNC.framesPerSecond;
    clearTimeout(record.deadline);
    record.deadline = setTimeout(
      () => record.socket.destroy(),
      this.host.options.authenticationTimeoutMs ?? LIMITS.joinTimeoutMs,
    );
    record.channel.send({
      type: "sync.begin",
      syncId: record.sync.id,
      totalBytes: bytes.length,
      hash: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  /** @param {object} record Bound transport identity. @param {object} message Strict incoming control. */
  receive(record, message) {
    if (message.type === "card.permissionsApplied") {
      exactObject(message, ["type", "worldId", "generation", "revision"]);
      entityId(message.worldId);
      revision(message.generation);
      revision(message.revision);
      if (message.worldId !== this.host.authority.worldId) return; // Reset can overtake a legitimate old-world acknowledgement.
      requireCondition(
        message.generation === this.host.authority.generation &&
          BigInt(message.revision) <= BigInt(this.host.authority.cards.permissionRevision),
        "STALE",
      );
      if (record.ready) record.cardPermissionApplied = message.revision; // Same-world resynchronization may overtake a report; it never grants permissions or delays enforcement.
      return;
    }
    if (
      record.retiredSyncIds?.includes(message.syncId) &&
      ["sync.ack", "ready"].includes(message.type)
    ) {
      exactObject(message, ["type", "syncId", message.type === "sync.ack" ? "offset" : "sequence"]);
      if (message.type === "sync.ack") integer(message.offset, 0, SYNC.snapshotBytes);
      else revision(message.sequence);
      return; // Reset may overtake a valid old stream ACK; it cannot authorize new-world work.
    }
    if (message.type === "event.ack" && record.resetSequence) {
      exactObject(message, ["type", "sequence"]);
      revision(message.sequence);
      if (BigInt(message.sequence) <= BigInt(record.resetSequence)) return; // Old-world replay ACK has no effects after reset.
    }
    if (
      !record.ready &&
      record.member &&
      [
        "command",
        "rotate",
        "tools",
        "scene.configuration",
        "scene.report",
        "card.command.begin",
        "card.command.chunk",
        "card.command.finish",
        "card.command.cancel",
        "ping",
        "resync",
      ].includes(message.type)
    ) {
      record.staleControls = (record.staleControls ?? 0) + 1;
      requireCondition(record.staleControls <= SYNC.pendingRequests, "BUSY");
      if (
        ["command", "rotate", "tools", "scene.configuration", "scene.report"].includes(
          message.type,
        ) ||
        message.type.startsWith("card.command.")
      ) {
        exactObject(message, ["type", "requestId", "input"]);
        entityId(message.requestId);
        record.channel.send({
          type: "result",
          requestId: message.requestId,
          error: { code: "STALE", textId: "error.STALE", params: {} },
        });
      } else exactObject(message, ["type"]);
      return; // The bounded receipt also covers work overtaken by same-world resynchronization.
    }
    if (record.phase === "snapshot") {
      if (message.type === "sync.ack") {
        exactObject(message, ["type", "syncId", "offset"]);
        requireCondition(
          message.syncId === record.sync.id &&
            message.offset === record.sync.offset &&
            !record.sync.ended,
          "SYNC",
        );
        const end = Math.min(record.sync.offset + SYNC.chunkBytes, record.sync.bytes.length); // Next contiguous segment only.
        if (end === record.sync.offset) {
          record.sync.ended = true;
          record.channel.send({ type: "sync.end", syncId: record.sync.id });
        } else {
          record.channel.send({
            type: "sync.chunk",
            syncId: record.sync.id,
            offset: record.sync.offset,
            data: record.sync.bytes.subarray(record.sync.offset, end).toString("base64"),
          });
          record.sync.offset = end;
        }
      } else {
        exactObject(message, ["type", "syncId", "sequence"]);
        requireCondition(
          message.type === "ready" &&
            message.syncId === record.sync.id &&
            message.sequence === record.sync.sequence &&
            record.sync.ended,
          "SYNC",
        );
        if (record.sync.overflow) {
          this.begin(record);
          return;
        }
        // Replay is acknowledged one event at a time to keep even the catch-up burst below the socket queue ceiling.
        record.phase = "replay";
        this.replay(record);
      }
      return;
    }
    if (record.phase === "replay") {
      exactObject(message, ["type", "sequence"]);
      requireCondition(
        message.type === "event.ack" && message.sequence === record.replaySequence,
        "SYNC",
      );
      this.replay(record);
      return;
    }
    requireCondition(record.ready, "SYNC");
    if (message.type === "ping") {
      exactObject(message, ["type"]);
      record.channel.send({ type: "pong" });
    } else if (message.type === "resync") {
      exactObject(message, ["type"]);
      this.begin(record);
    } else {
      exactObject(message, ["type", "requestId", "input"]);
      entityId(message.requestId);
      requireCondition(
        [
          "command",
          "rotate",
          "tools",
          "scene.configuration",
          "scene.report",
          "card.command.begin",
          "card.command.chunk",
          "card.command.finish",
          "card.command.cancel",
        ].includes(message.type),
      );
      try {
        const result =
          message.type === "tools"
            ? this.host.tools.receive(record.session, message.input)
            : message.type.startsWith("card.command.")
              ? this.cardCommands.receive(record.session, message.type, message.input)
              : message.type === "scene.configuration"
                ? this.host.loading.configuration(record.session, message.input)
                : message.type === "scene.report"
                  ? this.host.loading.report(record.session, message.input)
                  : message.type === "command"
                    ? this.command(record.session, message.input)
                    : this.rotate(record.session, message.input); // Wire cannot nominate another session or role.
        record.channel.send({ type: "result", requestId: message.requestId, result });
      } catch (error) {
        record.channel.send({
          type: "result",
          requestId: message.requestId,
          error:
            error.code === "TOKEN_CARD_FIT"
              ? { code: "TOKEN_CARD_FIT", textId: "error.TOKEN_CARD_FIT", params: { scenes: "" } }
              : publicError(error), // Hidden scene names are GM-only diagnostics.
        }); // Stable sanitized failure leaves shared state intact.
      }
    }
  }
  /** @param {object} record Peer catching up from its immutable baseline. */
  replay(record) {
    if (record.sync.overflow) {
      this.begin(record);
      return;
    }
    const event = record.sync.journal.shift(); // At most one unacknowledged replay event.
    if (event) {
      record.sync.journalBytes -= Buffer.byteLength(JSON.stringify(event));
      record.replaySequence = event.sequence;
      record.channel.send({ ...event, replay: true });
      return;
    }
    record.sync.bytes.fill(0);
    record.sync = null;
    record.ready = true;
    record.channel.binaryReceive = (metadata, bytes) => {
      // metadata/bytes are accepted only after authenticated join; pre-login retains its original 16KB/non-binary admission.
      requireCondition(metadata.type === "card.upload.chunk", "FORBIDDEN");
      void this.host.uploads.receive(record, metadata, bytes);
    };
    if (!record.member)
      record.channel.socket.setTimeout(ROOM.idleTimeoutMs, () => record.socket.destroy());
    record.member = true; // Install the idle listener just once for this authenticated socket.
    this.host.authority.authenticated(record.session).sceneOnline = true;
    record.staleControls = 0;
    record.phase = "ready";
    clearTimeout(record.deadline);
    record.channel.rateMaximum = ROOM.controlsPerSecond;
    record.channel.messages = 0;
    record.channel.send({ type: "joined", sequence: this.sequence });
    this.publish();
  }
  /** @param {object} session Leaving capability. */
  disconnect(session) {
    this.windows.delete(session.connectionId);
    this.lifecycle.emit({ type: "disconnect", connectionId: session.connectionId });
    if (!this.host.closed) this.publish("object.grant"); // Refresh surviving GM grant lists without reloading map configuration.
  }
  /** Transactional trusted load entry; chapter32 supplies validated file UI.
   * @param {object} next Proposed complete persistent world. @param {StatusIconLibrary} icons Optional prevalidated replacement catalog owned by Loads. */
  reset(next, icons) {
    const sequence = nextRevision(this.sequence); // Validate before authority commit/cleanup.
    this.host.authority.reset(this.host.gm, next);
    if (icons) this.host.replaceIcons(icons); // All consumers see the new library before lifecycle hooks and bootstrap.
    this.sequence = sequence;
    this.windows.clear();
    this.lifecycle.emit({
      type: "reset",
      worldId: this.host.authority.worldId,
      generation: this.host.authority.generation,
    });
    for (const record of this.host.records.values()) {
      // record retains its authenticated identity/socket; old-world state is immediately discarded.
      if (!record.session) continue;
      try {
        record.retiredSyncIds = [
          ...(record.retiredSyncIds ?? []),
          ...(record.sync ? [record.sync.id] : []),
        ].slice(-SYNC.attempts);
        record.resetSequence = sequence;
        record.channel.send({ type: "reset" });
        record.syncAttempts = 0;
        this.begin(record);
      } catch {
        record.socket.destroy();
      }
    }
  }
}
