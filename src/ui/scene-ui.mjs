import { element, button } from "/components.mjs";
import { LIMITS, ENGINE } from "/limits.mjs";
import { SceneSession } from "/scene-session.mjs";
import { SceneViewport } from "/scene-viewport.mjs";
import { MapEditorUI } from "/map-editor-ui.mjs";

/** Real scene controls render only committed metadata. Renderer/resources extend the same lifetime. */
export class SceneUI {
  /** @param {object} hooks Shared room/API/translation/error/update/confirm services. */
  constructor(hooks) {
    this.hooks = hooks; // No second catalog or authority.
    this.session = new SceneSession(); // Single cancellation/camera owner for chapters13–16.
    this.viewport = new SceneViewport(this); // One current 3D scene sharing navigation and cancellation.
    this.mapEditor = new MapEditorUI(this); // Independent editor window; core retains per-scene draft/history.
    this.signature = null; // Avoid replacing focused tabs or rename input on unrelated polls.
    this.busy = false; // One local command at a time; server independently validates concurrent clients.
    this.menuId = null; // GM context menu target, never authorization.
    this.renameId = null; // Native inline rename form target.
    this.draft = ""; // Unsaved text survives errors and translations.
    this.dragId = null; // Only a local tab drag can nominate the source.
  }
  /** @param {string} id Shared text ID. @param {object} params Interpolation. */
  text(id, params) {
    return this.hooks.text(id, params);
  }
  /** @param {string} kind Explicit scene command. @param {object|null} scene Captured metadata target.
   * @param {object} payload Exact intent body. */
  async command(kind, scene = null, payload = {}) {
    const room = this.hooks.room(); // Capture one authorized world before any asynchronous operation.
    const snapshot = room.snapshot; // Never reinterpret a command after reset or reconnect.
    if (!snapshot || room.synchronizing || this.busy) return false;
    const input = {
      windowId: snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: snapshot.projection.worldId,
        generation: snapshot.projection.generation,
        entityId: scene?.sceneId ?? snapshot.projection.worldId,
        revision:
          scene?.revision ??
          (kind === "room.settings"
            ? snapshot.projection.settingsRevision
            : ["scene.create", "scene.reorder"].includes(kind)
              ? snapshot.projection.catalogRevision
              : "1"),
        kind,
        payload,
      },
    }; // Retry only a known ledger-full rejection with this identical command ID.
    this.busy = true;
    this.refresh(true);
    try {
      try {
        await this.hooks.api("/api/room/command", input);
      } catch (error) {
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await this.hooks.api("/api/room/window", { windowId: input.windowId })
        ).windowId;
        await this.hooks.api("/api/room/command", input);
      }
      this.hooks.update((await this.hooks.api("/api/state")).room);
      return true;
    } catch (error) {
      this.hooks.error(error);
      return false;
    } finally {
      // No optimistic success or automatic retry of unknown outcomes.
      this.busy = false;
      this.refresh(true);
    }
  }
  /** Reconcile before rendering so hidden/deleted scenes immediately release their previous lifetime.
   * @param {boolean} force Translation/menu/layout changed. */
  refresh(force = false) {
    const room = this.hooks.room(); // Current trusted local-core projection.
    const projection = room.snapshot?.projection; // Missing during disconnect or bootstrap.
    this.viewport.tokens.status.observe(projection); // Room icons outlive ordinary scene/session replacements.
    this.session.observe(projection, room.synchronizing);
    this.viewport.observe(projection);
    if (force && this.viewport.loading.job && !this.viewport.loading.interactive)
      this.viewport.loading.display(this.viewport.loading.phase); // A language change refreshes the active loading/error barrier without restarting its transaction.
    this.mapEditor.observe(projection);
    const signature = JSON.stringify([
      room.role,
      room.synchronizing,
      projection?.scenes,
      projection?.catalogRevision,
      projection?.navigation,
      projection?.settings,
      this.busy,
    ]); // No geometry/private content in UI comparison.
    if (!force && signature === this.signature) return;
    this.signature = signature;
    if (!projection?.scenes.some((scene) => scene.sceneId === this.menuId)) this.menuId = null; // scene validates menu lifetime.
    const tabs = document.querySelector("#scene-tabs"); // Independent scene nav region.
    if (tabs) tabs.replaceChildren(...this.tabs());
    const host = document.querySelector("#scene-host"); // Stable renderer mount, never replaced on system-tab changes.
    if (host) {
      host.dataset.sceneId = this.session.sceneId ?? "";
      const view = this.sceneView(); // Keep an unchanged viewport attached: detaching on click would discard native operation focus.
      if (host.firstChild !== view || host.childNodes.length !== 1) host.replaceChildren(view);
    }
    const panel = document.querySelector("#scene-controls"); // Only present when scene system tab selected.
    if (panel) panel.replaceChildren(...this.controls());
    this.viewport.paint();
    if (!this.viewport.input || !this.viewport.loading.interactive)
      for (const control of document.querySelectorAll("[data-camera-action]"))
        control.disabled = true; // Waiting/error cannot keep an old toolbar actionable.
  }
  /** @returns {HTMLElement[]} Safe ordered scene tabs and GM-only management. */
  tabs() {
    const room = this.hooks.room(); // Role is core sourced.
    const scenes = room.snapshot?.projection.scenes ?? []; // PL already received a filtered relative order.
    const nodes = []; // Native controls wrap/scroll without reducing text size.
    for (const scene of scenes) {
      const tab = button(
        `${scene.name}${room.role === "gm" ? ` · ${this.text(scene.public ? "scene.public" : "scene.hidden")}` : ""}`,
        () => this.command("scene.enter", scene),
      ); // scene/tab bind a stable opaque ID.
      tab.dataset.sceneId = scene.sceneId;
      tab.setAttribute("aria-pressed", String(scene.sceneId === this.session.sceneId));
      tab.disabled = this.busy || Boolean(room.synchronizing);
      if (room.role === "gm") {
        tab.draggable = !this.busy;
        tab.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          this.menuId = scene.sceneId;
          this.refresh(true);
        }); // event opens an anchored, wrapping menu in the tab region.
        tab.addEventListener("keydown", (event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            this.menuId = scene.sceneId;
            this.refresh(true);
          }
        }); // event provides keyboard parity with right click.
        tab.addEventListener("dragstart", (event) => {
          this.dragId = scene.sceneId;
          event.dataTransfer.setData("text/plain", scene.sceneId);
        }); // event carries an ID only; external drag payloads are ignored.
        tab.addEventListener("dragend", () => {
          this.dragId = null;
        });
        tab.addEventListener("dragover", (event) => event.preventDefault()); // event permits the drop target.
        tab.addEventListener("drop", (event) => {
          event.preventDefault();
          if (!this.dragId || this.dragId === scene.sceneId) return;
          const order = scenes.map((item) => item.sceneId); // item contributes only the stable directory identity.
          const targetIndex = order.indexOf(scene.sceneId); // Original destination index permits dragging the first tab all the way to the end.
          order.splice(order.indexOf(this.dragId), 1); // Remove one source before inserting at the captured destination.
          order.splice(targetIndex, 0, this.dragId);
          this.dragId = null;
          this.command("scene.reorder", null, { sceneIds: order });
        });
      }
      nodes.push(tab);
    }
    if (room.role === "gm") {
      const add = button(this.text("scene.add"), () => this.command("scene.create")); // Immediate create and enter, only after commit.
      add.dataset.action = "scene-add";
      add.disabled =
        !room.snapshot ||
        this.busy ||
        Boolean(room.synchronizing) ||
        scenes.length >= LIMITS.scenes;
      add.title = this.text(scenes.length >= LIMITS.scenes ? "scene.limit" : "scene.add", {
        maximum: LIMITS.scenes,
      });
      nodes.push(add);
    }
    const selected = scenes.find((scene) => scene.sceneId === this.menuId); // scene is still present in the current projection.
    if (room.role === "gm" && selected) nodes.push(this.menu(selected, scenes));
    return nodes;
  }
  /** @param {object} scene Context target. @param {object[]} scenes Current ordered catalog. */
  menu(scene, scenes) {
    const menu = element("section", "scene-menu"); // In-flow menu stays inside scrollable region at all viewport sizes.
    menu.setAttribute("aria-label", this.text("scene.manage"));
    menu.append(element("strong", "", scene.name));
    menu.append(
      button(this.text("scene.rename"), () => {
        this.renameId = scene.sceneId;
        this.draft = scene.name;
        this.refresh(true);
      }),
    );
    if (this.renameId === scene.sceneId) {
      const form = element("form", "scene-rename"); // Enter submits; native input retains arbitrary text safely.
      const input = element("input"); // UTF-16 maxlength is deliberately omitted: server counts Unicode code points.
      input.value = this.draft;
      input.setAttribute("aria-label", this.text("scene.name"));
      input.addEventListener("input", () => {
        this.draft = input.value;
      });
      input.disabled = this.busy;
      form.append(
        input,
        button(this.text("action.confirm"), async () => {
          if (await this.command("scene.rename", scene, { name: this.draft })) {
            this.renameId = null;
            this.menuId = null;
            this.refresh(true);
          }
        }),
      );
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        form.querySelector("button").click();
      }); // event never navigates the page.
      menu.append(form);
    }
    menu.append(
      button(this.text(scene.public ? "scene.hide" : "scene.publish"), () =>
        this.command("scene.visibility", scene, { public: !scene.public }),
      ),
    );
    menu.append(
      button(this.text("scene.delete"), async () => {
        const projection = this.hooks.room().snapshot?.projection; // Modal applies only to this captured world and exact entity associations.
        if (!projection) return;
        try {
          const details = await this.hooks.api("/api/scene/deletion", {
            worldId: projection.worldId,
            generation: projection.generation,
            sceneId: scene.sceneId,
          }); // Current GM-only map/token counts.
          if (
            (await this.hooks.confirm("scene.deleteTitle", "scene.deleteContents", details)) &&
            projection.worldId === this.hooks.room().snapshot?.projection.worldId
          )
            await this.command("scene.delete", scene, { impactHash: details.impactHash });
        } catch (error) {
          this.hooks.error(error);
        }
      }),
    );
    for (const direction of [-1, 1]) {
      const move = button(this.text(direction < 0 ? "scene.left" : "scene.right"), () => {
        const order = scenes.map((item) => item.sceneId); // item contributes its stable identity.
        const index = order.indexOf(scene.sceneId); // Current index in GM's complete order.
        [order[index], order[index + direction]] = [order[index + direction], order[index]];
        this.command("scene.reorder", null, { sceneIds: order });
      }); // direction/move provide keyboard-accessible equivalent to drag ordering.
      move.disabled = this.busy || !scenes[scenes.indexOf(scene) + direction];
      menu.append(move);
    }
    menu.append(
      button(this.text("action.cancel"), () => {
        this.menuId = null;
        this.renameId = null;
        this.refresh(true);
      }),
    );
    for (const control of menu.querySelectorAll("button")) control.disabled ||= this.busy; // control cannot double-submit during pending mutation.
    return menu;
  }
  sceneView() {
    if (this.session.sceneId && (this.viewport.loading.job || this.viewport.state))
      return this.viewport.surface;
    const projection = this.hooks.room().snapshot?.projection; // Waiting has no configuration/resource work; initial loading uses the scene-local barrier even before a camera exists.
    const scene = projection?.scenes.find((item) => item.sceneId === this.session.sceneId); // item locates selected authorized metadata.
    const view = element("div", "scene-message"); // Honest empty scene/waiting surface; no fake grid or loading completion.
    view.append(element("h2", "", scene?.name ?? this.text("scene.waiting")));
    view.append(
      element(
        "p",
        "",
        this.text(
          scene ? "scene.empty" : projection?.scenes.length ? "scene.choose" : "scene.waitPublic",
        ),
      ),
    );
    return view;
  }
  controls() {
    const room = this.hooks.room(); // Latest core-sourced role and destination.
    const scene = room.snapshot?.projection.scenes.find(
      (item) => item.sceneId === this.session.sceneId,
    ); // item is authorized metadata.
    const nodes = [
      element("h2", "", this.text("shell.scene")),
      element("p", "", scene?.name ?? this.text("scene.waiting")),
    ]; // Scene controls do not invent a camera height.
    nodes.push(...this.viewport.controls()); // Camera/floor controls come first, matching the reference's main scene panel.
    if (scene) {
      const leave = button(this.text("scene.leave"), () => this.command("scene.leave")); // Explicit return to waiting remains independent of system tabs.
      leave.disabled = this.busy || Boolean(room.synchronizing);
      nodes.push(leave);
    }
    if (room.role === "gm") {
      const editor = button(this.text("editor.open"), () => this.mapEditor.open()); // Core independently enforces GM and per-scene lock.
      editor.dataset.action = "map-editor";
      editor.disabled = !scene || this.busy || Boolean(room.synchronizing);
      nodes.push(editor);
      const summon = button(this.text("scene.summon"), () => this.command("scene.summon", scene)); // Server also verifies current scene and publication.
      summon.dataset.action = "scene-summon";
      summon.disabled = !scene?.public || this.busy || Boolean(room.synchronizing);
      nodes.push(summon);
    }
    return nodes;
  }
  /** @returns {HTMLElement} Left panel mount, refreshed without changing the active system tab. */
  panel() {
    const panel = element("section"); // panel is scoped to the selected scene system page.
    panel.id = "scene-controls";
    panel.append(...this.controls());
    return panel;
  }
}
