import { validateGamePng } from "./png-validation.mjs";
import * as THREE from "./three.module.js";
import { OBJECT, objectBounds } from "./scene-objects.mjs";
import { LIMITS } from "./limits.mjs";
import { objectImageDrawOrder } from "./scene-draw-order.mjs";
import { ObjectControls } from "./object-controls.mjs";

/** One scene-owned object layer. Shares the existing GPU scene/camera/quad; each hash owns one texture. */
export class ObjectRenderer {
  /** @param {object} parent Existing SceneRenderer. @param {object} context Captured world/scene revision. @param {Function} changed Repaint callback. */
  constructor(parent, context, changed) {
    this.parent = parent; // Sole GPU/context owner.
    this.context = context; // Immutable generation-bound image capability.
    this.changed = changed; // Viewport repaint, canceled with parent.
    this.entries = []; // Current recipient-filtered object meshes, at most 200.
    this.textures = new Map(); // Game hash -> shared GPU texture/pixel count/reference count.
    this.images = new Map(); // Asset ID -> last verified game hash, scene lifetime only.
    this.controller = new AbortController(); // Superseded updates abort HTTP/native decode publication.
    this.tag = null; // Avoid rebuilding unchanged metadata on every poll.
    this.disposed = false; // Late decoder cannot resurrect an old scene.
    this.selected = null; // Authorized local selection only.
    this.preview = null; // Uncommitted local geometry, never published to replicas.
    this.controls = new ObjectControls(this); // Owns actual scene corners/ring geometry.
  }
  /** @param {object[]} objects Ordered authorized entities from GM. */
  update(objects) {
    const tag = JSON.stringify(objects); // Includes mode/publication, independent of token settings.
    if (this.disposed || tag === this.tag) return;
    this.tag = tag;
    this.controller.abort();
    this.controller = new AbortController();
    this.clearMeshes();
    const live = new Set(objects.map((object) => object.assetId)); // object pins only current aliases.
    for (const id of this.images.keys()) if (!live.has(id)) this.images.delete(id); // id is metadata only.
    for (const [order, object] of objects.entries()) {
      // order/object preserve persistent overlap order.
      const mesh = new THREE.Mesh(
        this.parent.quad,
        new THREE.MeshBasicMaterial({
          side: THREE.DoubleSide,
          transparent: true,
          alphaTest: OBJECT.alphaTest,
          depthTest: true,
        }),
      ); // Full rectangle participates in RayCast, regardless of texture alpha.
      mesh.renderOrder = objectImageDrawOrder(order);
      mesh.userData.objectId = object.objectId;
      this.parent.scene.add(mesh);
      const hash = this.images.get(object.assetId) ?? null; // Reuse only verified content in this scene.
      const shared = this.textures.get(hash); // Optional retained GPU image.
      if (shared) shared.refs++;
      this.entries.push({ object, order, mesh, hash, status: "pending" });
    }
    this.render();
    this.ready = this.load(this.controller); // Sequential decode bounds temporary native allocations.
  }
  /** @param {AbortController} controller Captured update lifetime. */
  async load(controller) {
    const entries = [...this.entries]; // Snapshot; a superseded loop never touches the next update's entries.
    for (const entry of entries) {
      // entry owns one current mesh/reference.
      if (controller.signal.aborted || this.disposed) return;
      let leaseId = null; // PL compressed-memory delivery pin, released on every path.
      const release = () => {
        if (!leaseId) return;
        const id = leaseId; // Capture before asynchronous release; idempotent abort/finally.
        leaseId = null;
        void fetch("/api/resource/release", {
          method: "POST",
          headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
          body: JSON.stringify({ leaseId: id }),
          cache: "no-store",
          keepalive: true,
        }).catch(() => {});
      };
      controller.signal.addEventListener("abort", release, { once: true });
      try {
        let shared = this.textures.get(entry.hash); // Existing authorized decoded hash, no duplicate texture.
        if (!shared) {
          const response = await fetch("/api/scene/image", {
            method: "POST",
            headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
            body: JSON.stringify({ ...this.context, objectId: entry.object.objectId }),
            signal: controller.signal,
            cache: "no-store",
          }); // Core validates current entity, not arbitrary image ID/path.
          if (!response.ok) throw (await response.json()).error;
          leaseId = response.headers.get("X-Resource-Lease");
          controller.signal.throwIfAborted();
          const hash = response.headers.get("X-Image-Hash"); // Verified game-content hash deduplicates distinct IDs too.
          shared = this.textures.get(hash);
          if (shared) await response.body?.cancel();
          else {
            const blob = await response.blob(); // Encoded canonical PNG checked before browser raster allocation.
            const dimensions = validateGamePng(
              new Uint8Array(await blob.arrayBuffer()),
              LIMITS.objectGameEdge,
              LIMITS.objectGamePixels,
            );
            this.trim(dimensions.width * dimensions.height);
            const bitmap = await createImageBitmap(blob, {
              imageOrientation: "flipY",
            }); // Native decoder cannot abort; close in finally even when superseded.
            try {
              controller.signal.throwIfAborted();
              this.trim(bitmap.width * bitmap.height);
              const texture = new THREE.Texture(bitmap); // Owned only after successful GPU upload.
              texture.colorSpace = THREE.SRGBColorSpace;
              texture.needsUpdate = true;
              try {
                this.parent.renderer.initTexture(texture);
                shared = { texture, pixels: bitmap.width * bitmap.height, refs: 0 };
                this.textures.set(hash, shared);
              } catch (error) {
                texture.dispose();
                throw error;
              } // error cannot leave an untracked GPU allocation.
            } finally {
              bitmap.close();
            }
          }
          controller.signal.throwIfAborted();
          entry.hash = hash;
          this.images.set(entry.object.assetId, hash);
          shared.refs++;
        }
        entry.mesh.material.map = shared.texture;
        entry.mesh.material.needsUpdate = true;
        entry.status = "ready";
      } catch (error) {
        if (controller.signal.aborted || this.disposed) return;
        entry.status = error.textId ?? "error.IMAGE_TRANSFER"; // Virtual purple image keeps all original dimensions/ownership.
      } finally {
        controller.signal.removeEventListener("abort", release);
        release();
      }
      this.render();
      this.changed();
    }
  }
  /** @param {number} incoming Decoded game pixels to admit; current mesh references are pinned. */
  trim(incoming) {
    let pixels = [...this.textures.values()].reduce((sum, shared) => sum + shared.pixels, 0); // sum/shared count all retained object GPU images.
    for (const [hash, shared] of this.textures) {
      // hash/shared release only unused textures; never token/map capacity.
      if (pixels + incoming <= LIMITS.objectScenePixels) break;
      if (shared.refs) continue;
      shared.texture.dispose();
      this.textures.delete(hash);
      pixels -= shared.pixels;
    }
    if (pixels + incoming > LIMITS.objectScenePixels) throw { textId: "error.IMAGE_BUDGET" };
  }
  render() {
    if (this.disposed) return;
    for (const entry of this.entries) {
      // entry supplies immutable authoritative geometry.
      const object =
        this.preview?.valid && this.preview.objectId === entry.object.objectId
          ? this.preview.object
          : entry.object; // Invalid/cancelled preview restores authoritative geometry.
      entry.mesh.visible = this.parent.isFloorVisible(object.floor); // Keep tall artwork whole according to its displayed bottom map.
      const bounds = objectBounds(object); // Exact same pivot used by server validation.
      const translucent = this.parent.state.translucent.includes(object.floor); // Whole object follows bottom floor even above another floor.
      const map = this.parent.view.maps.find((placement) => placement.mapId === object.mapId); // placement supplies parent publication for GM cue.
      const published =
        object.public &&
        map?.public &&
        this.parent.view.floorVisibility[object.floor - LIMITS.floorMin]; // Distinct from local translucency.
      entry.mesh.position.set(
        bounds.centerX,
        object.floor * this.parent.spacing +
          OBJECT.offset +
          entry.order * OBJECT.stackOffset +
          (object.mode === "standing" ? object.height / 2 : 0),
        bounds.centerY,
      );
      entry.mesh.scale.set(object.width, object.height, 1); // Deliberately stretch rather than preserve raster aspect.
      if (object.mode === "flat")
        entry.mesh.rotation.set(-Math.PI / 2, 0, -object.rotation * OBJECT.radians);
      else entry.mesh.rotation.set(0, -object.rotation * OBJECT.radians, 0);
      entry.mesh.material.opacity = translucent ? OBJECT.opacity : 1;
      entry.mesh.material.depthWrite = !translucent;
      entry.mesh.material.color.setHex(
        entry.status === "ready"
          ? published
            ? object.fogged
              ? FOG.color
              : OBJECT.color
            : OBJECT.hiddenColor
          : object.fogged
            ? FOG.placeholderColor
            : OBJECT.placeholder,
      );
    }
    this.parent.scene.updateMatrixWorld(true);
    const selected = this.entries.find((entry) => entry.object.objectId === this.selected)?.object; // entry rechecks current editability before controls are shown.
    this.controls.render(
      this.preview?.valid && this.preview.objectId === selected?.objectId
        ? this.preview.object
        : selected,
    );
  }
  /** Full-image RayCast adapter for chapter26. Translucent bottom floors are excluded before intersection.
   * @param {number} clientX Browser pointer X. @param {number} clientY Browser pointer Y. */
  pick(clientX, clientY, editable = false) {
    const map = this.parent.pick(clientX, clientY); // Nearest normal map blocks picking an object through another floor.
    const entries = this.entries.filter(
      (entry) =>
        this.parent.isFloorVisible(entry.object.floor) &&
        !this.parent.state.translucent.includes(entry.object.floor) &&
        (!editable || entry.object.editable),
    ); // entry excludes the entire tall object.
    const hits = this.parent.raycaster
      .intersectObjects(
        entries.map((entry) => entry.mesh),
        false,
      )
      .filter((hit) => !map || hit.distance <= map.distance + OBJECT.offset); // entry contributes image geometry, not map hit proxies.
    if (!hits.length) return null;
    const floor = this.entries.find((entry) => entry.mesh === hits[0].object).object.floor; // Nearest 3D floor, then persistent same-floor overlap rank.
    const entry = entries
      .filter(
        (candidate) =>
          candidate.object.floor === floor && hits.some((hit) => hit.object === candidate.mesh),
      )
      .at(-1); // candidate/hit select actual intersected authorized images.
    return editable
      ? entry.object
      : {
          kind: "object",
          objectId: entry.object.objectId,
          floor,
          distance: hits.find((hit) => hit.object === entry.mesh).distance,
        };
  }
  clearMeshes() {
    for (const entry of this.entries) {
      // entry releases exactly its texture reference and its unique material.
      const shared = this.textures.get(entry.hash); // Shared texture outlives an individual replaced mesh.
      if (shared) shared.refs--;
      this.parent.scene.remove(entry.mesh);
      entry.mesh.material.dispose();
    }
    this.entries = [];
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    this.controls.dispose();
    this.clearMeshes();
    for (const shared of this.textures.values()) shared.texture.dispose(); // shared has no remaining mesh references.
    this.textures.clear();
    this.images.clear();
  }
}
import { FOG } from "./fog.mjs";
