import { element, button } from "./components.mjs";
import { ENGINE } from "./limits.mjs";
import { FOG } from "./fog.mjs";
import { focusFloor } from "./scene-geometry.mjs";

/** Local locked-floor gesture; only released rectangles enter the authoritative command path. */
export class FogUI {
  /** @param {object} tools Existing mutually exclusive input owner. */
  constructor(tools) {
    this.tools = tools; // Existing cancellation and readiness policy.
    this.viewport = tools.viewport; // Shared camera and renderer, no second 3D context.
    this.mode = "create"; // Local submode, never persisted.
    this.active = null; // Captured floor/endpoints/pointer/context until release.
    this.pending = null; // Exact uncertain-outcome envelope for explicit same-ID retry.
    this.busy = false; // One command in flight.
    this.context = null; // Navigation/configuration identity.
    this.controller = new AbortController(); // Cancels late local replies on world/navigation changes.
    this.canvas = element("canvas", "scene-tool-overlay"); // Local preview only; pointer-transparent.
    this.label = element("div", "fog-lock-label"); // Translated locked-floor feedback.
    this.label.setAttribute("role", "status");
    for (const type of ["pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
      // type is a native gesture lifecycle event.
      this.viewport.surface.addEventListener(
        type,
        (event) => {
          // event never submits on cancellation/lost capture.
          if (!this.active || event.pointerId !== this.active.pointer) return;
          if (type === "pointermove") {
            this.active.x = event.clientX;
            this.active.y = event.clientY;
            this.tick();
          } else if (type === "pointerup" && event.button === 0) {
            this.active.x = event.clientX;
            this.active.y = event.clientY;
            this.tick();
            if (!this.active) return;
            const active = this.active; // Capture before release triggers lostcapture.
            this.cancel();
            if (this.tools.ready()) void this.submit(active);
          } else if (type !== "pointerup") this.cancel();
        },
        { capture: true },
      );
    }
    window.addEventListener("blur", () => this.cancel());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.cancel();
    });
    document.addEventListener("focusin", (event) => {
      if (event.target !== this.viewport.surface) this.cancel();
    }); // event entering a form cancels only unfinished work.
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!this.viewport.surface.contains(event.target)) this.cancel();
      },
      { capture: true },
    ); // event covers draggable windows without focus changes.
    window.addEventListener("pagehide", () => {
      this.cancel();
      this.controller.abort();
    });
  }
  controls() {
    const panel = element("div", "fog-controls"); // Recreated on language changes; local mode survives.
    for (const mode of ["create", "remove"]) {
      // mode is an allowed product submode.
      const control = button(this.viewport.text(`fog.${mode}`), () => {
        this.cancel();
        this.mode = mode;
        this.refresh();
      }); // Accessible wrapping toggle.
      control.dataset.fogMode = mode;
      panel.append(control);
    }
    const retry = button(this.viewport.text("fog.retry"), () => this.submit()); // Unknown outcomes never generate a new command identity.
    retry.dataset.fogRetry = "true";
    panel.append(retry);
    return panel;
  }
  refresh() {
    for (const panel of document.querySelectorAll(".fog-controls"))
      panel.hidden = this.tools.mode !== "fog"; // panel is GM-only toolbar content.
    for (const control of document.querySelectorAll("[data-fog-mode]")) {
      // control preserves shared toggle styling.
      control.setAttribute("aria-pressed", String(control.dataset.fogMode === this.mode));
      control.disabled = this.busy || !this.tools.ready();
    }
    for (const retry of document.querySelectorAll("[data-fog-retry]")) {
      retry.hidden = !this.pending;
      retry.disabled = this.busy || !this.tools.ready();
    } // retry exposes only unresolved submissions.
    if (this.active)
      this.label.textContent = this.viewport.text("fog.locked", { floor: this.active.start.floor });
  }
  observe() {
    const context = JSON.stringify(this.tools.context()); // Geometry/nav/world changes invalidate an uncommitted rectangle.
    if (context !== this.context || this.viewport.owner.hooks.room().role !== "gm") {
      this.cancel();
      this.controller.abort();
      this.controller = new AbortController();
      this.pending = null;
      this.busy = false;
      this.context = context;
    }
    if (!this.tools.ready()) this.cancel();
    this.refresh();
  }
  /** @param {PointerEvent} event Primary press on the real scene surface. */
  press(event) {
    if (this.busy || this.pending || this.viewport.owner.hooks.room().role !== "gm") return;
    const floor = focusFloor(this.viewport.state.height, this.viewport.spacing); // Lock actual height before any subsequent camera movement.
    const start = this.viewport.renderer.fogPoint(event.clientX, event.clientY, floor, true); // Initial point must be a map on the focused floor.
    if (!start) return;
    this.active = {
      start,
      end: start,
      x: event.clientX,
      y: event.clientY,
      pointer: event.pointerId,
      mode: this.mode,
      context: this.tools.context(),
    }; // Immutable target context, mutable end only.
    this.viewport.surface.setPointerCapture(event.pointerId);
    this.viewport.surface.append(this.canvas, this.label);
    this.refresh();
    this.tick();
  }
  cancel() {
    const active = this.active; // Clear before native release reentrancy.
    this.active = null;
    if (active && this.viewport.surface.hasPointerCapture(active.pointer))
      this.viewport.surface.releasePointerCapture(active.pointer);
    this.canvas.remove();
    this.label.remove();
  }
  tick() {
    if (!this.active) return;
    if (
      !this.tools.ready() ||
      this.tools.mode !== "fog" ||
      !this.viewport.renderer.isFloorVisible(this.active.start.floor)
    ) {
      this.cancel();
      return;
    }
    const end = this.viewport.renderer.fogPoint(
      this.active.x,
      this.active.y,
      this.active.start.floor,
    ); // Always uses the captured floor; gaps are valid endpoints.
    if (end) this.active.end = end;
    const start = this.active.start; // Locked origin.
    const target = this.active.end; // Last valid bounded plane intersection.
    const minX = Math.min(start.x, target.x),
      minY = Math.min(start.y, target.y),
      maxX = Math.max(start.x, target.x) + 1,
      maxY = Math.max(start.y, target.y) + 1; // Inclusive rectangle outer edges.
    this.canvas.width = this.viewport.surface.clientWidth;
    this.canvas.height = this.viewport.surface.clientHeight;
    const context = this.canvas.getContext("2d"); // Local temporary overlay, no shared state or resources.
    context.strokeStyle = FOG.previewStroke;
    context.fillStyle = FOG.previewFill;
    context.lineWidth = FOG.previewLine; // Existing toolbar palette, independent of the personal tool RGB.
    context.beginPath();
    for (const [index, corner] of [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ].entries()) {
      // index/corner selects each projected rectangle corner.
      const point = this.viewport.renderer.screenCenter({
        x: corner[0],
        y: corner[1],
        floor: start.floor,
        width: 0,
        height: 0,
      }); // Exact grid edge, not cell center.
      if (index === 0) context.moveTo(point.x, point.y);
      else context.lineTo(point.x, point.y);
    }
    context.closePath();
    context.fill();
    context.stroke();
    this.refresh();
  }
  /** @param {object|undefined} active Completed rectangle; omitted only for explicit identical-envelope retry. */
  async submit(active) {
    if (this.busy || !this.tools.ready()) return;
    const hooks = this.viewport.owner.hooks; // Existing authorized loopback transport.
    const controller = this.controller; // Reject old world replies after cancellation.
    if (active) {
      const snapshot = hooks.room().snapshot; // Capture the existing dedup window, never invent another authority.
      this.pending = {
        windowId: snapshot.windowId,
        command: {
          protocolVersion: ENGINE.protocolVersion,
          commandId: crypto.randomUUID(),
          worldId: active.context.worldId,
          generation: active.context.generation,
          entityId: active.context.sceneId,
          revision: active.context.revision,
          kind: "fog.edit",
          payload: {
            navigationRevision: active.context.navigationRevision,
            mode: active.mode,
            start: active.start,
            end: active.end,
          },
        },
      };
    }
    if (!this.pending) return;
    const input = this.pending; // Same commandId retained for uncertain results.
    this.busy = true;
    this.refresh();
    try {
      try {
        await hooks.api("/api/room/command", input, controller.signal);
      } catch (error) {
        // error distinguishes known full ledger from an unknown commit outcome.
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await hooks.api("/api/room/window", { windowId: input.windowId }, controller.signal)
        ).windowId;
        await hooks.api("/api/room/command", input, controller.signal);
      }
      if (controller.signal.aborted) return;
      this.pending = null;
      hooks.update((await hooks.api("/api/state", undefined, controller.signal)).room);
    } catch (error) {
      // Known failures discard the command; unknown outcomes remain explicitly retryable.
      if (controller.signal.aborted) return;
      if (
        !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
        error.name !== "TypeError"
      )
        this.pending = null;
      hooks.error(error);
    } finally {
      if (controller === this.controller) {
        this.busy = false;
        this.refresh();
      }
    }
  }
}
