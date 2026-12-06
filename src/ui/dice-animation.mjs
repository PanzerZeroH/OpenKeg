import { element } from "./components.mjs";
import { VISUAL, RollVisualFeed, VisibleHold, visualDice } from "./dice-visuals.mjs";
import { ENGINE } from "./limits.mjs";

/** Room-scoped, nonmodal result popup shared by ordinary and quick rolls. */
export class DiceAnimation {
  /** @param {Function} text Live catalog lookup. @param {Function} onReveal Refreshes visible history.
   * @param {Function} onMove Submits the completed position to the local settings owner. */
  constructor(text, onReveal, onMove) {
    this.text = text; // Translator remains valid across shell language changes.
    this.onReveal = onReveal; // UI-only notification after the result is visible in the popup.
    this.onMove = onMove; // UI-only change, independent of the authority and playback timers.
    this.epoch = 0; // Cancels delayed imports/frames across hidden pages and world changes.
    this.hold = new VisibleHold(); // Owns the full visible hold and rejects late callbacks.
    this.reset();
    this.events = new AbortController(); // Page lifetime; sidebar tabs never cancel it.
    document.addEventListener("visibilitychange", () => this.visibility(), {
      signal: this.events.signal,
    });
    window.addEventListener("resize", () => this.attached(), { signal: this.events.signal });
    window.addEventListener(
      "pagehide",
      () => {
        this.reset();
        this.events.abort();
      },
      { signal: this.events.signal },
    );
  }
  /** @param {HTMLElement} frame Room shell; reparenting preserves popup/GPU/timer on translation. */
  mount(frame) {
    this.layer ??= element("div", "dice-popup-layer"); // Independent room layer outside the scrolling sidebar.
    this.endDrag(false); // Reparenting ends the native pointer capture owned by the old shell.
    frame.append(this.layer);
    this.translate();
    void this.next();
  }
  /** Apply the position after the new shell has measurable geometry. */
  attached() {
    this.place(this.drag?.position ?? this.position);
  }
  /** @param {string} roomId Authenticated room identity. @param {object|undefined} position Remembered CSS coordinates. */
  setRoom(roomId, position) {
    if (roomId === this.roomId) return;
    if (this.roomId) this.cancelCurrent();
    this.feed.seen = null; // Establish a new baseline before any playback in a different room.
    this.roomId = roomId;
    this.position = position;
  }
  reset() {
    this.detach();
    this.roomId = null; // The next authenticated snapshot selects the personal position again.
    this.position = undefined; // No position is carried from the previous room's DOM.
    this.feed = new RollVisualFeed(); // Initial join/resync establishes a bounded baseline, not playback.
    this.paused = document.hidden; // Ignore duplicate visible events that could allocate a second renderer.
    this.allowSecret = false; // Set exclusively from the authenticated core-local role.
  }
  /** @param {object|undefined} history Validated recipient history. @param {string} role Core-authenticated role. @param {boolean} syncing Resync suppresses historical playback. */
  observe(history, role, syncing) {
    this.allowSecret = role === "gm";
    if (syncing) {
      this.cancelCurrent();
      this.feed.seen = null;
      return;
    }
    if (!history) return;
    this.feed.observe(history.entries, Boolean(this.layer)); // Receive across all tabs; hidden pages retain a bounded queue.
    void this.next();
  }
  /** Pending IDs are derived from the bounded playback state; dropped animations become visible in history. */
  unrevealedRollIds() {
    const ids = this.feed.queue.map((result) => result.rollId); // result is a queued recipient-visible roll.
    if (this.current && !this.revealed) ids.unshift(this.current.rollId);
    return ids;
  }
  get revealed() {
    return this.phase === "settled" || this.phase === "fallback";
  }
  /** Current is the presentation lock until playback and its full hold complete. */
  async next() {
    if (this.current || !this.layer || document.hidden) return;
    const result = this.feed.queue.shift(); // At most3 waiting results; core history remains independent.
    if (!result) return;
    try {
      visualDice(result, this.allowSecret);
    } catch {
      void this.next();
      return;
    } // Reject PL secrets before creating any popup or notification.
    this.current = result; // Same immutable result drives popup text and actual model faces.
    this.root = element("section", "dice-animation"); // Exists only while loading, animating or holding a result.
    this.offset = { x: 0, y: 0 }; // Translation of this DOM instance from its default flex layout in CSS pixels.
    this.root.dataset.playingId = result.rollId;
    this.root.setAttribute("role", "status");
    this.root.setAttribute("aria-live", "polite");
    this.heading = element("h2"); // Localized accessible title, never automatically focused.
    this.heading.addEventListener("pointerdown", (event) => this.startDrag(event)); // event only comes from the title region.
    this.output = element("p", "animation-result"); // Result text stays empty until the dice settle or rendering fails.
    this.output.dataset.rollId = result.rollId;
    this.status = element("p", "muted"); // Playback/fallback state for this same result.
    const copy = element("div", "dice-popup-copy"); // Independently scrolling text column leaves model faces visible in short viewports.
    copy.append(this.output, this.status);
    this.host = element("div", "dice-tray"); // Scrollable GPU mount separate from sidebar controls.
    this.root.append(this.heading, this.host, copy);
    this.layer.append(this.root);
    this.phase = "loading"; // Presentation state never determines authority values.
    this.translate();
    this.attached();
    await this.renderCurrent();
  }
  /** @param {object|undefined} position Preferred top-left coordinates relative to the popup layer. */
  place(position) {
    if (!this.root?.isConnected || this.root.hidden) return;
    if (!position) {
      this.root.style.translate = "";
      this.offset = { x: 0, y: 0 }; // Restore the default flex origin when a first drag is canceled.
      return;
    }
    const layer = this.layer.getBoundingClientRect(); // Visible room surface in client CSS pixels.
    const popup = this.root.getBoundingClientRect(); // Actual translated box, including border and padding.
    const maximumX = Math.min(ENGINE.dicePopupCoordinate, Math.floor(layer.width - popup.width)); // Rightmost room-relative origin.
    const maximumY = Math.min(ENGINE.dicePopupCoordinate, Math.floor(layer.height - popup.height)); // Bottommost room-relative origin.
    const x = Math.max(0, Math.min(Math.round(position.x), maximumX)); // Applied left edge in whole CSS pixels.
    const y = Math.max(0, Math.min(Math.round(position.y), maximumY)); // Applied top edge in whole CSS pixels.
    this.offset = {
      x: layer.left + x - (popup.left - this.offset.x),
      y: layer.top + y - (popup.top - this.offset.y),
    }; // Subtract the previous translation to recover the current layout origin after resizing.
    this.root.style.translate = `${this.offset.x}px ${this.offset.y}px`;
    return { x, y };
  }
  /** @param {PointerEvent} event Primary pointer pressed on the popup heading. */
  startDrag(event) {
    if (!this.roomId || this.drag || !event.isPrimary || event.button !== 0) return;
    const popup = this.root.getBoundingClientRect(); // Current popup box in client CSS pixels.
    const layer = this.layer.getBoundingClientRect(); // Room coordinate origin when the drag starts.
    const startX = Math.round(popup.left - layer.left); // Original room-relative horizontal position.
    const startY = Math.round(popup.top - layer.top); // Original room-relative vertical position.
    const grabX = event.clientX - popup.left; // Horizontal grab offset within the popup.
    const grabY = event.clientY - popup.top; // Vertical grab offset within the popup.
    const header = this.heading; // Native pointer capture owner for this popup only.
    const pointerId = event.pointerId; // Identifies the only pointer allowed to move or end this gesture.
    const controller = new AbortController(); // Releases all gesture listeners on every exit path.
    const options = { signal: controller.signal }; // All temporary listeners share the same lifetime.
    header.setPointerCapture(pointerId);
    this.drag = { header, pointerId, controller, position: undefined }; // Preview remains transient until completion.
    header.addEventListener(
      "pointermove",
      (move) => {
        // move supplies the captured pointer in client pixels. Re-read the layer origin if the window resized.
        if (move.pointerId !== pointerId) return;
        const bounds = this.layer.getBoundingClientRect(); // Latest room layer origin.
        const position = this.place({
          x: move.clientX - grabX - bounds.left,
          y: move.clientY - grabY - bounds.top,
        }); // Clamped preview in room coordinates.
        this.drag.position =
          position && (position.x !== startX || position.y !== startY) ? position : undefined;
      },
      options,
    );
    header.addEventListener(
      "pointerup",
      (release) => {
        if (release.pointerId === pointerId) this.endDrag(true); // release commits the completed gesture.
      },
      options,
    );
    for (const type of ["pointercancel", "lostpointercapture"]) {
      // type covers native gesture interruption and capture loss.
      header.addEventListener(
        type,
        (cancel) => {
          if (cancel.pointerId === pointerId) this.endDrag(false); // cancel discards an interrupted preview.
        },
        options,
      );
    }
    event.preventDefault(); // Preserve chat focus and avoid selecting the title while dragging.
  }
  /** @param {boolean} commit Keep a moved position on release or normal timed close. */
  endDrag(commit) {
    const drag = this.drag; // Captured pointer and latest visible preview, if any.
    if (!drag) return;
    this.drag = null;
    drag.controller.abort();
    if (drag.header.hasPointerCapture(drag.pointerId))
      drag.header.releasePointerCapture(drag.pointerId);
    if (commit && drag.position) {
      this.position = this.place(drag.position) ?? drag.position;
      this.onMove(this.roomId, this.position);
    } else this.place(this.position);
  }
  translate() {
    if (!this.current || !this.root) return;
    this.root.dataset.state = this.phase;
    this.root.setAttribute("aria-label", this.text("dice.animation"));
    this.heading.textContent = this.text("dice.animation");
    this.output.textContent = this.revealed
      ? this.text("dice.animationResult", {
          name: `${this.current.senderName}${this.current.secret ? ` · ${this.text("dice.secret")}` : ""}`,
          values: this.current.values.join(", "),
          total: this.current.total,
        })
      : "";
    this.status.textContent = this.text(
      this.phase === "fallback"
        ? "dice.animationFailed"
        : this.phase === "settled"
          ? "dice.animationDone"
          : "dice.animationPlaying",
    );
  }
  /** @param {boolean} terminal Rebuild final pose after a hidden-page pause without restarting the hold. */
  async renderCurrent(terminal = false) {
    const epoch = this.epoch; // Guards every delayed module continuation.
    const result = this.current; // Existing authority result; resuming cannot draw again.
    const duration = this.feed.queue.length ? VISUAL.catchup : VISUAL.duration; // Shorten motion only, never the hold.
    try {
      const { DiceTray } = await import("./dice-renderer.mjs"); // Optional renderer; text popup already exists.
      if (epoch !== this.epoch || !result || document.hidden) return;
      this.tray = new DiceTray(this.host, result, this.allowSecret, () => this.fail()); // Sole GPU owner for this popup.
      if (terminal) {
        this.tray.render(1);
        this.hold.resume();
        return;
      }
      this.phase = "playing";
      this.translate();
      const started = performance.now(); // Monotonic animation start, not a room timestamp.
      const tick = (now) => {
        // now is the browser animation-frame timestamp.
        if (epoch !== this.epoch) return;
        try {
          const progress = Math.min(1, (now - started) / duration); // Reach the final pose before starting the hold.
          this.tray.render(progress);
          if (epoch !== this.epoch) return; // Rendering may already have entered fallback or canceled this frame.
          if (progress < 1) this.frame = requestAnimationFrame(tick);
          else {
            this.frame = null;
            this.phase = "settled";
            this.revealAndHold();
          }
        } catch {
          this.fail();
        }
      };
      this.frame = requestAnimationFrame(tick); // Exactly one outstanding frame per active epoch.
    } catch {
      if (epoch === this.epoch) this.fail();
    }
  }
  /** Publish both views in the same task, then start the full visible-time hold. */
  revealAndHold() {
    this.translate();
    this.onReveal();
    this.hold.start(() => this.finish());
    if (document.hidden) this.hold.pause();
  }
  release() {
    if (this.frame !== null && this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.tray?.dispose();
    this.tray = null; // No context/allocations survive popup close or hidden-page pause.
  }
  finish() {
    this.endDrag(true); // The last visible position survives a timed close during the gesture.
    this.epoch++;
    this.release();
    this.hold.cancel();
    this.root?.remove();
    this.root = this.heading = this.output = this.status = this.host = null; // Release the completed result's DOM references.
    this.current = null;
    this.phase = "idle";
    void this.next();
  }
  fail() {
    if (!this.current) return;
    this.epoch++;
    this.release();
    this.phase = "fallback";
    this.host.hidden = true;
    this.revealAndHold();
  }
  visibility() {
    if (document.hidden) {
      if (this.paused) return;
      this.paused = true;
      this.endDrag(false);
      this.epoch++;
      this.hold.pause();
      this.release();
      if (this.root) this.root.hidden = true;
      return;
    }
    const wasPaused = this.paused; // Restore at most once per actual hidden interval, including when no popup was active.
    this.paused = false;
    if (!this.current) {
      void this.next();
      return;
    }
    if (!wasPaused) return;
    this.root.hidden = false;
    this.attached();
    if (this.phase === "fallback") this.hold.resume();
    else void this.renderCurrent(this.phase === "settled");
  }
  cancelCurrent() {
    this.endDrag(false);
    this.epoch++;
    this.release();
    this.hold.cancel();
    if (this.feed) this.feed.queue = [];
    this.root?.remove();
    this.root = this.heading = this.output = this.status = this.host = null;
    this.current = null;
    this.phase = "idle";
  }
  /** Room/page teardown only; feature tabs/language changes preserve the shared popup. */
  detach() {
    this.cancelCurrent();
    this.layer?.remove();
    this.layer = null; // A new room must explicitly mount a fresh owner.
  }
}
