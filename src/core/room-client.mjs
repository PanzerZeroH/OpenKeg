import { ReceivedImages } from "./received-images.mjs";
import { connectPinned } from "./tls-channel.mjs";
import { validatePlayerExport } from "../shared/exports.mjs";
import { MusicReceiver } from "./music-transport.mjs";
import { RoomChannel } from "./room-channel.mjs";
import { RoomReplica } from "./room-replica.mjs";
import { SYNC } from "../shared/sync-policy.mjs";
import { ROOM } from "../shared/room-protocol.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject, parseJson } from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { ResourceReceiver } from "./resource-receiver.mjs";
import { validatePlayerImage } from "./scene-images.mjs";
import { StatusIconReceiver } from "./status-icon-receiver.mjs";
import { validateToolState } from "../shared/scene-tools.mjs";
import { validatePlayerIcon } from "./status-icons.mjs";
import { validatePlayerObject } from "./object-images.mjs";
import { validatePlayerToken } from "./token-images.mjs";
import { validatePlayerCard } from "../shared/cards.mjs";

/** Public codes accepted from a remote GM; unknown remote strings never become UI IDs. */
const REMOTE_ERRORS = new Set([
  "VERSION",
  "ROOM_CLOSED",
  "ROOM_FULL",
  "THROTTLED",
  "BUSY",
  "PASSWORD",
  "INVALID",
  "CAPACITY",
  "NETWORK",
  "PASSWORD_FORMAT",
  "CANCELLED",
]);

/** @param {unknown} error Native transport error or stable domain error. */
export function networkError(error) {
  if (error instanceof DomainError) return error;
  if (["ENOTFOUND", "EAI_AGAIN"].includes(error?.code)) return new DomainError("RESOLVE");
  if (
    ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"].includes(error?.code)
  )
    return new DomainError("UNREACHABLE");
  return new DomainError("NETWORK");
}

