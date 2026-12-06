import { validateGamePng } from "./png-validation.mjs";
import * as THREE from "./three.module.js";
import { element, button, disclosure } from "./components.mjs";
import { LIMITS } from "./limits.mjs";
import { STATUS_UI } from "./status-icons.mjs";

/** A room-owned 2D WebGL compositor keeps a single texture/hash across world-renderer scene replacement.
 * It contains screen rectangles only; all positions come from recipient-filtered TokenView and the real camera. */
export class StatusIconsUI {
  /** @param {object} owner Existing TokenUI and authenticated room hooks. */
  constructor(owner) {
    this.owner = owner; // Shared translator, commands, navigation and current visibility.
    this.context = null; // Library lifetime is world/generation, never scene ID.
    this.libraryRevision = null; // New same-world versions invalidate only icon work.
    this.refreshJob = null; // A separate controller owns the GM rescan request through catalog publication.
    this.controller = new AbortController(); // Cancels fetch and late bitmap publication.
    this.library = []; // Public selected manifests only, no source paths.
    this.textures = new Map(); // One GPU texture and material per distinct game hash.
    this.failed = new Map(); // Sanitized exhausted outcomes; explicit retry only.
    this.job = null; // Sequential decoder/upload owner.
    this.opened = false; // Selected-token child menu, no new tool Toggle.
    this.rows = new Map(); // Currently visible token IDs to attached status strips.
    this.layer = element("div", "token-status-layer"); // Clipped with the existing viewport.
    this.renderer = null; // Lazily allocated single screen compositor for this room.
    this.scene = new THREE.Scene(); // Only 2D HUD quads; no second world geometry/camera.
    this.camera = new THREE.OrthographicCamera(); // Pixel-space camera independent of token rotation.
    this.geometry = new THREE.PlaneGeometry(1, 1); // One shared slot quad, scaled per draw.
    this.meshes = []; // Reused bounded draw objects, all textures shared.
    this.warningNode = element("p", "token-status-warning-banner"); // Automatic GM warning on loaded missing IDs, independent of selection.
    this.warningNode.hidden = true;
    this.warningNode.setAttribute("role", "status");
    this.layer.append(this.warningNode);
    this.warning = null; // GM-only missing saved marker / invalid source notice count.
    this.warningJob = null; // At most one cancellable local diagnostic request.
    owner.viewport.surface.style.setProperty("--status-edge", STATUS_UI.edge + "px");
    owner.viewport.surface.style.setProperty("--status-gap", STATUS_UI.gap + "px");
    owner.viewport.surface.style.setProperty("--status-padding", STATUS_UI.padding + "px");
    owner.viewport.surface.style.setProperty("--status-columns", String(LIMITS.iconsPerRow));
    owner.viewport.surface.append(this.layer);
    window.addEventListener("pagehide", () => this.clear(), { once: true }); // Never leave room textures after page shutdown.
  }
  /** @param {string} id Catalog ID. @param {object} params Safe interpolation. */
  text(id, params) {
    return this.owner.text(id, params);
  }
  /** Observe outside the scene lifetime, so background library loading also runs in waiting area.
   * @param {object} projection Current validated room metadata, null on departure. */
  observe(projection) {
    const context = projection ? JSON.stringify([projection.worldId, projection.generation]) : null; // Scene switching deliberately retains shared GPU data.
    if (context !== this.context) {
      this.clear();
      this.context = context;
    }
    if (context && this.libraryRevision !== projection.statusLibraryRevision) {
      this.controller.abort();
      this.controller = new AbortController();
      this.job = null;
      this.warningJob = null;
      this.warning = null;
      this.failed.clear();
      this.library = projection.statusLibrary;
      this.libraryRevision = projection.statusLibraryRevision;
      const hashes = new Set(this.library.map((icon) => icon.descriptor.hash)); // icon is an authorized manifest in the new version.
      for (const [hash, entry] of this.textures) {
        // Still-selected images keep their shared texture and both materials.
        if (hashes.has(hash)) continue;
        entry.material.dispose();
        entry.dimMaterial.dispose();
        entry.texture.dispose();
        this.textures.delete(hash);
      }
    }
    if (
      !projection?.currentScene?.tokens?.some(
        (token) => token.tokenId === this.owner.selected && token.editable,
      )
    )
      this.opened = false; // token revocation closes controls before painting.
    if (context) {
      this.pump(projection);
      if (this.owner.viewport.owner.hooks.room().role === "gm" && !this.warningJob) {
        const controller = this.controller; // Old diagnostic responses cannot enter a new room.
        this.warningJob = this.owner.viewport.owner.hooks
          .api("/api/icons/warnings", undefined, controller.signal)
          .then((result) => {
            if (controller.signal.aborted) return;
            this.warning = result; // result carries only counts/IDs, never filenames or hidden positions.
            this.owner.paint();
          })
          .catch((error) => {
            if (!controller.signal.aborted) this.owner.viewport.owner.hooks.error(error);
          }); // error remains visible rather than pretending the warning scan succeeded.
      }
    }
  }
  /** @param {object} projection Latest recipient-filtered marker data. */
  pump(projection) {
    if (this.job || !this.context) return;
    const used = new Set(
      projection?.currentScene?.tokens?.flatMap((token) => token.statusIcons) ?? [],
    ); // token visibility has already been checked by GM.
    const next = this.library
      .toSorted(
        (left, right) =>
          Number(used.has(right.descriptor.id)) - Number(used.has(left.descriptor.id)),
      )
      .find(
        (icon) =>
          !this.textures.has(icon.descriptor.hash) && !this.failed.has(icon.descriptor.hash),
      ); // left/right/icon prioritize visible used types, with aliases sharing one decode.
    if (!next) return;
    const controller = this.controller; // One room's cancel/late-decode guard.
    const job = this.load(next, projection, controller); // Does not delay scene loading or room entry.
    this.job = job;
    void job
      .catch((error) => {
        if (!controller.signal.aborted)
          this.failed.set(next.descriptor.hash, error.textId ?? "error.IMAGE_TRANSFER"); // error is shown in tooltip and retry controls.
      })
      .finally(() => {
        if (this.job !== job) return;
        this.job = null;
        this.owner.paint();
        this.pump(this.owner.viewport.owner.hooks.room().snapshot?.projection);
      });
  }
  /** @param {object} icon Public manifest. @param {object} projection Captured world. @param {AbortController} controller Room lifetime. */
  async load(icon, projection, controller) {
    let leaseId = null; // PL native compressed pin is released after native decode/GPU upload or cancellation.
    const release = () => {
      if (!leaseId) return;
      const released = leaseId;
      leaseId = null; // released is an idempotent local lease, never a room permission.
      void fetch("/api/resource/release", {
        method: "POST",
        headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ leaseId: released }),
        cache: "no-store",
        keepalive: true,
      }).catch(() => {}); // Core reset/close independently revokes any failed release delivery.
    };
    controller.signal.addEventListener("abort", release, { once: true });
    try {
      const response = await fetch("/api/icons/image", {
        method: "POST",
        headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
        body: JSON.stringify({
          worldId: projection.worldId,
          generation: projection.generation,
          statusLibraryRevision: projection.statusLibraryRevision,
          iconId: icon.descriptor.id,
        }),
        signal: controller.signal,
        cache: "no-store",
      }); // Same core/TLS resource pipe, never a URL cache.
      if (!response.ok) throw (await response.json()).error;
      leaseId = response.headers.get("X-Resource-Lease");
      if (response.headers.get("X-Image-Hash") !== icon.descriptor.hash)
        throw { textId: "error.INTEGRITY" }; // The displayed bytes must match the selected catalog version.
      const blob = await response.blob(); // Bounded 128px PNG; no Object URL/base64 or persistent browser cache.
      controller.signal.throwIfAborted();
      const dimensions = validateGamePng(
        new Uint8Array(await blob.arrayBuffer()),
        LIMITS.iconGameEdge,
        LIMITS.iconGameEdge ** 2,
      ); // Verify advertised dimensions before allocating browser pixels.
      if (dimensions.width !== icon.width || dimensions.height !== icon.height)
        throw { textId: "error.INTEGRITY" };
      const bitmap = await createImageBitmap(blob, { imageOrientation: "flipY" }); // Native decoder cannot be canceled; its result always has one close owner.
      try {
        controller.signal.throwIfAborted();
        if (bitmap.width !== icon.width || bitmap.height !== icon.height)
          throw { textId: "error.INTEGRITY" };
        if (!this.renderer) {
          this.renderer = new THREE.WebGLRenderer({
            alpha: true,
            antialias: false,
            powerPreference: "low-power",
          });
          this.renderer.setClearColor(0, 0);
          this.renderer.setPixelRatio(1); // CSS-pixel HUD keeps bounded memory independent of physical DPI.
          this.renderer.domElement.className = "token-status-canvas";
          this.renderer.domElement.addEventListener("webglcontextlost", (event) => {
            if (this.renderer?.domElement !== event.currentTarget) return; // event from a deliberately disposed old context is irrelevant.
            event.preventDefault();
            this.loseGPU();
          });
          this.layer.prepend(this.renderer.domElement);
        }
        const texture = new THREE.Texture(bitmap); // One GPU allocation/hash, shared by every row and menu preview.
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.generateMipmaps = false; // The room budget is 64 x 128 x 128 RGBA, without unused mip copies.
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.needsUpdate = true;
        this.renderer.initTexture(texture); // Upload before closing the sole decoded CPU bitmap.
        texture.image = null;
        this.textures.set(icon.descriptor.hash, {
          texture,
          material: new THREE.MeshBasicMaterial({
            map: texture,
            transparent: true,
            depthTest: false,
            depthWrite: false,
          }),
          dimMaterial: new THREE.MeshBasicMaterial({
            map: texture,
            transparent: true,
            depthTest: false,
            depthWrite: false,
            opacity: STATUS_UI.opacity,
          }),
        });
      } finally {
        bitmap.close();
      }
    } finally {
      release();
      controller.signal.removeEventListener("abort", release);
    }
  }
  /** Driver/context failure invalidates only display resources; saved markers and native room pins survive for explicit retry. */
  loseGPU() {
    this.controller.abort();
    this.controller = new AbortController();
    this.job = null;
    for (const entry of this.textures.values()) {
      entry.material.dispose();
      entry.dimMaterial.dispose();
      entry.texture.dispose();
    } // entry is owned once per hash.
    this.textures.clear();
    this.scene.clear();
    this.meshes = [];
    this.geometry.dispose();
    for (const icon of this.library) this.failed.set(icon.descriptor.hash, "error.IMAGE_TRANSFER"); // icon marks an explicit display failure, never a silent successful load.
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
    this.renderer = null;
    this.owner.paint();
  }
  /** Ordinary scene teardown removes locations/control state but keeps the room library and texture context. */
  clearRows() {
    for (const row of this.rows.values()) row.remove(); // row cannot reveal a previous scene's position.
    this.rows.clear();
    this.opened = false;
    for (const mesh of this.meshes) mesh.visible = false; // mesh retains no token identity.
    this.renderer?.clear();
  }
  clear() {
    this.refreshJob?.abort();
    this.refreshJob = null;
    this.controller.abort();
    this.controller = new AbortController();
    this.job = null;
    this.warningJob = null;
    this.warning = null;
    this.warningNode.hidden = true;
    this.warningNode.textContent = "";
    this.clearRows();
    for (const entry of this.textures.values()) {
      entry.material.dispose();
      entry.dimMaterial.dispose();
      entry.texture.dispose();
    } // entry is one shared GPU resource, disposed exactly once.
    this.textures.clear();
    this.failed.clear();
    this.library = [];
    this.libraryRevision = null;
    this.context = null;
    this.scene.clear();
    this.meshes = [];
    this.geometry.dispose();
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer.forceContextLoss();
      this.renderer.domElement.remove();
      this.renderer = null;
    }
  }
  /** @param {object} projection Current visible tokens only. @param {Map} rings Camera bounds for the current frame. */
  paint(projection, rings) {
    const viewport = this.owner.viewport; // Circle/image preview and actual health geometry come from this same viewport.
    const tokens =
      viewport.renderer && viewport.view?.sceneId === projection?.currentScene?.sceneId
        ? (projection?.currentScene?.tokens ?? [])
        : []; // Never project locations using a previous scene's camera.
    const visible = new Set(
      tokens.filter((token) => token.statusIcons.length).map((token) => token.tokenId),
    ); // token is already filtered by scene/floor/map/public visibility; chapter28 extends that same source.
    const origin = viewport.surface.getBoundingClientRect(); // Physical client rectangle can be transformed by the shared 16:9 work container.
    const scaleY = origin.height ? viewport.surface.clientHeight / origin.height : 1; // Convert DOM health bounds back to untransformed viewport-local CSS pixels.
    const clearance = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 2; // Existing 0.5rem circle clearance.
    const healthEdges = new Map(); // Read the updated health layer in one layout pass before moving status rows.
    for (const id of visible) {
      const panel = this.owner.health.nodes.get(id); // Only recipient-visible health panels contribute an anchor.
      if (panel && !panel.hidden)
        healthEdges.set(
          id,
          (panel.getBoundingClientRect().bottom - origin.top) * scaleY + STATUS_UI.informationGap,
        );
    }
    for (const [id, row] of this.rows)
      if (!visible.has(id)) {
        row.remove();
        this.rows.delete(id);
      } // id/row disappear synchronously on hide.
    for (const token of tokens) {
      if (!token.statusIcons.length) continue;
      let row = this.rows.get(token.tokenId); // One two-row DOM hit/tooltip region per visible token.
      if (!row) {
        row = element("div", "token-status-strip");
        row.dataset.statusToken = token.tokenId;
        this.rows.set(token.tokenId, row);
        this.layer.append(row);
      }
      const bounds = rings.get(token.tokenId); // Same projected center used by the health overlay for this gesture.
      row.hidden = !bounds?.visible;
      if (!bounds) continue;
      const healthBottom = healthEdges.get(token.tokenId) ?? bounds.bottom + clearance; // Missing/private health leaves its own strip visible.
      row.style.left = bounds.centerX + "px";
      row.style.top = healthBottom + "px";
      row.classList.toggle(
        "translucent",
        viewport.state?.translucent.includes(viewport.renderer.tokens.displayToken(token).floor) ??
          false,
      );
      const tag = JSON.stringify([
        token.statusIcons,
        this.textures.size,
        this.failed.size,
        this.text("status.missing"),
      ]); // Stable nodes keep hover/focus through frame updates and language changes.
      if (row.dataset.tag !== tag) {
        row.dataset.tag = tag;
        row.replaceChildren();
        for (const id of token.statusIcons) {
          const icon = this.library.find((entry) => entry.descriptor.id === id); // entry/id use stable identity; no positional replacement for unavailable saved marks.
          const slot = element("span", "token-status-slot"); // Tooltip targets do not become selection or movement controls.
          slot.dataset.statusIcon = id;
          const loaded = icon && this.textures.has(icon.descriptor.hash); // One loaded type can serve unlimited tokens.
          slot.textContent = loaded ? "" : "?";
          slot.classList.toggle("missing", !loaded);
          slot.title = icon
            ? icon.name +
              (loaded
                ? ""
                : " — " + this.text(this.failed.get(icon.descriptor.hash) ?? "status.loading"))
            : this.text("status.missing", { id });
          slot.setAttribute("aria-label", slot.title);
          slot.tabIndex = 0;
          row.append(slot);
        }
      }
    }
    this.warningNode.hidden = !(
      this.warning &&
      (this.warning.missing.length || this.warning.invalid)
    );
    if (!this.warningNode.hidden)
      this.warningNode.textContent = this.text("status.warning", {
        count: this.warning.missing.length,
        invalid: this.warning.invalid,
      });
    this.draw();
    viewport.surface.dataset.statusTextures = String(this.textures.size); // Diagnostics expose counts only, never hidden marker locations.
    viewport.surface.dataset.statusPending = String(Boolean(this.job));
  }
  /** Compose current row/menu quads with shared materials; no decode or GPU allocation during camera frames. */
  draw() {
    if (!this.renderer) return;
    const surface = this.owner.viewport.surface; // One clipping container for image/health/status/menu.
    const width = surface.clientWidth,
      height = surface.clientHeight; // CSS pixels, bounded by the existing application viewport.
    if (!width || !height) {
      this.renderer.clear();
      return;
    }
    if (this.renderer.domElement.width !== width || this.renderer.domElement.height !== height)
      this.renderer.setSize(width, height, false); // Avoid reallocating the drawing buffer on every camera frame.
    this.camera.left = 0;
    this.camera.right = width;
    this.camera.top = height;
    this.camera.bottom = 0;
    this.camera.near = -1;
    this.camera.far = 1;
    this.camera.updateProjectionMatrix();
    const origin = surface.getBoundingClientRect(); // Physical layout rectangle includes any shared work-container transform.
    const scaleX = origin.width ? width / origin.width : 1,
      scaleY = origin.height ? height / origin.height : 1; // Per-axis physical-to-local conversion keeps GPU quads exactly on their DOM slots at narrow/non16:9 sizes.
    let count = 0; // Reuse previously allocated quads up to 100 x 8 plus the bounded 64-choice menu.
    const manifests = new Map(this.library.map((icon) => [icon.descriptor.id, icon])); // Same authorized library for every visible slot in this frame.
    for (const { slot, left, top, width: slotWidth, height: slotHeight, dim } of this.visibleSlots(
      surface,
      origin,
    )) {
      const icon = manifests.get(slot.dataset.statusIcon ?? slot.dataset.statusPreview);
      const resource = icon && this.textures.get(icon.descriptor.hash); // Shared texture/material, never clone per token.
      if (!resource) continue;
      let mesh = this.meshes[count]; // Reusable pixel-space sprite with no world/token data.
      if (!mesh) {
        mesh = new THREE.Mesh(this.geometry, resource.material);
        this.meshes.push(mesh);
        this.scene.add(mesh);
      }
      mesh.material = dim ? resource.dimMaterial : resource.material;
      const scale = Math.min(
        (slotWidth * scaleX) / icon.width,
        (slotHeight * scaleY) / icon.height,
      ); // Aspect-preserving fit, including non-square game icons.
      mesh.scale.set(icon.width * scale, icon.height * scale, 1);
      mesh.position.set(
        (left - origin.left + slotWidth / 2) * scaleX,
        height - (top - origin.top + slotHeight / 2) * scaleY,
        0,
      );
      mesh.visible = true;
      mesh.renderOrder = count;
      count++;
    }
    for (let index = count; index < this.meshes.length; index++) this.meshes[index].visible = false; // index hides every withdrawn position before the next frame.
    this.renderer.render(this.scene, this.camera);
  }
  /** Use each token's actual grid origin and reuse its CSS slot offsets for identical row layouts in this paint.
   * @param {HTMLElement} surface Active viewport. @param {DOMRect} origin Visible clip rectangle in CSS pixels. */
  *visibleSlots(surface, origin) {
    const layouts = new Map(); // Expires after this paint, including on zoom, translation, DPI or CSS changes.
    for (const group of surface.querySelectorAll("[data-status-token], .token-status-options")) {
      if (group.closest("[hidden]")) continue;
      const box = group.getBoundingClientRect(); // Reject rows whose quads are entirely clipped.
      if (
        box.right <= origin.left ||
        box.left >= origin.right ||
        box.bottom <= origin.top ||
        box.top >= origin.bottom
      )
        continue;
      if (group.classList.contains("token-status-options")) {
        for (const slot of group.querySelectorAll("[data-status-preview]")) {
          const bounds = slot.getBoundingClientRect(); // Menu entries wrap and scroll independently of the fixed marker grid.
          if (bounds.top >= box.top && bounds.bottom <= box.bottom)
            yield {
              slot,
              left: bounds.left,
              top: bounds.top,
              width: bounds.width,
              height: bounds.height,
              dim: false,
            };
        }
        continue;
      }
      const slots = group.children; // Direct children in their DOM draw order retain tooltip/focus hit regions.
      let offsets = layouts.get(slots.length); // All token grids share the same columns, gap and fixed slot dimensions.
      if (!offsets) {
        offsets = Array.from(slots, (slot) => {
          const bounds = slot.getBoundingClientRect(); // Measure the native transformed grid once per occupied shape.
          return {
            x: bounds.left - box.left,
            y: bounds.top - box.top,
            width: bounds.width,
            height: bounds.height,
          };
        });
        layouts.set(slots.length, offsets);
      }
      const dim = group.classList.contains("translucent"); // The floor opacity applies to the entire token strip.
      for (const [index, offset] of offsets.entries()) {
        yield {
          slot: slots[index],
          left: box.left + offset.x,
          top: box.top + offset.y,
          width: offset.width,
          height: offset.height,
          dim,
        };
      }
    }
  }
  /** Request a same-world rescan from the local GM core and apply its current authorized room projection. */
  async refresh() {
    const hooks = this.owner.viewport.owner.hooks; // Role, projection and update come from the authenticated local core.
    const room = hooks.room(); // Capture the current hosting snapshot at the click.
    const projection = room.snapshot?.projection; // Restrict a delayed request to this world and catalog.
    if (room.role !== "gm" || !projection || this.refreshJob) return;
    const controller = new AbortController(); // World reset, page hide or departure cancels this specific rescan.
    this.refreshJob = controller;
    this.owner.paint();
    try {
      const result = await hooks.api(
        "/api/icons/refresh",
        {
          worldId: projection.worldId,
          generation: projection.generation,
          statusLibraryRevision: projection.statusLibraryRevision,
        },
        controller.signal,
      ); // result includes the new sequenced catalog, even when the browser has yet to poll.
      if (controller.signal.aborted) return;
      hooks.update(result.room);
      hooks.notify("status.refreshed");
    } catch (error) {
      if (!controller.signal.aborted) hooks.error(error);
    } finally {
      if (this.refreshJob === controller) {
        this.refreshJob = null;
        this.owner.paint();
      }
    }
  }
  /** @param {HTMLElement} menu Existing selected-token operation region. @param {object} token Current editable TokenView. */
  controls(menu, token) {
    const toggle = button(this.text("status.edit"), () => {
      this.opened = !this.opened;
      this.owner.paint();
    }); // No command until a particular add/remove choice.
    toggle.dataset.statusAction = "open";
    toggle.setAttribute("aria-expanded", String(this.opened));
    menu.append(toggle);
    if (!this.opened) return;
    const options = element("div", "token-status-options"); // Native vertical scrolling for up to 64 arbitrary full filenames.
    const isGM = this.owner.viewport.owner.hooks.room().role === "gm"; // Only the local host can scan or publish the shared library.
    options.dataset.statusOptions = "";
    options.append(
      element(
        "small",
        "",
        this.text("status.count", {
          count: token.statusIcons.length,
          maximum: LIMITS.iconsPerToken,
        }),
      ),
    );
    if (isGM) {
      const refresh = button(
        this.text(this.refreshJob ? "status.refreshing" : "status.refresh"),
        () => void this.refresh(),
      ); // Keep the action reachable even when there are no choices or failed downloads.
      refresh.disabled = Boolean(this.refreshJob);
      options.append(refresh);
    }
    if (this.warning && (this.warning.missing.length || this.warning.invalid))
      options.append(
        element(
          "p",
          "token-status-warning",
          this.text("status.warning", {
            count: this.warning.missing.length,
            invalid: this.warning.invalid,
          }),
        ),
      ); // Only the GM endpoint supplies these whole-world warning counts.
    if (!this.library.length)
      options.append(
        element("p", "", this.text("status.empty")),
        disclosure(this.text("help.details"), element("p", "", this.text("status.sourceHelp"))),
      );
    if (this.warning && (this.warning.missing.length || this.warning.invalid))
      options.append(
        disclosure(this.text("help.details"), element("p", "", this.text("status.warningHelp"))),
      );
    const choices = [
      ...token.statusIcons,
      ...this.library
        .map((icon) => icon.descriptor.id)
        .filter((id) => !token.statusIcons.includes(id)),
    ]; // icon/id preserve selected order, then fixed catalog order; unavailable saved IDs remain removable.
    for (const id of choices) {
      const icon = this.library.find((entry) => entry.descriptor.id === id); // entry resolves display metadata without replacing unavailable IDs.
      const selected = token.statusIcons.includes(id); // Current authoritative marker state, never optimistic local mutation.
      const choice = button(
        (selected ? "✓ " : "+ ") + (icon?.name ?? this.text("status.missing", { id })),
        () =>
          void this.owner.run("token.status", {
            tokenId: token.tokenId,
            action: selected ? "remove" : "add",
            iconId: id,
          }),
      ); // Add appends; remove retains others' order and card data.
      choice.dataset.statusChoice = id;
      choice.setAttribute("aria-pressed", String(selected));
      const preview = element("span", "token-status-preview"); // Same compositor/texture as every scene row, no second decoded copy.
      preview.dataset.statusPreview = id;
      choice.prepend(preview);
      options.append(choice);
    }
    if (!isGM && this.failed.size)
      options.append(
        button(this.text("status.retry"), async () => {
          const controller = this.controller; // User retry remains scoped to the originating room.
          try {
            await this.owner.viewport.owner.hooks.api("/api/icons/retry", {}, controller.signal);
            if (controller.signal.aborted) return;
            this.failed.clear();
            this.pump(this.owner.viewport.owner.hooks.room().snapshot?.projection);
            this.owner.paint();
          } catch (error) {
            if (!controller.signal.aborted) this.owner.viewport.owner.hooks.error(error);
          } // Failed retry stays explicit and preserves the placeholder.
        }),
      ); // Explicit request grants another finite D06 budget.
    options.addEventListener("scroll", () => this.draw()); // Current native scroll bounds clip previews without re-decoding.
    menu.append(options);
  }
}
