import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  NETWORK,
  addressScope,
  interfaceCandidates,
  validateCandidate,
  selectCandidates,
} from "../shared/network-policy.mjs";
import { WindowsNetwork } from "./network-platform.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Each hosted room owns discovery, mapping cleanup and one separately consented firewall lease. */
export class NetworkPreparation {
  /** @param {object} host Active RoomHost. @param {object} options Trusted adapter/policy injection. */
  constructor(host, options = {}) {
    this.host = host; // Actual listener/certificate owner; never an address supplied by a browser.
    this.options = options; // lanOnly disables OS mutations for portable tests/user-selected LAN operation.
    this.adapter = options.adapter ?? new WindowsNetwork(); // Tests inject local simulated router, never a production fake success.
    this.controller = new AbortController(); // Discovery/map cancellation and stale-result guard.
    this.mapping = null; // Exact attempted mapping ownership, including uncertain timeout outcomes.
    this.firewallToken = null; // Random capability seen only by one dedicated native helper.
    this.firewallAllowed = false; // Cleared before close, timeout or failed consent; delayed UAC cannot reopen access.
    this.closed = false; // Suppresses any late candidate/state publication.
    this.result = {
      phase: "preparing",
      listener: "listening",
      router: "pending",
      firewall: "offered",
      external: "unverified",
      candidates: [],
      cleanup: "none",
      localPort: host.endpoint.port, // Actual port shown only in the optional local GM guide.
      localCandidates: [], // Validated LAN inventory for manual router forwarding, never remote snapshots.
      manual: options.manual ?? null, // Room-only settings; never saved to disk.
    }; // Honest, independent observations, not a single success boolean.
  }
  /** Discover once and try at most one local-router mapping; all platform work is bounded. */
  async prepare() {
    const endpoint = this.host.endpoint; // Core-generated room identity and real bound port.
    const ipv6 = this.host.server.address().family === "IPv6"; // Actual listener capability.
    const loopback =
      this.options.lanOnly && ["127.0.0.1", "::1"].includes(this.host.options?.bindHost); // Trusted isolated tests keep their explicit binding.
    const rows = loopback
      ? []
      : await this.adapter.interfaces(this.controller.signal, !this.options.lanOnly); // Read-only discovery also runs in LAN-only mode.
    requireCondition(!this.closed, "CANCELLED");
    const discovered = loopback
      ? [{ host: endpoint.host, port: endpoint.port }]
      : interfaceCandidates(rows, endpoint.port, ipv6, NETWORK.interfaces); // Mapping selection precedes publication trimming.
    this.result.localCandidates = selectCandidates(discovered);
    this.result.candidates = [...this.result.localCandidates];
    if (this.options.manual) {
      requireCondition(ipv6 || isIP(this.options.manual.host) === 4, "NETWORK_CONFIG");
      this.result.router = "manual"; // User-owned mappings are neither created nor removed by this room.
      if (this.options.lanOnly) this.result.firewall = "disabled";
      this.result.candidates.unshift({
        host: this.options.manual.host,
        port: this.options.manual.port,
      });
    } else if (this.options.lanOnly) {
      this.result.router = "disabled";
      this.result.firewall = "disabled";
    } else {
      const local = discovered.find(
        (candidate) => isIP(candidate.host) === 4 && addressScope(candidate.host) === "lan",
      ); // Only private IPv4 candidates require a router mapping attempt.
      if (local) {
        this.mapping = { address: local.host, port: endpoint.port, roomId: endpoint.roomId }; // Mark ownership before calling COM, including uncertain outcomes.
        const mapped = await this.adapter.map(this.mapping, this.controller.signal); // Finite native UPnP attempt.
        requireCondition(!this.closed, "CANCELLED");
        this.result.router = ["mapped", "unavailable", "rejected", "conflict", "timeout"].includes(
          mapped.state,
        )
          ? mapped.state
          : "rejected";
        if (["unavailable", "conflict"].includes(this.result.router)) this.mapping = null; // No Add was attempted in these exact outcomes.
        if (mapped.state === "mapped") {
          try {
            const external = validateCandidate({ host: mapped.address, port: mapped.port }); // Router response remains untrusted.
            this.result.routerAddressScope = addressScope(external.host);
            if (this.result.routerAddressScope === "public")
              this.result.candidates.unshift(external);
          } catch {
            this.result.router = "rejected";
          }
        }
      } else this.result.router = "not_needed";
    }
    this.result.candidates = selectCandidates(this.result.candidates);
    this.result.ipv4 = this.result.candidates.some(
      (candidate) => isIP(candidate.host) === 4 && addressScope(candidate.host) === "public",
    )
      ? "public_candidate"
      : "no_public_candidate";
    this.result.ipv6 = this.result.candidates.some(
      (candidate) => isIP(candidate.host) === 6 && addressScope(candidate.host) === "public",
    )
      ? "public_candidate"
      : "no_public_candidate"; // Candidate presence is not external reachability proof.
    requireCondition(this.result.candidates.length > 0, "NO_LAN");
    this.result.phase = "ready";
    return this.state();
  }
  /** Public local-only diagnostics exclude ownership tokens, passwords, keys and arbitrary native errors. */
  state() {
    return structuredClone(this.result);
  }
  /** @param {number} apiPort Actual loopback API port, not accepted from the UI. */
  allowFirewall(apiPort) {
    requireCondition(
      !this.closed &&
        this.result.phase === "ready" &&
        ["offered", "denied", "failed", "timeout"].includes(this.result.firewall),
      "BUSY",
    );
    this.firewallToken = randomBytes(NETWORK.tokenBytes).toString("hex");
    this.firewallAllowed = true;
    this.result.firewall = "pending";
    const token = this.firewallToken; // This consent attempt identity; old helpers cannot revive newer state.
    this.firewallTimer = setTimeout(() => {
      // Pending UAC has a deadline; active lease lives only while room does.
      if (this.firewallToken === token && this.result.firewall === "pending") {
        this.firewallAllowed = false;
        this.result.firewall = "timeout";
      }
    }, NETWORK.elevationMs);
    void this.adapter
      .firewall(
        { apiPort, port: this.host.endpoint.port, roomId: this.host.roomId, token },
        this.controller.signal,
      )
      .then((reply) => {
        // reply is sanitized native launch status, not proof a rule was installed.
        if (this.closed || this.firewallToken !== token || this.result.firewall !== "pending")
          return;
        if (reply.state !== "launched") {
          clearTimeout(this.firewallTimer);
          this.firewallAllowed = false;
          this.result.firewall =
            reply.state === "denied" ? "denied" : reply.state === "timeout" ? "timeout" : "failed";
        }
      })
      .catch(() => {
        if (!this.closed && this.firewallToken === token) {
          clearTimeout(this.firewallTimer);
          this.firewallAllowed = false;
          this.result.firewall = "failed";
        }
      });
  }
  /** @param {string} token Native helper capability, never the browser session. */
  authenticates(token) {
    return (
      typeof token === "string" &&
      /^[a-f0-9]{64}$/.test(token) &&
      typeof this.firewallToken === "string" &&
      timingSafeEqual(Buffer.from(token), Buffer.from(this.firewallToken))
    );
  }
  /** Response only to authenticated helper; no arbitrary rule instructions in this channel. */
  lease() {
    return {
      active: this.firewallAllowed && !this.closed && !this.host.closed,
      pid: process.pid,
      roomId: this.host.roomId,
      port: this.host.endpoint.port,
    };
  }
  /** @param {string} state Strict enum from authenticated native helper. */
  report(state) {
    requireCondition(["active", "failed", "removed", "cleanup_failed"].includes(state));
    if (state === "active" && !this.lease().active) return;
    clearTimeout(this.firewallTimer);
    this.result.firewall = state;
    if (state !== "active") this.firewallAllowed = false;
  }
  /** First invalidate helper lease and cancel preparation; remove only this room's attempted mapping. */
  close() {
    return (this.closing ??= this.dispose()); // Concurrent create/cancel callers share one cleanup.
  }
  /** Internal single cleanup operation. */
  async dispose() {
    this.closed = true;
    this.firewallAllowed = false;
    clearTimeout(this.firewallTimer);
    this.controller.abort();
    await this.preparing?.catch(() => {}); // Owner assigns preparing before awaiting it; cancellation must settle before cleanup.
    this.result.listener = "closed";
    this.result.phase = "closed";
    if (this.mapping) {
      const removed = await this.adapter.remove(this.mapping).catch(() => ({ state: "rejected" })); // Ownership check lives in native adapter, not a broad delete.
      this.result.cleanup = ["removed", "not_owned"].includes(removed.state) ? "removed" : "failed";
      this.mapping = null;
    }
    const deadline = performance.now() + NETWORK.cleanupMs; // Bound waiting for an already-running dedicated firewall helper.
    while (["active", "pending"].includes(this.result.firewall) && performance.now() < deadline)
      await delay(NETWORK.pollMs);
    if (["active", "pending", "timeout"].includes(this.result.firewall))
      this.result.firewall = "cleanup_unknown";
    this.firewallToken = null;
    return this.state();
  }
}
