import * as THREE from "./three.module.js";
import { FOG } from "./fog.mjs";
import { LIMITS } from "./limits.mjs";
import { SCENE, gridDensity, worldToCell, containsCell } from "./scene-geometry.mjs";
import { cameraPose, constrainCamera, viewportSpan, cameraAllowsFloor } from "./scene-camera.mjs";
import { SCENE_DRAW_ORDER } from "./scene-draw-order.mjs";

/** Fixed visual prototype values; grid appearance comes exclusively from specification2.16. */
export const VIEW = Object.freeze({
  background: 0xd6c49e, // Parchment workspace background.
  placeholder: 0x800080, // Required missing-image purple.
  pending: 0xb8a987, // Neutral unloaded surface, never presented as a downloaded image.
  highlight: 0xffec83, // Bright cell border remains visible over dark images.
  hiddenBrightness: 0.55, // Existing linear-space artwork dimming for unpublished maps.
  hiddenStripeSpacing: 12, // CSS pixels between parallel gray stripes on an unpublished map.
  hiddenStripeWidth: 1, // CSS pixels across the solid part of each stripe.
  hiddenStripeEdge: 0.5, // CSS pixels of antialiasing on each side, halved with the solid width.
  hiddenStripeOpacity: 0.68, // Mix amount over fully opaque artwork before floor opacity.
  hiddenStripeDark: 0.22, // Display-space gray for stripes over light artwork.
  hiddenStripeLight: 0.75, // Display-space gray for stripes over dark artwork and fog.
  hiddenStripeCutoff: 0.48, // Display-space luma dividing the two contrast choices.
  translucent: 0.28, // Local whole-floor opacity, independent of publication.
  pixelRatio: 2, // Bounded drawing-buffer DPI; grid widths remain CSS pixels.
  planeRotation: -Math.PI / 2, // Plane XY to horizontal XZ with artwork top toward GridY zero.
  highlightOffset: 0.015, // Avoid coplanar highlighted-cell z-fighting, grid units.
});
/** Shared quad shader: grid is procedural, never 40,000 individual cells. */
const vertexShader = `varying vec2 mapUV; void main(){ mapUV=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`;
/** Derivatives give projected line thickness; multiplying by DPR converts the fixed width to CSS pixels. */
const fragmentShader = `
uniform sampler2D artwork; uniform bool hasImage; uniform vec3 baseColor;
uniform vec2 extent; uniform vec2 origin; uniform float turn;
uniform float stepSize; uniform float gridAlpha; uniform float dpr; uniform float linePixels;
uniform float opacity; uniform bool unpublished; varying vec2 mapUV;
uniform sampler2D fogPlane; uniform float fogBrightness;

// The map anchors the pattern. Derivatives keep its width and spacing readable after projection.
// gridPosition is the current fragment in map-local grid units.
float hiddenStripe(vec2 gridPosition) {
  // Each constant sum follows a diagonal in the floor plane.
  float diagonal = gridPosition.x + gridPosition.y;
  // The gradient converts that sum into distance along the screen-space normal in CSS pixels.
  float unitsPerPixel = max(length(vec2(dFdx(diagonal), dFdy(diagonal))) * dpr, 0.00001);
  float spacing = ${VIEW.hiddenStripeSpacing.toFixed(1)}; // CSS pixels per repeat.
  // Distance in CSS pixels to the nearest stripe center, repeating once per spacing interval.
  float stripeOffset = abs(fract(diagonal / (unitsPerPixel * spacing) + 0.5) - 0.5) * spacing;
  float halfWidth = ${(VIEW.hiddenStripeWidth / 2).toFixed(1)}; // CSS pixels from stripe center.
  return 1.0 - smoothstep(halfWidth, halfWidth + ${VIEW.hiddenStripeEdge.toFixed(1)}, stripeOffset);
}

void main(){
  vec2 imageUV=mapUV;
  if(turn==1.0) imageUV=vec2(1.0-mapUV.y,mapUV.x);
  else if(turn==2.0) imageUV=1.0-mapUV;
  else if(turn==3.0) imageUV=vec2(mapUV.y,1.0-mapUV.x);
  vec4 color=hasImage ? texture2D(artwork,imageUV) : vec4(baseColor,1.0);
  vec2 localGrid=vec2(mapUV.x,1.0-mapUV.y)*extent;
  vec2 derivative=max(fwidth(localGrid)*dpr,vec2(0.00001));
  vec2 boundary=min(localGrid,extent-localGrid)/derivative;
  float line=1.0-smoothstep(linePixels*0.5,linePixels*0.5+0.5,min(boundary.x,boundary.y));
  if(stepSize>0.0){
    vec2 grid=(localGrid+origin)/stepSize;
    vec2 gap=abs(fract(grid+0.5)-0.5)*stepSize/derivative;
    line=max(line,1.0-smoothstep(linePixels*0.5,linePixels*0.5+0.5,min(gap.x,gap.y)));
  }
  float ink=line*gridAlpha;
  float alpha=ink+color.a*(1.0-ink);
  float fogAmount=texture2D(fogPlane,(floor(localGrid+origin)+0.5)/${LIMITS.gridSize.toFixed(1)}).r;
  // The same publication flag controls both the legacy dimming and the new stripe.
  float brightness = unpublished ? ${VIEW.hiddenBrightness.toFixed(2)} : 1.0;
  float artworkShare = color.a * (1.0 - ink) / max(alpha, 0.00001); // Artwork's fraction of the output alpha.
  gl_FragColor=vec4(color.rgb*brightness*artworkShare,alpha*opacity);
  #include <colorspace_fragment>
  gl_FragColor.rgb*=mix(1.0,fogBrightness,fogAmount);
  if (unpublished) {
    // Use Rec. 709 luma weights on the displayed RGB after fog.
    float luma = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
    // Choose the gray that contrasts with the dimmed surface at this fragment.
    float gray = luma < ${VIEW.hiddenStripeCutoff.toFixed(2)}
      ? ${VIEW.hiddenStripeLight.toFixed(2)} : ${VIEW.hiddenStripeDark.toFixed(2)};
    // Blend over the artwork only. Grid ink and alpha keep their existing contribution and depth.
    float coverage = hiddenStripe(localGrid) * ${VIEW.hiddenStripeOpacity.toFixed(2)} * artworkShare;
    gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(gray), coverage);
  }
}`;

