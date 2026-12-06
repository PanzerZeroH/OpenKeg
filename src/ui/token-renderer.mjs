import { validateGamePng } from "./png-validation.mjs";
import * as THREE from "./three.module.js";
import { TOKEN, tokenDimensions } from "./tokens.mjs";
import { LIMITS } from "./limits.mjs";
import { OPERATION, selectTokenHits } from "./token-operation.mjs";
import { tokenRingFrame, projectedRingBounds } from "./token-overlay.mjs";
import { SCENE_DRAW_ORDER, tokenImageDrawOrder } from "./scene-draw-order.mjs";

/** Current-scene visual owner. Live updates retain the map renderer, camera and hash-shared textures. */
export class TokenRenderer {
  /** @param {object} parent Existing SceneRenderer. @param {object} context Immutable world/generation/scene context. @param {Function} changed Repaint callback. */
  constructor(parent, context, changed) {
    this.parent = parent; // Sole scene/camera/GPU owner, never a second renderer.
    this.context = context; // Images are bound to the current scene revision.
    this.changed = changed; // Callback has the same viewport lifetime.
    this.entries = []; // At most 100 visual tokens; bodies and numeric values are never retained here.
    this.textures = new Map(); // Hash to one GPU texture and pixel size, shared across asset IDs.
    this.images = new Map(); // Image ID to verified game hash in this scene lifetime.
    this.controller = new AbortController(); // Update and scene disposal cancel decode/fetch jobs.
    this.tag = null; // Avoid replacing meshes on every poll/frame.
    this.hovered = null; // Locally controlled hover or selection only.
    this.mode = TOKEN.defaultMode; // Room-owned mode overrides on update.
    this.disposed = false; // Late native decoders cannot revive this owner.
    this.selected = null; // Local ID only; current projection still supplies permissions.
    this.preview = null; // Local gesture footprint/direction, never serialized into room metadata.
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(
        OPERATION.ringInnerRadius,
        OPERATION.ringInnerRadius + OPERATION.ringWidth,
        OPERATION.ringSegments,
      ),
      new THREE.MeshBasicMaterial({
        color: TOKEN.outline,
        transparent: true,
        opacity: OPERATION.ringOpacity,
        side: THREE.DoubleSide,
        depthTest: true, // A normal higher floor must still occlude the lower circle; drawing last is not x-ray rendering.
        depthWrite: false,
      }),
    ); // Unit ring reused for both modes at the feet/footprint edge.
    this.ring.rotation.x = TOKEN.planeRotation;
    this.ring.renderOrder = SCENE_DRAW_ORDER.rotation; // Prevent later transparent maps from overwriting the ring despite its unchanged physical height.
    this.ring.visible = false;
    this.previewMesh = new THREE.Mesh(
      parent.quad,
      new THREE.MeshBasicMaterial({
        color: TOKEN.outline,
        transparent: true,
        opacity: OPERATION.previewOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    ); // Whole occupied square, not just the image or one cell.
    this.previewMesh.rotation.x = TOKEN.planeRotation;
    this.previewMesh.renderOrder = SCENE_DRAW_ORDER.preview; // The same transparent sorting issue also applies to the local footprint preview.
    this.previewMesh.visible = false;
    parent.scene.add(this.ring, this.previewMesh);
  }
  /** @param {object[]} tokens Latest authorized scene projection. @param {string} mode GM room setting. */
  update(tokens, mode) {
    this.mode = mode;
    const tag = JSON.stringify(tokens); // Includes current control grant and image revision, excluding all card bodies.
    if (tag === this.tag) return;
    this.tag = tag;
    const activeImages = new Set(tokens.map((token) => token.imageId)); // token limits the ID memo to current visible references; unused GPU hashes retain only the fixed pixel budget.
    for (const id of this.images.keys()) if (!activeImages.has(id)) this.images.delete(id); // id is a memo alias, never an owned texture.
    this.controller.abort();
    this.controller = new AbortController();
    this.clearMeshes();
    for (const [order, token] of tokens.entries()) {
      const footprint = new THREE.Mesh(
        this.parent.quad,
        new THREE.MeshBasicMaterial({
          transparent: true,
          opacity: 0,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      ); // Invisible footprint participates in RayCast even without artwork.
      const image = new THREE.Mesh(
        this.parent.quad,
        new THREE.MeshBasicMaterial({
          transparent: true,
          side: THREE.DoubleSide,
          alphaTest: TOKEN.alphaTest,
        }),
      ); // DoubleSide keeps the same UV on both sides: back image is mirrored.
      const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(1, 0, 1),
        new THREE.Vector3(0, 0, 1),
      ]); // Unit square in the owning floor plane.
      const outline = new THREE.LineLoop(
        geometry,
        new THREE.LineBasicMaterial({ color: TOKEN.outline, depthTest: true }),
      ); // Outline has a separate lifetime from the parent's shared quad.
      image.visible = false;
      outline.visible = false;
      footprint.rotation.x = TOKEN.planeRotation;
      footprint.userData.tokenId = token.tokenId;
      image.userData.tokenId = token.tokenId;
      this.parent.scene.add(footprint, image, outline);
      this.entries.push({
        token,
        order,
        footprint,
        image,
        outline,
        hash: this.images.get(token.imageId) ?? null,
        status: token.imageId ? "pending" : "empty",
      });
    } // order/token are the authoritative persisted overlap order and visual metadata.
    this.render();
    this.ready = this.load(this.controller); // One sequential queue bounds browser decode allocations; scene loading awaits its final outcomes.
  }
  /** @param {AbortController} controller Captured current update lifetime. */
  async load(controller) {
    for (const entry of this.entries) {
      if (!entry.token.imageId || controller.signal.aborted) continue; // entry has no artwork or belongs to a superseded update.
      let leaseId = null; // PL core delivery pin; always released after decode/upload or cancellation.
      const release = () => {
        if (!leaseId) return;
        const id = leaseId; // Capture once so abort/finally cannot release a replacement job's pin.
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
        let shared = this.textures.get(entry.hash); // Existing verified hash needs no network or decoder allocation.
        if (!shared) {
          const response = await fetch("/api/scene/image", {
            method: "POST",
            headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
            body: JSON.stringify({
              ...this.context,
              tokenId: entry.token.tokenId,
              imageRevision: entry.token.imageRevision,
            }),
            signal: controller.signal,
            cache: "no-store",
          }); // Core separately authorizes scene artwork even for a private card.
          if (!response.ok) throw (await response.json()).error;
          leaseId = response.headers.get("X-Resource-Lease");
          controller.signal.throwIfAborted();
          const hash = response.headers.get("X-Image-Hash"); // Actual decoded game version content identity.
          shared = this.textures.get(hash);
          if (shared) await response.body?.cancel();
          else {
            const blob = await response.blob(); // Encoded canonical PNG checked before browser raster allocation.
            const dimensions = validateGamePng(
              new Uint8Array(await blob.arrayBuffer()),
              LIMITS.tokenGameEdge,
              LIMITS.tokenGamePixels,
            );
            this.trim(dimensions.width * dimensions.height);
            const bitmap = await createImageBitmap(blob, {
              imageOrientation: "flipY",
            }); // Native decode is followed by an immediate cancellation check and close.
            try {
              controller.signal.throwIfAborted();
              this.trim(bitmap.width * bitmap.height);
              const texture = new THREE.Texture(bitmap); // Upload once before releasing CPU image memory.
              texture.colorSpace = THREE.SRGBColorSpace;
              texture.needsUpdate = true;
              try {
                this.parent.renderer.initTexture(texture);
                shared = { texture, width: bitmap.width, height: bitmap.height };
                this.textures.set(hash, shared);
              } catch (error) {
                texture.dispose();
                throw error; // Failed GPU initialization cannot leave an untracked allocation.
              }
            } finally {
              bitmap.close();
            }
          }
          entry.hash = hash;
          this.images.set(entry.token.imageId, hash);
        }
        controller.signal.throwIfAborted();
        entry.image.material.map = shared.texture;
        entry.image.material.needsUpdate = true;
        entry.status = "ready";
      } catch (error) {
        if (controller.signal.aborted || this.disposed) return;
        entry.status = error.textId ?? "error.IMAGE_TRANSFER"; // Stable DOM warning, no false downloaded image.
        entry.image.material.color.setHex(TOKEN.placeholder); // Required missing-game-image substitute.
      } finally {
        controller.signal.removeEventListener("abort", release);
        release();
      }
      this.render();
      this.changed();
    }
  }
  /** @param {number} incoming Decoded pixels about to be admitted. */
  trim(incoming) {
    let pixels = [...this.textures.values()].reduce(
      (sum, shared) => sum + shared.width * shared.height,
      0,
    ); // sum/shared count this owner's actual retained GPU images, including hidden reusable artwork.
    for (const [hash, shared] of this.textures) {
      if (pixels + incoming <= LIMITS.tokenScenePixels) break;
      if (this.entries.some((entry) => entry.hash === hash)) continue; // entry pins currently visible tokens only.
      shared.texture.dispose();
      this.textures.delete(hash);
      pixels -= shared.width * shared.height;
    }
    if (pixels + incoming > LIMITS.tokenScenePixels) throw { textId: "error.IMAGE_BUDGET" };
  }
  /** @param {object} token Current authorized token. Valid local previews affect geometry alone, never HP or authority state. */
  displayToken(token) {
    return this.preview?.tokenId === token.tokenId && this.preview.valid
      ? {
          ...token,
          mapId: this.preview.token.mapId,
          floor: this.preview.token.floor,
          x: this.preview.token.x,
          y: this.preview.token.y,
          rotation: this.preview.token.rotation,
        }
      : token;
  }
  render() {
    if (this.disposed) return;
    for (const entry of this.entries) {
      const token = this.displayToken(entry.token),
        spacing = this.parent.spacing; // token supplies footprint; spacing is always the latest GM setting.
      const translucent = this.parent.state.translucent.includes(token.floor); // Whole floor behavior, independent of public visibility.
      const elevation = token.floor * spacing + TOKEN.offset + entry.order * TOKEN.stackOffset; // Persistent order gives flat images stable draw/hit order.
      const shared = this.textures.get(entry.hash); // Exactly one decoded GPU object per game hash.
      const dimensions = tokenDimensions(
        shared?.width ?? 1,
        shared?.height ?? 1,
        token.size,
        spacing,
        this.mode,
        token.rotation,
      ); // A failed image substitutes a square without changing occupancy.
      entry.footprint.position.set(token.x + token.size / 2, elevation, token.y + token.size / 2);
      entry.footprint.scale.set(token.size, token.size, 1);
      entry.image.rotation.set(this.mode === "flat" ? TOKEN.planeRotation : 0, 0, 0);
      if (this.mode === "flat") entry.image.rotation.z = -token.rotation * TOKEN.radians;
      else entry.image.rotation.y = -token.rotation * TOKEN.radians;
      entry.image.position.set(
        token.x + token.size / 2,
        elevation + (this.mode === "standing" ? dimensions.height / 2 : 0),
        token.y + token.size / 2,
      );
      entry.image.scale.set(dimensions.width, dimensions.height, 1);
      entry.footprint.visible = this.parent.isFloorVisible(token.floor); // Invisible artwork still has a hit proxy, governed by the same floor policy.
      entry.image.visible =
        entry.footprint.visible && entry.status !== "pending" && entry.status !== "empty";
      entry.image.renderOrder = tokenImageDrawOrder(entry.order); // Preserve persistent overlap order inside the reserved image range, below controls.
      entry.image.material.opacity = translucent ? TOKEN.translucent : 1;
      entry.image.material.depthWrite = !translucent;
      const map = this.parent.view.maps.find((item) => item.mapId === token.mapId); // item supplies inherited publication for GM dimming only.
      entry.image.material.color.setHex(
        entry.status === "ready"
          ? token.public &&
            map?.public &&
            this.parent.view.floorVisibility[token.floor - LIMITS.floorMin]
            ? token.fogged
              ? FOG.color
              : TOKEN.visibleColor
            : TOKEN.hiddenColor
          : token.fogged
            ? FOG.placeholderColor
            : TOKEN.placeholder,
      );
      entry.outline.position.set(token.x, elevation + TOKEN.offset, token.y);
      entry.outline.scale.set(token.size, 1, token.size);
      entry.outline.visible =
        this.parent.isFloorVisible(token.floor) &&
        token.editable &&
        !translucent &&
        this.hovered === token.tokenId;
    }
    const selected = this.entries.find((entry) => entry.token.tokenId === this.selected)?.token; // entry remains authority-projected.
    this.ring.visible = Boolean(
      selected?.editable && this.parent.isFloorVisible(this.displayToken(selected).floor),
    );
    if (selected) {
      const frame = tokenRingFrame(this.displayToken(selected), this.parent.spacing); // Same placement used by information clearance, including nonzero floors.
      this.ring.position.set(frame.x, frame.height, frame.y);
      this.ring.scale.set(
        selected.size + OPERATION.ringMargin,
        selected.size + OPERATION.ringMargin,
        1,
      );
      this.ring.material.opacity = this.parent.state.translucent.includes(
        this.displayToken(selected).floor,
      )
        ? TOKEN.translucent
        : OPERATION.ringOpacity;
    }
    this.previewMesh.visible = Boolean(
      this.preview?.token && this.parent.isFloorVisible(this.preview.token.floor),
    );
    if (this.preview?.token) {
      const candidate = this.preview.token; // Final grid preview only; remote peers retain original state.
      this.previewMesh.position.set(
        candidate.x + candidate.size / 2,
        candidate.floor * this.parent.spacing + TOKEN.offset * 2,
        candidate.y + candidate.size / 2,
      );
      this.previewMesh.scale.set(candidate.size, candidate.size, 1);
    }
    this.ring.updateMatrixWorld();
    this.previewMesh.updateMatrixWorld();
    this.parent.host.dataset.tokenGeometry = JSON.stringify(
      this.entries.map((entry) => {
        const token = entry.token; // Already authorized visual projection; no private card values or filenames.
        const point = this.parent.screenCenter({ ...token, width: token.size, height: token.size }); // CSS screen center supports accessible diagnostics and reproducible hover acceptance.
        return {
          id: token.tokenId,
          ...point,
          width: entry.image.scale.x,
          height: entry.image.scale.y,
          outlined: entry.outline.visible,
          status: entry.status,
          rotation: token.rotation,
        };
      }),
    ); // entry is one currently visible token only.
  }
  /** @param {number} clientX CSS pointer X. @param {number} clientY CSS pointer Y. */
  pick(clientX, clientY) {
    return this.pickAll(clientX, clientY)[0] ?? null;
  }
  /** Reserve the same circle even before selection so information does not jump when controls appear.
   * @param {object} token Latest authorized footprint. Returns unclamped viewport-local CSS bounds. */
  rotationBounds(token) {
    if (!this.parent.isFloorVisible(this.displayToken(token).floor)) return null; // Health/status DOM and its GPU overlay share this gate.
    const frame = tokenRingFrame(this.displayToken(token), this.parent.spacing); // Sole shared ring geometry; independent of artwork or numeric bindings.
    const center = new THREE.Vector3(frame.x, frame.height, frame.y); // World-space circle center, before projection.
    const xEdge = center
      .clone()
      .add(new THREE.Vector3(frame.radius, 0, 0))
      .project(this.parent.camera); // Projected world-X radius.
    const yEdge = center
      .clone()
      .add(new THREE.Vector3(0, 0, frame.radius))
      .project(this.parent.camera); // Projected GridY radius on the same floor.
    return projectedRingBounds(
      center.project(this.parent.camera),
      xEdge,
      yEdge,
      this.parent.host.clientWidth,
      this.parent.host.clientHeight,
    );
  }
  /** @param {number} clientX CSS X. @param {number} clientY CSS Y. @param {boolean} editable Control versus viewing policy. @param {Set<string>} readable Allowed card IDs. */
  pickAll(clientX, clientY, editable = true, readable = new Set()) {
    this.parent.pick(clientX, clientY); // Sets the existing reused ray to the actual CSS viewport coordinates.
    const candidates = this.entries.filter(
      (entry) =>
        this.parent.isFloorVisible(entry.token.floor) &&
        !this.parent.state.translucent.includes(entry.token.floor),
    ); // entry filters control BEFORE intersection, including no-image footprints.
    const hits = this.parent.raycaster.intersectObjects(
      candidates.flatMap((entry) => [
        entry.footprint,
        ...(entry.image.visible ? [entry.image] : []),
      ]),
      false,
    ); // entry includes the full rectangular image even in transparent pixels.
    const map = this.parent.pick(clientX, clientY); // Nearest opaque effective map prevents selecting through a higher floor.
    const ids = new Set(
      hits
        .filter((hit) => !map || hit.distance <= map.distance + TOKEN.offset * 2)
        .map((hit) => hit.object.userData.tokenId),
    ); // hit is a ray intersection, filtered by intervening normal map.
    return selectTokenHits(
      candidates.filter((entry) => ids.has(entry.token.tokenId)),
      editable,
      readable,
    ); // entry ordering is shared with flat rendering, independent of standing image hit distance.
  }
  /** @param {number} clientX CSS X. @param {number} clientY CSS Y. Only the selected authorized ring precedes bodies. */
  pickRing(clientX, clientY) {
    const token = this.entries.find((entry) => entry.token.tokenId === this.selected)?.token; // entry rechecks current permission and floor policy.
    if (
      !token?.editable ||
      !this.ring.visible ||
      !this.parent.isFloorVisible(token.floor) ||
      this.parent.state.translucent.includes(token.floor)
    )
      return null;
    const map = this.parent.pick(clientX, clientY); // Map occlusion still applies to the control ring.
    const hit = this.parent.raycaster.intersectObject(this.ring, false)[0]; // Actual 3D annulus, not an invented screen target.
    return hit && (!map || hit.distance <= map.distance + TOKEN.offset * 3) ? token : null;
  }
  /** @param {number} clientX CSS X. @param {number} clientY CSS Y. @param {object} token Rotation plane origin. */
  pointerAngle(clientX, clientY, token) {
    this.parent.pick(clientX, clientY);
    const point = this.parent.raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), -token.floor * this.parent.spacing),
      new THREE.Vector3(),
    ); // Reuses map ray but fixes the selected token's floor during rotation.
    return point
      ? Math.atan2(point.z - token.y - token.size / 2, point.x - token.x - token.size / 2) /
          TOKEN.radians
      : null;
  }
  clearMeshes() {
    for (const entry of this.entries) {
      this.parent.scene.remove(entry.footprint, entry.image, entry.outline);
      entry.footprint.material.dispose();
      entry.image.material.dispose();
      entry.outline.material.dispose();
      entry.outline.geometry.dispose();
    } // entry never disposes the parent's shared unit quad or another token's texture.
    this.entries = [];
  }
  dispose() {
    this.disposed = true;
    this.controller.abort();
    this.clearMeshes();
    this.parent.scene.remove(this.ring, this.previewMesh);
    this.ring.geometry.dispose();
    this.ring.material.dispose();
    this.previewMesh.material.dispose();
    for (const shared of this.textures.values()) shared.texture.dispose(); // shared owns its single GPU texture.
    this.textures.clear();
    this.images.clear();
  }
}
import { FOG } from "./fog.mjs";
