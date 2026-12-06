import {
  element,
  button,
  disclosure,
  messageBody,
  visibleImageScanWarnings,
} from "/components.mjs";
import { LIMITS } from "/limits.mjs";
import { EDITOR } from "/map-editing.mjs";
import { focusFloor } from "/scene-geometry.mjs";
import { MapEditorCanvas } from "/map-editor-canvas.mjs";

/** Independent in-product editor window: native dialog isolates focus from the live 3D workspace. */
export class MapEditorUI {
  /** @param {object} owner Existing SceneUI; one API, catalog and authority projection. */
  constructor(owner) {
    this.owner = owner;
    this.view = null;
    this.dialog = null; // Current server-owned draft and its independent UI window.
    this.canvas = null;
    this.selected = null;
    this.busy = false; // Rendering, selection and request state are local only.
    this.coordinates = false;
    this.labels = []; // Local display preference and live translation bindings.
    this.world = null;
    this.pendingClose = false; // Reset boundary and reentrant close-dialog guard.
    this.progress = null;
    this.activeScene = null;
    this.reader = null; // Scan dialog, cancellation target and browser file reader.
    window.addEventListener("pagehide", () => this.release()); // A destroyed browser document must not leave a core editing lock.
  }
  /** @param {string} id Catalog text ID. @param {object} params Safe text interpolation. */
  text(id, params) {
    if (id === "editor.help")
      return this.owner.text(id, {
        floorUp: this.owner.viewport.cameraLabel("up"),
        floorDown: this.owner.viewport.cameraLabel("down"),
        ...params,
      }); // Derive every displayed floor-key hint from the same saved map, including the editor help paragraph.
    return this.owner.text(id, params);
  }
  /** @param {object} error Stable public error. */
  error(error) {
    if (this.status)
      this.status.textContent =
        this.text(error.textId ?? "error.IO", error.params ?? {}) +
        (error.params?.conflicts ? ` ${JSON.stringify(error.params.conflicts)}` : "");
  }
  /** @param {string} id Label ID. @param {Function} action Native action. @param {string} key Stable test/automation action. */
  action(id, action, key = id) {
    const node = button(this.text(id), action); // One native wrapping button, no text in image assets.
    node.dataset.editorAction = key;
    this.labels.push({ node, id });
    return node;
  }
  async open() {
    if (this.dialog) {
      this.dialog.focus();
      return;
    }
    if (this.busy) return;
    const projection = this.owner.hooks.room().snapshot?.projection,
      sceneId = this.owner.session.sceneId; // projection/sceneId capture the authorized world before scan.
    if (!sceneId || !projection) return;
    this.world = `${projection.worldId}/${projection.generation}`;
    this.activeScene = sceneId;
    this.busy = true;
    this.owner.viewport.input?.suspend(true);
    this.progress = element("dialog", "dialog");
    this.progress.append(
      element("p", "", this.text("editor.scanning")),
      button(this.text("action.cancel"), () => this.cancelWork()),
    );
    this.progress.addEventListener("cancel", (event) => {
      event.preventDefault();
      void this.cancelWork();
    }); // event cancels native scan without accepting draft changes.
    document.body.append(this.progress);
    this.progress.showModal();
    try {
      const view = await this.owner.hooks.api("/api/maps/open", {
        sceneId,
        floor: focusFloor(this.owner.viewport.state?.height ?? 0, projection.settings.floorSpacing),
      }); // The core returns validated choices or an explicit inspection-only draft.
      const current = this.owner.hooks.room().snapshot?.projection; // Current identity may have changed while scanning.
      this.view = view;
      if (!current || `${current.worldId}/${current.generation}` !== this.world) {
        this.release();
        return;
      }
      this.mount();
      this.showWarnings(view);
    } catch (error) {
      this.owner.hooks.error(error);
      this.owner.viewport.input?.suspend(false);
    } finally {
      // error leaves the background usable after failed acquisition.
      this.progress?.close();
      this.progress?.remove();
      this.progress = null;
      this.busy = false;
      this.selection();
    }
  }
  mount() {
    this.labels = [];
    this.dialog = element("dialog", "map-editor-window");
    this.dialog.setAttribute("aria-label", this.text("editor.title"));
    const header = element("header", "editor-toolbar"),
      body = element("div", "editor-body"),
      left = element("section", "editor-left"),
      tools = element("div", "editor-toolbar"),
      sidebar = element("aside", "editor-sidebar"),
      footer = element("div", "editor-toolbar"); // header/body/left/tools/sidebar/footer implement the reference's plane and import column.
    this.heading = element("h2");
    this.floorLabel = element("strong");
    this.readout = element("p", "editor-readout");
    header.append(
      this.heading,
      this.action("editor.close", () => this.close(), "close"),
      this.action("editor.rescan", () => this.edit("rescan"), "rescan"),
      this.action("editor.cancelWork", () => this.cancelWork(), "cancel-work"),
    );
    tools.append(
      this.floorLabel,
      this.action("viewport.down", () => this.floor(-1), "down"),
      this.action("viewport.up", () => this.floor(1), "up"),
      this.action("editor.zoomIn", () => this.canvas.zoom(EDITOR.zoomFactor), "zoom-in"),
      this.action("editor.zoomOut", () => this.canvas.zoom(1 / EDITOR.zoomFactor), "zoom-out"),
      this.action(
        "editor.coordinates",
        () => {
          this.coordinates = !this.coordinates;
          this.readout.hidden = !this.coordinates;
        },
        "coordinates",
      ),
    );
    this.canvas = new MapEditorCanvas(this);
    this.rotate = this.action(
      "editor.rotate",
      () => this.edit("rotate", { mapId: this.selected }),
      "rotate",
    );
    this.remove = this.action("editor.delete", () => this.delete(), "delete");
    this.undo = this.action("editor.undo", () => this.edit("undo"), "undo");
    footer.append(
      this.rotate,
      this.remove,
      this.undo,
      this.action("editor.apply", () => this.edit("apply"), "apply"),
    );
    left.append(tools, this.canvas.node, this.readout, footer);
    this.asset = element("select");
    this.asset.id = "editor-asset";
    this.asset.addEventListener("change", () => {
      this.previewImage();
      void this.canvas.load();
    });
    this.preview = element("canvas", "editor-preview");
    this.preview.width = LIMITS.gridSize;
    this.preview.height = LIMITS.gridSize; // Fixed small preview; never allocates source-sized bitmap copies.
    this.width = element("input");
    this.height = element("input");
    for (const [input, id] of [
      [this.width, "editor.width"],
      [this.height, "editor.height"],
    ]) {
      // input/id define two independently editable integer dimensions.
      input.type = "number";
      input.min = "1";
      input.max = String(LIMITS.gridSize);
      input.step = "1";
      input.value = String(EDITOR.initialSize);
      input.setAttribute("aria-label", this.text(id));
      input.addEventListener("input", () => this.previewImage());
    }
    const assetsLabel = element("label"),
      widthLabel = element("label"),
      heightLabel = element("label"),
      assetsCaption = element("span"),
      widthCaption = element("span"),
      heightCaption = element("span"); // Captions are independently translated and wrap within sidebar.
    for (const [node, id] of [
      [assetsCaption, "editor.assets"],
      [widthCaption, "editor.width"],
      [heightCaption, "editor.height"],
    ])
      this.labels.push({ node, id }); // node/id bind text without rebuilding user input.
    assetsLabel.append(assetsCaption, this.asset);
    widthLabel.append(widthCaption, this.width);
    heightLabel.append(heightCaption, this.height);
    this.ratio = element("p");
    this.file = element("input");
    this.file.type = "file";
    this.file.accept = ".png,.jpg,.jpeg,.webp";
    this.file.setAttribute("aria-label", this.text("editor.import"));
    this.file.addEventListener("change", () => {
      if (this.file.files[0]) void this.import(this.file.files[0]);
    });
    this.help = element("p");
    this.labels.push({ node: this.help, id: "editor.help" });
    const help = disclosure(this.text("help.controls"), this.help); // Optional controls remain keyboard-accessible inside the editor.
    this.labels.push({ node: help.firstElementChild, id: "help.controls" });
    sidebar.append(
      assetsLabel,
      this.preview,
      widthLabel,
      heightLabel,
      this.ratio,
      this.action(
        "editor.add",
        () =>
          this.edit("add", {
            assetId: this.asset.value,
            width: this.width.valueAsNumber,
            height: this.height.valueAsNumber,
          }),
        "add",
      ),
      this.file,
      help,
    );
    this.status = element("p", "editor-status");
    this.status.setAttribute("role", "status");
    this.scanNotice = element("p", "editor-status"); // Persistent local reason for inspection-only mode.
    this.scanNotice.setAttribute("role", "status");
    body.append(left, sidebar);
    this.dialog.append(header, this.scanNotice, body, this.status);
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      void this.close();
    }); // event routes Escape through the required three-choice close prompt.
    this.dialog.addEventListener("dragover", (event) => {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    }); // event allows external files without opening a navigation target.
    this.dialog.addEventListener("drop", (event) => {
      event.preventDefault();
      if (this.view.scanError) return;
      if (event.dataTransfer.files.length === 1) void this.import(event.dataTransfer.files[0]);
      else this.error({ textId: "error.INVALID" });
    }); // event imports one bounded actual source before any placement.
    document.body.append(this.dialog);
    this.dialog.showModal();
    this.readout.hidden = !this.coordinates;
    this.update();
    this.canvas.node.focus();
  }
  /** @param {object} view Accepted scan result, with optional nonfatal source/cache warnings. */
  showWarnings(view) {
    this.status.textContent = visibleImageScanWarnings(view.warnings ?? [])
      .map((warning) => `${warning.name ?? ""}: ${this.text(warning.textId, warning.params)}`)
      .join("\n"); // warning describes one local source or cache issue.
  }
  /** @param {string} action Closed action set. @param {object} payload Exact operation parameters. */
  async edit(action, payload = {}) {
    if (this.busy || !this.view) return false;
    if (this.view.scanError && !["floor", "rescan"].includes(action)) return false;
    this.busy = true;
    this.canvas?.cancel();
    this.selection();
    const editorId = this.view.editorId; // Async response cannot attach to a reset/reopened editor.
    try {
      const view = await this.owner.hooks.api("/api/maps/edit", { editorId, action, payload }); // view is the accepted core draft, never an optimistic fake success.
      if (this.view?.editorId !== editorId) return false;
      this.view = view;
      this.showWarnings(view);
      this.update();
      if (action === "apply")
        this.owner.hooks.update((await this.owner.hooks.api("/api/state")).room);
      return true;
    } catch (error) {
      if (this.view?.editorId === editorId) this.error(error);
      return false;
    } finally {
      // error keeps the same draft/history for correction.
      this.busy = false;
      this.selection();
    }
  }
  /** @param {number} direction One floor at a time, including empty floors. */
  async floor(direction) {
    const floor = this.view.floor + direction; // Independent integer floor does not mutate SceneCamera.height.
    if (floor >= LIMITS.floorMin && floor <= LIMITS.floorMax) {
      if (await this.edit("floor", { floor })) {
        this.selected = null;
        this.selection();
        this.canvas.paint();
      }
    }
  }
  selectedMap() {
    return this.view?.maps.find(
      (map) => map.mapId === this.selected && map.floor === this.view.floor,
    );
  } // map selection never crosses the editing floor.
  selection() {
    if (!this.dialog) return;
    const readOnly = Boolean(this.view.scanError); // Only view, floor navigation, close and retry are available if isolation fails.
    this.rotate.disabled = this.remove.disabled = !this.selectedMap() || this.busy || readOnly;
    this.undo.disabled = !this.view.history || this.busy || readOnly;
    this.undo.textContent = this.text("editor.undoCount", { count: this.view.history });
    for (const node of this.dialog.querySelectorAll("button,input,select")) {
      // node blocks edits during actual scan/import/submit, while read-only canvas still shows the draft.
      if (![this.rotate, this.remove, this.undo].includes(node)) node.disabled = this.busy;
    }
    this.dialog.querySelector('[data-editor-action="up"]').disabled ||=
      this.view.floor === LIMITS.floorMax;
    this.dialog.querySelector('[data-editor-action="down"]').disabled ||=
      this.view.floor === LIMITS.floorMin;
    this.asset.disabled ||= !this.view.availableAssetIds.length; // A completed empty scan leaves only explanatory text.
    this.width.disabled ||= readOnly;
    this.height.disabled ||= readOnly;
    this.file.disabled ||= readOnly;
    this.dialog.querySelector('[data-editor-action="add"]').disabled ||=
      readOnly || !this.asset.value;
    this.dialog.querySelector('[data-editor-action="apply"]').disabled ||= readOnly;
    this.dialog.querySelector('[data-editor-action="rescan"]').hidden = !readOnly;
    this.dialog.querySelector('[data-editor-action="cancel-work"]').disabled = !this.busy;
    const map = this.selectedMap(),
      asset = this.view.assets.find((entry) => entry.id === map?.assetId); // map/asset provide selected filename and geometry, not an editable rename field.
    if (map && this.coordinates)
      this.readout.textContent = this.text("editor.selected", {
        name: asset?.name ?? map.assetId,
        x: map.x,
        y: map.y,
        width: map.width,
        height: map.height,
        rotation: map.rotation ?? 0,
        floor: map.floor,
      });
  }
  update() {
    if (!this.dialog) return;
    for (const { node, id } of this.labels)
      node.textContent = ["viewport.up", "viewport.down"].includes(id)
        ? this.owner.viewport.cameraLabel(id === "viewport.up" ? "up" : "down")
        : this.text(id); // node/id update language and actual personal floor keys without destroying inputs or active geometry.
    this.heading.textContent = this.text("editor.heading", {
      name: this.view.name,
      dirty: this.view.dirty ? "*" : "",
    });
    this.floorLabel.textContent = this.text("editor.floor", { floor: this.view.floor });
    this.scanNotice.hidden = !this.view.scanError;
    if (this.view.scanError) {
      const { stage = "unknown", nativeCode } = this.view.scanError.params; // Stable local diagnostic, without raw exception details.
      const guidance = ["runtime-acl", "runtime-path"].includes(stage)
        ? "editor.scanLocation"
        : ["bundle", "broker-spawn", "worker-init"].includes(stage)
          ? "editor.scanInstall"
          : "editor.scanWindows"; // guidance directs the GM to the area that blocked isolated startup.
      this.scanNotice.textContent = [
        this.text("editor.scanBlocked"),
        this.text(guidance),
        this.text("editor.scanDiagnostic", { stage, code: nativeCode ?? "—" }),
      ].join("\n");
    }
    const selected = this.asset.value; // Preserve selected material after import or translated label refresh.
    const available = new Set(this.view.availableAssetIds); // Only validated choices, separate from placed map metadata.
    this.asset.replaceChildren(
      ...this.view.assets
        .filter((asset) => available.has(asset.id))
        .map((asset) => {
          // asset is one validated local choice, with a filename from the registry.
          const option = element("option", "", asset.name);
          option.value = asset.id;
          return option;
        }),
    ); // asset/option are safe plain-text choices.
    if (!available.size) {
      const empty = element("option", "", this.text("assets.empty")); // Display reason without creating a usable asset ID.
      empty.value = "";
      this.asset.append(empty);
    }
    if (available.has(selected)) this.asset.value = selected;
    this.selection();
    this.canvas.paint();
    this.previewImage();
    void this.canvas.load();
  }
  previewImage() {
    if (!this.preview || !this.view) return;
    const context = this.preview.getContext("2d"),
      image = this.canvas.images.get(this.asset.value),
      width = this.width.valueAsNumber,
      height = this.height.valueAsNumber; // context/image/width/height render full image in the specified stretched aspect.
    context.clearRect(0, 0, this.preview.width, this.preview.height);
    if (image && !image.missing && width > 0 && height > 0) {
      const scale = Math.min(this.preview.width / width, this.preview.height / height);
      context.drawImage(image, 0, 0, width * scale, height * scale);
    } // scale fits the requested ratio, with no crop.
    this.ratio.textContent = image?.missing
      ? this.text(image.missing)
      : this.text("editor.ratio", { width: this.width.value, height: this.height.value });
  }
  /** @param {File} file Explicitly selected/dropped browser file, copied to GM Maps by validated core import. */
  async import(file) {
    if (this.busy || !this.view || this.view.scanError) return;
    if (file.size > LIMITS.mapOriginalBytes) {
      this.error({ textId: "error.IMAGE_LIMIT" });
      return;
    }
    this.busy = true;
    this.selection();
    const editorId = this.view.editorId; // Capture ownership before browser file reading.
    try {
      const base64 = await new Promise((resolve, reject) => {
        // resolve/reject own one cancellable bounded browser file read.
        this.reader = new FileReader();
        this.reader.onload = () =>
          resolve(this.reader.result.slice(this.reader.result.indexOf(",") + 1));
        this.reader.onerror = () => reject({ textId: "error.IO" });
        this.reader.onabort = () => reject({ textId: "error.CANCELLED" });
        this.reader.readAsDataURL(file);
      }); // base64 never includes an absolute local path.
      if (this.view?.editorId !== editorId) return;
      const view = await this.owner.hooks.api("/api/maps/import", {
        editorId,
        action: "import",
        payload: { name: file.name, base64 },
      }); // No configuration is created until the real image service accepts it.
      if (this.view?.editorId !== editorId) return;
      this.view = view;
      this.status.textContent = "";
      this.update();
      await this.canvas.load();
    } catch (error) {
      if (this.view?.editorId === editorId) this.error(error);
    } finally {
      // error keeps the chosen dimensions and existing scene intact.
      this.busy = false;
      this.selection();
    }
  }
  async cancelWork() {
    this.reader?.abort();
    if (this.activeScene) {
      try {
        await this.owner.hooks.api("/api/maps/cancel", { sceneId: this.activeScene });
      } catch (error) {
        if (this.view) this.error(error);
      } // error stays visible while its editor exists.
    }
  }
  async delete() {
    const map = this.selectedMap(),
      asset = this.view.assets.find((entry) => entry.id === map?.assetId); // map/asset capture the exact deletion target before confirmation.
    if (!map) return;
    if (
      (await this.choice(
        "editor.deleteConfirm",
        { name: asset?.name ?? map.assetId, scene: this.view.name, floor: map.floor },
        [
          ["action.cancel", "cancel"],
          ["action.confirm", "delete"],
        ],
      )) === "delete"
    )
      await this.edit("delete", { mapId: map.mapId });
  }
  /** @param {string} id Dialog body ID. @param {object} params Safe interpolation. @param {string[][]} actions Labels and return values. */
  choice(id, params, actions) {
    return new Promise((resolve) => {
      // resolve settles only a deliberate button/Escape choice.
      const dialog = element("dialog", "dialog editor-confirm"),
        row = element("div", "actions"); // dialog/row are owned until the close event.
      for (const [label, value] of actions)
        row.append(button(this.text(label), () => dialog.close(value))); // label/value define an explicit choice.
      dialog.append(messageBody(this.text(id, params)), row);
      this.dialog.append(dialog);
      dialog.addEventListener(
        "close",
        () => {
          resolve(dialog.returnValue || "cancel");
          dialog.remove();
        },
        { once: true },
      );
      dialog.showModal();
    });
  }
  async close() {
    if (this.pendingClose || this.busy) return;
    this.pendingClose = true;
    try {
      let mode = "clean"; // Clean temporary closure keeps the 25-operation history.
      if (this.view.dirty) {
        const readOnly = Boolean(this.view.scanError); // A blocked editor can only keep its unsaved draft or stay open.
        mode = await this.choice("editor.unsaved", {}, [
          ...(readOnly
            ? [["editor.keepDraft", "suspend"]]
            : [
                ["editor.apply", "apply"],
                ["editor.discard", "discard"],
              ]),
          ["editor.cancelClose", "cancel"],
        ]);
        if (mode === "cancel") return;
        if (mode === "apply") {
          if (!(await this.edit("apply"))) return;
          mode = "clean";
        }
      }
      await this.owner.hooks.api("/api/maps/edit", {
        editorId: this.view.editorId,
        action: "close",
        payload: { mode },
      });
      this.unmount();
    } catch (error) {
      this.error(error);
    } finally {
      this.pendingClose = false;
    }
  }
  /** Document destruction preserves draft in this running core but releases the single editor lock. */
  release() {
    if (this.busy) void this.cancelWork();
    if (this.view)
      void fetch("/api/maps/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TRPG-Request": "1" },
        body: JSON.stringify({
          editorId: this.view.editorId,
          action: "close",
          payload: { mode: "suspend" },
        }),
        keepalive: true,
      }).catch(() => {}); // Lifecycle teardown cannot show another dialog; core reset already revokes old capability.
    this.unmount();
  }
  unmount() {
    this.canvas?.dispose();
    this.canvas = null;
    this.dialog?.close();
    this.dialog?.remove();
    this.dialog = null;
    this.view = null;
    this.owner.viewport.input?.suspend(false);
  }
  /** @param {object|undefined} projection Current room identity; same-world scene navigation does not erase history. */
  observe(projection) {
    if (!this.view) return;
    if (
      !projection ||
      `${projection.worldId}/${projection.generation}` !== this.world ||
      !projection.scenes.some((scene) => scene.sceneId === this.view.sceneId)
    ) {
      this.release();
      return;
    } // scene is an authoritative current member.
    this.owner.viewport.input?.suspend(true);
    this.update();
  }
}
