import { CAMERA, panCamera, stepFloor, integrateCamera, viewportSpan } from "./scene-camera.mjs";
import { SCENE } from "./scene-geometry.mjs";
import { DEFAULT_BINDINGS } from "./scene-tools.mjs";

/** Action mapping is injectable for chapter27; null/omitted actions are disabled without changing rules. */
export const SCENE_KEYS = DEFAULT_BINDINGS;
/** One focused viewport owns all continuous input. Aborting cancels listeners, capture and held actions. */
export class SceneInput {
  /** @param {HTMLElement} surface Focusable scene only. @param {object} state Local camera. @param {Function} spacing Latest shared spacing. @param {Function} changed Request render. @param {object} bindings Key-code/action mapping. */
  constructor(surface, state, spacing, changed, bindings = SCENE_KEYS) {
    this.surface = surface;
    this.state = state;
    this.spacing = spacing;
    this.changed = changed; // Current viewport, state and live dependency providers.
    this.bindings = bindings; // Replaced atomically after a successful local settings save.
    this.keys = new Set();
    this.held = new Set(); // Keyboard and pointer-button sources are separate so releases cannot cancel another source.
    this.drag = null;
    this.suspended = false; // Current native pointer capture; external window drags suspend the owner.
    this.controller = new AbortController(); // Exactly one listener lifetime.
    const options = { signal: this.controller.signal }; // Shared abort subscription.
    surface.addEventListener(
      "keydown",
      (event) => {
        // event only intercepted when the scene itself has operation focus.
        const action = this.bindings[event.code]; // Stable action rather than translated text.
        if (
          document.activeElement !== surface ||
          this.suspended ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          !action
        )
          return;
        event.preventDefault();
        if (action === "floorUp" || action === "floorDown") {
          if (!event.repeat) stepFloor(state, spacing(), action === "floorUp" ? 1 : -1);
        } else this.keys.add(action);
        changed();
      },
      options,
    );
    window.addEventListener(
      "keyup",
      (event) => {
        this.keys.delete(this.bindings[event.code]);
      },
      options,
    ); // event clears even if focus changed before release.
    window.addEventListener("blur", () => this.stop(), options);
    surface.addEventListener("blur", () => this.stop(), options); // Losing scene operation focus also stops when no replacement input receives focus.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) this.stop();
      },
      options,
    );
    document.addEventListener(
      "focusin",
      (event) => {
        if (event.target !== surface) this.stop();
      },
      options,
    ); // event isolates all form, dialog and independent-window inputs.
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!surface.contains(event.target)) this.stop();
      },
      { ...options, capture: true },
    ); // event stops before a floating window begins dragging, even without focus change.
    document.addEventListener("dragstart", () => this.stop(), options);
    surface.addEventListener("contextmenu", (event) => event.preventDefault(), options); // event suppresses only the map's native menu.
    surface.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target !== surface && event.target.tagName !== "CANVAS") return;
        surface.focus();
        if (![1, 2].includes(event.button) || this.suspended) return;
        event.preventDefault();
        surface.setPointerCapture(event.pointerId);
        this.drag = {
          id: event.pointerId,
          button: event.button,
          x: event.clientX,
          y: event.clientY,
        };
      },
      options,
    ); // event starts bounded viewport-only pan/orbit.
    surface.addEventListener(
      "pointermove",
      (event) => {
        if (!this.drag || event.pointerId !== this.drag.id) return;
        const dx = event.clientX - this.drag.x,
          dy = event.clientY - this.drag.y; // CSS pixel displacement since the previous event.
        this.drag.x = event.clientX;
        this.drag.y = event.clientY;
        if (this.drag.button === 1) {
          const visibleSpan = viewportSpan(state, surface.clientWidth, surface.clientHeight); // Shared projection keeps native drag distance aligned with the rendered world after resize.
          panCamera(
            state,
            (-dx * visibleSpan) / surface.clientHeight,
            (dy * visibleSpan) / surface.clientHeight / Math.sin(state.elevation * SCENE.radians),
          );
        } else {
          state.azimuth -= dx * CAMERA.dragDegrees;
          if (!state.top) state.elevation += dy * CAMERA.dragDegrees;
        }
        changed();
      },
      options,
    ); // event never changes focus height.
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      surface.addEventListener(
        type,
        (event) => {
          if (type === "pointerup" && this.drag && event.button !== this.drag.button) return;
          this.releaseDrag(type === "pointerup" && Boolean(event.buttons & 1)); // Keep a concurrent primary tool's native capture when the camera button alone is released.
        },
        options,
      ); // type/event end only the corresponding native camera drag.
    surface.addEventListener(
      "wheel",
      (event) => {
        if (this.suspended || (event.target !== surface && event.target.tagName !== "CANVAS"))
          return;
        event.preventDefault();
        const units =
          event.deltaMode === 1
            ? CAMERA.wheelLine
            : event.deltaMode === 2
              ? surface.clientHeight
              : 1; // Normalize line/page wheel devices to CSS pixels.
        state.span *= Math.exp(
          Math.max(-CAMERA.maxWheel, Math.min(CAMERA.maxWheel, event.deltaY * units)) *
            CAMERA.wheelSpeed,
        );
        changed();
      },
      { ...options, passive: false },
    );
  }
  /** @param {number} seconds Bounded animation delta. */
  tick(seconds) {
    if (!this.suspended && (this.keys.size || this.held.size)) {
      integrateCamera(this.state, new Set([...this.keys, ...this.held]), seconds, this.spacing());
      this.changed();
    }
  }
  /** @param {HTMLElement} control Hold-to-rise/fall button. @param {string} action Stable action. @param {AbortSignal} signal Panel listener lifetime, defaulting to this scene. */
  bindHold(control, action, signal = this.controller.signal) {
    const options = { signal }; // Panel owner aborts detached controls; scene disposal also aborts that panel owner.
    control.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0 || control.disabled) return;
        event.preventDefault();
        control.focus(); // Clear previous keyboard motion before starting this explicit held action, not after it.
        control.setPointerCapture(event.pointerId);
        this.held.add(action);
        this.changed();
      },
      options,
    ); // event holds only this pointer action; simultaneous opposite actions cancel in the integrator.
    for (const type of ["pointerup", "pointercancel", "lostpointercapture", "blur"])
      control.addEventListener(type, () => this.held.delete(action), options); // type always releases continuous motion.
    control.addEventListener(
      "keydown",
      (event) => {
        if (["Space", "Enter"].includes(event.code)) {
          event.preventDefault();
          this.held.add(action);
        }
      },
      options,
    ); // event permits keyboard activation of the explicit hold button, not global scene shortcuts.
    control.addEventListener("keyup", () => this.held.delete(action), options);
  }
  /** @param {boolean} keepCapture A primary tool still owns this mouse pointer when the middle/right camera drag ends. */
  releaseDrag(keepCapture = false) {
    const drag = this.drag;
    this.drag = null;
    if (drag && !keepCapture && this.surface.hasPointerCapture(drag.id))
      this.surface.releasePointerCapture(drag.id);
  } // drag captures previous pointer before reentrant lostcapture.
  stop() {
    this.keys.clear();
    this.held.clear();
    this.releaseDrag();
  }
  /** @param {boolean} suspended Floating-window/editor drag state; caller must clear it after the drag. */
  suspend(suspended) {
    this.suspended = suspended;
    this.stop();
  }
  dispose() {
    this.stop();
    this.controller.abort();
  }
  /** @param {object} bindings Complete validated new physical key map. */
  rebind(bindings) {
    this.stop();
    this.bindings = bindings;
  }
}