/** One renderer owns one current scene and all its GPU/decoder allocations. Rebuild disposes before creating. */
export class SceneRenderer {
  /** @param {HTMLElement} host Current viewport surface. @param {object} view Validated, recipient-filtered geometry.
   * @param {object} state Mutable local camera. @param {number} spacing Shared integer spacing.
   * @param {Function} resolveImage Cancelable resource provider; must return bitmap/hash/name or placeholder.
   * @param {Function} changed Inform UI after a resource resolves. @param {Function} failed Context loss callback. */
  constructor(host, view, state, spacing, resolveImage, changed, failed) {
    this.host = host;
    this.view = view;
    this.state = state;
    this.spacing = spacing; // Current bounded content and camera providers.
    this.viewportWidth = 0;
    this.viewportHeight = 0; // Last CSS canvas size; picking must not clear the framebuffer by resizing it.
    this.controller = new AbortController();
    this.disposed = false; // Cancels fetches and rejects late image decoders.
    this.textures = new Map();
    this.entries = [];
    this.resources = []; // Hash-shared texture reference counts, meshes, and explicit GPU owners.
    this.labels = [];
    this.selected = null; // Safe DOM placeholders and actual selected placement.
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true });
      this.renderer.setPixelRatio(Math.min(devicePixelRatio, VIEW.pixelRatio));
      this.renderer.setClearColor(VIEW.background);
      this.scene = new THREE.Scene();
      this.camera = new THREE.OrthographicCamera(); // Only orthographic projection exists.
      this.raycaster = new THREE.Raycaster();
      this.pointer = new THREE.Vector2(); // Reused hit-test objects, independent of image alpha.
      this.quad = this.own(new THREE.PlaneGeometry(1, 1)); // One unit quad shared by every map.
      this.fogPlanes = new Map(); // One bounded byte texture per mapped floor, owned by this renderer.
      for (const map of view.maps) {
        // map determines required floors; no per-cell meshes.
        if (this.fogPlanes.has(map.floor)) continue;
        const texture = this.own(
          new THREE.DataTexture(
            new Uint8Array(FOG.cells),
            LIMITS.gridSize,
            LIMITS.gridSize,
            THREE.RedFormat,
          ),
        ); // Nearest sampling preserves exact grid edges.
        texture.needsUpdate = true;
        this.fogPlanes.set(map.floor, texture);
      }
      this.updateFog(view.fog ?? []);
      const borderGeometry = this.own(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(1, 0, 0),
          new THREE.Vector3(1, 0, 1),
          new THREE.Vector3(0, 0, 1),
        ]),
      ); // Four corners of one selected cell.
      this.highlight = new THREE.LineLoop(
        borderGeometry,
        this.own(new THREE.LineBasicMaterial({ color: VIEW.highlight })),
      );
      this.highlight.visible = false;
      this.scene.add(this.highlight);
      for (const map of view.maps) {
        // map is a full rectangular valid area, even if all artwork pixels are transparent.
        const material = this.own(
          new THREE.ShaderMaterial({
            vertexShader,
            fragmentShader,
            transparent: true,
            side: THREE.DoubleSide,
            uniforms: {
              artwork: { value: null },
              hasImage: { value: false },
              baseColor: { value: new THREE.Color(VIEW.pending) },
              extent: { value: new THREE.Vector2(map.width, map.height) },
              origin: { value: new THREE.Vector2(map.x, map.y) },
              turn: { value: (map.rotation ?? 0) / SCENE.rotations[1] },
              stepSize: { value: 1 },
              gridAlpha: { value: LIMITS.gridFineAlpha },
              dpr: { value: this.renderer.getPixelRatio() },
              linePixels: { value: LIMITS.gridLinePixels },
              opacity: { value: 1 },
              unpublished: { value: false }, // Derived from the recipient's map and floor flags.
              fogPlane: { value: this.fogPlanes.get(map.floor) },
              fogBrightness: { value: FOG.brightness },
            },
          }),
        ); // Procedural grid and artwork share a material, preventing z-fighting.
        const mesh = new THREE.Mesh(this.quad, material); // One object per map, never per grid cell.
        mesh.renderOrder = SCENE_DRAW_ORDER.map; // Draw normal maps into depth before local transparent controls; keep the existing map-to-map sort.
        mesh.rotation.x = VIEW.planeRotation;
        mesh.scale.set(map.width, map.height, 1);
        mesh.position.set(map.x + map.width / 2, map.floor * spacing, map.y + map.height / 2);
        mesh.userData.map = map;
        this.scene.add(mesh);
        this.entries.push({ map, mesh, material, name: "", status: "pending", hash: null });
      }
      host.prepend(this.renderer.domElement);
      this.renderer.domElement.setAttribute("aria-hidden", "true");
      this.renderer.domElement.addEventListener(
        "webglcontextlost",
        (event) => {
          event.preventDefault();
          failed();
        },
        { signal: this.controller.signal },
      ); // event stops input via owner; manual retry creates a new context.
      this.resize = new ResizeObserver(() => changed());
      this.resize.observe(host); // Disconnected with the scene owner.
      this.render();
      this.ready = this.load(resolveImage, changed); // Sequential decoding bounds temporary allocations; no parallel full-scene copy.
    } catch (error) {
      this.dispose();
      throw error;
    } // error cannot leak a partially allocated context.
  }
  /** @param {object} resource Unique geometry/material to release once. */
  own(resource) {
    this.resources.push(resource);
    return resource;
  }
  /** @param {Function} resolveImage Provider bound to world/revision. @param {Function} changed Repaint/UI callback. */
  async load(resolveImage, changed) {
    const assets = new Map(); // Asset ID to first resolved entry prevents decoding identical placements twice.
    for (const entry of this.entries) {
      // entry is one configured map owner.
      if (this.disposed) break;
      let resolved; // Provider result or a sanitized failure; never raw exception text in UI.
      try {
        resolved =
          assets.get(entry.map.assetId) ?? (await resolveImage(entry.map, this.controller.signal));
        if (this.disposed) {
          resolved.bitmap?.close();
          resolved.release?.();
          break;
        }
        if (resolved.bitmap || resolved.textureReady) {
          let texture = this.textures.get(resolved.hash); // Shared by content hash, not filename or placement.
          if (!texture) {
            const image = new THREE.Texture(resolved.bitmap); // Upload synchronously, then release CPU decode bytes; context loss uses the existing rebuild path.
            image.colorSpace = THREE.SRGBColorSpace;
            image.needsUpdate = true;
            texture = { texture: image, bitmap: resolved.bitmap, refs: 0 };
            this.textures.set(resolved.hash, texture);
            this.renderer.initTexture(image);
            resolved.bitmap.close();
          } else if (resolved.bitmap && texture.bitmap !== resolved.bitmap) resolved.bitmap.close();
          texture.refs++;
          entry.hash = resolved.hash;
          entry.material.uniforms.artwork.value = texture.texture;
          entry.material.uniforms.hasImage.value = true;
        }
        entry.name = resolved.name ?? "";
        entry.status =
          resolved.bitmap || resolved.textureReady
            ? "ready"
            : (resolved.textId ?? "error.IMAGE_TRANSFER");
        if (entry.status !== "ready")
          entry.material.uniforms.baseColor.value.setHex(VIEW.placeholder);
        assets.set(entry.map.assetId, {
          ...resolved,
          bitmap: undefined,
          textureReady: entry.status === "ready",
          release: undefined,
        });
        resolved.release?.();
      } catch (error) {
        // A canceled scene is silent; actual load failures stay visible and retryable.
        if (this.disposed || error.name === "AbortError") break;
        entry.status = error.textId ?? "error.IMAGE_TRANSFER";
        entry.name = error.params?.name ?? "";
        resolved?.bitmap?.close();
        resolved?.release?.();
        entry.material.uniforms.baseColor.value.setHex(VIEW.placeholder);
      }
      changed();
    }
  }
  /** @param {number} floor Logical bottom floor, independent of mesh height and publication. */
  isFloorVisible(floor) {
    return cameraAllowsFloor(this.state, this.spacing, floor);
  }
  /** Install the current camera and map geometry before gestures, picking and DOM projection. */
  prepare() {
    if (this.disposed) return;
    constrainCamera(this.state, this.view.maps, this.spacing);
    const width = Math.max(1, this.host.clientWidth),
      height = Math.max(1, this.host.clientHeight); // CSS pixel viewport, independent of drawing-buffer resolution.
    if (width !== this.viewportWidth || height !== this.viewportHeight) {
      this.viewportWidth = width;
      this.viewportHeight = height;
      this.renderer.setSize(width, height, false);
    }
    const pose = cameraPose(this.state, this.spacing); // Derived physical camera never changes focus height.
    this.camera.position.set(pose.position.x, pose.position.y, pose.position.z);
    this.camera.up.set(pose.up.x, pose.up.y, pose.up.z);
    this.camera.near = pose.near;
    this.camera.far = pose.far;
    const visibleSpan = viewportSpan(this.state, width, height); // Actual vertical extent follows height; horizontal grid scale stays fixed at this width/zoom.
    this.camera.top = visibleSpan / 2;
    this.camera.bottom = -this.camera.top;
    this.camera.right = (this.camera.top * width) / height;
    this.camera.left = -this.camera.right;
    this.camera.lookAt(pose.target.x, pose.target.y, pose.target.z);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    const pixels = (height / visibleSpan) * Math.sin(this.state.elevation * SCENE.radians); // Conservative minimum cell dimension under foreshortening.
    const step = gridDensity(pixels); // Visual density never affects hit math.
    for (const entry of this.entries) {
      // entry receives local whole-floor opacity and a separate publication marker.
      entry.mesh.position.y = entry.map.floor * this.spacing;
      entry.mesh.visible = this.isFloorVisible(entry.map.floor); // Skip color and depth together without releasing authorized resources.
      entry.material.uniforms.stepSize.value = step;
      entry.material.uniforms.gridAlpha.value =
        step === 1 ? LIMITS.gridFineAlpha : LIMITS.gridCoarseAlpha;
      entry.material.uniforms.opacity.value = this.state.translucent.includes(entry.map.floor)
        ? VIEW.translucent
        : 1;
      entry.material.depthWrite = !this.state.translucent.includes(entry.map.floor);
      // The core omits unpublished placements from PL projections, so only GM can render them.
      entry.material.uniforms.unpublished.value =
        !entry.map.public || !this.view.floorVisibility[entry.map.floor - LIMITS.floorMin];
    }
    this.scene.updateMatrixWorld(true);
  }
  /** @param {boolean} prepared Viewport already prepared this frame before gestures; standalone callers use the default. */
  render(prepared = false) {
    if (this.disposed) return;
    if (!prepared) this.prepare();
    this.scene.updateMatrixWorld(true); // Entity previews may have changed after the camera was prepared.
    this.renderer.render(this.scene, this.camera);
  }
  /** @param {object[]} planes Validated compact bitplanes; update without reloading map resources. */
  updateFog(planes) {
    const signature = JSON.stringify(planes); // Stable equality prevents redundant GPU uploads on room polls.
    if (signature === this.fogSignature) return;
    this.fogSignature = signature;
    for (const [floor, texture] of this.fogPlanes) {
      // floor owns one reusable texture.
      const bits = planes.find((plane) => plane.floor === floor)?.bits; // plane is recipient-filtered before arrival.
      for (let index = 0; index < FOG.cells; index++)
        // index addresses one grid cell; 255 is the normalized byte maximum.
        texture.image.data[index] =
          bits && parseInt(bits[Math.floor(index / FOG.nibble)], 16) & (1 << (index % FOG.nibble))
            ? FOG.byteMaximum
            : 0;
      texture.needsUpdate = true;
    }
  }
  /** Ray intersects only the locked floor plane, including gaps between maps.
   * @param {number} clientX CSS viewport X. @param {number} clientY CSS viewport Y. @param {number} floor Locked integer floor. @param {boolean} requireMap Initial press must hit an actual normal map. */
  fogPoint(clientX, clientY, floor, requireMap = false) {
    if (!this.isFloorVisible(floor) || this.state.translucent.includes(floor)) return null;
    this.prepare(); // Pointerup may arrive before the next animation frame.
    const rect = this.host.getBoundingClientRect(); // Same CSS coordinate system as map RayCast.
    this.pointer.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((clientY - rect.top) / rect.height) * 2,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const point = this.raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), -floor * this.spacing),
      new THREE.Vector3(),
    ); // Ground intersection ignores higher floors and all entities.
    if (!point) return null;
    const cell = worldToCell(point, floor); // Endpoints must remain on the bounded board.
    if (cell.x < 0 || cell.y < 0 || cell.x >= LIMITS.gridSize || cell.y >= LIMITS.gridSize)
      return null;
    if (
      requireMap &&
      !this.view.maps.some((map) => map.floor === floor && containsCell(map, cell.x, cell.y))
    )
      return null; // map includes transparent image cells.
    return cell;
  }
  /** @param {number} clientX Viewport CSS X. @param {number} clientY Viewport CSS Y. Returns nearest visible normal map hit across all floors. */
  pick(clientX, clientY) {
    this.prepare(); // Hit testing uses the latest height, spacing and camera matrices.
    const rect = this.host.getBoundingClientRect(); // CSS box must match the drawing viewport, not physical pixel buffer.
    this.pointer.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      (-(clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const meshes = this.entries
      .filter(
        (entry) =>
          this.isFloorVisible(entry.map.floor) && !this.state.translucent.includes(entry.map.floor),
      )
      .map((entry) => entry.mesh); // entry excludes entire translucent floor before RayCast, not just after nearest hit.
    for (const hit of this.raycaster.intersectObjects(meshes, false)) {
      // hit order is nearest-to-camera first, regardless of focus floor.
      const map = hit.object.userData.map,
        cell = worldToCell(hit.point, hit.object.userData.map.floor); // map/cell use full occupied rectangle, never sampled alpha.
      if (containsCell(map, cell.x, cell.y))
        return {
          kind: "map",
          mapId: map.mapId,
          cell,
          point: { x: hit.point.x, y: hit.point.z },
          distance: hit.distance,
        }; // Fractional local ray point preserves the grabbed position across camera movement; wire commands still accept integers only.
    }
    return null;
  }
  /** @param {object|null} hit Effective nearest cell; null clears the border. */
  hover(hit) {
    this.highlight.visible = Boolean(hit && this.isFloorVisible(hit.cell.floor));
    if (hit)
      this.highlight.position.set(
        hit.cell.x,
        hit.cell.floor * this.spacing + VIEW.highlightOffset,
        hit.cell.y,
      );
  }
  /** @param {object} map Placement for a safe DOM label. */
  screenCenter(map) {
    const point = new THREE.Vector3(
      map.x + map.width / 2,
      map.floor * this.spacing,
      map.y + map.height / 2,
    ).project(this.camera); // Project one center, not a grid-sized bitmap.
    return {
      x: ((point.x + 1) / 2) * this.host.clientWidth,
      y: ((1 - point.y) / 2) * this.host.clientHeight,
      visible: this.isFloorVisible(map.floor) && point.z >= -1 && point.z <= 1,
    };
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    this.objects?.dispose(); // Dispose object meshes/fetches/shared textures before parent quad/context.
    this.tokens?.dispose(); // Release token fetches/meshes/textures before the shared quad and WebGL context.
    this.resize?.disconnect();
    for (const entry of this.entries)
      if (entry.hash) {
        // entry releases exactly its one texture reference.
        const shared = this.textures.get(entry.hash); // Last reference frees both GPU texture and decoded bitmap.
        if (--shared.refs === 0) {
          shared.texture.dispose();
          shared.bitmap.close();
          this.textures.delete(entry.hash);
        }
      }
    for (const resource of this.resources) resource.dispose(); // resource is unique; the shared quad appears once.
    this.resources.length = 0;
    this.scene?.clear();
    if (this.renderer) {
      this.renderer.renderLists.dispose();
      this.renderer.dispose();
      this.renderer.forceContextLoss();
      this.renderer.domElement.remove();
    }
    this.entries.length = 0;
  }
}
