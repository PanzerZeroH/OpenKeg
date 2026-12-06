import { ENGINE } from "./limits.mjs";
import { OPERATION, operationAngle } from "./token-operation.mjs";
import { objectFits } from "./scene-objects.mjs";
import { LIMITS } from "./limits.mjs";

/** One local gesture: pressed -> acquiring -> preview -> submitting/cancelled.
 * Camera input remains independent. Only the final placement crosses the wire. */
export class ObjectGesture {
  /** @param {object} owner ObjectOperationUI with viewport, translation and authenticated API hooks. */
  constructor(owner) {
    this.owner = owner; // Same scene/window lifetime as selection.
    this.active = null; // Captured immutable target plus local pointer/lease state.
    this.suppressClick = false; // A completed/cancelled drag must not become a second selection.
    this.listeners = new AbortController(); // Viewport owns these event subscriptions.
    const surface = owner.viewport.surface; // Only the actual canvas/surface starts gestures.
    const options = { signal: this.listeners.signal }; // One listener lifetime.
    surface.addEventListener("pointerdown", (event) => this.down(event), options); // event is a native pointer.
    surface.addEventListener("pointermove", (event) => this.move(event), options);
    surface.addEventListener("pointerup", (event) => this.up(event), options);
    for (const type of ["pointercancel", "lostpointercapture"])
      surface.addEventListener(type, () => this.cancel(), options); // type always drops unfinished work.
    surface.addEventListener(
      "keydown",
      (event) => {
        if (event.code === "Escape") {
          event.preventDefault();
          this.cancel();
        } else if (event.code === "ShiftLeft" || event.code === "ShiftRight") {
          if (this.active) this.active.free = true;
        }
      },
      options,
    ); // event leaves all existing camera hotkeys untouched.
    window.addEventListener(
      "keyup",
      (event) => {
        if (this.active && (event.code === "ShiftLeft" || event.code === "ShiftRight"))
          this.active.free = false;
      },
      options,
    );
    window.addEventListener("blur", () => this.cancel(), options);
    document.addEventListener(
      "focusin",
      (event) => {
        if (event.target !== surface) this.cancel();
      },
      options,
    ); // event transfers operation focus to a form, modal or independent card window.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) this.cancel();
      },
      options,
    );
  }
  /** @param {PointerEvent} event Primary pointer on the actual scene. */
  down(event) {
    const viewport = this.owner.viewport; // Current scene owner.
    if (
      event.button !== 0 ||
      viewport.tools?.mode ||
      this.active ||
      this.owner.busy ||
      this.owner.pending ||
      !viewport.loading.interactive ||
      !viewport.renderer ||
      viewport.tokens.gesture.active ||
      ![viewport.surface, viewport.renderer.renderer.domElement].includes(event.target)
    )
      return;
    const renderer = viewport.renderer.objects; // Actual authorized 3D geometry.
    const control = renderer.controls.pick(event.clientX, event.clientY); // Actual authorized corners/ring precede bodies.
    const ring = control?.operation === "rotate" ? control.object : null; // Authorized control points precede object bodies.
    const object =
      control?.object ??
      (viewport.entityPick(event.clientX, event.clientY)?.kind === "object"
        ? renderer.pick(event.clientX, event.clientY, true)
        : null); // Permission filtering occurs before overlap ordering.
    if (!object) return;
    viewport.surface.focus();
    event.preventDefault();
    this.owner.select(object);
    const snapshot = viewport.owner.hooks.room().snapshot; // Captured before any asynchronous acquire.
    const hit = viewport.renderer.pick(event.clientX, event.clientY); // Preserve the grabbed footprint cell when dragging a multi-cell object.
    this.active = {
      object: { ...object },
      operation: control?.operation ?? "move",
      corner: control?.corner ?? null, // Exact selected corner index for opposite-edge resize.
      pointer: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      free: event.shiftKey,
      startAngle: renderer.controls.angle(event.clientX, event.clientY, object),
      context: this.owner.context,
      snapshot,
      windowId: snapshot.windowId, // Local dedup window can roll over after a confirmed full-ledger rejection.
      phase: "pressed",
      lease: null,
      candidate: null,
      controller: new AbortController(),
      timer: null,
      offsetX: hit?.cell.floor === object.floor ? hit.point.x - object.x : object.width / 2,
      offsetY:
        hit?.cell.floor === object.floor
          ? hit.point.y - object.y
          : object.mode === "flat"
            ? object.height / 2
            : 0.5,
    }; // Each field belongs only to this gesture; object is never written into the replica.
    this.suppressClick = false;
    viewport.surface.setPointerCapture(event.pointerId);
    if (control) void this.acquire(this.active);
  }
  /** @param {PointerEvent} event Pointer update; camera motion can also recompute the same point each paint. */
  move(event) {
    const active = this.active; // Capture current gesture, including an in-flight lock request.
    if (!active || active.pointer !== event.pointerId) return;
    active.x = event.clientX;
    active.y = event.clientY;
    active.free = event.shiftKey;
    if (
      active.phase === "pressed" &&
      Math.hypot(active.x - active.startX, active.y - active.startY) >= OPERATION.dragPixels
    )
      void this.acquire(active);
    this.owner.viewport.paint();
  }
  /** @param {object} active Captured gesture whose late replies cannot revive a cancelled operation. */
  async acquire(active) {
    active.phase = "acquiring";
    this.suppressClick = true;
    active.timer = setTimeout(() => {
      if (this.active === active) {
        this.owner.viewport.owner.hooks.error({ textId: "error.OPERATION_EXPIRED" });
        this.cancel();
      }
      active.controller.abort();
    }, OPERATION.leaseMs);
    try {
      const result = await this.request(active, "object.lock", { operation: active.operation }); // GM authenticates connection and grants the exclusive lease.
      active.lease = result.result.lockId;
      if (this.active !== active) {
        await this.release(active);
        return;
      }
      active.phase = "preview";
      this.owner.viewport.paint();
    } catch (error) {
      if (this.active !== active) return; // Cancelled/reset scene has no surviving notification target.
      this.owner.viewport.owner.hooks.error(error);
      this.cancel();
    }
  }
  /** @param {object} active Fixed snapshot context. @param {string} kind Allow-listed command. @param {object} payload Operation-only fields. */
  async request(active, kind, payload) {
    const projection = active.snapshot.projection; // Never silently retarget a request after navigation or map revision.
    const hooks = this.owner.viewport.owner.hooks; // Existing cancellable local API.
    const input = {
      windowId: active.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: projection.worldId,
        generation: projection.generation,
        entityId: projection.currentScene.sceneId,
        revision: projection.currentScene.revision,
        kind,
        payload: {
          objectId: active.object.objectId,
          navigationRevision: projection.navigation.revision,
          ...payload,
        },
      },
    }; // Same commandId retained through a known-safe window rollover.
    try {
      return await hooks.api("/api/room/command", input, active.controller.signal);
    } catch (error) {
      if (error.code !== "DEDUP_FULL") throw error;
      active.windowId = (
        await hooks.api("/api/room/window", { windowId: input.windowId }, active.controller.signal)
      ).windowId;
      input.windowId = active.windowId;
      hooks.update((await hooks.api("/api/state", undefined, active.controller.signal)).room); // Subsequent final submission must use the new confirmed dedup window too.
      return hooks.api("/api/room/command", input, active.controller.signal);
    }
  }
  /** Re-evaluate with the current camera on every frame, including RF/CV/wheel/PageUp/PageDown. */
  paint() {
    const active = this.active; // Current local gesture.
    const viewport = this.owner.viewport; // Current actual RayCast/camera owner.
    if (!active || !viewport.renderer) return;
    const current = viewport.owner.hooks
      .room()
      .snapshot?.projection.currentScene?.objects?.find(
        (object) => object.objectId === active.object.objectId,
      ); // object rechecks permission and existence after each delta.
    if (
      !viewport.loading.interactive ||
      viewport.input?.suspended ||
      active.context !== this.owner.context ||
      !current?.editable ||
      (active.operation !== "move" && !viewport.renderer.isFloorVisible(active.object.floor)) ||
      ["width", "height", "mode", "mapId", "floor", "x", "y", "rotation", "public"].some(
        (field) => current[field] !== active.object[field],
      )
    ) {
      this.cancel();
      return;
    } // field changes invalidate the original transform/visibility without treating ordinary card-value edits as movement.
    viewport.surface.dataset.objectOperation = active.phase;
    if (active.phase !== "preview") return;
    if (active.operation === "move") {
      const hit = viewport.renderer.pick(active.x, active.y); // Maps only: never raycast the preview, object, object or UI.
      const map = viewport.view.maps.find((entry) => entry.mapId === hit?.mapId); // entry is the first non-translucent effective parent.
      active.candidate = hit
        ? {
            ...active.object,
            mapId: hit.mapId,
            floor: hit.cell.floor,
            x: hit.cell.x,
            y: hit.cell.y,
          }
        : null;
      // Keep the initial grabbed cell offset so a click/return within a large object does not shift its origin.
      if (active.candidate) {
        active.candidate.x = Math.round(hit.point.x - active.offsetX);
        active.candidate.y = Math.round(hit.point.y - active.offsetY);
      }
      const valid = active.candidate && objectFits(active.candidate, map); // One whole footprint must fit one map.
      viewport.renderer.objects.preview = {
        objectId: active.object.objectId,
        object: active.candidate,
        valid,
      };
      viewport.surface.dataset.objectCandidate = valid ? "valid" : "invalid";
    } else if (active.operation === "resize") {
      active.candidate = viewport.renderer.objects.controls.resize(
        active.x,
        active.y,
        active.object,
        active.corner,
      );
      const map = viewport.view.maps.find((entry) => entry.mapId === active.object.mapId); // entry is original owner, resize cannot reparent.
      const valid = Boolean(
        active.candidate &&
        Number.isInteger(active.candidate.width) &&
        Number.isInteger(active.candidate.height) &&
        active.candidate.width >= LIMITS.objectSizeMin &&
        active.candidate.width <= LIMITS.objectSizeMax &&
        active.candidate.height >= LIMITS.objectSizeMin &&
        active.candidate.height <= LIMITS.objectSizeMax &&
        objectFits(active.candidate, map),
      ); // Final integer and same-map preview check.
      viewport.renderer.objects.preview = {
        objectId: active.object.objectId,
        object: active.candidate,
        valid,
      };
      viewport.surface.dataset.objectCandidate = valid ? "valid" : "invalid";
    } else {
      const angle = viewport.renderer.objects.controls.angle(active.x, active.y, active.object); // Fixed object floor, independent of focus height.
      active.candidate =
        angle === null
          ? null
          : {
              ...active.object,
              rotation: operationAngle(
                active.object.rotation + angle - active.startAngle,
                active.free,
              ),
            };
      viewport.renderer.objects.preview = {
        objectId: active.object.objectId,
        object: active.candidate,
        valid: Boolean(
          active.candidate &&
          objectFits(
            active.candidate,
            viewport.view.maps.find((entry) => entry.mapId === active.object.mapId),
          ),
        ), // entry keeps rotation on the original map.
      };
    }
  }
  /** @param {PointerEvent} event Final pointer release; waiting for a lease never turns into a late unintended commit. */
  async up(event) {
    const active = this.active; // Exact gesture whose pointer ended.
    if (!active || active.pointer !== event.pointerId || event.button !== 0) return;
    if (active.phase !== "preview") {
      this.cancel();
      return;
    }
    active.x = event.clientX;
    active.y = event.clientY;
    active.free = event.shiftKey;
    this.paint();
    if (this.active !== active) return;
    const candidate = active.candidate; // Only final placement/direction can be sent.
    const valid = this.owner.viewport.renderer?.objects.preview?.valid; // Same local geometry as the visual, followed by GM revalidation.
    this.clear(active);
    if (!valid || !candidate) {
      this.owner.viewport.owner.hooks.error({ textId: "error.OBJECT_FIT" });
      await this.release(active);
      return;
    }
    await this.owner.run(`object.${active.operation}`, {
      objectId: active.object.objectId,
      lockId: active.lease,
      ...(active.operation === "move"
        ? { mapId: candidate.mapId, floor: candidate.floor, x: candidate.x, y: candidate.y }
        : active.operation === "resize"
          ? { x: candidate.x, y: candidate.y, width: candidate.width, height: candidate.height }
          : { rotation: candidate.rotation, free: active.free }),
    }); // ObjectOperationUI retains the exact commandId for an uncertain final receipt.
    if (!this.owner.pending) await this.release(active); // Known failure releases immediately; uncertain commit retains its bounded lease for same-ID retry.
  }
  /** @param {object} active Lease owner; cancellation is best effort only after authoritative expiry/navigation already protects state. */
  async release(active) {
    clearTimeout(active.timer);
    if (!active.lease) return;
    const timeout = setTimeout(() => active.controller.abort(), OPERATION.cleanupMs); // Bound the cleanup request even if the local HTTP endpoint stops responding.
    try {
      await this.request(active, "object.cancel", { lockId: active.lease });
    } catch (error) {
      if (
        !["STALE", "AUTH", "FORBIDDEN", "OPERATION_EXPIRED", "DISCONNECTED", "CANCELLED"].includes(
          error.code,
        ) &&
        !active.controller.signal.aborted
      )
        this.owner.viewport.owner.hooks.error(error); // Surface unexpected cleanup failures; server expiry still bounds retention.
    } finally {
      clearTimeout(timeout);
      active.controller.abort();
    }
  }
  /** @param {object} active Exact captured gesture; clear before releasing capture to avoid reentrant cancellation. */
  clear(active) {
    this.active = null;
    const viewport = this.owner.viewport; // Renderer may already be disposed by a scene change.
    if (viewport.renderer?.objects) viewport.renderer.objects.preview = null;
    viewport.surface.dataset.objectOperation = "idle";
    delete viewport.surface.dataset.objectCandidate;
    if (viewport.surface.hasPointerCapture(active.pointer))
      viewport.surface.releasePointerCapture(active.pointer);
    if (active.phase !== "acquiring") clearTimeout(active.timer); // A late acquisition still gets a bounded timeout and is released on receipt.
    viewport.paint();
  }
  cancel() {
    const active = this.active; // Null after clear prevents duplicate lease release.
    if (!active) return;
    this.clear(active);
    if (active.phase !== "acquiring") void this.release(active);
  }
}
