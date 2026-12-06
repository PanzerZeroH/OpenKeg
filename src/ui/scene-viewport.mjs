import { validateGamePng } from "./png-validation.mjs";
import { element, button, disclosure } from "./components.mjs";
import { LIMITS } from "./limits.mjs";
import { focusFloor, mapCenter } from "./scene-geometry.mjs";
import { CAMERA, initialCamera, cameraPose, toggleTop, stepFloor } from "./scene-camera.mjs";
import { SceneRenderer } from "./scene-renderer.mjs";
import { SceneInput } from "./scene-input.mjs";
import { TokenUI } from "./token-ui.mjs";
import { ObjectRenderer } from "./object-renderer.mjs";
import { ObjectOperationUI } from "./object-operation-ui.mjs";
import { TokenRenderer } from "./token-renderer.mjs";
import { TOKEN } from "./tokens.mjs";
import { SceneLoad } from "./scene-load.mjs";
import { selectSceneEntity } from "./token-operation.mjs";
import { SceneToolsUI } from "./scene-tools-ui.mjs";
import { bindingHint } from "./personal-settings-ui.mjs";

/** Formal workspace adapter: one scene lifetime, one local camera and one current GPU scene. */
export class SceneViewport {
  /** @param {object} owner Existing SceneUI, sharing room, translations, command errors and SceneSession. */
  constructor(owner) {
    this.owner = owner;
    this.session = owner.session; // Existing navigation/lifecycle is the only source of destination.
    this.surface = element("div", "scene-viewport");
    this.surface.tabIndex = 0; // Reparented during translation, never rebuilt for system-tab switches.
    this.hud = element("div", "scene-hud");
    this.labels = element("div", "scene-labels");
    this.readout = element("div", "scene-readout"); // Safe DOM text overlays, no translated text in textures.
    this.surface.append(this.hud, this.labels, this.readout);
    this.state = null;
    this.renderer = null;
    this.input = null;
    this.signature = null; // Single active view; no hidden secondary scene.
    this.spacing = LIMITS.floorSpacingDefault;
    this.view = null;
    this.saved = null; // Authoritative configuration plus pending per-scene camera restore.
    this.frame = null;
    this.lastTime = null;
    this.hovered = null;
    this.hoverPointer = null; // Last canvas pointer in CSS pixels; no shared or saved state.
    this.selectedMapId = null; // Local map-management target only; never a remembered grid cell.
    this.failed = false; // Transient render/input/selection state.
    this.panelController = new AbortController(); // Owns replaceable sidebar hold listeners.
    this.controlsHelpOpen = false; // Local disclosure state survives sidebar refreshes, never enters world/settings data.
    this.spacingDraft = null; // User-entered GM spacing survives a rejected command; null follows committed spacing.
    this.initialCamera = initialCamera; // Shared camera initializer used after a verified scene configuration.
    this.tokens = new TokenUI(this); // Shares viewport lifetime, captured navigation and card authority.
    this.objects = new ObjectOperationUI(this); // Owns object selection, local preview and GM-specific grants.
    this.objectPriority = false; // Per-user memory-only hit preference; never changes rendering or permission.
    this.loading = new SceneLoad(this); // Scene-local transaction owner; no second renderer.
    this.tools = new SceneToolsUI(this); // Capture handler arbitrates primary input without suspending camera movement.
    this.session.subscribe((event) => {
      // event uses the established synchronous leave-before-enter contract.
      if (event.type === "leave") {
        this.tools.clear();
        if (event.reason === "reset") this.objectPriority = false; // Room/world reset discards personal transient tool state.
        this.loading.cancel();
        this.capture();
        this.release();
        this.signature = null;
      } else if (event.type === "enter")
        this.saved = event.camera ? structuredClone(event.camera) : null;
      else if (event.type === "spacing" && this.state) {
        this.state.height = (this.state.height * event.spacing) / event.previous; // Multiply before division so exact integer slabs stay exact after a spacing change.
        this.spacing = event.spacing;
        this.input?.stop();
        this.paint();
      }
    });
    this.surface.addEventListener("pointermove", (event) => {
      // event picks only the viewport canvas; controls and labels cannot start a grid operation.
      if (!this.renderer || !this.loading.interactive || this.input?.drag) return;
      if (![this.surface, this.renderer.renderer.domElement].includes(event.target)) {
        this.hoverPointer = null;
        this.hovered = null; // HUD and local controls are not live map hits, even while the pointer remains inside the viewport.
        this.paint();
        return;
      }
      this.hoverPointer = { x: event.clientX, y: event.clientY }; // Refresh stationary hover when the camera excludes its former floor.
      const hit = this.entityPick(event.clientX, event.clientY); // Shared permission-filtered preference policy.
      const token = hit?.kind === "token" ? hit.entity : null; // Actual selected category, not drawing order.
      if (this.renderer.tokens)
        this.renderer.tokens.hovered = token?.tokenId ?? this.tokens.selected;
      this.hovered = hit ? null : this.renderer.pick(event.clientX, event.clientY);
      this.paint();
    });
    this.surface.addEventListener("pointerleave", () => {
      this.hoverPointer = null;
      if (this.renderer?.tokens) this.renderer.tokens.hovered = this.tokens.selected;
      this.hovered = null;
      this.paint();
    });
    this.surface.addEventListener("click", (event) => {
      // event fixes selection to the actual nearest effective map.
      if (this.tokens.gesture.suppressClick || this.objects.gesture.suppressClick) {
        this.tokens.gesture.suppressClick = false;
        this.objects.gesture.suppressClick = false;
        return;
      }
      if (
        !this.renderer ||
        !this.loading.interactive ||
        ![this.surface, this.renderer.renderer.domElement].includes(event.target)
      )
        return;
      const hit = this.entityPick(event.clientX, event.clientY); // hit is the same preference used to start gestures.
      const token = hit?.kind === "token" ? hit.entity : null; // Token fallback remains available with object priority on.
      this.objects.select(hit?.kind === "object" ? hit.entity : null);
      this.tokens.select(token);
      this.tokens.readers(event.clientX, event.clientY, !hit); // A selected object must not also open the token-card chooser.
      this.selectedMapId = hit
        ? null
        : (this.renderer.pick(event.clientX, event.clientY)?.mapId ?? null);
      this.owner.refresh(true);
    });
    this.surface.addEventListener("contextmenu", (event) => {
      if (
        !this.loading.interactive ||
        !this.renderer ||
        ![this.surface, this.renderer.renderer.domElement].includes(event.target) ||
        this.tokens.gesture.active
      )
        return;
      event.preventDefault();
      this.tokens.readers(event.clientX, event.clientY, true);
    }); // event uses the same actual ray and readable manifest for overlap viewing.
  }
  /** Shared category policy: controls precede bodies; the local toggle changes neither drawing nor grants.
   * @param {number} clientX Pointer CSS X. @param {number} clientY Pointer CSS Y. */
  entityPick(clientX, clientY) {
    if (!this.renderer) return null;
    const control = this.renderer.objects?.controls.pick(clientX, clientY); // Authorized corner/ring before images.
    if (control) return { kind: "object", entity: control.object };
    const ring = this.renderer.tokens?.pickRing(clientX, clientY); // Actual selected authorized token control.
    if (ring) return { kind: "token", entity: ring };
    const token = this.renderer.tokens?.pick(clientX, clientY); // Filter grants before overlap ordering.
    const object = this.renderer.objects?.pick(clientX, clientY, true); // No unreadable/noneditable body blocks fallback.
    return selectSceneEntity(token, object, this.objectPriority);
  }
  /** @param {string} id Sole catalog ID. @param {object} params Text interpolation. */
  text(id, params) {
    return this.owner.text(id, params);
  }
  capture() {
    if (this.state && this.view)
      this.session.saveCamera(this.view.sceneId, {
        ...structuredClone(this.state),
        position: cameraPose(this.state, this.spacing).position,
      });
  }
  /** @param {object|undefined} projection Latest recipient projection. */
  observe(projection) {
    this.tools.observe();
    this.tokens.observe();
    this.objects.observe();
    for (const control of document.querySelectorAll('[data-scene-tool="objectPriority"]'))
      control.setAttribute("aria-pressed", String(this.objectPriority)); // control mirrors local reset state without rebuilding the toolbar.
    if (!projection?.currentScene || !this.session.sceneId) return;
    this.spacing = projection.settings.floorSpacing;
    const view = projection.currentScene; // Core already excluded hidden PL geometry.
    const signature = JSON.stringify([
      projection.worldId,
      projection.generation,
      projection.navigation.revision,
      { ...view, tokens: undefined, tokenCards: undefined, objects: undefined, fog: undefined },
    ]); // A same-scene summon/re-entry also supersedes the previous navigation's completion nonce.
    if (signature !== this.signature) {
      const camera = this.state ? structuredClone(this.state) : this.saved; // Same-scene updates preserve exact local camera; new scenes use recorded or initial state.
      this.signature = signature;
      this.saved = null;
      this.selectedMapId = null;
      void this.loading.start(projection, camera);
    }
    if (this.renderer && this.loading.interactive) this.renderer.updateFog(view.fog ?? []);
    if (this.renderer?.tokens && this.loading.interactive) {
      this.renderer.tokens.update(
        view.tokens ?? [],
        projection.settings.tokenMode ?? TOKEN.defaultMode,
      );
    }
    if (this.renderer?.objects && this.loading.interactive)
      this.renderer.objects.update(view.objects ?? []);
    this.paint();
  }
  /** @param {object} projection Captured generation to bind all pending image work. */
  build(projection) {
    this.failed = false;
    const view = this.view; // Immutable revision captured by this GPU build; late results cannot use a later this.view.
    try {
      this.renderer = new SceneRenderer(
        this.surface,
        this.view,
        this.state,
        this.spacing,
        async (map, signal) => {
          // map/signal belong to a single current-scene load, never another scene's resource request.
          const failure = this.preparedFailures?.get(map.mapId); // Exhausted prefetch is already final; do not silently add another retry budget.
          if (failure) return { textId: failure.textId, name: failure.params?.name ?? "" };
          const response = await fetch("/api/scene/image", {
            method: "POST",
            headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
            body: JSON.stringify({
              worldId: projection.worldId,
              generation: projection.generation,
              sceneId: view.sceneId,
              revision: view.revision,
              mapId: map.mapId,
            }),
            signal,
            cache: "no-store",
          }); // Local core resolves GM disk or PL's single authenticated TLS transfer; HTTP never persists content.
          if (!response.ok) throw (await response.json()).error;
          if (response.headers.get("Content-Type")?.includes("application/json"))
            return response.json();
          const leaseId = response.headers.get("X-Resource-Lease"); // Optional PL core pin through decoding and GPU upload.
          const release = () => {
            signal.removeEventListener("abort", release);
            if (leaseId)
              void fetch("/api/resource/release", {
                method: "POST",
                headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
                body: JSON.stringify({ leaseId }),
                cache: "no-store",
                keepalive: true,
              }).catch(() => {});
          }; // Scene/pagehide abort releases a pin even if native decode has not returned yet.
          signal.addEventListener("abort", release, { once: true });
          try {
            const hash = response.headers.get("X-Image-Hash"); // Content key also deduplicates distinct asset IDs before decoding.
            const name = decodeURIComponent(response.headers.get("X-Image-Name") ?? ""); // Display text only.
            if (this.renderer?.textures.has(hash)) {
              await response.body?.cancel();
              return { hash, name, textureReady: true, release };
            }
            const blob = await response.blob(); // One compressed image at a time; no Object URL or persistent cache.
            signal.throwIfAborted();
            validateGamePng(
              new Uint8Array(await blob.arrayBuffer()),
              LIMITS.mapGameEdge,
              LIMITS.mapGamePixels,
            );
            const bitmap = await createImageBitmap(blob, { imageOrientation: "flipY" }); // Decoder cannot be interrupted; immediately close its result if canceled.
            if (signal.aborted) {
              bitmap.close();
              signal.throwIfAborted();
            }
            return { bitmap, hash, name, release };
          } catch (error) {
            release();
            throw error;
          }
        },
        () => this.paint(),
        () => this.fail(),
      );
      this.renderer.tokens = new TokenRenderer(
        this.renderer,
        {
          worldId: projection.worldId,
          generation: projection.generation,
          sceneId: view.sceneId,
          revision: view.revision,
        },
        () => this.paint(),
      );
      this.renderer.tokens.update(
        this.view.tokens ?? [],
        projection.settings.tokenMode ?? TOKEN.defaultMode,
      );
      this.renderer.objects = new ObjectRenderer(
        this.renderer,
        {
          worldId: projection.worldId,
          generation: projection.generation,
          sceneId: view.sceneId,
          revision: view.revision,
        },
        () => this.paint(),
      );
      this.renderer.objects.update(this.view.objects ?? []);
      this.input = new SceneInput(
        this.surface,
        this.state,
        () => this.spacing,
        () => this.paint(),
        this.owner.hooks.preferences().bindings,
      );
      this.input.suspend(!this.loading.interactive); // Initial construction remains blocked until every map has a final result.
      this.lastTime = null;
      this.schedule();
    } catch (error) {
      this.fail();
    } // error is not shown raw; WebGL failure has a stable catalog message and manual retry.
  }
  schedule() {
    this.frame = requestAnimationFrame((time) => {
      // time is a monotonic browser timestamp, never shared with GM.
      this.frame = null;
      if (!this.input) return;
      if (!this.loading.interactive) this.input.stop(); // Independent editor close cannot re-enable scene movement through the loading barrier.
      const seconds = this.lastTime === null ? 0 : (time - this.lastTime) / CAMERA.milliseconds; // First frame never catches up an old scene.
      this.lastTime = time;
      this.input.tick(seconds);
      this.tools.tick();
      this.tools.refreshButtons();
      this.schedule();
    });
  }
  fail() {
    this.release(false);
    this.failed = true;
    const retry = button(this.text("viewport.retry"), () => {
      this.signature = null;
      this.observe(this.owner.hooks.room().snapshot?.projection);
      this.owner.refresh(true);
    }); // Manual retry avoids an infinite context-loss loop.
    this.hud.replaceChildren(
      element("p", "", this.text("viewport.webgl")),
      retry,
      disclosure(this.text("help.details"), element("p", "", this.text("viewport.repairHelp"))),
    );
    for (const control of document.querySelectorAll(
      "[data-camera-action], #scene-controls input, #scene-controls select",
    ))
      control.disabled = true; // control cannot imply scene input is usable after context loss.
  }
  /** @param {boolean} clearCamera Switching scenes clears active local state after capture; failure/retry preserves it. */
  release(clearCamera = true) {
    if (clearCamera) this.controlsHelpOpen = false;
    this.tools.cancel();
    this.tokens.health.clear();
    this.tokens.status.clearRows(); // Keep shared room GPU textures while clearing every old location.
    this.tokens.gesture.cancel();
    this.objects.gesture.cancel();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.input?.dispose();
    this.input = null;
    this.panelController.abort();
    this.renderer?.dispose();
    this.renderer = null;
    this.tokens.paint(); // Retire the old scene's readable targets and hide menus without a renderer.
    this.labels.replaceChildren();
    this.hoverPointer = null;
    this.hovered = null;
    this.selectedMapId = null;
    if (clearCamera) {
      this.state = null;
      this.view = null;
      this.spacingDraft = null;
    }
  }
  paint() {
    if (!this.renderer || !this.state || this.failed) return;
    this.renderer.spacing = this.spacing;
    this.renderer.prepare(); // Install matrices before gestures and their final map-only candidates.
    if (this.hoverPointer && this.loading.interactive && !this.input?.drag) {
      const hit = this.entityPick(this.hoverPointer.x, this.hoverPointer.y); // Current effective content under a stationary canvas pointer.
      this.hovered = hit ? null : this.renderer.pick(this.hoverPointer.x, this.hoverPointer.y);
      if (this.renderer.tokens)
        this.renderer.tokens.hovered =
          hit?.kind === "token" ? hit.entity.tokenId : this.tokens.selected;
    }
    if (
      this.hovered &&
      (!this.renderer.isFloorVisible(this.hovered.cell.floor) ||
        this.state.translucent.includes(this.hovered.cell.floor))
    )
      this.hovered = null;
    if (
      this.selectedMapId &&
      !this.renderer.entries.some(
        (entry) =>
          entry.map.mapId === this.selectedMapId &&
          this.renderer.isFloorVisible(entry.map.floor) &&
          !this.state.translucent.includes(entry.map.floor),
      )
    )
      this.selectedMapId = null; // Only authorized, normally displayed maps remain management targets.
    for (const control of document.querySelectorAll("[data-selected-map]"))
      control.hidden = control.dataset.selectedMap !== this.selectedMapId; // control belongs to a former map; hide stale publication/details without rebuilding held camera inputs.
    this.renderer.hover(this.hovered); // Map selection must never restore a previous cell border.
    this.surface.dataset.highlightedCell = this.hovered ? JSON.stringify(this.hovered.cell) : ""; // Read-only diagnostics for hover/leave acceptance.
    this.tokens.gesture.paint();
    this.objects.gesture.paint();
    if (this.renderer.tokens) this.renderer.tokens.selected = this.tokens.selected; // Pass only identity; renderer independently checks current control/visibility before showing its ring.
    this.renderer.tokens?.render();
    this.renderer.objects?.render();
    this.renderer.render(true);
    this.tools.fog.tick(); // A newly excluded locked plane cancels before any later pointerup can submit it.
    this.tools.draw();
    this.tokens.paint(); // Project DOM after the current camera matrices are installed, so zoom/pan/resize cannot leave a one-frame overlap with the ring.
    this.objects.paint();
    this.surface.dataset.objects = String(this.renderer.objects?.entries.length ?? 0);
    this.surface.dataset.objectTextures = String(this.renderer.objects?.textures.size ?? 0);
    this.surface.dataset.objectPending = String(
      this.renderer.objects?.entries.filter((entry) => entry.status === "pending").length ?? 0,
    ); // entry is a real decoded/final resource outcome.
    this.surface.dataset.objectGeometry = JSON.stringify(
      (this.renderer.objects?.entries ?? []).map((entry) => ({
        id: entry.object.objectId,
        mode: entry.object.mode,
        width: entry.object.width,
        height: entry.object.height,
        floor: entry.object.floor,
        status: entry.status,
        opacity: entry.mesh.material.opacity,
      })),
    ); // entry exposes authorized diagnostics only.
    this.surface.dataset.tokens = String(this.renderer.tokens?.entries.length ?? 0);
    this.surface.dataset.tokenTextures = String(this.renderer.tokens?.textures.size ?? 0);
    this.surface.dataset.tokenMode = this.renderer.tokens?.mode ?? TOKEN.defaultMode;
    this.surface.dataset.tokenPending = String(
      this.renderer.tokens?.entries.filter((entry) => entry.status === "pending").length ?? 0,
    ); // entry is a visual resource outcome only.
    if (!this.loading.interactive) return; // Updating retains the old canvas but never exposes partial labels, focus or operations.
    const floor = focusFloor(this.state.height, this.spacing); // Actual focus, independent of display precision.
    const label =
      this.text("viewport.focus", { height: this.state.height.toFixed(2), floor }) +
      (this.state.top ? ` · ${this.text("viewport.topHeight")}` : ""); // Formatting never feeds rules back.
    const failedImages =
      this.renderer.objects?.entries.some(
        (entry) => !["pending", "ready"].includes(entry.status),
      ) || // entry is a final object artwork failure.
      this.renderer.entries.some((entry) => !["pending", "ready"].includes(entry.status)) ||
      this.renderer.tokens?.entries.some(
        (entry) => !["pending", "ready", "empty"].includes(entry.status),
      ); // entry is a final failure, not a still-loading image.
    const caption = JSON.stringify([label, failedImages]); // Keep the actual button stable across animation frames so pointer clicks complete.
    if (this.hud.dataset.caption !== caption) {
      this.hud.dataset.caption = caption;
      this.hud.textContent = label;
      if (failedImages) {
        // entry is a final image failure; manual retry reuses still-authorized verified compressed hashes.
        this.hud.append(
          button(this.text("resource.retry"), () => {
            this.signature = null;
            this.observe(this.owner.hooks.room().snapshot?.projection);
          }),
        );
      }
      this.hud.append(button(this.text("sceneLoad.retry"), () => this.loading.retry()));
    }
    this.surface.dataset.height = String(this.state.height);
    this.surface.dataset.floor = String(floor);
    this.surface.dataset.span = String(this.state.span);
    this.surface.dataset.azimuth = String(this.state.azimuth);
    this.surface.dataset.elevation = String(this.state.elevation); // Read-only accessible diagnostics contain local scalars only, never authority.
    this.surface.dataset.ready = String(
      this.renderer.entries.every((entry) => entry.status !== "pending"),
    ); // entry is actually decoded or a reported failure, not assumed successful.
    this.surface.dataset.maps = String(this.renderer.entries.length);
    this.surface.dataset.textures = String(this.renderer.textures.size);
    this.surface.dataset.drawCalls = String(this.renderer.renderer.info.render.calls);
    this.labels.replaceChildren();
    for (const entry of this.renderer.entries) {
      // entry's small DOM label replaces potentially huge bitmap text.
      if (entry.status === "ready") continue;
      const point = this.renderer.screenCenter(entry.map); // Project current frame to CSS pixels.
      if (!point.visible) continue;
      const warning = element(
        "span",
        "scene-image-label",
        `${this.text(entry.status === "pending" ? "viewport.loadingImage" : entry.status)} ${entry.name}`,
      ); // Plain filename text, no HTML.
      warning.style.left = `${point.x}px`;
      warning.style.top = `${point.y}px`;
      this.labels.append(warning);
    }
    for (const entry of this.renderer.tokens?.entries ?? []) {
      if (
        !this.renderer.isFloorVisible(entry.token.floor) ||
        ["pending", "ready", "empty"].includes(entry.status)
      )
        continue;
      const point = this.renderer.screenCenter({
        ...entry.token,
        width: entry.token.size,
        height: entry.token.size,
      }); // entry/point give a stable safe image-failure label.
      const warning = element("span", "scene-image-label", this.text(entry.status)); // No private card names or filenames in the public scene.
      warning.style.left = `${point.x}px`;
      warning.style.top = `${point.y}px`;
      this.labels.append(warning);
    }
    for (const entry of this.renderer.objects?.entries ?? []) {
      // entry retains geometry and a visible reason when a source is unavailable.
      if (
        !this.renderer.isFloorVisible(entry.object.floor) ||
        ["pending", "ready"].includes(entry.status)
      )
        continue;
      const point = this.renderer.screenCenter({
        ...entry.object,
        height: entry.object.mode === "flat" ? entry.object.height : 1,
      }); // Bottom-floor label, no fabricated image.
      const warning = element("span", "scene-image-label", this.text(entry.status)); // Plain translated reason.
      warning.style.left = `${point.x}px`;
      warning.style.top = `${point.y}px`;
      this.labels.append(warning);
    }
    const hit = this.hovered; // Coordinates describe only the live pointer, possibly on another floor.
    this.readout.textContent =
      this.state.coordinates && hit ? this.text("viewport.cell", hit.cell) : "";
    if (this.state.coordinates && this.selectedMapId) {
      const entry = this.renderer.entries.find((item) => item.map.mapId === this.selectedMapId); // entry/item resolve only the selected currently permitted placement.
      if (entry)
        this.readout.textContent += ` ${this.text("viewport.mapDetails", { name: entry.name, ...entry.map, rotation: entry.map.rotation ?? 0 })}`;
    }
    for (const output of document.querySelectorAll("[data-camera-focus]"))
      output.textContent = label; // output mirrors actual height in the sidebar when present.
    for (const control of document.querySelectorAll("[data-camera-action]")) {
      // control state updates without replacing focus/held buttons each frame.
      const action = control.dataset.cameraAction; // Stable semantic operation.
      if (["rise", "fall", "up", "down"].includes(action))
        control.textContent = this.cameraLabel(action);
      control.disabled =
        action === "up"
          ? floor === LIMITS.floorMax
          : action === "down"
            ? floor === LIMITS.floorMin
            : action === "rise"
              ? this.state.height >= LIMITS.floorMax * this.spacing
              : action === "fall"
                ? this.state.height <= LIMITS.floorMin * this.spacing
                : action === "center"
                  ? !mapCenter(this.view.maps, floor)
                  : false;
      if (action === "top" || action === "coordinates")
        control.setAttribute(
          "aria-pressed",
          String(action === "top" ? this.state.top : this.state.coordinates),
        );
    }
  }
  /** @param {string} action Stable toolbar operation. */
  action(action) {
    if (!this.state || !this.input || !this.loading.interactive) return;
    this.input.stop();
    if (action === "top") toggleTop(this.state);
    if (action === "coordinates") this.state.coordinates = !this.state.coordinates;
    if (action === "up" || action === "down")
      stepFloor(this.state, this.spacing, action === "up" ? 1 : -1);
    if (action === "center") {
      const center = mapCenter(this.view.maps, focusFloor(this.state.height, this.spacing));
      if (center) {
        this.state.x = center.x;
        this.state.y = center.y;
      }
    } // center changes only horizontal target coordinates.
    this.paint();
    this.owner.refresh(true);
  }
  /** @param {string} action Toolbar action matching existing shell IDs. */
  tool(action) {
    const control = button(this.text(`shell.${action}`), () => this.action(action)); // Existing toolbar location, now actionable.
    control.dataset.cameraAction = action;
    control.disabled = !this.input || !this.loading.interactive;
    return control;
  }
  /** @param {string} action Hold/step button operation; the displayed key must reflect actual saved bindings. */
  cameraLabel(action) {
    const bindingAction = action === "up" ? "floorUp" : action === "down" ? "floorDown" : action; // Step button names resolve to the shared keyboard actions.
    const code = Object.entries(this.owner.hooks.preferences().bindings).find(
      ([, candidate]) => candidate === bindingAction,
    )?.[0]; // candidate/code select the current mapping or explicitly disabled action.
    return `${this.text(`keys.${bindingAction}`)} · ${code ?? this.text("keys.disabled")}`;
  }
  controls() {
    this.panelController.abort();
    this.panelController = new AbortController();
    const nodes = []; // Sidebar additions, independently scrollable at long translations.
    if (!this.state || !this.input || !this.loading.interactive) return nodes;
    const focus = element("p", "camera-focus");
    focus.dataset.cameraFocus = "";
    nodes.push(focus); // Height and inferred floor always shown together.
    const buttons = element("div", "camera-buttons"); // Hold and floor-step controls are distinct.
    for (const action of ["rise", "fall", "up", "down"]) {
      // action drives explicit semantics rather than translated labels.
      const control = button(this.cameraLabel(action), () => {
        if (action === "up" || action === "down") this.action(action);
      }); // control is one accessible native button.
      control.dataset.cameraAction = action;
      if (action === "rise" || action === "fall")
        this.input.bindHold(control, action, this.panelController.signal);
      buttons.append(control);
    }
    const hint = element(
      "p",
      "muted scene-key-hint",
      bindingHint((id) => this.text(id), this.owner.hooks.preferences().bindings),
    ); // hint/id mirror actual saved key map and current language.
    const help = disclosure(
      this.text("help.controls"),
      hint,
      element("p", "muted", this.text("tools.mouseHelp")),
    ); // Current bindings are available on demand instead of occupying the panel by default.
    help.open = this.controlsHelpOpen ?? false;
    help.addEventListener(
      "toggle",
      () => {
        this.controlsHelpOpen = help.open;
      },
      { signal: this.panelController.signal },
    ); // Expansion stays local across scene-control refreshes.
    nodes.push(buttons, help);
    const gm = this.owner.hooks.room().role === "gm"; // Only controls visibility; authority independently verifies every write.
    for (let floor = LIMITS.floorMax; floor >= LIMITS.floorMin; floor--) {
      // floor enumerates all seven, including empty/hidden ones.
      const row = element("div", "floor-control"),
        select = button("", () => {}),
        caption = element("label", "floor-mode-label", this.text("viewport.floor", { floor })); // row/select/caption provide local opacity without an unauthorized hide option.
      select.textContent = this.text(
        this.state.translucent.includes(floor) ? "viewport.translucent" : "viewport.normal",
      );
      select.setAttribute("aria-pressed", String(this.state.translucent.includes(floor)));
      select.setAttribute("aria-label", this.text("viewport.floorMode", { floor }));
      select.dataset.floor = String(floor);
      select.addEventListener("click", () => {
        const translucent = !this.state.translucent.includes(floor); // A wrapping two-state button exposes exactly the same normal/translucent choices in every language.
        this.state.translucent = this.state.translucent.filter((value) => value !== floor);
        if (translucent) this.state.translucent.push(floor);
        this.paint();
        this.owner.refresh(true);
      }); // value removes only the changed floor.
      caption.append(select);
      row.append(caption);
      if (gm) {
        const publish = element("input"),
          label = element("label", "", this.text("scene.public")); // publish/label mutate shared publication, never local translucency.
        publish.type = "checkbox";
        publish.checked = this.view.floorVisibility[floor - LIMITS.floorMin];
        publish.dataset.publishFloor = String(floor);
        publish.disabled = this.owner.busy;
        label.prepend(publish);
        row.append(label);
        publish.addEventListener("change", () =>
          this.owner.command("scene.floorVisibility", this.view, {
            floor,
            public: publish.checked,
          }),
        );
      }
      nodes.push(row);
    }
    if (gm) {
      const form = element("form", "camera-spacing"),
        label = element("label", "", this.text("viewport.spacing")),
        input = element("input"); // Shared spacing is a committed GM command, not a local camera edit.
      input.type = "number";
      input.required = true;
      input.min = String(LIMITS.floorSpacingMin);
      input.max = String(LIMITS.floorSpacingMax);
      input.step = "1";
      input.value = this.spacingDraft ?? String(this.spacing);
      input.addEventListener("input", () => {
        this.spacingDraft = input.value;
      });
      input.name = "floorSpacing";
      label.append(input);
      const submit = button(this.text("action.confirm"), () => form.requestSubmit()); // Submit preserves typed value on server errors until explicit refresh.
      submit.disabled = this.owner.busy;
      form.append(label, submit);
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const value = Number(input.value);
        if (
          !Number.isInteger(value) ||
          value < LIMITS.floorSpacingMin ||
          value > LIMITS.floorSpacingMax
        ) {
          input.reportValidity();
          return;
        }
        if (await this.owner.command("room.settings", null, { floorSpacing: value })) {
          this.spacingDraft = null;
          this.owner.refresh(true);
        }
      }); // event/value are local input; GM authority repeats all validation.
      nodes.push(form);
    }
    if (this.selectedMapId) {
      const entry = this.renderer.entries.find((item) => item.map.mapId === this.selectedMapId); // item resolves selected map only; never arbitrary asset IDs.
      if (entry) {
        const mapControls = element("div", "selected-map-controls"); // One local details/publication group, cleared when its selected map leaves the camera.
        mapControls.dataset.selectedMap = entry.map.mapId;
        if (this.state.coordinates)
          mapControls.append(
            element(
              "p",
              "map-details",
              this.text("viewport.mapDetails", {
                name: entry.name,
                ...entry.map,
                rotation: entry.map.rotation ?? 0,
              }),
            ),
          );
        if (gm)
          mapControls.append(
            button(this.text(entry.map.public ? "viewport.hideMap" : "viewport.publishMap"), () => {
              if (
                this.selectedMapId !== entry.map.mapId ||
                !this.renderer?.isFloorVisible(entry.map.floor)
              )
                return;
              return this.owner.command("scene.mapVisibility", this.view, {
                mapId: entry.map.mapId,
                public: !entry.map.public,
              });
            }),
          );
        nodes.push(mapControls);
      }
    }
    return nodes;
  }
}
