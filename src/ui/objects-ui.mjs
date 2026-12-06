import { element, button, visibleImageScanWarnings } from "./components.mjs";
import { ENGINE, LIMITS } from "./limits.mjs";
import { OBJECT } from "./scene-objects.mjs";
import { focusFloor } from "./scene-geometry.mjs";

/** Cancellable native file encoding avoids a per-byte JavaScript string allocation for 10MiB originals.
 * @param {File} file Explicit bounded user selection. @param {AbortSignal} signal Library job lifetime. */
function readObjectFile(file, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader(); // Native asynchronous read/encoding owner.
    const abort = () => reader.abort(); // Abort event settles the promise; no detached reader survives cancel.
    const cleanup = () => signal.removeEventListener("abort", abort); // Exactly one signal listener per active reader.
    reader.onload = () => {
      cleanup();
      resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    };
    reader.onerror = () => {
      cleanup();
      reject({ code: "IO", textId: "error.IO", params: {} });
    };
    reader.onabort = () => {
      cleanup();
      reject({ code: "CANCELLED", textId: "error.CANCELLED", params: {} });
    };
    signal.addEventListener("abort", abort, { once: true });
    reader.readAsDataURL(file);
  }); // resolve/reject settle once on native load/error/abort.
}

/** GM material picker. Preferences/drafts are page memory, never shared world data or browser storage. */
export class ObjectsUI {
  /** @param {object} hooks Existing authenticated API/room/translator/error/update. @param {object} viewport Actual scene focus/ready owner. */
  constructor(hooks, viewport) {
    this.hooks = hooks; // Shared application capabilities.
    this.viewport = viewport; // Actual camera, never a separately remembered floor.
    this.preferences = new Map(); // Asset ID -> last successfully generated dimensions/mode.
    this.entries = []; // Local GM-only inventory, never PL projection.
    this.scanned = false; // Only a completed scan can establish an empty library.
    this.selected = null; // Currently selected material ID.
    this.draft = {
      width: LIMITS.objectSizeMin,
      height: LIMITS.objectSizeMin,
      mode: OBJECT.defaultMode,
    }; // First-use specification defaults.
    this.controller = new AbortController(); // Library/preview/native job cancellation owner.
    this.previewController = new AbortController(); // Each selection/repaint supersedes its prior preview fetch/decoder.
    this.commandController = new AbortController(); // Captured scene/world generation for creation.
    this.node = null; // Currently mounted sidebar section.
    this.world = null; // Reset/leave invalidates inventory/preferences and uncertain commands.
    this.context = null; // Captured navigation/configuration scope of a pending creation.
    this.pending = null; // Exact uncertain envelope; explicit retry cannot create a duplicate.
    this.busy = false; // Library/preview/form mutation serialization.
    this.creating = false; // Blocks another creation until the current receipt is resolved.
  }
  /** @param {string} id Catalog ID. @param {object} params Safe interpolation. */
  text(id, params) {
    return this.hooks.text(id, params);
  }
  clear() {
    this.previewController.abort();
    this.controller.abort();
    this.commandController.abort();
    this.controller = new AbortController();
    this.commandController = new AbortController();
    this.preferences.clear();
    this.entries = [];
    this.scanned = false;
    this.selected = null;
    this.pending = null;
    this.busy = false;
    this.creating = false;
    this.world = null;
    this.context = null;
    this.draft = {
      width: LIMITS.objectSizeMin,
      height: LIMITS.objectSizeMin,
      mode: OBJECT.defaultMode,
    };
  }
  observe() {
    const room = this.hooks.room(); // Current authenticated state.
    const projection = room.snapshot?.projection; // May disappear during resync/leave.
    if (room.synchronizing && !projection) {
      this.refreshControls();
      return;
    } // Temporary resync does not discard an uncertain receipt in the same world/navigation.
    const world = projection ? `${projection.worldId}/${projection.generation}` : null; // No persisted UserData preferences.
    if ((!room.role || (world && world !== this.world)) && this.world) this.clear();
    if (world) this.world = world;
    const context = projection
      ? JSON.stringify([world, projection.navigation, projection.currentScene?.revision])
      : null; // A same-scene reentry is a different command scope.
    if (context !== this.context) {
      this.commandController.abort();
      this.commandController = new AbortController();
      this.pending = null;
      this.creating = false;
      this.context = context;
    }
    this.refreshControls();
  }
  panel() {
    this.observe();
    this.node = element("section", "objects-panel");
    this.draw();
    if (!this.busy) void this.inventory(); // Each opening refreshes the selectable sources.
    return this.node;
  }
  refreshControls() {
    if (!this.node) return;
    for (const control of this.node.querySelectorAll("input,select,button")) {
      // control blocks competing form changes, but cancellation remains reachable.
      control.disabled =
        this.busy ||
        this.creating ||
        Boolean(this.pending) ||
        Boolean(this.hooks.room().synchronizing);
      if (control.dataset.objectAction === "cancel") control.disabled = !this.busy;
      if (control.dataset.objectAction === "retry") control.disabled = this.creating;
      if (control.dataset.objectAction === "create")
        control.disabled ||=
          !this.selected ||
          !this.viewport.loading.interactive ||
          Boolean(this.hooks.room().synchronizing);
    }
  }
  draw() {
    if (!this.node) return;
    this.previewController.abort();
    this.previewController = new AbortController();
    const select = element("select"); // Native filename choices wrap in the surrounding label; tooltip retains full name.
    select.dataset.objectAsset = "";
    select.setAttribute("aria-label", this.text("object.material"));
    select.append(
      element(
        "option",
        "",
        this.text(this.scanned && !this.entries.length ? "assets.empty" : "object.choose"),
      ),
    );
    select.firstChild.value = "";
    for (const entry of this.entries) {
      // entry contains local ID/name only.
      const option = element("option", "", entry.name); // Filename remains plain text.
      option.value = entry.id;
      option.title = entry.name;
      select.append(option);
    }
    select.value = this.selected ?? "";
    select.addEventListener("change", () => {
      this.selected = select.value || null;
      this.draft = {
        ...(this.preferences.get(this.selected) ?? {
          width: LIMITS.objectSizeMin,
          height: LIMITS.objectSizeMin,
          mode: OBJECT.defaultMode,
        }),
      };
      this.draw();
    });
    const canvas = element("canvas", "object-preview"); // Small preview; no Object URL/persistent image cache.
    canvas.width = OBJECT.previewEdge;
    canvas.height = OBJECT.previewEdge;
    canvas.setAttribute("aria-label", this.text("object.preview"));
    const form = element("form", "object-form"); // One narrow-column form, all labels adapt to language length.
    for (const key of ["width", "height"]) {
      // key: width and second dimension; mode changes label semantics only.
      const label = element(
        "label",
        "",
        this.text(
          key === "width"
            ? "object.width"
            : this.draft.mode === "flat"
              ? "object.depth"
              : "object.height",
        ),
      ); // Translated units/range.
      const input = element("input"); // Server repeats every integer/size check.
      input.type = "number";
      input.name = key;
      input.required = true;
      input.min = String(LIMITS.objectSizeMin);
      input.max = String(LIMITS.objectSizeMax);
      input.step = "1";
      input.value = String(this.draft[key]);
      input.addEventListener("input", () => {
        this.draft[key] = Number(input.value);
      });
      label.append(input);
      form.append(label);
    }
    const mode = element("select"); // Per-material creation mode, not global token mode.
    mode.dataset.objectMode = "";
    mode.setAttribute("aria-label", this.text("object.mode"));
    for (const value of OBJECT.modes) {
      // value is a stable enum, never translated protocol text.
      const option = element("option", "", this.text(`token.${value}`)); // Existing mode translations.
      option.value = value;
      mode.append(option);
    }
    mode.value = this.draft.mode;
    mode.addEventListener("change", () => {
      this.draft.mode = mode.value;
      this.draw();
    });
    const create = button(this.text("object.create"), () => form.requestSubmit()); // Click captures target/floor before await.
    create.dataset.objectAction = "create";
    form.append(mode, create);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (form.reportValidity()) void this.generate();
    }); // event never navigates.
    const refresh = button(this.text("object.refresh"), () => void this.inventory()); // Explicit rescan handles directory changes/missing restoration.
    const upload = element("input"); // Browser copies selected bytes; server never receives arbitrary source path.
    upload.type = "file";
    upload.accept = ".png,.jpg,.jpeg,.webp";
    upload.setAttribute("aria-label", this.text("object.import"));
    upload.dataset.objectImport = "";
    upload.addEventListener("change", () => {
      if (upload.files[0]) void this.inventory(upload.files[0]);
    });
    const cancel = button(this.text("action.cancel"), () => this.controller.abort()); // Cancel running scan/import/preview, keeping committed source files intact.
    cancel.dataset.objectAction = "cancel";
    this.node.replaceChildren(
      element("h2", "", this.text("object.title")),
      element("label", "", this.text("object.material")),
      select,
      canvas,
      form,
      refresh,
      element("label", "", this.text("object.import")),
      upload,
      cancel,
    );
    if (this.pending) {
      this.node.append(element("p", "", this.text("object.unknown")));
      const retry = button(this.text("object.retry"), () => void this.generate()); // Same envelope/ID, no new floor capture.
      retry.dataset.objectAction = "retry";
      this.node.append(retry);
    }
    this.refreshControls();
    if (this.selected) void this.preview(canvas, this.selected);
  }
  /** @param {HTMLCanvasElement} canvas Current small preview. @param {string} assetId Captured local material. */
  async preview(canvas, assetId) {
    const controller = this.previewController; // Captured selection lifetime, never a later replacement controller.
    try {
      const response = await fetch("/api/objects/preview", {
        method: "POST",
        headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ assetId }),
        signal: controller.signal,
        cache: "no-store",
      }); // Local GM endpoint, same origin/session requirements.
      if (!response.ok) throw (await response.json()).error;
      if (response.headers.get("Content-Type")?.includes("application/json"))
        throw await response.json();
      const bitmap = await createImageBitmap(await response.blob()); // Closed even after selection switches.
      try {
        if (controller.signal.aborted || !canvas.isConnected || assetId !== this.selected) return;
        const context = canvas.getContext("2d"); // Canvas itself is bounded by maximum game edge, not object grid dimensions.
        const scale = Math.min(
          1,
          OBJECT.previewEdge / bitmap.width,
          OBJECT.previewEdge / bitmap.height,
        ); // Downsample only this small picker preview, retaining aspect.
        canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
        canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      if (controller.signal.aborted || assetId !== this.selected || !canvas.isConnected) return;
      canvas.getContext("2d").fillStyle = `#${OBJECT.placeholder.toString(16)}`;
      canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
      this.hooks.error({
        textId: error.textId ?? "error.IMAGE_TRANSFER",
        params: error.params ?? {},
      });
    }
  }
  /** @param {File|undefined} file Explicit browser selection; no external path capability. */
  async inventory(file) {
    if (this.busy || this.creating || this.pending) return;
    if (file && file.size > LIMITS.objectOriginalBytes) {
      this.hooks.error({ textId: "error.IMAGE_LIMIT", params: {} });
      return;
    }
    this.previewController.abort();
    this.controller.abort();
    this.controller = new AbortController();
    const controller = this.controller; // Captured work lifetime; a later job cannot receive this result.
    this.busy = true;
    this.refreshControls();
    try {
      let payload = {}; // Scan has no input; import carries bounded base64 plus safe display name.
      if (file) {
        const base64 = await readObjectFile(file, controller.signal); // Bounded native read; no external path reaches the server.
        controller.signal.throwIfAborted();
        payload = { name: file.name, base64 };
      }
      const result = await this.hooks.api(
        `/api/objects/${file ? "import" : "library"}`,
        payload,
        controller.signal,
      ); // Native decoder validates actual format, size and source containment.
      if (controller.signal.aborted) return;
      this.entries = result.importedId
        ? [...this.entries.filter((entry) => entry.id !== result.importedId), ...result.entries]
        : result.entries; // entry is a previously scanned choice; import merges only its validated result.
      this.scanned = true;
      this.selected =
        result.importedId ??
        (this.entries.some((entry) => entry.id === this.selected) ? this.selected : null); // entry preserves selection when directory changes.
      if (result.importedId)
        this.draft = {
          ...(this.preferences.get(this.selected) ?? {
            width: LIMITS.objectSizeMin,
            height: LIMITS.objectSizeMin,
            mode: OBJECT.defaultMode,
          }),
        };
      for (const warning of visibleImageScanWarnings(result.warnings)) this.hooks.error(warning); // warning is a visible scan diagnostic.
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!file) {
          this.entries = []; // A failed refresh cannot validate choices from an earlier opening.
          this.scanned = false;
          this.selected = null;
        }
        this.hooks.error(error);
      }
    } finally {
      if (this.controller === controller) {
        this.busy = false;
        if (controller.signal.aborted) this.controller = new AbortController(); // Canceled job cannot poison all future previews.
        this.draw();
      }
    }
  }
  async generate() {
    this.observe();
    if (this.creating || this.busy || !this.viewport.loading.interactive) return;
    const snapshot = this.hooks.room().snapshot; // Capture all authority cursors and focus before first await.
    const projection = snapshot?.projection; // Never infer current scene from a list selection.
    if (!projection?.currentScene || !this.selected) return;
    this.pending ??= {
      windowId: snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: projection.worldId,
        generation: projection.generation,
        entityId: projection.currentScene.sceneId,
        revision: projection.currentScene.revision,
        kind: "object.create",
        payload: {
          assetId: this.selected,
          ...this.draft,
          floor: focusFloor(this.viewport.state.height, projection.settings.floorSpacing),
          navigationRevision: projection.navigation.revision,
        },
      },
    };
    const input = this.pending; // Retry keeps exact captured floor/dimensions and command ID.
    const controller = this.commandController; // Navigation/reset invalidates late HTTP receipts.
    this.creating = true;
    this.refreshControls();
    try {
      try {
        await this.hooks.api("/api/room/command", input, controller.signal);
      } catch (error) {
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await this.hooks.api("/api/room/window", { windowId: input.windowId }, controller.signal)
        ).windowId;
        await this.hooks.api("/api/room/command", input, controller.signal);
      }
      if (controller.signal.aborted) return;
      this.preferences.set(input.command.payload.assetId, {
        width: input.command.payload.width,
        height: input.command.payload.height,
        mode: input.command.payload.mode,
      });
      this.pending = null; // Confirmed receipt only; no optimistic success or new random retry ID.
      this.hooks.update((await this.hooks.api("/api/state", undefined, controller.signal)).room);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.code && !["NETWORK", "IO", "SYNC"].includes(error.code)) this.pending = null; // Known authoritative rejection made no change; unknown receipt must retry same ID.
      this.hooks.error(error);
    } finally {
      if (controller === this.commandController) {
        this.creating = false;
        this.draw();
      }
    }
  }
}
