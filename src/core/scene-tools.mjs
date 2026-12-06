import { TOOLS, validateToolInput, canViewToolCell, toolDistance } from "../shared/scene-tools.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Memory-only authoritative tools. No tool event enters command dedup, save state or room replay history. */
export class SceneTools {
  /** @param {object} host Single GM host. @param {Function} now Injectable monotonic test clock in milliseconds. */
  constructor(host, now = () => performance.now()) {
    this.host = host;
    this.now = now; // Trusted owner and clock.
    this.entries = new Map();
    this.serials = new Map();
    this.rates = new Map(); // At most nine authenticated senders; one line or rate/lifetime-bounded point events each.
    this.timer = setInterval(() => this.observe(), TOOLS.sweepMs); // Expiry/permission cancellation also runs without UI polling.
    this.timer.unref();
  }
  /** @param {object} session Authenticated sender. @param {object} input Validated transient intent. */
  receive(session, input) {
    const authority = this.host.authority; // Sole shared-data owner.
    const entry = authority.authenticated(session); // Wire cannot supply another sender identity.
    validateToolInput(input);
    requireCondition(
      input.worldId === authority.worldId && input.generation === authority.generation,
      "STALE",
    );
    if (input.serial <= (this.serials.get(session.connectionId) ?? 0)) return { accepted: true }; // Same-ID retry or a late pre-cancel update cannot revive a line.
    if (input.kind === "cancel") {
      this.serials.set(session.connectionId, input.serial);
      this.removeOwner(session.connectionId);
      this.publish();
      return { accepted: true }; // Cancellation bypasses throttles and old navigation checks.
    }
    requireCondition(
      entry.navigation.sceneId === input.sceneId &&
        entry.navigation.revision === input.navigationRevision,
      "STALE",
    );
    const scene = authority.state.scenes.find((candidate) => candidate.sceneId === input.sceneId); // candidate binds current map revision.
    requireCondition(
      scene?.revision === input.revision && this.host.loading.interactive(session),
      "STALE",
    );
    requireCondition(
      canViewToolCell(authority, session, input.sceneId, input.start) &&
        canViewToolCell(authority, session, input.sceneId, input.end),
      "FORBIDDEN",
    );
    const now = this.now(); // Captured once for rate and expiry.
    requireCondition(
      now - (this.rates.get(session.connectionId) ?? -Infinity) >= TOOLS.updateMs,
      "RATE",
    );
    this.rates.set(session.connectionId, now);
    this.serials.set(session.connectionId, input.serial);
    for (const [id, effect] of this.entries) if (!this.valid(effect)) this.entries.delete(id); // id/effect discard expired slots before admitting a new click.
    this.removeOwner(session.connectionId, input.kind === "point" ? "measure" : null);
    this.entries.set(
      input.kind === "measure" ? session.connectionId : `${session.connectionId}:${input.serial}`,
      {
        ...structuredClone(input),
        session,
        expires: now + (input.kind === "point" ? TOOLS.indicationMs : TOOLS.leaseMs),
      },
    );
    this.publish();
    return { accepted: true };
  }
  /** @param {string} connectionId Authenticated effect owner. @param {string|null} kind Optional old tool kind to replace, otherwise cancel every effect from this sender. */
  removeOwner(connectionId, kind = null) {
    let removed = false; // The readiness barrier publishes only when it removed a live entry.
    for (const [id, effect] of this.entries)
      if (effect.session.connectionId === connectionId && (kind === null || effect.kind === kind)) {
        this.entries.delete(id); // id/effect never remove another sender's events.
        removed = true;
      }
    return removed;
  }
  /** @param {object} effect Internal authenticated effect. */
  valid(effect) {
    const authority = this.host.authority; // Current world, not the effect's captured one.
    const entry = authority.sessions.get(effect.session.connectionId); // Disconnected identities cannot retain previews.
    return (
      effect.expires > this.now() &&
      entry?.capability === effect.session &&
      effect.worldId === authority.worldId &&
      effect.generation === authority.generation &&
      entry.navigation.sceneId === effect.sceneId &&
      entry.navigation.revision === effect.navigationRevision &&
      authority.state.scenes.some(
        (scene) => scene.sceneId === effect.sceneId && scene.revision === effect.revision,
      ) &&
      this.host.loading.interactive(effect.session) &&
      canViewToolCell(authority, effect.session, effect.sceneId, effect.start) &&
      canViewToolCell(authority, effect.session, effect.sceneId, effect.end)
    );
  }
  observe() {
    let changed = false; // Publish removals exactly when validity changes.
    for (const [id, effect] of this.entries)
      if (!this.valid(effect)) {
        this.entries.delete(id);
        changed = true;
      } // id/effect belong to one live sender.
    for (const id of this.serials.keys())
      if (!this.host.authority.sessions.has(id)) {
        this.serials.delete(id);
        this.rates.delete(id);
      } // id cannot leak across reconnect identities.
    if (changed) this.publish();
  }
  /** @param {object} session Recipient capability. */
  state(session) {
    const authority = this.host.authority; // Read only current committed metadata.
    const recipient = authority.authenticated(session); // Receiver must also be live.
    const effects = []; // At most nine safe projected entries.
    for (const effect of this.entries.values()) {
      // effect is filtered separately for measurement and indication.
      if (
        !this.valid(effect) ||
        recipient.navigation.sceneId !== effect.sceneId ||
        (effect.kind === "point" &&
          !canViewToolCell(authority, session, effect.sceneId, effect.start))
      )
        continue;
      const duration = effect.kind === "point" ? TOOLS.indicationMs : TOOLS.leaseMs;
      // Fractional clock arithmetic can round the initial remaining time above its duration.
      const remainingMs = Math.min(duration, Math.max(0, Math.ceil(effect.expires - this.now())));
      effects.push({
        connectionId: effect.session.connectionId,
        serial: effect.serial,
        displayName: authority.authenticated(effect.session).displayName,
        kind: effect.kind,
        color: effect.color,
        start: effect.start,
        end: effect.end,
        distance: toolDistance(effect.start, effect.end, authority.state.settings.distancePerGrid),
        remainingMs,
      });
    }
    return {
      worldId: authority.worldId,
      generation: authority.generation,
      sceneId: recipient.navigation.sceneId,
      navigationRevision: recipient.navigation.revision,
      effects,
      serial: this.serials.get(session.connectionId) ?? 0,
    };
  }
  publish() {
    for (const record of this.host.records.values()) {
      // record is an authenticated ready TLS peer; tools never queue into bootstrap/replay.
      if (!record.ready || !record.session) continue;
      try {
        const state = this.state(record.session); // Small recipient-specific snapshot, already filtered before serialization.
        if (!state.effects.length && state.serial === 0 && !record.toolsSignature) continue; // An untouched receiver needs no empty tool packet on unrelated card/chat commits.
        const signature = JSON.stringify({
          ...state,
          effects: state.effects.map((effect) => ({
            ...effect,
            remainingMs: undefined,
            expires: this.entries.get(
              effect.kind === "measure"
                ? effect.connectionId
                : `${effect.connectionId}:${effect.serial}`,
            )?.expires,
          })),
        }); // effect/signature compare semantic content and lease extension, excluding time spent serializing this packet.
        if (signature === record.toolsSignature) continue;
        record.channel.send({ type: "tools.state", state });
        record.toolsSignature = signature; // Only a successful send advances this bounded connection-owned publication cursor.
      } catch {
        record.socket.destroy();
      } // A broken channel closes and releases all sender effects through the existing lifecycle.
    }
  }
  clear() {
    this.entries.clear();
    this.serials.clear();
    this.rates.clear();
  }
  dispose() {
    clearInterval(this.timer);
    this.clear();
  }
}
