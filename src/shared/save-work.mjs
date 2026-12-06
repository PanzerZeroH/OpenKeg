import { exportEntries, exportPanelEntries } from "./exports.mjs";

/** Metadata polling interval in milliseconds; no card/image bytes enter this controller. */
export const SAVE_POLL_MS = 250;

/** One room-scoped explicit-save owner shared by floating cards and the PL material panel.
 * UI filtering never changes the core's complete authorization candidates. */
export class SaveWork {
  /** @param {object} options Authenticated api, room getter, draft guard, changed/notice callbacks and optional test clock. */
  constructor(options) {
    this.options = options; // Page-owned callbacks; the core owns every file and authorization decision.
    this.controller = null; // Single request slot, retained through cancellation until finally settles.
    this.target = null; // Immutable captured entry, independent of any panel selection or open window.
    this.status = null; // Current verified byte metadata or atomic-publication receipt.
    this.error = null; // Save-only error; never written into a card's load/edit error field.
    this.identity = null; // Current role/world/generation, excluding the PL-only download toggle for GM.
  }
  /** @param {object} room Latest ordered local room state. */
  observe(room) {
    const identity = room.snapshot
      ? `${room.role}:${room.snapshot.projection.worldId}:${room.snapshot.projection.generation}`
      : null; // An old request cannot publish feedback into a new room context.
    const allowed = Boolean(
      identity &&
      !room.synchronizing &&
      (room.role === "gm" ||
        (room.role === "pl" && room.snapshot.projection.settings.allowDownloads)),
    ); // Readiness and download permission remain authoritative.
    const current =
      this.target &&
      exportEntries(room.snapshot?.projection, room.role).find((entry) =>
        Object.keys(this.target.input).every((key) => entry.input[key] === this.target.input[key]),
      ); // entry/key match all captured authorization and content epochs, not just the ID.
    if (!allowed || identity !== this.identity || (this.target && !current)) {
      this.controller?.abort();
      this.target = null;
      this.status = null;
      this.error = null;
    }
    this.identity = identity;
    this.publish();
  }
  publish() {
    this.options.changed?.(); // Refresh only save controls, preserving card fields/scroll/focus.
  }
  cancel() {
    this.controller?.abort(); // HTTP cancellation owns this job; already committed files stay core-owned.
    this.publish();
  }
  /** @param {string} id Exact readable card requested by its floating view. */
  saveCard(id) {
    const entry = exportEntries(
      this.options.room().snapshot?.projection,
      this.options.room().role,
    ).find((candidate) => candidate.input.kind === "card" && candidate.input.id === id); // candidate cannot silently fall back to another card.
    return this.start(entry);
  }
  /** @param {string|null} selection PL panel's kind:id choice, never the active job target. */
  saveMaterial(selection) {
    const entry = exportPanelEntries(
      this.options.room().snapshot?.projection,
      this.options.room().role,
    ).find((candidate) => `${candidate.input.kind}:${candidate.input.id}` === selection); // candidate excludes complete cards only for this UI entry point.
    return this.start(entry);
  }
  feedback() {
    if (this.error) return { textId: this.error.textId ?? "error.IO", params: this.error.params };
    if (this.controller && this.target)
      return {
        textId: this.options.room().role === "gm" ? "export.gmWorking" : "export.working",
        params: { bytes: this.status?.completed ?? 0, total: this.status?.total ?? 0 },
      };
    return this.status?.last
      ? {
          textId: this.status.last.safetyProcessed ? "export.savedSanitized" : "export.saved",
          params: { path: this.status.last.relativePath },
        }
      : null;
  }
  /** @param {object|undefined} entry Currently legal, revision-bound entry captured at the explicit click. */
  async start(entry) {
    if (this.controller) return; // Every view shares this slot; no duplicate POST or frontend queue.
    if (!entry || !this.identity || this.options.room().synchronizing) {
      this.options.notice?.({ textId: "error.STALE" });
      return;
    }
    this.target = entry;
    this.status = null;
    this.error = null;
    if (entry.input.kind === "card" && !this.options.canSaveCard(entry.input.id)) {
      this.error = { textId: "error.CARD_UNSAVED" };
      this.publish();
      this.options.notice?.(this.error);
      return;
    }
    const controller = new AbortController(); // Stable job token survives card/window/panel rerenders.
    const identity = this.identity; // Captured context suppresses late success/failure after revocation/reset.
    const current = () =>
      this.controller === controller && this.target === entry && this.identity === identity; // No old callback may mutate another job.
    this.controller = controller;
    this.publish();
    const schedule = this.options.schedule ?? setInterval; // Test clock may retain stale callbacks for race verification.
    const unschedule = this.options.unschedule ?? clearInterval; // Always releases this job's sole polling timer.
    const timer = schedule(async () => {
      try {
        const state = await this.options.api("/api/exports", undefined, controller.signal); // Metadata only, never payload bytes.
        if (current() && !controller.signal.aborted && !this.status?.last) {
          this.status = { completed: state.completed, total: state.total }; // Poll must not import another job's last receipt/error.
          this.publish();
        }
      } catch {
        // The owned POST supplies the actual failure; failed progress polling invents no result.
      }
    }, SAVE_POLL_MS);
    try {
      const receipt = await this.options.api("/api/exports/save", entry.input, controller.signal); // Core validates and atomically commits before success.
      if (current()) {
        if (controller.signal.aborted) this.error = { textId: "error.CANCELLED" };
        else this.status = { last: receipt };
      }
    } catch (error) {
      // error is a sanitized domain failure or transport rejection, isolated from card edits.
      if (current()) this.error = controller.signal.aborted ? { textId: "error.CANCELLED" } : error;
    } finally {
      unschedule(timer);
      const visible = current(); // Capture before releasing the request slot.
      if (this.controller === controller) this.controller = null;
      this.publish();
      if (visible) {
        const feedback = this.feedback(); // Announce completion even if its source card has been closed.
        if (feedback) this.options.notice?.(feedback);
      }
    }
  }
}
