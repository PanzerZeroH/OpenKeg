import { SecurityNotices } from "./receiver-security.mjs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { NetworkPreparation } from "./network-preparation.mjs";
import { NETWORK, orderCandidates, validateManualNetwork } from "../shared/network-policy.mjs";
import { RoomHost } from "./room-host.mjs";
import { RoomClient, networkError } from "./room-client.mjs";
import { ROOM, decodeCode, encodeCode, validatePassword } from "../shared/room-protocol.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { boundedText, exactObject } from "../shared/validation.mjs";
import { DomainError, requireCondition, publicError } from "../shared/errors.mjs";

/** One local core can own one host or client; browser inputs never choose a session role. */
export class RoomManager {
  /** @param {object} options Trusted injectable network configuration for tests and chapter06. */
  constructor(options = {}) {
    this.security = new SecurityNotices(); // Local incident owner survives disconnect/reset.
    this.options = { ...options, security: this.security }; // Policy overrides are not accepted over local/remote API.
    this.phase = "idle"; // idle/creating/hosting/joining/joined/failed/closing.
    this.host = null;
    this.client = null; // Mutually exclusive native resource owners.
    this.attempt = null; // Whole asynchronous operation cancellation owner.
    this.error = null; // Stable public error only; no raw request values.
  }
  /** Public local-only view, no verifier/private key/password/launch token. */
  state() {
    return {
      phase: this.phase,
      security: this.security.state(),
      role: this.phase === "hosting" ? "gm" : this.phase === "joined" ? "pl" : null,
      code: this.phase === "hosting" ? this.host.code : null,
      snapshot:
        this.phase === "hosting"
          ? this.host.snapshot()
          : this.phase === "joined"
            ? this.client.snapshot
            : null,
      warning: this.host?.warning ?? null,
      error: this.error,
      network: this.network?.state() ?? null,
      saves:
        this.phase === "hosting" && this.saves
          ? {
              busy: Boolean(this.saves.active),
              error: this.saves.error,
              last: this.saves.last,
              nextAt: this.saves.nextAt,
            }
          : null, // Local GM-only file status; never room metadata or PL projection.
      synchronizing: this.phase === "joined" && this.client.replica.phase !== "ready",
      resetSerial:
        this.phase === "hosting"
          ? this.host.authority.generation
          : (this.client?.replica?.resetSerial ?? "0"), // Local-only reset notice clears UI even while a new snapshot is incomplete.
      cleanupFailures:
        this.host?.sync.lifecycle.failures ?? this.client?.replica?.lifecycle.failures ?? 0,
    };
  }
  /** @param {object} input Exact local mutation. Invalid inputs leave existing operation untouched. */
  async create(input) {
    exactObject(input, [
      "password",
      ...(Object.hasOwn(input, "manualNetwork") ? ["manualNetwork"] : []),
    ]);
    validatePassword(input.password);
    const manual = Object.hasOwn(input, "manualNetwork")
      ? validateManualNetwork(input.manualNetwork)
      : null; // Validate before changing lifecycle or opening any port.
    this.begin("creating");
    const host = new RoomHost({ ...this.options, ...(manual ? { port: manual.localPort } : {}) }); // Only the validated manual port may override trusted listener policy.
    this.host = host;
    try {
      await host.start(input.password);
      input.password = undefined;
      requireCondition(!this.attempt.signal.aborted, "CANCELLED");
      this.network = new NetworkPreparation(host, {
        lanOnly: this.options.bindHost === "127.0.0.1",
        ...this.options.network,
        manual,
      });
      this.network.preparing = this.network.prepare();
      const prepared = await this.network.preparing; // Freeze all candidates into one stable room code.
      requireCondition(!this.attempt.signal.aborted, "CANCELLED");
      host.code = encodeCode({
        ...host.endpoint,
        ...prepared.candidates[0],
        candidates: prepared.candidates,
      });
      this.phase = "hosting";
      this.saves?.attach();
      return this.state();
    } catch (error) {
      await host.close();
      await this.network?.close();
      this.failed(error);
      throw networkError(error);
    } finally {
      input.password = undefined;
      this.finish();
    }
  }
  /** @param {object} input Exact local join form, retained only until success/failure. */
  async join(input) {
    exactObject(input, ["code", "password", "displayName"]);
    const endpoint = decodeCode(input.code); // Parsing never contacts a central service.
    validatePassword(input.password);
    boundedText(input.displayName, ROOM.displayNameCharacters);
    this.begin("joining");
    const attempt = this.attempt; // Stable cancellation identity for this join.
    let timedOut = false; // Separates user cancellation from the whole-attempt 30-second deadline.
    const deadline = setTimeout(() => {
      timedOut = true;
      attempt.abort();
    }, this.options.joinTimeoutMs ?? LIMITS.joinTimeoutMs); // Covers connect, TLS, password and initial sync.
    try {
      const candidates = orderCandidates(
        endpoint.candidates ?? [{ host: endpoint.host, port: endpoint.port }],
        Object.values(os.networkInterfaces()).flat().filter(Boolean),
      ); // Prefer an actual matching LAN subnet, then public endpoints.
      let failure = new DomainError("UNREACHABLE"); // Last bounded connectivity failure only.
      for (const candidate of candidates) {
        requireCondition(!attempt.signal.aborted, "CANCELLED");
        const client = new RoomClient(() => {
          if (this.client === client && this.phase === "joined") {
            this.phase = "failed";
            this.error = publicError(new DomainError("DISCONNECTED"));
          }
        }, this.security); // Each candidate has independent socket/heartbeat ownership.
        this.client = client;
        const single = new AbortController(); // Per-candidate deadline remains inside the whole join deadline.
        const abort = () => single.abort(); // Whole cancellation also stops the active candidate.
        attempt.signal.addEventListener("abort", abort, { once: true });
        const timer =
          candidates.length > 1
            ? setTimeout(abort, this.options.candidateTimeoutMs ?? NETWORK.candidateMs)
            : null; // Single legacy endpoint retains chapter05 timeout.
        try {
          await client.join({ ...endpoint, ...candidate }, { ...input }, single.signal, () =>
            clearTimeout(timer),
          ); // A verified TLS endpoint gets the remaining whole-join budget for login/sync.
          failure = null;
          break;
        } catch (error) {
          client.close();
          failure = networkError(error);
          if (failure.code === "CANCELLED" && single.signal.aborted && !attempt.signal.aborted)
            failure = new DomainError("UNREACHABLE"); // Candidate deadline is a network failure, not a user cancellation.
          if (!["UNREACHABLE", "RESOLVE", "NETWORK"].includes(failure.code)) throw failure;
        } finally {
          clearTimeout(timer);
          attempt.signal.removeEventListener("abort", abort);
        }
      }
      if (failure) throw failure;
      requireCondition(!attempt.signal.aborted, "CANCELLED");
      this.phase = "joined";
      return this.state();
    } catch (error) {
      this.client?.close();
      const failure = timedOut
        ? new DomainError("JOIN_TIMEOUT")
        : attempt.signal.aborted
          ? new DomainError("CANCELLED")
          : networkError(error); // Stable classified result.
      this.failed(failure);
      throw failure;
    } finally {
      clearTimeout(deadline);
      input.password = undefined;
      this.finish();
    }
  }
  /** @param {string} phase Next exclusive asynchronous operation. */
  begin(phase) {
    requireCondition(["idle", "failed"].includes(this.phase), "BUSY");
    this.attempt = new AbortController();
    this.error = null;
    this.phase = phase;
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    }); // resolve lets close await cancellation before allowing another operation.
  }
  /** @param {unknown} error Sanitized operation failure, never late overwrite of closing state. */
  failed(error) {
    if (this.phase !== "closing") {
      this.phase = "failed";
      this.error = publicError(networkError(error));
    }
  }
  /** Cancel/leave/close owns all resources and invalidates the code immediately. */
  async close() {
    this.phase = "closing";
    this.saves?.stop();
    await this.saves?.active?.promise.catch(() => {}); // Cancellation is reported by the job; wait for its descriptor/staging cleanup before reopening UserData.
    this.attempt?.abort();
    const cleanup = this.network?.close(); // Invalidate UAC lease immediately, while helper callback API remains available.
    this.client?.close();
    await this.host?.close();
    await this.finished;
    await cleanup;
    this.host = null;
    this.client = null;
    this.error = null;
    this.phase = "idle";
  }
  /** Explicit local UI consent only; port/executable/rule identity are never browser supplied. */
  firewall(input) {
    exactObject(input, ["confirmed"]);
    requireCondition(input.confirmed === true && this.phase === "hosting", "AUTH");
    this.network.allowFirewall(this.apiPort);
    return this.state();
  }
  /** The browser never supplies role/connection capability; both GM and PL use the same authority pipeline.
   * @param {object} input Window-bound complete domain command. */
  command(input) {
    requireCondition(["hosting", "joined"].includes(this.phase), "DISCONNECTED");
    return this.phase === "hosting"
      ? this.host.sync.command(this.host.gm, input)
      : this.client.replica.request("command", input);
  }
  /** @param {object} input Transient intent, bound to the actual local role and connection. */
  tool(input) {
    requireCondition(["hosting", "joined"].includes(this.phase), "DISCONNECTED");
    return this.phase === "hosting"
      ? this.host.tools.receive(this.host.gm, input)
      : this.client.replica.request("tools", input);
  }
  toolState() {
    if (this.phase === "hosting") return this.host.tools.state(this.host.gm);
    const state = this.client?.tools; // Last validated small TLS state.
    const projection = this.client?.snapshot?.projection; // Match destination even if a navigation event overtook effects.
    if (
      this.phase !== "joined" ||
      !state ||
      !projection ||
      state.worldId !== projection.worldId ||
      state.generation !== projection.generation ||
      state.sceneId !== projection.navigation.sceneId ||
      state.navigationRevision !== projection.navigation.revision
    )
      return null;
    const elapsed = performance.now() - this.client.toolsAt; // Only same-core monotonic duration, never peer wall-clock time.
    return {
      ...state,
      effects: state.effects
        .filter((effect) => effect.remainingMs > elapsed)
        .map((effect) => ({ ...effect, remainingMs: Math.max(0, effect.remainingMs - elapsed) })),
    }; // effect expires locally even if no later packet arrives.
  }
  /** @param {object} input Expected current window; caller must finish all commands before rotating. */
  rotate(input) {
    requireCondition(["hosting", "joined"].includes(this.phase), "DISCONNECTED");
    return this.phase === "hosting"
      ? this.host.sync.rotate(this.host.gm, input)
      : this.client.replica.request("rotate", input);
  }
  /** Cryptographically generated optional password; no disk/log retention. */
  generatePassword() {
    return randomBytes(ROOM.generatedPasswordBytes).toString("base64url");
  }
}
