import { MusicPlayback } from "./music-playback.mjs";
import { MusicSender } from "./music-transport.mjs";
import net from "node:net";
import { SceneTools } from "./scene-tools.mjs";
import { StatusIconLibrary } from "./status-icons.mjs";
import tls from "node:tls";
import os from "node:os";
import { randomBytes, randomUUID, scrypt, timingSafeEqual, X509Certificate } from "node:crypto";
import { promisify } from "node:util";
import selfsigned from "selfsigned";
import { Authority } from "./authority.mjs";
import { RoomSync } from "./room-sync.mjs";
import { RoomChannel } from "./room-channel.mjs";
import { ENGINE, LIMITS } from "../shared/limits.mjs";
import { ROOM, encodeCode, validatePassword } from "../shared/room-protocol.mjs";
import { parseLogin } from "../shared/packets.mjs";
import { parseJson } from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { createEmptyScene } from "./scene-directory.mjs";
import { ResourceSender } from "./resource-sender.mjs";
import { RESOURCE, RESOURCE_TYPES } from "../shared/resource-policy.mjs";
import { SceneLoading } from "./scene-loading.mjs";
import { CardUpload } from "./card-upload.mjs";

/** Native scrypt executes in the bounded worker pool; no handwritten cryptographic primitives. */
const derive = promisify(scrypt);

/** Initial OS address; chapter06 validates and freezes the complete candidate inventory. */
export function lanAddresses() {
  return [
    ...new Set(
      Object.values(os.networkInterfaces())
        .flat()
        .filter(
          (entry) =>
            entry &&
            !entry.internal &&
            !entry.address.includes("%") &&
            !entry.address.startsWith("fe80:"),
        )
        .map((entry) => entry.address),
    ),
  ]; // entry is OS-supplied interface metadata, never remotely supplied.
}

/** GM-only authority and independently bounded TCP/TLS listener. */
export class RoomHost {
  /** @param {object} options Trusted core policy: bindHost/advertiseHost/port and adjustable timeout/rate defaults. */
  constructor(options = {}) {
    this.options = options; // Tests/chapter06 inject network policy, not browser-controlled capabilities.
    this.roomId = randomUUID(); // New code identity on each host instance.
    this.records = new Map(); // Raw TCP records including pre-TLS sockets, keyed by remote endpoint.
    this.failures = new Map(); // Bounded expiring wrong-password counts keyed by normalized source IP.
    this.derivations = 0; // At most two concurrent scrypt verifications per room.
    this.nextPlayer = 1; // Monotonic display label, never identity or permission.
    this.closed = false; // Suppresses late authentication/listen completion after cancellation.
    this.warning = null; // Safe overload notice for the GM only.
    this.authority = new Authority(
      {
        formatVersion: ENGINE.formatVersion,
        settings: {
          floorSpacing: LIMITS.floorSpacingDefault,
          allowDownloads: false,
          distancePerGrid: LIMITS.distancePerGrid,
          tokenMode: "standing", // D05 user-approved default; only new rooms initialize settings.
        },
        scenes: [createEmptyScene([])], // D05 revision: exactly one empty hidden scene with seven public floors; counts toward the ten-scene limit.
        assets: [],
        snapshots: [],
        cards: [],
      },
      options,
    ); // Only trusted host options can supply integration guards or local copy locale.
    this.authority.statusIcons = new StatusIconLibrary(); // Sole catalog reference for projection, commands, and resource delivery.
    this.gm = this.authority.connect("gm"); // Only the local host path creates GM capability.
    this.sync = new RoomSync(this); // Shared local/remote command, synchronization and lifetime boundary.
    this.uploads = new CardUpload(this); // Reverse raw-binary receiver on the existing encrypted connection.
    this.sync.lifecycle.register((event) =>
      event.type === "disconnect" ? this.uploads.release(event.connectionId) : this.uploads.clear(),
    ); // event owns cancellation/zeroing, including in-flight native decoding.
    this.loading = new SceneLoading(this); // Transient GM-only revision/load status owner.
    this.music = new MusicPlayback(this, options.musicAssets); // Room-lifetime playback, excluded from persistent world.
    this.musicTransport = new MusicSender(this); // Authenticated independent listeners on the existing room connection.
    this.tools = new SceneTools(this); // Shared ephemeral effects on the existing TLS channel.
    this.sync.lifecycle.register((event) => {
      // event owns expiry timers and old-world cleanup.
      if (event.type === "close") this.tools.dispose();
      else if (event.type === "reset") this.tools.clear();
      else this.tools.observe();
    });
    this.sync.lifecycle.register((event) => {
      // event identifies one departing connection or the end of every report in the current world.
      if (event.type === "disconnect") this.loading.disconnect(event.connectionId);
      else this.loading.clear();
    });
    this.resources = new ResourceSender((session, input) => {
      // session/input bind a resource provider to this host's live authority only.
      if (input.type === "saved") {
        requireCondition(
          this.resources.bytes + this.uploads.bytes + RESOURCE_TYPES.saved <= RESOURCE.uploadBytes,
          "BUSY",
        ); // Maximum reserved before original/container allocation.
        requireCondition(typeof this.options.exportProvider === "function", "FORBIDDEN");
        return this.options.exportProvider(this.authority, session, input);
      }
      if (Object.hasOwn(input, "iconId"))
        return this.icons.resource(this.authority, session, input);
      if (input.type === "card" || input.type === "template")
        return this.authority.cards.resource(session, input);
      requireCondition(typeof this.options.resourceProvider === "function", "NOT_FOUND");
      return this.options.resourceProvider(this.authority, session, input);
    });
    this.resources.reservedBytes = () => this.uploads.bytes; // Forward/reverse allocation admission shares the same 128MB bound.
    this.sync.lifecycle.register((event) => {
      // event revokes peer payloads on disconnect and every payload on world reset/close.
      if (event.type === "disconnect") {
        for (const record of this.resources.active.keys())
          if (record.session?.connectionId === event.connectionId) this.resources.release(record); // record owns one outgoing allocation.
      } else this.resources.clear();
    });
  }

