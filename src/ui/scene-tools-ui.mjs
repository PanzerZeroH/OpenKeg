import { TOOLS, toolDistance } from "./scene-tools.mjs";
import { element, button } from "./components.mjs";
import { FogUI } from "./fog-ui.mjs";

/** One local mutually exclusive tool, with serialized/coalesced transport and a separate small-state poll. */
export class SceneToolsUI {
  /** @param {object} viewport Existing scene owner; all API/translation/room services remain shared. */
  constructor(viewport) {
    this.viewport = viewport;
    this.mode = null;
    this.active = null; // Local toggle and currently held grid gesture.
    this.effects = [];
    this.localPoints = [];
    this.lastPoint = -Infinity; // Accepted local click cadence, preserving one second for each preview.
    this.observedAt = 0; // Safe effect projection with local monotonic expiry.
    this.serial = 0;
    this.interaction = null; // Identity and captured scene of the current measurement or point sequence.
    this.pending = null; // Latest unsent measurement.
    this.pendingCancel = null; // An unsent cancellation survives the next gesture and goes first.
    this.pointQueue = []; // Bounded individual indication requests; measurement updates alone are coalesced.
    this.sending = false;
    this.inFlight = null; // The in-flight receipt carries its original interaction identity.
    this.lastSent = -Infinity; // Local monotonic time of the last send, in milliseconds.
    this.contextKey = null;
    this.failure = false; // Old-scene replies cannot install overlays.
    this.pollFailed = false; // Report a failed small-state read once per outage without silently keeping old overlays.
    this.canvas = element("canvas", "scene-tool-overlay"); // DOM canvas carries only transient graphics; no resources or persistence.
    this.canvas.setAttribute("aria-hidden", "true");
    this.fog = new FogUI(this); // Uses the same mutually exclusive mode and scene lifecycle.
    // Keep the transient canvas detached when there are no effects; the existing WebGL canvas remains the scene's sole normal input target.
    const surface = viewport.surface; // Capture only primary tool input before token/object gesture listeners.
    surface.addEventListener(
      "pointerdown",
      (event) => {
        // event is scoped to the real scene canvas.
        if (
          !this.mode ||
          event.button !== 0 ||
          !this.ready() ||
          ![surface, viewport.renderer?.renderer.domElement].includes(event.target)
        )
          return;
        event.preventDefault();
        event.stopImmediatePropagation();
        surface.focus();
        if (this.mode === "fog") {
          this.fog.press(event);
          return;
        }
        const hit = viewport.renderer.pick(event.clientX, event.clientY); // Hidden and translucent maps already excluded by the shared renderer.
        if (!hit) return;
        if (this.mode === "point") {
          if (performance.now() - this.lastPoint < TOOLS.updateMs) return;
          this.lastPoint = performance.now();
          this.localPoints.push({
            start: hit.cell,
            end: hit.cell,
            expires: performance.now() + TOOLS.indicationMs,
            serial: this.serial + 1,
          });
          this.enqueue("point", hit.cell, hit.cell);
        } else {
          this.active = {
            start: hit.cell,
            end: hit.cell,
            x: event.clientX,
            y: event.clientY,
            pointer: event.pointerId,
          };
          surface.setPointerCapture(event.pointerId);
          this.enqueue("measure", hit.cell, hit.cell);
        }
        this.draw();
      },
      { capture: true },
    );
    surface.addEventListener("pointermove", (event) => {
      // event updates the latest candidate without sending each native pointer sample.
      if (!this.active || event.pointerId !== this.active.pointer) return;
      this.active.x = event.clientX;
      this.active.y = event.clientY;
      this.tick();
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      // type always ends a held measurement, never submits an entity move.
      surface.addEventListener(
        type,
        (event) => {
          if (this.active && (type !== "pointerup" || event.button === 0)) this.cancel();
        },
        { capture: true },
      );
    surface.addEventListener(
      "click",
      (event) => {
        if (this.mode && [surface, viewport.renderer?.renderer.domElement].includes(event.target)) {
          event.stopImmediatePropagation();
          event.preventDefault();
        }
      },
      { capture: true },
    ); // A finished canvas drag cannot select an entity; nested HUD controls still work while a tool is active.
    surface.addEventListener("keydown", (event) => {
      if (event.code === "Escape") this.cancel();
    }); // event preserves the existing camera keyboard scope.
    window.addEventListener("blur", () => {
      if (this.active) this.cancel();
    }); // A held preview stops on focus loss; a completed one-second indication continues for recipients.
    window.addEventListener("pagehide", () => {
      this.cancel();
      if (this.pendingCancel) {
        void fetch("/api/room/tools", {
          method: "POST",
          headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
          body: JSON.stringify(this.pendingCancel.input),
          keepalive: true,
          cache: "no-store",
        }).catch(() => {}); // Page teardown cannot await a previous update; higher cancel serial prevents its late resurrection, with server lease as disconnect fallback.
      }
      clearTimeout(this.timer);
      this.controller?.abort();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.active) this.cancel();
    });
    document.addEventListener("focusin", (event) => {
      if (event.target !== surface && this.active) this.cancel();
    }); // event cancels unfinished tools on form/window focus.
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!surface.contains(event.target) && this.active) this.cancel();
      },
      { capture: true },
    ); // event cancels before an independent window header starts dragging, even without a focus change.
    this.poll();
  }
  ready() {
    return (
      this.viewport.loading.interactive &&
      !this.viewport.input?.suspended &&
      Boolean(this.viewport.renderer)
    );
  }
  /** @param {string} mode measure/point/fog; fog writes only through the GM durable command path. */
  toggle(mode) {
    this.cancel();
    this.viewport.tokens.gesture.cancel();
    this.viewport.objects.gesture.cancel();
    this.mode = this.mode === mode ? null : mode;
    this.refreshButtons();
  }
  refreshButtons() {
    this.fog.refresh();
    for (const control of document.querySelectorAll("[data-running-tool]")) {
      // control state is independent of object priority and camera toggles.
      control.setAttribute("aria-pressed", String(control.dataset.runningTool === this.mode));
      control.disabled = !this.ready();
    }
  }
  /** @param {string} mode Stable tool identifier. */
  control(mode) {
    const control = button(this.viewport.text(`shell.${mode}`), () => this.toggle(mode)); // Native translated, wrapping toggle.
    control.dataset.runningTool = mode;
    control.setAttribute("aria-pressed", String(this.mode === mode));
    control.disabled = !this.ready();
    return control;
  }
  context() {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Current authenticated world/navigation.
    if (!projection?.currentScene) return null;
    return {
      worldId: projection.worldId,
      generation: projection.generation,
      sceneId: projection.currentScene.sceneId,
      revision: projection.currentScene.revision,
      navigationRevision: projection.navigation.revision,
    };
  }
  observe() {
    this.fog.observe();
    const key = JSON.stringify(this.context()); // Geometry/navigation updates invalidate previews before rebuilding.
    if (this.contextKey !== key || !this.ready()) {
      this.cancel();
      this.effects = [];
      this.localPoints = [];
    }
    this.contextKey = key;
    this.refreshButtons();
  }
  /** @param {string} kind Transient operation. @param {object|null} start Grid center origin.
   * @param {object|null} end Grid center target. @param {object|null} interaction Original local owner of a cancellation or update. */
  enqueue(kind, start = null, end = null, interaction = this.interaction) {
    if (!interaction) {
      const context = this.context(); // All samples and the final cancel use the context captured at the start.
      if (!context) return;
      interaction = { context, key: JSON.stringify(context) };
      this.interaction = interaction;
    }
    const input = {
      ...interaction.context,
      serial: ++this.serial,
      kind,
      color: this.viewport.owner.hooks.preferences().toolColor,
      start,
      end,
    }; // Exact wire envelope. A cancel serial supersedes every older sample.
    const request = { input, interaction }; // The receipt owner stays local and is never serialized.
    if (kind === "point") {
      if (this.pointQueue.length >= TOOLS.pointsPerSender) {
        this.localPoints = this.localPoints.filter((point) => point.serial !== input.serial);
        this.viewport.owner.hooks.error({ textId: "error.RATE", params: {} });
        return;
      } // point is an unsent preview; bounded queue overflow is explicit, never false success.
      this.pointQueue.push(request);
    } else if (kind === "cancel") this.pendingCancel = request;
    else this.pending = request;
    this.flush();
  }
  async flush() {
    if (this.sending || (!this.pendingCancel && !this.pending && !this.pointQueue.length)) return;
    const request = this.pendingCancel ?? this.pending ?? this.pointQueue.shift(); // Cancel first, then the latest measure or the oldest queued click.
    if (request === this.pendingCancel) this.pendingCancel = null;
    else if (request === this.pending) this.pending = null;
    const { input, interaction } = request; // Wire serial and local owner are captured before awaiting the receipt.
    this.sending = true;
    this.inFlight = request;
    this.lastSent = performance.now();
    try {
      for (
        let attempt = 0;
        attempt < (input.kind === "cancel" ? TOOLS.cancelAttempts : 1);
        attempt++
      ) {
        // attempt retries only idempotent final removal, with the identical serial.
        try {
          const response = await fetch("/api/room/tools", {
            method: "POST",
            headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
            body: JSON.stringify(input),
            cache: "no-store",
            keepalive: input.kind === "cancel",
            signal: AbortSignal.timeout(TOOLS.requestMs),
          }); // Existing loopback capability; native core sends on the same TLS channel.
          const result = await response.json(); // Stable errors, never raw exception strings.
          if (!response.ok) throw result.error;
          if (!this.interaction || this.interaction === interaction) this.failure = false;
          break;
        } catch (error) {
          if (
            input.kind !== "cancel" &&
            (this.interaction !== interaction || interaction.key !== JSON.stringify(this.context()))
          )
            return; // An old receipt cannot change a new preview, its queue, or its error feedback.
          if (error.code === "RATE" && input.kind === "measure") return; // Network jitter can compress two100ms samples; a known-not-applied sample is replaced by the next bounded update, without cancelling the held gesture.
          if (error.code === "RATE" && input.kind === "point") {
            this.localPoints = this.localPoints.filter((point) => point.serial !== input.serial);
            this.viewport.owner.hooks.error(error);
            return;
          } // point removes only this rejected click, preserving other completed one-second indications.
          if (
            input.kind === "cancel" &&
            attempt + 1 < TOOLS.cancelAttempts &&
            !["STALE", "DISCONNECTED"].includes(error.code)
          )
            continue;
          if (
            (!this.interaction || this.interaction === interaction) &&
            !["STALE", "DISCONNECTED", "RATE"].includes(error.code) &&
            !this.failure
          ) {
            this.failure = true;
            this.viewport.owner.hooks.error(error);
          }
          if (input.kind !== "cancel") this.cancel(); // Unknown outcomes never leave a local preview claiming success.
          break;
        }
      }
    } finally {
      this.sending = false;
      this.inFlight = null;
      this.flush();
    }
  }
  cancel() {
    this.fog.cancel();
    const active = this.active; // Clear before native lostcapture reentrancy.
    const interaction = this.interaction; // Cancels must target the old world and the superseded serials.
    const shouldSend =
      interaction &&
      (active ||
        this.localPoints.length ||
        this.pending ||
        this.pointQueue.length ||
        (this.inFlight?.interaction === interaction && this.inFlight.input.kind !== "cancel")); // This interaction may already have reached the GM.
    this.active = null;
    this.interaction = null;
    this.pending = null;
    this.pointQueue = [];
    if (active && this.viewport.surface.hasPointerCapture(active.pointer))
      this.viewport.surface.releasePointerCapture(active.pointer);
    if (shouldSend) this.enqueue("cancel", null, null, interaction);
    this.localPoints = [];
    this.draw();
  }
  clear() {
    this.cancel();
    this.mode = null;
    this.effects = [];
    this.draw();
    this.refreshButtons();
  }
  tick() {
    this.fog.tick();
    if (this.active) {
      if (!this.ready()) {
        this.cancel();
        return;
      }
      const hit = this.viewport.renderer.pick(this.active.x, this.active.y); // Re-evaluate when camera/height changes under a stationary pointer.
      if (hit) this.active.end = hit.cell;
      if (performance.now() - this.lastSent >= TOOLS.updateMs)
        this.enqueue("measure", this.active.start, this.active.end);
    }
    this.draw();
  }
  async poll() {
    this.controller = new AbortController(); // One cancellable HTTP read; no persistent browser state.
    const key = JSON.stringify(this.context()); // Reject late replies from old navigation.
    try {
      if (this.context()) {
        const response = await fetch("/api/tools/state", {
          headers: { "X-TRPG-Request": "1" },
          cache: "no-store",
          signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(TOOLS.requestMs)]),
        }); // Small effects only, never resends full histories at animation cadence.
        const result = await response.json(); // Same-core authenticated projection.
        if (!response.ok) throw result.error;
        this.pollFailed = false;
        if (key === JSON.stringify(this.context())) {
          this.serial = Math.max(this.serial, result.state?.serial ?? 0);
          this.effects = result.state?.effects ?? [];
          this.observedAt = performance.now();
          this.draw();
        }
      }
    } catch (error) {
      this.effects = [];
      if (!this.controller.signal.aborted && this.context() && !this.pollFailed) {
        this.pollFailed = true;
        this.viewport.owner.hooks.error(error?.textId ? error : { textId: "error.IO", params: {} });
      }
    } finally {
      // Poll failure removes stale overlays; regular room poll reports core connection loss.
      if (!this.controller.signal.aborted)
        this.timer = setTimeout(
          () => this.poll(),
          this.pollFailed ? TOOLS.requestMs : TOOLS.pollMs,
        );
    }
  }
  draw() {
    const viewport = this.viewport; // Current projection/camera owner.
    const width = viewport.surface.clientWidth,
      height = viewport.surface.clientHeight; // CSS pixel overlay dimensions.
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const context = this.canvas.getContext("2d"); // Released with the DOM surface, no bitmap/GPU assets.
    context.clearRect(0, 0, width, height);
    if (!this.ready()) {
      this.canvas.dataset.effects = "0";
      this.canvas.remove();
      return;
    }
    const now = performance.now(); // Local animation/expiry clock.
    const self = viewport.owner.hooks.room().snapshot?.connectionId; // Identity label comes from authenticated room state.
    this.localPoints = this.localPoints.filter((point) => point.expires > now); // point retires independently after its own one-second lifetime.
    const localEffects = this.active ? [this.active] : this.localPoints; // Released measurements disappear before any network round trip.
    const effects = this.effects.filter(
      (effect) => effect.connectionId !== self && effect.remainingMs > now - this.observedAt,
    ); // effect excludes duplicate local echo and expired indications.
    for (const local of localEffects)
      // local is a held line or one independently expiring completed click.
      effects.push({
        ...local,
        kind: this.active ? "measure" : "point",
        color: viewport.owner.hooks.preferences().toolColor,
        displayName:
          viewport.owner.hooks
            .room()
            .snapshot?.participants.find((person) => person.connectionId === self)?.displayName ??
          "",
        distance: toolDistance(
          local.start,
          local.end,
          viewport.owner.hooks.room().snapshot.projection.settings.distancePerGrid,
        ),
        remainingMs: this.active ? TOOLS.leaseMs : local.expires - now,
      }); // person supplies only public source name.
    const visibleEffects = effects.filter(
      (effect) =>
        viewport.renderer.isFloorVisible(effect.start.floor) &&
        viewport.renderer.isFloorVisible(effect.end.floor),
    ); // effect keeps its full network lifetime; only this viewer's presentation is suppressed, never a partial distance line.
    this.canvas.dataset.effects = String(visibleEffects.length);
    if (!visibleEffects.length) {
      this.canvas.remove();
      return;
    }
    if (!this.canvas.isConnected) viewport.surface.append(this.canvas);
    for (const effect of visibleEffects) {
      // effect graphics carry no hidden resources or map IDs.
      const start = viewport.renderer.screenCenter({ ...effect.start, width: 1, height: 1 }),
        end = viewport.renderer.screenCenter({ ...effect.end, width: 1, height: 1 }); // Project actual floor centers, including hidden-map endpoints for permitted measurements.
      context.strokeStyle = effect.color;
      context.lineWidth = TOOLS.lineWidth;
      if (effect.kind === "measure") {
        context.beginPath();
        context.moveTo(start.x, start.y);
        context.lineTo(end.x, end.y);
        context.stroke();
      } else {
        const fraction = Math.min(1, effect.remainingMs / TOOLS.indicationMs); // Concentric rings move inward for exactly the remaining lifetime.
        for (let ring = 1; ring <= TOOLS.rings; ring++) {
          // ring selects nested screen-facing circles at the indicated cell center.
          context.beginPath();
          context.arc(
            start.x,
            start.y,
            (TOOLS.ringRadius * fraction * ring) / TOOLS.rings,
            0,
            Math.PI * 2,
          );
          context.stroke();
        }
      }
      const label = `${effect.displayName}${effect.kind === "measure" ? ` · ${Number(effect.distance.toFixed(TOOLS.decimals))}` : ""}`; // Safe source text, no translated unit was added.
      context.font = getComputedStyle(viewport.surface).font;
      context.fillStyle = effect.color;
      context.strokeStyle = TOOLS.labelOutline;
      const x = (start.x + end.x) / 2,
        y = (start.y + end.y) / 2; // Midpoint caption for both geometry modes.
      context.strokeText(label, x, y);
      context.fillText(label, x, y);
    }
  }
}
