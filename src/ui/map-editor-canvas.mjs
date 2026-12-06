import { LIMITS } from "/limits.mjs";
import { EDITOR, transformMap, replaceMap } from "/map-editing.mjs";
import { element } from "/components.mjs";

/** CSS-pixel controls stay usable while the logical 200×200 plane zooms. */
const DRAW = Object.freeze({
  handle: 8,
  hit: 10,
  line: 2,
  minimumCanvas: 1,
  fontPixels: 10, // Compact screen-space labels keep the approved10px auxiliary-text floor.
  purple: "#800080",
  invalid: "#dc2424",
  selected: "#fff38c",
  background: "#ddd1ab",
});

/** Independent 2D input/render owner; no background SceneCamera state is read or changed. */
export class MapEditorCanvas {
  /** @param {object} owner Editor dialog with draft, selection, request and translation services. */
  constructor(owner) {
    this.owner = owner; // Component/DOM lifetime belongs to the editor window.
    this.node = element("canvas", "map-canvas");
    this.node.tabIndex = 0;
    this.scale = EDITOR.initialScale; // CSS pixels per grid cell.
    this.pan = { x: 0, y: 0 }; // Independent 2D translation in CSS pixels.
    this.drag = null; // Pointer capture snapshot for a single reversible preview.
    this.preview = null;
    this.invalid = false; // Never submitted until pointer release passes geometry.
    this.images = new Map(); // Asset ID → owned ImageBitmap or explicit missing placeholder.
    this.loading = false;
    this.loadAgain = false; // One decode in flight; selection changes schedule the next bounded pass.
    this.controller = new AbortController(); // Listeners/fetch lifetime; late bitmaps are closed.
    this.observer = new ResizeObserver(() => this.paint());
    this.observer.observe(this.node);
    const options = { signal: this.controller.signal }; // All listeners share one release owner.
    this.node.addEventListener("pointerdown", (event) => this.down(event), options); // event starts a real editing or pan gesture.
    this.node.addEventListener("pointermove", (event) => this.move(event), options); // event updates preview only.
    this.node.addEventListener("pointerup", (event) => this.up(event), options); // event commits at most one history entry.
    for (const type of ["pointercancel", "lostpointercapture", "blur"])
      this.node.addEventListener(type, () => this.cancel(), options); // type cancels uncommitted preview on interruption.
    this.node.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.zoom(
          event.deltaY < 0 ? EDITOR.zoomFactor : 1 / EDITOR.zoomFactor,
          event.offsetX,
          event.offsetY,
        );
      },
      { ...options, passive: false },
    ); // event anchors wheel zoom at the pointer.
    this.node.addEventListener("contextmenu", (event) => event.preventDefault(), options); // event reserves right-drag for pan inside this window.
    window.addEventListener("blur", () => this.cancel(), options);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) this.cancel();
      },
      options,
    );
    this.node.addEventListener(
      "keydown",
      (event) => {
        const action = owner.owner.hooks.preferences().bindings[event.code]; // Same personal floor bindings, scoped solely to the focused 2D canvas.
        if (
          ["floorUp", "floorDown"].includes(action) &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.repeat &&
          document.activeElement === this.node
        ) {
          event.preventDefault();
          void owner.floor(action === "floorUp" ? 1 : -1);
        }
        if (event.code === "Escape" && this.drag) {
          event.preventDefault();
          event.stopPropagation();
          this.cancel();
        }
      },
      options,
    ); // event only handles editor-focused navigation, never background RF/CV.
  }
  /** Sequential bounded decoding; live placeholders retain geometry and original filename. */
  async load() {
    if (this.loading) {
      this.loadAgain = true;
      return;
    }
    this.loading = true;
    const needed = new Set([
      ...this.owner.view.maps
        .filter((map) => map.floor === this.owner.view.floor)
        .map((map) => map.assetId),
      this.owner.asset.value,
    ]); // map contributes at most 50 placed assets plus the selected preview.
    for (const [id, image] of this.images) {
      if (!needed.has(id)) {
        image.close?.();
        this.images.delete(id);
      }
    } // id/image evict unused material previews immediately.
    try {
      for (const asset of this.owner.view.assets.filter((entry) => needed.has(entry.id))) {
        // asset/entry expose only currently needed registered ID/name.
        if (this.images.has(asset.id)) continue;
        try {
          const response = await fetch("/api/maps/image", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-TRPG-Request": "1" },
            body: JSON.stringify({ editorId: this.owner.view.editorId, assetId: asset.id }),
            signal: this.controller.signal,
            cache: "no-store",
          }); // response belongs to this editor's capability.
          if (!response.ok) throw (await response.json()).error;
          if (response.headers.get("Content-Type")?.includes("json")) {
            this.images.set(asset.id, { missing: (await response.json()).textId });
          } else {
            const bitmap = await createImageBitmap(await response.blob()); // Decode cannot be interrupted; close a late result.
            if (this.controller.signal.aborted) {
              bitmap.close();
              return;
            }
            const pixels = [...this.images.values()].reduce(
              (total, image) => total + (image.width ?? 0) * (image.height ?? 0),
              0,
            ); // total/image count owned decoded bitmaps, excluding virtual placeholders.
            if (pixels + bitmap.width * bitmap.height > LIMITS.mapScenePixels) {
              bitmap.close();
              this.images.set(asset.id, { missing: "editor.previewLimit" });
              this.owner.error({ textId: "editor.previewLimit" });
              continue;
            }
            this.images.set(asset.id, bitmap);
          }
        } catch (error) {
          // error preserves a visible warning; cancellation simply releases work.
          if (this.controller.signal.aborted) return;
          this.images.set(asset.id, { missing: error.textId ?? "error.IO" });
          this.owner.error(error);
        }
        this.paint();
        this.owner.previewImage();
      }
    } finally {
      this.loading = false;
      if (this.loadAgain && !this.controller.signal.aborted) {
        this.loadAgain = false;
        void this.load();
      }
    }
  }
  /** @param {number} factor Relative zoom. @param {number} x CSS anchor X. @param {number} y CSS anchor Y. */
  zoom(factor, x = this.node.clientWidth / 2, y = this.node.clientHeight / 2) {
    const scale = Math.max(EDITOR.minimumScale, Math.min(EDITOR.maximumScale, this.scale * factor)); // Clamp renderer scale, not game coordinates.
    this.pan.x = x - ((x - this.pan.x) * scale) / this.scale;
    this.pan.y = y - ((y - this.pan.y) * scale) / this.scale;
    this.scale = scale;
    this.paint();
  }
  /** @param {PointerEvent} event Native CSS coordinates. */
  point(event) {
    const bounds = this.node.getBoundingClientRect(); // Recomputed after resize/scroll; pointer coordinates stay consistent.
    return {
      x: (event.clientX - bounds.left - this.pan.x) / this.scale,
      y: (event.clientY - bounds.top - this.pan.y) / this.scale,
    };
  }
  /** @param {object} map Occupied rectangle. @param {string} handle Edge/corner selector. */
  handlePoint(map, handle) {
    return {
      x: map.x + (handle.includes("w") ? 0 : handle.includes("e") ? map.width : map.width / 2),
      y: map.y + (handle.includes("n") ? 0 : handle.includes("s") ? map.height : map.height / 2),
    };
  }
  /** @param {PointerEvent} event Pointer starts pan on empty/right/middle, move or resize on map/handle. */
  down(event) {
    if (this.owner.busy || this.drag) return;
    this.node.focus();
    event.preventDefault();
    const point = this.point(event),
      selected = this.owner.view.scanError ? null : this.owner.selectedMap(); // point/selected are the pointer and editable handle owner on the visible floor.
    const handle =
      selected &&
      EDITOR.handles.find((edge) => {
        const position = this.handlePoint(selected, edge);
        return (
          Math.abs(position.x - point.x) * this.scale <= DRAW.hit &&
          Math.abs(position.y - point.y) * this.scale <= DRAW.hit
        );
      }); // edge/position use constant CSS-pixel hit boxes.
    const map = this.owner.view.maps.findLast(
      (entry) =>
        entry.floor === this.owner.view.floor &&
        point.x >= entry.x &&
        point.y >= entry.y &&
        point.x < entry.x + entry.width &&
        point.y < entry.y + entry.height,
    ); // entry hit includes fully transparent pixels.
    this.drag = {
      id: event.pointerId,
      start: point,
      clientX: event.clientX,
      clientY: event.clientY,
      pan: { ...this.pan },
      map: event.button === 0 && !this.owner.view.scanError ? (handle ? selected : map) : null,
      handle: handle || "move",
    }; // Snapshot remains unchanged throughout preview.
    if (this.drag.map) this.owner.selected = this.drag.map.mapId;
    else if (this.owner.view.scanError && event.button === 0)
      this.owner.selected = map?.mapId ?? null;
    this.node.setPointerCapture(event.pointerId);
    this.owner.selection();
    this.paint();
  }
  /** @param {PointerEvent} event Captured pointer update. */
  move(event) {
    const point = this.point(event); // Logical hover coordinate also available on empty cells.
    if (this.owner.coordinates)
      this.owner.readout.textContent = this.owner.text("editor.cell", {
        x: Math.floor(point.x),
        y: Math.floor(point.y),
        floor: this.owner.view.floor,
      });
    if (!this.drag) return;
    if (!this.drag.map) {
      this.pan.x = this.drag.pan.x + event.clientX - this.drag.clientX;
      this.pan.y = this.drag.pan.y + event.clientY - this.drag.clientY;
    } else {
      this.preview = transformMap(
        this.drag.map,
        this.drag.handle,
        Math.max(
          -LIMITS.gridSize,
          Math.min(LIMITS.gridSize, Math.round(point.x - this.drag.start.x)),
        ),
        Math.max(
          -LIMITS.gridSize,
          Math.min(LIMITS.gridSize, Math.round(point.y - this.drag.start.y)),
        ),
      );
      try {
        replaceMap(this.owner.view.maps, this.preview);
        this.invalid = false;
      } catch {
        this.invalid = true;
      }
    }
    this.paint();
  }
  /** @param {PointerEvent} event Release previews exactly once; invalid rectangles revert without history. */
  up(event) {
    if (!this.drag || event.pointerId !== this.drag.id) return;
    const drag = this.drag,
      preview = this.preview,
      invalid = this.invalid; // Capture before releasing capture (which triggers cancellation).
    this.cancel();
    if (drag.map && preview) {
      if (invalid) this.owner.error({ textId: "editor.invalid", params: {} });
      else
        void this.owner.edit("transform", {
          mapId: drag.map.mapId,
          handle: drag.handle,
          dx: Math.round(preview.x - drag.map.x || preview.width - drag.map.width),
          dy: Math.round(preview.y - drag.map.y || preview.height - drag.map.height),
        });
    }
  }
  cancel() {
    const drag = this.drag; // Save capture owner before reentrant lostpointercapture.
    this.drag = null;
    this.preview = null;
    this.invalid = false;
    if (drag && this.node.hasPointerCapture(drag.id)) this.node.releasePointerCapture(drag.id);
    this.paint();
  }
  paint() {
    if (this.controller.signal.aborted) return;
    const width = Math.max(DRAW.minimumCanvas, this.node.clientWidth),
      height = Math.max(DRAW.minimumCanvas, this.node.clientHeight),
      ratio = window.devicePixelRatio || 1; // width/height CSS pixels; ratio keeps thin lines sharp.
    if (
      this.node.width !== Math.round(width * ratio) ||
      this.node.height !== Math.round(height * ratio)
    ) {
      this.node.width = Math.round(width * ratio);
      this.node.height = Math.round(height * ratio);
    }
    const context = this.node.getContext("2d"); // One immediate-mode context, no GPU scene or bitmap copies.
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = DRAW.background;
    context.fillRect(0, 0, width, height);
    context.translate(this.pan.x, this.pan.y);
    context.scale(this.scale, this.scale);
    for (const stored of this.owner.view.maps) {
      // stored is draft geometry; only current editing floor renders.
      if (stored.floor !== this.owner.view.floor) continue;
      const map = this.preview?.mapId === stored.mapId ? this.preview : stored,
        image = this.images.get(map.assetId); // map/image select one temporary transform and shared decoded bitmap.
      this.drawImage(context, map, image);
      context.strokeStyle =
        this.invalid && map === this.preview
          ? DRAW.invalid
          : this.owner.selected === map.mapId
            ? DRAW.selected
            : "#765735";
      context.lineWidth = DRAW.line / this.scale;
      context.strokeRect(map.x, map.y, map.width, map.height);
    }
    const step =
      this.scale >= LIMITS.gridFinePixels
        ? 1
        : this.scale * LIMITS.gridCoarseStep >= LIMITS.gridFinePixels
          ? LIMITS.gridCoarseStep
          : LIMITS.gridSize; // Density changes visual lines only.
    context.strokeStyle = `rgba(0,0,0,${step === 1 ? LIMITS.gridFineAlpha : LIMITS.gridCoarseAlpha})`;
    context.lineWidth = LIMITS.gridLinePixels / this.scale;
    context.beginPath();
    for (let coordinate = 0; coordinate <= LIMITS.gridSize; coordinate += step) {
      context.moveTo(coordinate, 0);
      context.lineTo(coordinate, LIMITS.gridSize);
      context.moveTo(0, coordinate);
      context.lineTo(LIMITS.gridSize, coordinate);
    } // coordinate is a mathematical grid boundary.
    context.stroke();
    const selected = this.owner.view.scanError ? null : (this.preview ?? this.owner.selectedMap()); // Only editable placements have resize controls.
    if (selected)
      for (const handle of EDITOR.handles) {
        const point = this.handlePoint(selected, handle),
          size = DRAW.handle / this.scale;
        context.fillStyle = this.invalid ? DRAW.invalid : DRAW.selected;
        context.fillRect(point.x - size / 2, point.y - size / 2, size, size);
      } // handle/point/size locate one control in logical coordinates.
  }
  /** @param {CanvasRenderingContext2D} context Drawing target. @param {object} map Rotated occupied rectangle. @param {object} image Bitmap or missing placeholder. */
  drawImage(context, map, image) {
    if (!image || image.missing) {
      context.fillStyle = DRAW.purple;
      context.fillRect(map.x, map.y, map.width, map.height);
      if (image?.missing) {
        const asset = this.owner.view.assets.find((entry) => entry.id === map.assetId); // asset/entry provide the safe original filename for the virtual placeholder.
        context.save();
        context.beginPath();
        context.rect(map.x, map.y, map.width, map.height);
        context.clip();
        context.fillStyle = "white";
        context.font = `${DRAW.fontPixels / this.scale}px sans-serif`;
        context.textAlign = "center";
        context.fillText(
          `${this.owner.text(image.missing)} ${asset?.name ?? ""}`,
          map.x + map.width / 2,
          map.y + map.height / 2,
        );
        context.restore();
      }
      return;
    }
    context.save();
    context.translate(map.x + map.width / 2, map.y + map.height / 2);
    context.rotate(((map.rotation ?? 0) * Math.PI) / 180);
    const swapped = [90, 270].includes(map.rotation ?? 0),
      width = swapped ? map.height : map.width,
      height = swapped ? map.width : map.height; // swapped/width/height stretch the entire source, without cropping or aspect lock.
    context.drawImage(image, -width / 2, -height / 2, width, height);
    context.restore();
  }
  dispose() {
    this.cancel();
    this.controller.abort();
    this.observer.disconnect();
    for (const image of this.images.values()) image.close?.(); // image bitmaps have one owner even when several placements share them.
    this.images.clear();
    this.node.remove();
  }
}
