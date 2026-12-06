import { element, button, confirmDialog, visibleImageScanWarnings } from "./components.mjs";
import { ENGINE } from "./limits.mjs";
import { ObjectGesture } from "./object-gesture.mjs";
import { OBJECT } from "./scene-objects.mjs";

/** Scene-attached actions; all writes use the existing authenticated command/receipt path. */
export class ObjectOperationUI {
  /** @param {object} viewport Existing scene lifetime, translation and API hooks. */
  constructor(viewport) {
    this.viewport = viewport; // Sole scene/camera owner.
    this.selected = null; // Local identity; geometry always comes from the current projection.
    this.context = null; // World/navigation/configuration fingerprint.
    this.pending = null; // Exact unknown-outcome command for explicit same-ID retry.
    this.busy = false; // UI double-submit guard; server still deduplicates.
    this.controller = new AbortController(); // Owns API jobs until navigation, revoke or reset.
    this.opened = false; // Inline GM settings expansion, no separate window.
    this.library = []; // GM-only current managed object material choices.
    this.libraryScan = null; // Only the open settings panel owns a source scan.
    this.libraryLabel = "object.choose"; // Placeholder is translated at paint time.
    this.menu = element("div", "object-menu"); // Independent identity, sharing only visual CSS with token menus.
    this.menu.hidden = true;
    viewport.surface.append(this.menu);
    this.gesture = new ObjectGesture(this); // Separate lease context from card-bound tokens.
  }
  /** @param {string} id Sole catalog key. @param {object} params Interpolation data. */
  text(id, params) {
    return this.viewport.text(id, params);
  }
  observe() {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Current ordered authority metadata.
    const context = projection
      ? JSON.stringify([
          projection.worldId,
          projection.generation,
          projection.navigation,
          projection.currentScene?.revision,
        ])
      : null; // Same-scene reload also invalidates old requests.
    if (context !== this.context) {
      this.clear();
      this.context = context;
    }
    const object = projection?.currentScene?.objects?.find(
      (entry) => entry.objectId === this.selected && entry.editable,
    ); // entry cannot retain control after hide/revoke.
    if (!object && this.selected) {
      this.gesture.cancel();
      this.selected = null;
      this.opened = false;
      this.libraryScan?.abort();
      // A pending successful delete may still be retried from the current scene; other revoked actions are discarded.
      if (this.pending?.command.kind !== "object.delete") {
        this.controller.abort();
        this.controller = new AbortController();
        this.pending = null;
        this.busy = false;
      }
    }
    this.paint();
  }
  clear() {
    this.gesture.cancel();
    this.controller.abort();
    this.controller = new AbortController();
    this.selected = null;
    this.pending = null;
    this.busy = false;
    this.opened = false;
    this.library = [];
    this.libraryScan?.abort();
    this.libraryScan = null;
    this.menu.hidden = true;
  }
  /** @param {object|null} object Actual authorized scene hit. */
  select(object) {
    if (this.selected !== object?.objectId) {
      this.opened = false;
      this.libraryScan?.abort();
    }
    this.selected = object?.objectId ?? null;
    if (object) this.viewport.tokens.select(null);
    this.paint();
  }
  /** Capture all context before first await; uncertain HTTP/SYNC outcomes keep the original command ID.
   * @param {string} kind Allowed object intent. @param {object} payload Exact target/transform fields. */
  async run(kind, payload) {
    const hooks = this.viewport.owner.hooks; // Existing local-core adapter.
    const snapshot = hooks.room().snapshot; // Fixed navigation/world/configuration.
    if (
      !snapshot?.projection.currentScene ||
      this.busy ||
      this.gesture.active ||
      !this.viewport.loading.interactive
    )
      return;
    const projection = snapshot.projection; // Current trusted projection.
    const context = this.context,
      controller = this.controller; // Late results cannot change another scene or revived grant.
    this.pending ??= {
      windowId: snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: projection.worldId,
        generation: projection.generation,
        entityId: projection.currentScene.sceneId,
        revision: projection.currentScene.revision,
        kind,
        payload: { ...payload, navigationRevision: projection.navigation.revision },
      },
    };
    const input = this.pending; // Explicit retry uses the same envelope, including captured target.
    this.busy = true;
    this.paint();
    try {
      try {
        await hooks.api("/api/room/command", input, controller.signal);
      } catch (error) {
        // error allows a new window only after a known full-ledger rejection.
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await hooks.api("/api/room/window", { windowId: input.windowId }, controller.signal)
        ).windowId;
        await hooks.api("/api/room/command", input, controller.signal);
      }
      if (controller.signal.aborted || context !== this.context) return;
      this.pending = null;
      hooks.update((await hooks.api("/api/state", undefined, controller.signal)).room);
    } catch (error) {
      // error is translated by the sole catalog; no raw body/path is displayed.
      if (controller.signal.aborted) return;
      if (
        !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
        error.name !== "TypeError"
      )
        this.pending = null;
      hooks.error(error);
    } finally {
      if (this.controller === controller) {
        this.busy = false;
        this.paint();
      }
    }
  }
  async settings() {
    this.libraryScan?.abort();
    this.libraryScan = null;
    this.opened = !this.opened;
    this.library = []; // Reopening requires newly validated options, even if the previous scan succeeded.
    this.libraryLabel = "assets.scanning";
    this.paint();
    if (!this.opened) return;
    const controller = new AbortController(); // Closing, changing selection or leaving cancels this scan.
    this.libraryScan = controller;
    try {
      const result = await this.viewport.owner.hooks.api(
        "/api/objects/library",
        {},
        controller.signal,
      ); // GM source remains the managed ObjectImages library.
      if (!controller.signal.aborted) {
        this.library = result.entries;
        this.libraryLabel = this.library.length ? "object.choose" : "assets.empty";
        for (const warning of visibleImageScanWarnings(result.warnings ?? []))
          this.viewport.owner.hooks.error(warning); // warning surfaces other registry/cache failures.
        this.paint();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.libraryLabel = "object.choose";
        this.viewport.owner.hooks.error(error);
        this.paint();
      }
    } finally {
      if (this.libraryScan === controller) this.libraryScan = null;
    } // error leaves current object untouched.
  }
  paint() {
    const room = this.viewport.owner.hooks.room(); // Role/participants from current core snapshot.
    const object = room.snapshot?.projection.currentScene?.objects?.find(
      (entry) => entry.objectId === this.selected && entry.editable,
    ); // entry rejects revoked selection.
    const renderer = this.viewport.renderer?.objects; // Existing shared-context layer may be unavailable during loading.
    if (renderer) renderer.selected = object?.objectId ?? null;
    this.viewport.surface.dataset.selectedObject = object?.objectId ?? "";
    const anchor = renderer?.controls.anchor(); // Actual image/control projection after current camera matrices.
    if (anchor) {
      this.menu.style.left = `${Math.max(0, Math.min(anchor.x, this.viewport.surface.clientWidth - this.menu.offsetWidth))}px`;
      this.menu.style.top = `${anchor.y}px`;
      this.menu.style.bottom = "auto";
      this.menu.style.maxHeight = `min(var(--token-menu-max-height), ${Math.max(0, this.viewport.surface.clientHeight - anchor.y - OBJECT.menuGap)}px)`; // Long translations scroll within the remaining scene area so lower buttons remain reachable.
    }
    this.menu.hidden =
      (!object && !this.pending) ||
      Boolean(object && !this.viewport.renderer?.isFloorVisible(object.floor)) ||
      !this.viewport.loading.interactive ||
      Boolean(this.gesture.active && this.gesture.active.phase !== "pressed");
    const tag = JSON.stringify([
      object,
      this.opened,
      this.library,
      this.libraryLabel,
      room.snapshot?.participants,
      this.busy,
      this.pending,
      this.text("object.delete"),
      this.menu.hidden,
    ]); // Stable DOM while rendering/dragging; updates on translation and authority changes.
    if (tag === this.menu.dataset.tag) return;
    this.menu.dataset.tag = tag;
    this.menu.replaceChildren();
    if (object) {
      this.menu.append(element("small", "token-gesture-hint", this.text("object.gestureHint")));
      this.menu.append(
        button(
          this.text("object.toggleMode"),
          () =>
            void this.run("object.mode", {
              objectId: object.objectId,
              mode: object.mode === "flat" ? "standing" : "flat",
            }),
        ),
      );
      this.menu.append(
        button(this.text("object.delete"), async () => {
          const context = this.context; // Confirmation applies only to this captured scene/entity.
          if (
            (await confirmDialog(
              { text: (id) => this.text(id) },
              "object.delete",
              "object.deleteConfirm",
            )) &&
            context === this.context
          )
            await this.run("object.delete", { objectId: object.objectId }); // id remains a catalog key.
        }),
      );
      if (room.role === "gm") {
        this.menu.append(button(this.text("object.settings"), () => void this.settings()));
        if (this.opened) {
          for (const field of ["public", "fogHidden"]) {
            // field is an independent GM-controlled visibility flag.
            const label = element("label", "room-field", this.text(`object.${field}`)); // Wrapping native control.
            const control = element("input"); // No PL equivalent; server separately rejects forged commands.
            control.type = "checkbox";
            control.checked = object[field];
            control.dataset.objectSetting = field;
            control.addEventListener(
              "change",
              () =>
                void this.run("object.display", {
                  objectId: object.objectId,
                  public: object.public,
                  fogHidden: object.fogHidden,
                  [field]: control.checked,
                }),
            );
            label.append(control);
            this.menu.append(label);
          }
          const label = element("label", "room-field", this.text("object.replaceImage")); // Single-entity replacement only.
          const select = element("select");
          select.dataset.objectImage = ""; // Managed library IDs, never arbitrary paths.
          const placeholder = element("option", "", this.text(this.libraryLabel)); // Empty or missing current source must not imply a replacement.
          placeholder.value = "";
          placeholder.disabled = true;
          select.append(placeholder);
          for (const material of this.library) {
            // material is a trusted GM-only library entry.
            const option = element("option", "", material.name); // TextContent protects external filenames.
            option.value = material.id;
            select.append(option);
          }
          select.value = this.library.some((entry) => entry.id === object.assetId)
            ? object.assetId
            : ""; // entry identifies a validated current source.
          select.addEventListener(
            "change",
            () =>
              void this.run("object.image", { objectId: object.objectId, assetId: select.value }),
          );
          label.append(select);
          this.menu.append(label);
          this.menu.append(element("strong", "", this.text("object.editors")));
          for (const person of room.snapshot.participants.filter(
            (entry) => entry.role === "pl" && entry.online,
          )) {
            // person/entry are currently online identities only.
            const label = element(
              "label",
              "room-field",
              `${person.displayName} · ${person.connectionId}`,
            ); // Duplicate names remain distinguishable.
            const control = element("input"); // One immediately synchronized grant switch per online PL.
            control.type = "checkbox";
            control.checked = object.editors?.includes(person.connectionId) ?? false;
            control.dataset.objectEditor = person.connectionId;
            control.addEventListener(
              "change",
              () =>
                void this.run("object.grant", {
                  objectId: object.objectId,
                  editors: control.checked
                    ? [...(object.editors ?? []), person.connectionId]
                    : (object.editors ?? []).filter((id) => id !== person.connectionId),
                }),
            ); // id removes only the selected connection.
            label.append(control);
            this.menu.append(label);
          }
        }
      }
      for (const control of this.menu.querySelectorAll("button,input,select"))
        control.disabled =
          this.busy ||
          Boolean(this.pending) ||
          Boolean(this.gesture.active) ||
          (control.hasAttribute("data-object-image") && !this.library.length); // control is inaccessible without a valid source or during an unresolved commit.
    }
    if (this.pending && !this.busy) {
      this.menu.hidden = false;
      this.menu.append(
        button(
          this.text("card.retryCommand"),
          () => void this.run(this.pending.command.kind, this.pending.command.payload),
        ),
      );
    }
  }
}