/** Single pinned room connection; core memory only, never browser-to-remote TLS. */
export class RoomClient {
  /** @param {Function} onDisconnect Core state invalidation callback. */
  constructor(onDisconnect, security) {
    this.security = security; // Local-only incident sink; never accepted from GM.
    this.onDisconnect = onDisconnect; // Caller removes stale role and snapshot on unexpected loss.
    this.snapshot = null; // Validated current safe room projection only.
    this.closed = false; // Suppresses late join after cancel.
    this.joined = false; // True only after snapshot validation and GM ready acknowledgement.
  }
  /** @param {object} endpoint Parsed direct endpoint. @param {object} credentials Transient password/displayName.
   * @param {AbortSignal} signal Whole-attempt timeout/cancellation, covering TLS through initial sync.
   * @param {Function} onVerified Releases the short candidate deadline only after TLS pin verification.
   */
  async join(endpoint, credentials, signal, onVerified = () => {}) {
    try {
      this.socket = await connectPinned({ ...endpoint, signal });
    } catch (error) {
      throw error.code === "AUTH" ? new DomainError("PIN") : networkError(error);
    } // error is before sending credentials.
    requireCondition(!signal.aborted && !this.closed, "CANCELLED");
    onVerified(); // Release only the candidate dial budget; whole-join cancellation remains active.
    await new Promise((resolve, reject) => {
      // resolve only after initial state; reject discards failed connection.
      let phase = "snapshot"; // Strict bootstrap response ordering.
      this.replica = new RoomReplica(this, endpoint.roomId);
      const abort = () => this.socket.destroy(); // Cancellation remains active after pinned handshake.
      signal.addEventListener("abort", abort, { once: true });
      this.socket.once("close", () => {
        signal.removeEventListener("abort", abort);
        clearInterval(this.heartbeat);
        this.snapshot = null;
        this.replica.close();
        if (!this.joined) reject(new DomainError(phase === "snapshot" ? "UNREACHABLE" : "SYNC"));
        else if (!this.closed) this.onDisconnect();
        this.joined = false;
      });
      this.channel = new RoomChannel(this.socket, LIMITS.controlBytes, (bytes) => {
        // bytes is bounded decrypted control data.
        try {
          const message = parseJson(bytes, LIMITS.controlBytes); // No arbitrary HTML/object deserialization.
          if (message.type === "error") {
            exactObject(message, ["type", "code"]);
            reject(new DomainError(REMOTE_ERRORS.has(message.code) ? message.code : "SYNC"));
            this.socket.destroy();
            return;
          }
          if (message.type === "sync.begin") phase = "ack";
          if (message.type?.startsWith("music.")) {
            this.music.receive(message);
            return;
          }
          if (message.type === "tools.state") {
            exactObject(message, ["type", "state"]);
            requireCondition(this.joined, "SYNC");
            this.tools = validateToolState(message.state);
            this.toolsAt = performance.now(); // Local expiry uses remaining duration, never compares peer wall clocks.
            return;
          }
          if (["sync.wait", "sync.begin", "reset"].includes(message.type)) this.tools = null;
          if (message.type?.startsWith("resource.")) {
            requireCondition(this.joined && Boolean(this.resources), "SYNC");
            this.resources.receive(message);
            return;
          }
          if (this.replica.receive(message)) {
            phase = "ready";
            if (!this.joined)
              this.socket.setTimeout(ROOM.idleTimeoutMs, () => this.socket.destroy());
            this.joined = true; // A same-world baseline or reset reuses the socket and its existing idle listener.
            clearInterval(this.heartbeat);
            this.heartbeat = setInterval(() => {
              try {
                if (this.replica.phase === "ready") this.channel.send({ type: "ping" });
              } catch {
                this.socket.destroy();
              }
            }, ROOM.heartbeatMs);
            resolve();
          }
          this.resources?.observe();
          this.observeSave?.(); // Explicit-save native decoding/staging obeys live permissions after its resource slot has been released.
          this.icons?.observe(); // Scene changes/hidden/reset immediately revoke obsolete transfers, even without an HTTP abort.
          if (
            this.replica.phase === "ready" &&
            this.permissionApplied !==
              `${this.snapshot.projection.worldId}:${this.snapshot.projection.cardPermissionRevision}`
          ) {
            // Send only after installing metadata and canceling old resources; never grants authority.
            this.permissionApplied = `${this.snapshot.projection.worldId}:${this.snapshot.projection.cardPermissionRevision}`;
            this.channel.send({
              type: "card.permissionsApplied",
              worldId: this.snapshot.projection.worldId,
              generation: this.snapshot.projection.generation,
              revision: this.snapshot.projection.cardPermissionRevision,
            });
          }
        } catch (error) {
          this.security?.report(error instanceof DomainError ? error : new DomainError("INVALID"));
          reject(new DomainError("SYNC"));
          this.socket.destroy();
        } // Invalid remote state never reaches the browser.
      });
      this.channel.onViolation = (error) => this.security?.report(error); // error contains only a local code.
      this.channel.rateMaximum = SYNC.framesPerSecond; // Multiple peers' authoritative events and bounded bootstrap frames share this inbound channel.
      this.resources = new ResourceReceiver(this.channel, (input) =>
        input.type === "saved"
          ? validatePlayerExport(this, input)
          : Object.hasOwn(input, "iconId")
            ? validatePlayerIcon(this, input)
            : Object.hasOwn(input, "objectId")
              ? validatePlayerObject(this, input)
              : Object.hasOwn(input, "tokenId")
                ? validatePlayerToken(this, input)
                : ["card", "template", "token"].includes(input.type)
                  ? validatePlayerCard(this, input)
                  : validatePlayerImage(this, input),
      ); // input is an ID-only local request.
      this.receivedImages = new ReceivedImages(this); // Mandatory production receiver validation.
      this.resources.verifyContent = (input, bytes, signal) =>
        this.receivedImages.verify(input, bytes, signal); // Fixed trusted adapter, never remote configuration.
      this.resources.verifyCached = (input, lease) => this.receivedImages.cached(input, lease); // Recheck category and current scene budget.
      this.icons = new StatusIconReceiver(this); // Public room library downloads asynchronously after joined.
      this.music = new MusicReceiver(this); // Music has an independent bounded cursor, never the image cache.
      this.replica.lifecycle.register(() => this.music.clear()); // Reset/close clears audio requests immediately; scene changes do not.
      this.replica.lifecycle.register(() => this.icons.clear()); // Reset/leave drops room pins; resources own byte zeroing.
      this.resources.cardProjection = () => this.snapshot?.projection; // Keeps shared templates only while at least one public card still authorizes them.
      this.channel.binaryReceive = (metadata, bytes) => {
        // metadata/bytes remain bounded by RoomChannel and cannot deliver resources before the joined barrier.
        requireCondition(this.joined, "SYNC");
        if (metadata.type === "music.chunk") this.music.receive(metadata, bytes);
        else this.resources.fragment(metadata, bytes);
      };
      this.replica.lifecycle.register((event) => this.resources.clear(event.type === "close")); // event owns reset/leave memory cleanup.
      // Credentials are sent only after pin validation, and fit the independent 16KB login envelope.
      const login = {
        protocolVersion: endpoint.protocolVersion,
        appVersion: ROOM.appVersion,
        roomId: endpoint.roomId,
        password: credentials.password,
        displayName: credentials.displayName,
      }; // Transient serialized authentication object.
      requireCondition(Buffer.byteLength(JSON.stringify(login)) <= LIMITS.loginBytes, "CAPACITY");
      this.channel.send(login);
      login.password = undefined;
      credentials.password = undefined;
      if (signal.aborted) abort();
    });
  }
  /** Local leave clears memory immediately; TCP close revokes the GM session. */
  close() {
    this.closed = true;
    this.joined = false;
    this.snapshot = null;
    this.replica?.close();
    clearInterval(this.heartbeat);
    this.socket?.destroy();
  }
}