  get icons() {
    return this.authority.statusIcons;
  }

  /** @param {StatusIconLibrary} icons Fully prepared replacement; ownership transfers synchronously. */
  replaceIcons(icons) {
    const previous = this.icons; // The old library owns its own frozen bytes until the swap.
    if (previous === icons) return;
    this.authority.statusIcons = icons;
    previous.clear();
  }

  /** Generate fresh in-memory cert and derived password before exposing the listener.
   * @param {string} password Validated mandatory password, discarded after derivation.
   */
  async start(password) {
    validatePassword(password);
    this.creation = new AbortController(); // close cancels a running native decoder.
    if (this.options.iconAssets)
      await this.icons.capture(this.options.iconAssets(), this.creation.signal);
    requireCondition(!this.closed, "CANCELLED");
    requireCondition(
      Buffer.byteLength(
        JSON.stringify({
          protocolVersion: ENGINE.protocolVersion,
          appVersion: ROOM.appVersion,
          roomId: this.roomId,
          password,
          displayName: "\u{10ffff}".repeat(ROOM.displayNameCharacters),
        }),
      ) <= LIMITS.loginBytes,
      "CAPACITY",
    ); // Reserve maximum valid name bytes so a hosted password can fit every valid login.
    this.salt = randomBytes(ROOM.saltBytes); // Room-lifetime random salt, never persisted.
    this.verifier = await derive(password, this.salt, ROOM.derivedBytes); // Only derived password retained.
    password = undefined;
    const pems = await selfsigned.generate([{ name: "commonName", value: this.roomId }], {
      keyType: "ec",
      curve: "P-256",
      algorithm: "sha256",
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true },
        { name: "extKeyUsage", serverAuth: true },
      ],
    }); // Fresh native WebCrypto key; never written to disk or exposed to UI.
    requireCondition(!this.closed, "CANCELLED");
    this.fingerprint = new X509Certificate(pems.cert).fingerprint256
      .replaceAll(":", "")
      .toLowerCase(); // Out-of-band pin in code.
    this.tlsServer = tls.createServer(
      {
        key: pems.private,
        cert: pems.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ALPNProtocols: ["trpg-1"],
        handshakeTimeout: this.options.authenticationTimeoutMs ?? LIMITS.authenticationTimeoutMs,
      },
      (socket) => this.secure(socket),
    ); // socket is an encrypted channel mapped to its already-counted raw socket.
    pems.private = undefined;
    this.tlsServer.on("tlsClientError", () => {}); // Pre-auth failures reveal no room metadata and are not logged.
    this.server = net.createServer((socket) => this.accept(socket)); // TCP admission happens before TLS allocation.
    this.server.on("error", () => {
      this.warning = "NETWORK";
    });
    await new Promise((resolve, reject) => {
      // resolve/reject settle the independent room bind.
      const onError = (error) => {
        if (!this.options.bindHost && ["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code)) {
          this.server.once("error", reject);
          this.server.listen(this.options.port ?? 0, "0.0.0.0", ready);
        } else reject(error);
      }; // IPv6-disabled systems still provide bounded IPv4 hosting.
      const ready = () => {
        this.server.off("error", reject);
        this.server.off("error", onError);
        resolve();
      }; // Exactly one successful room listener.
      this.server.once("error", onError);
      this.server.listen(this.options.port ?? 0, this.options.bindHost ?? "::", ready);
    }).catch((error) => {
      throw new DomainError(error.code === "EADDRINUSE" ? "PORT" : "NETWORK");
    }); // error is a local bind failure only.
    const addresses = lanAddresses(); // OS candidates; no external IP probe.
    requireCondition(this.options.advertiseHost || addresses.length, "NO_LAN");
    this.endpoint = {
      host: this.options.advertiseHost ?? addresses[0],
      port: this.server.address().port,
      protocolVersion: ENGINE.protocolVersion,
      roomId: this.roomId,
      fingerprint: this.fingerprint,
    }; // Stable room endpoint for this lifetime.
    this.code = encodeCode(this.endpoint);
    return this;
  }

  /** @param {net.Socket} socket Raw accepted transport, before TLS handshake. */
  accept(socket) {
    const source = socket.remoteAddress?.replace(/^::ffff:/, "") ?? "unknown"; // Normalize IPv4-mapped source identity.
    const pending = [...this.records.values()].filter((record) => !record.ready); // record is pre-auth or awaiting bootstrap acknowledgment.
    if (
      this.closed ||
      pending.length >= LIMITS.pendingConnections ||
      pending.filter((record) => record.source === source).length >= LIMITS.pendingPerAddress
    ) {
      this.warning = "BUSY";
      socket.destroy();
      return;
    }
    const key = `${socket.remoteAddress}:${socket.remotePort}`; // Unique live TCP tuple, never a player identity.
    const record = { socket, source, phase: "login", ready: false, session: null, channel: null }; // Owner of deadline, capability and transport.
    record.deadline = setTimeout(
      () => socket.destroy(),
      this.options.authenticationTimeoutMs ?? LIMITS.authenticationTimeoutMs,
    );
    this.records.set(key, record);
    socket.on("error", () => {});
    socket.once("close", () => {
      clearTimeout(record.deadline);
      this.records.delete(key);
      record.sync?.bytes.fill(0);
      record.sync = null;
      if (record.session && this.authority.sessions.has(record.session.connectionId)) {
        this.authority.disconnect(record.session);
        this.sync.disconnect(record.session);
      }
      if (!this.closed && record.member) this.broadcast();
    });
    this.tlsServer.emit("connection", socket);
  }

  /** @param {import('node:tls').TLSSocket} socket TLS-negotiated transport, no application authentication yet. */
  secure(socket) {
    const record = this.records.get(`${socket.remoteAddress}:${socket.remotePort}`); // Bound to pre-handshake admission record.
    if (!record || socket.alpnProtocol !== "trpg-1" || this.closed) {
      socket.destroy();
      return;
    }
    record.channel = new RoomChannel(socket, LIMITS.loginBytes, (bytes) => {
      // bytes is one bounded plaintext frame.
      if (record.phase === "login") {
        record.phase = "authenticating";
        void this.authenticate(record, bytes).catch((error) => {
          this.options.security?.report(error);
          record.channel.fail(error instanceof DomainError ? error.code : "NETWORK");
        }); // error is sanitized to a protocol code.
      } else if (["waiting", "snapshot", "replay", "ready"].includes(record.phase)) {
        const message = parseJson(bytes, LIMITS.controlBytes); // Resource controls share the authenticated socket but have an exact independent dispatcher.
        if (message.type?.startsWith("card.upload.")) void this.uploads.receive(record, message);
        else if (message.type?.startsWith("resource.")) this.resources.receive(record, message);
        else if (message.type?.startsWith("music."))
          void this.musicTransport.receive(record, message);
        else this.sync.receive(record, message);
      } else throw new DomainError("SECURITY_RATE"); // No pipelined login/commands while password work is pending.
    });
    record.channel.onViolation = (error) => this.options.security?.report(error); // Locally detected remote protocol failures.
  }

  /** Ordering is version → room → capacity → password. All checks occur inside TLS.
   * @param {object} record Admitted transport. @param {Buffer} bytes Single login frame, wiped by channel.
   */
  async authenticate(record, bytes) {
    const login = parseLogin(bytes); // Exact login schema; no claimed role/old session accepted.
    requireCondition(login.roomId === this.roomId && !this.closed, "ROOM_CLOSED");
    requireCondition(this.authority.sessions.size - 1 < LIMITS.players, "ROOM_FULL");
    const failed = this.recentFailures(record.source); // Sliding one-minute failures; reconnect/success cannot clear them.
    requireCondition(
      failed.length < (this.options.wrongPasswordsPerMinute ?? LIMITS.wrongPasswordsPerMinute),
      "THROTTLED",
    );
    requireCondition(
      this.failures.has(record.source) || this.failures.size < ROOM.rateSources,
      "BUSY",
    );
    requireCondition(this.derivations < ROOM.concurrentDerivations, "BUSY");
    this.derivations++;
    let candidate; // Temporary derived bytes, explicitly zeroed even on disconnect.
    try {
      candidate = await derive(login.password, this.salt, ROOM.derivedBytes);
      login.password = undefined;
      requireCondition(!record.socket.destroyed && !this.closed, "CANCELLED");
      const recent = this.recentFailures(record.source); // Recheck after asynchronous crypto so concurrent guesses cannot exceed the limit.
      requireCondition(
        recent.length < (this.options.wrongPasswordsPerMinute ?? LIMITS.wrongPasswordsPerMinute),
        "THROTTLED",
      );
      if (!timingSafeEqual(candidate, this.verifier)) {
        requireCondition(
          this.failures.has(record.source) || this.failures.size < ROOM.rateSources,
          "BUSY",
        );
        recent.push(this.options.now?.() ?? performance.now());
        this.failures.set(record.source, recent);
        throw new DomainError("PASSWORD");
      }
      requireCondition(this.authority.sessions.size - 1 < LIMITS.players, "ROOM_FULL"); // Recheck after await to reserve atomically.
      record.displayName = login.displayName.trim() ? login.displayName : `PL ${this.nextPlayer++}`;
      record.session = this.authority.connect("pl", record.displayName);
      this.sync.begin(record); // No state/name/history leaves before full validation.
    } finally {
      login.password = undefined;
      candidate?.fill(0);
      this.derivations--;
    }
  }

  /** @param {string} source Normalized transport source; timestamps use monotonic milliseconds. */
  recentFailures(source) {
    const cutoff = (this.options.now?.() ?? performance.now()) - ROOM.minuteMs; // Rolling boundary avoids fixed-window double bursts.
    for (const [address, entries] of this.failures) {
      // address is source IP; entries contain only bounded monotonic failure times.
      const recent = entries.filter((time) => time > cutoff); // time is one failed verification timestamp.
      if (recent.length) this.failures.set(address, recent);
      else this.failures.delete(address);
    }
    return this.failures.get(source) ?? [];
  }

  /** @param {object} session Trusted capability supplied only by authenticated transport. */
  snapshot(session = this.gm) {
    return {
      type: "snapshot",
      roomId: this.roomId,
      connectionId: session.connectionId,
      sequence: this.sync.sequence,
      windowId: this.sync.window(session),
      participants: [
        { connectionId: this.gm.connectionId, role: "gm", displayName: "GM", online: true },
        ...[...this.records.values()]
          .filter((record) => record.session && (record.member || record.session === session))
          .map((record) => ({
            connectionId: record.session.connectionId,
            role: "pl",
            displayName: record.displayName,
            online: true,
            ...(session === this.gm ? { sceneStatus: this.loading.status(record.session) } : {}),
          })),
      ],
      projection: this.authority.metadata(session),
    }; // record is an authenticated peer; only acknowledged peers appear to others.
  }
  /** Send recipient-specific projections; a slow recipient cannot block or queue for others. */
  broadcast() {
    this.sync.publish();
  }
  /** Idempotent release: listener, raw/TLS sockets, deadlines, derived secrets and authority capabilities. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.creation?.abort();
    this.icons.clear();
    this.sync.lifecycle.emit({ type: "close" });
    this.sync.windows.clear();
    for (const record of this.records.values()) {
      clearTimeout(record.deadline);
      record.socket.destroy();
    } // record is all sockets including partial handshakes.
    if (this.server?.listening) await new Promise((resolve) => this.server.close(resolve)); // resolve waits for native listener release.
    this.verifier?.fill(0);
    this.salt?.fill(0);
    this.failures.clear();
    this.records.clear();
    if (this.authority.sessions.has(this.gm.connectionId)) this.authority.disconnect(this.gm);
    this.tlsServer = null; // Release native secure context; no recoverable private key is persisted.
  }
}
