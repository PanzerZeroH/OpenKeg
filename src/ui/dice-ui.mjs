import { element, button, panel } from "/components.mjs";
import { DICE, normalizeConstant } from "/dice.mjs";
import { ENGINE, LIMITS } from "/limits.mjs";
import { CHAT } from "/chat.mjs";
import { DiceAnimation } from "/dice-animation.mjs";

/** One shared GM secret preference and one bounded composer for all future dice entry points. */
export class DiceUI {
  /** @param {object} hooks Shared authenticated api/text/room/update shell hooks. */
  constructor(hooks) {
    this.hooks = hooks; // Same catalog, connection and authority as chat.
    this.positions = []; // Bounded local position list survives playback and room resets in this page.
    this.savingPosition = false; // At most one local write is in flight.
    this.pendingPosition = null; // Faster completed moves replace the single waiting write.
    this.animation = new DiceAnimation(
      hooks.text,
      () => this.renderHistory(this.hooks.room().snapshot?.projection.histories.rolls),
      (roomId, position) => void this.savePosition(roomId, position),
    ); // roomId is the active authenticated room. position holds only its new CSS coordinates.
    this.clear();
  }
  /** @param {object[]} positions Validated personal position list returned by the local core at bootstrap. */
  loadPositions(positions) {
    this.positions = positions;
  }
  /** @param {string} roomId Drag's authenticated room. @param {object} position Completed room-relative CSS coordinates. */
  async savePosition(roomId, position) {
    const moved = { roomId, ...position }; // Local metadata only, applied immediately to later popups in this page.
    const remaining = this.positions.filter((entry) => entry.roomId !== roomId); // entry belongs to a different room.
    this.positions = [moved, ...remaining].slice(0, ENGINE.dicePopupPositions);
    this.pendingPosition = moved;
    if (this.savingPosition) return;
    this.savingPosition = true;
    try {
      while (this.pendingPosition) {
        const pending = this.pendingPosition; // Serial submissions keep a slow response from overwriting a newer position.
        this.pendingPosition = null;
        try {
          await this.hooks.api("/api/settings/dice-popup-position", pending);
        } catch {
          if (!this.pendingPosition && this.hooks.room().snapshot?.roomId === pending.roomId) {
            this.hooks.positionSaveFailed(); // Keep the page position usable and report that persistence failed.
          }
        }
      }
    } finally {
      this.savingPosition = false;
    }
  }
  /** @param {boolean} preserveSecret World reset keeps the room's GM toggle, while leaving/new room resets it. */
  clear(preserveSecret = false) {
    this.animation.reset();
    this.controller?.abort();
    this.list?.replaceChildren();
    this.controller = new AbortController(); // Discards old-world async callbacks.
    this.secret = preserveSecret ? this.secret : false; // Session-only GM preference, never browser storage.
    this.counts = new Map(DICE.sides.map((sides) => [sides, 0])); // sides identifies each logical die type.
    this.constant = "0"; // Draft text normalized only when submitting.
    this.pending = null; // Exact identity/publicity retained for uncertain-outcome retries.
    this.busy = false; // One outstanding HTTP submission.
    this.notice = null; // Catalog-only feedback ID.
    this.list = null; // Current bounded history DOM; detached views are released.
    this.region = null; // Bottom panel belonging to current world.
    this.composer = null; // Sidebar selection controls, released on reset.
    this.toggle = null; // Shared GM toggle DOM reference.
    this.input = null; // Numeric draft input reference; no old-world text retained.
    this.countLabel = null; // Selected-dice summary node.
    this.reset = null; // Draft clear button.
    this.send = null; // Submit/retry button.
    this.status = null; // Catalog feedback node.
    this.visibleHistoryKey = null; // Avoid rebuilding unless the retained history or pending IDs change.
  }
  /** @returns {HTMLElement} GM-only shared toggle, always in sidebar outside feature tabs. */
  secretControl() {
    this.toggle = button(this.hooks.text("shell.secret"), () => {
      this.secret = !this.secret;
      this.refresh();
    });
    this.toggle.dataset.action = "secret";
    this.refresh();
    return this.toggle;
  }
  /** @returns {HTMLElement} Genuine mixed dice selection, independent of scene readiness. */
  view() {
    this.composer = element("section", "dice-composer");
    this.composer.addEventListener("keydown", (event) => event.stopPropagation()); // event belongs to numeric entry, not scene shortcuts.
    this.composer.addEventListener("keyup", (event) => event.stopPropagation()); // event remains local even when Enter is used.
    this.composer.append(element("h2", "", this.hooks.text("shell.dice")));
    const grid = element("div", "dice-grid"); // Wrapping rows remain inside narrow sidebar.
    for (const sides of DICE.sides) {
      // sides is a supported logical die type, including a single D100.
      const row = element("div", "dice-choice"); // Each row owns the controls for one die type.
      const add = button(`+ D${sides}`, () => {
        this.counts.set(sides, this.counts.get(sides) + 1);
        this.refresh();
      }); // Validated again at authority.
      add.dataset.add = String(sides);
      add.setAttribute("aria-label", this.hooks.text("dice.add", { sides }));
      const count = element("output", "dice-count"); // Current per-type count.
      count.dataset.count = String(sides);
      const subtract = button("−", () => {
        this.counts.set(sides, this.counts.get(sides) - 1);
        this.refresh();
      }); // Never decrements below zero.
      subtract.dataset.subtract = String(sides);
      subtract.setAttribute("aria-label", this.hooks.text("dice.subtract", { sides }));
      const clearType = button(this.hooks.text("dice.clearTypeButton"), () => {
        this.counts.set(sides, 0); // Clear only this die type in the local draft.
        this.refresh();
      }); // The accessible name specifies which die type the button clears.
      clearType.dataset.clearType = String(sides);
      clearType.setAttribute("aria-label", this.hooks.text("dice.clearType", { sides }));
      row.append(add, count, subtract, clearType);
      grid.append(row);
    }
    this.countLabel = element("p", "dice-total"); // Total selected logical dice, not animation meshes.
    const label = element("label", "dice-constant", this.hooks.text("dice.constant")); // Localized numeric label wraps naturally.
    this.input = element("input"); // Text allows invalid/blank normalization and decimal truncation per specification.
    this.input.type = "text";
    this.input.inputMode = "decimal";
    this.input.value = this.constant;
    this.input.dataset.action = "constant";
    this.input.addEventListener("input", () => {
      this.constant = this.input.value;
    });
    label.append(this.input);
    this.reset = button(this.hooks.text("dice.clear"), () => {
      for (const sides of DICE.sides) this.counts.set(sides, 0); // sides clears all seven groups.
      this.constant = "0";
      this.input.value = "0";
      this.refresh();
    }); // Explicit draft clearing never changes history.
    this.reset.dataset.action = "clear-dice";
    this.send = button(this.hooks.text("dice.throw"), () => void this.submit(), "primary");
    this.send.dataset.action = "throw";
    this.status = element("p", "dice-status muted"); // Inline feedback remains visible on errors.
    this.status.setAttribute("role", "status");
    this.composer.append(
      grid,
      this.countLabel,
      label,
      this.reset,
      this.send,
      this.status,
      element("p", "muted", this.hooks.text("dice.resultLocation")),
    );
    this.refresh();
    return this.composer;
  }
  /** @returns {HTMLElement} Persistent bottom result region; never appends to chat. */
  historyView() {
    this.region = panel(this.hooks.text("shell.rolls"));
    this.region.id = "roll-region";
    this.list = element("div", "roll-history");
    this.list.tabIndex = 0; // Make the results scrollable by keyboard across browser engines.
    this.list.setAttribute("role", "log");
    this.list.setAttribute("aria-label", this.hooks.text("shell.rolls"));
    this.list.setAttribute("aria-live", "polite");
    this.region.append(this.list);
    this.visibleHistoryKey = null;
    this.refresh();
    return this.region;
  }
  refresh() {
    const room = this.hooks.room(); // Only actual authenticated role enables controls.
    const roomId = room.snapshot?.roomId; // World generations can change while this room identity stays valid.
    if (roomId && !room.synchronizing)
      this.animation.setRoom(
        roomId,
        this.positions.find((entry) => entry.roomId === roomId),
      ); // entry is a local position for this room only.
    const connected = Boolean(room.role && room.snapshot && !room.synchronizing); // Waiting/scene loading does not block dice.
    const count = [...this.counts.values()].reduce((sum, value) => sum + value, 0); // sum/value count logical dice.
    if (this.toggle) {
      this.toggle.disabled = !connected || room.role !== "gm";
      this.toggle.setAttribute("aria-pressed", String(this.secret));
    }
    if (this.composer) {
      const editingLocked = !connected || this.busy || Boolean(this.pending); // Keep the draft stable while confirming the submitted command.
      for (const sides of DICE.sides) {
        // sides selects its existing controls; no field or focus recreation on polls.
        const selected = this.counts.get(sides); // This die type's current draft count.
        const removalDisabled = editingLocked || selected === 0; // Both removal controls require a selected die of this type.
        this.composer.querySelector(`[data-count="${sides}"]`).textContent = String(selected);
        this.composer.querySelector(`[data-add="${sides}"]`).disabled =
          editingLocked || count >= DICE.maximum;
        this.composer.querySelector(`[data-subtract="${sides}"]`).disabled = removalDisabled;
        this.composer.querySelector(`[data-clear-type="${sides}"]`).disabled = removalDisabled;
      }
      this.countLabel.textContent = this.hooks.text("dice.count", { count, maximum: DICE.maximum });
      this.input.disabled = editingLocked;
      this.reset.disabled = editingLocked;
      this.send.disabled = !connected || this.busy || (!this.pending && count === 0);
      this.send.textContent = this.hooks.text(
        this.pending && !this.busy ? "dice.retry" : this.busy ? "dice.sending" : "dice.throw",
      );
      this.status.textContent = this.hooks.text(
        this.notice ?? (room.role === "gm" && this.secret ? "dice.secret" : "dice.public"),
      );
    }
    const history = room.snapshot?.projection.histories.rolls; // Core has already validated the recipient-specific schema.
    this.animation.observe(history, room.role, room.synchronizing);
    this.renderHistory(history);
  }
  /** @param {object|undefined} history Latest validated recipient projection, in authority order. */
  renderHistory(history) {
    if (!this.list) return;
    const unrevealedIds = this.animation.unrevealedRollIds(); // At most the active roll and bounded animation queue.
    const historyKey = `${history?.revision ?? ""}:${unrevealedIds.join(",")}`; // Reveal can change without a new snapshot revision.
    if (this.visibleHistoryKey === historyKey) return;
    const entries = (history?.entries ?? []).filter(
      (result) => !unrevealedIds.includes(result.rollId),
    ); // result is shown only after reveal, skip, or baseline.
    const follow =
      this.list.scrollHeight - this.list.scrollTop <= this.list.clientHeight + CHAT.scrollTolerance; // Shared CSS-pixel tolerance for historical scrolling.
    const scroll = this.list.scrollTop; // Preserve reading older results.
    this.list.replaceChildren();
    for (const result of entries) {
      // result is immutable authority data; textContent prevents names becoming markup.
      const row = element("p", "roll-result");
      row.dataset.rollId = result.rollId;
      row.append(
        element(
          "strong",
          "roll-sender",
          `${result.senderName} · ${result.senderId}${result.secret ? ` · ${this.hooks.text("dice.secret")}` : ""}`,
        ),
        element(
          "span",
          "roll-detail",
          `${result.dice.map((group) => `${group.count}D${group.sides}`).join(" + ")} ${result.constant < 0 ? "−" : "+"} ${Math.abs(result.constant)} → (${result.values.join(" + ")}) ${result.constant < 0 ? "−" : "+"} ${Math.abs(result.constant)} = ${result.total}`,
        ),
      ); // group formats canonical combination without deriving new results.
      this.list.append(row);
    }
    if (!entries.length)
      this.list.append(
        element("p", "muted", this.hooks.text("dice.empty", { maximum: LIMITS.diceHistory })),
      );
    this.list.scrollTop = follow ? this.list.scrollHeight : scroll;
    this.visibleHistoryKey = historyKey;
  }
  /** Snapshot intent once; unknown receipts must retry the same command and never draw again. */
  async submit() {
    const room = this.hooks.room(); // Capture identity/world/window before yielding.
    if (this.busy || !room.snapshot || room.synchronizing || !room.role) return;
    const controller = this.controller; // Prevent canceled callbacks from touching a new world/composer.
    this.pending ??= {
      windowId: room.snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: room.snapshot.projection.worldId,
        generation: room.snapshot.projection.generation,
        entityId: room.snapshot.projection.worldId,
        revision: "1",
        kind: "dice.roll",
        payload: {
          dice: DICE.sides
            .filter((sides) => this.counts.get(sides) > 0)
            .map((sides) => ({ sides, count: this.counts.get(sides) })),
          constant: normalizeConstant(this.constant),
          secret: room.role === "gm" && this.secret,
        },
      },
    }; // sides captures the current selection; future quick rolls share this room preference.
    this.busy = true;
    this.refresh();
    try {
      try {
        await this.hooks.api("/api/room/command", this.pending, controller.signal);
      } catch (error) {
        // error DEDUP_FULL proves no new draw happened; all other unknown outcomes keep their identity.
        if (error.code !== "DEDUP_FULL" || controller.signal.aborted) throw error;
        this.pending.windowId = (
          await this.hooks.api(
            "/api/room/window",
            { windowId: this.pending.windowId },
            controller.signal,
          )
        ).windowId;
        await this.hooks.api("/api/room/command", this.pending, controller.signal);
      }
      if (controller.signal.aborted) return;
      this.pending = null; // Retire the confirmed command so the draft can be rolled again with a new ID.
      this.notice = "dice.sent";
      this.hooks.update(
        (await this.hooks.api("/api/room/state", undefined, controller.signal)).room,
      );
    } catch (error) {
      // error is a sanitized stable core error; no result is fabricated on failure.
      if (controller.signal.aborted) return;
      if (
        [
          "INVALID",
          "CAPACITY",
          "FORBIDDEN",
          "AUTH",
          "STALE",
          "CONFLICT",
          "DEDUP_FULL",
          "BUSY",
          "DISCONNECTED",
        ].includes(error.code)
      )
        this.pending = null;
      this.notice = this.pending ? "dice.uncertain" : (error.textId ?? "status.offline");
    } finally {
      if (!controller.signal.aborted) {
        this.busy = false;
        this.refresh();
      }
    }
  }
}
