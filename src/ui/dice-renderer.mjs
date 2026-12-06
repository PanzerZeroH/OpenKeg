import * as THREE from "./three.module.js";
import { VISUAL, diceShape, visualDice } from "./dice-visuals.mjs";

/** GPU owner for one bounded roll. Each physical face has its actual value printed on its plane. */
export class DiceTray {
  /** @param {HTMLElement} host Independent popup tray. @param {object} result Validated authority result.
   * @param {boolean} allowSecret GM permission. @param {Function} failed Context-loss callback owned by player.
   */
  constructor(host, result, allowSecret, failed) {
    this.resources = []; // Every geometry/material/texture has exactly this disposal owner.
    this.dice = []; // Mesh groups with a face-specific terminal quaternion and resting position.
    this.host = host; // Canvas mount and measured CSS width.
    this.listener = new AbortController(); // Context-loss listener ends before intentional context disposal.
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false }); // This tray owns one independent WebGL context.
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, VISUAL.pixelRatio));
      this.renderer.setClearColor(VISUAL.background);
      this.scene = new THREE.Scene(); // Dice-only content, never part of the map scene or asset registry.
      const descriptors = visualDice(result, allowSecret); // descriptors are at most40 physical dice, derived from one authority value each.
      const width = Math.max(host.clientWidth, VISUAL.textureEdge); // CSS pixels; read before allocating the bounded GPU target.
      const columns = Math.min(
        width >= VISUAL.wideTrayPixels ? VISUAL.wideColumns : VISUAL.columns,
        descriptors.length,
      ); // Even wide columns preserve adjacent D100 pairs.
      const rows = Math.ceil(descriptors.length / columns); // At most20 rows for20 D100; tray scrolls vertically at readable face size.
      const pixelsPerCell = Math.min(width / columns, host.clientHeight || width / columns); // Keep the first row fully visible even in a short popup; additional rows can scroll.
      const height = pixelsPerCell * rows; // Preserve square cells and readable faces without clipping the first row's values.
      this.renderer.setSize(width, height);
      this.camera = new THREE.OrthographicCamera(
        (-width * VISUAL.cell) / pixelsPerCell / 2,
        (width * VISUAL.cell) / pixelsPerCell / 2,
        (rows * VISUAL.cell) / 2,
        (-rows * VISUAL.cell) / 2,
        VISUAL.near,
        VISUAL.far,
      ); // Tray-local orthographic camera, chosen result normal faces its positive Z axis.
      this.camera.position.z = VISUAL.cameraDepth;
      this.scene.add(new THREE.AmbientLight(VISUAL.lightColor, VISUAL.ambient));
      const light = new THREE.DirectionalLight(VISUAL.lightColor, VISUAL.directional); // light adds faceted shading without shadow-map resources.
      light.position.fromArray(VISUAL.lightPosition);
      this.scene.add(light);
      const labelGeometry = this.own(new THREE.PlaneGeometry(VISUAL.labelSize, VISUAL.labelSize)); // One shared quad for all text, freed once.
      for (const [index, descriptor] of descriptors.entries()) {
        // index places physical dice; descriptor selects supported shape, face labels and D100 color.
        const faces = diceShape(descriptor.sides); // Pure intrinsic shape, independent of authority outcome.
        const positions = []; // Non-indexed triangles with flat normals on each polygon.
        for (const face of faces)
          for (let corner = 1; corner < face.polygon.length - 1; corner++)
            positions.push(
              ...face.polygon[0],
              ...face.polygon[corner],
              ...face.polygon[corner + 1],
            ); // face/corner triangulate convex polygons.
        const geometry = this.own(new THREE.BufferGeometry()); // GPU face buffers owned even if later label creation fails.
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        geometry.computeVertexNormals();
        const material = this.own(
          new THREE.MeshLambertMaterial({
            color: VISUAL[descriptor.role],
          }),
        ); // Matte facets avoid PBR's shared internal LUT; every tray texture has an explicit owner.
        const group = new THREE.Group(); // Local body and face text rotate together.
        group.add(new THREE.Mesh(geometry, material));
        let target; // Terminal orientation makes the chosen printed face point at camera with upright text.
        for (const [faceIndex, face] of faces.entries()) {
          // faceIndex/face identify each actual polygon and its face-local text basis.
          const canvas = document.createElement("canvas"); // Synthetic numeric texture, no imported images or translated text.
          canvas.width = canvas.height = VISUAL.textureEdge;
          const context = canvas.getContext("2d"); // Browser rasterizes only trusted built-in numeric labels.
          if (!context) throw new Error("Label context unavailable");
          context.fillStyle = VISUAL.ink;
          context.font = `bold ${VISUAL.fontPixels}px sans-serif`;
          context.textAlign = "center";
          context.textBaseline = "middle";
          context.fillText(
            descriptor.labels[faceIndex],
            VISUAL.textureEdge / 2,
            VISUAL.textureEdge / 2,
          );
          const texture = this.own(new THREE.CanvasTexture(canvas)); // CPU canvas and GPU texture released with this roll.
          texture.colorSpace = THREE.SRGBColorSpace;
          const ink = this.own(
            new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }),
          ); // Text face without an opaque square.
          const label = new THREE.Mesh(labelGeometry, ink); // Shared quad, unique value texture.
          label.position
            .fromArray(face.center)
            .addScaledVector(new THREE.Vector3(...face.normal), VISUAL.labelOffset);
          label.quaternion.setFromRotationMatrix(
            new THREE.Matrix4().makeBasis(
              new THREE.Vector3(...face.tangent),
              new THREE.Vector3(...face.vertical),
              new THREE.Vector3(...face.normal),
            ),
          );
          group.add(label);
          if (faceIndex === descriptor.face) target = label.quaternion.clone().invert();
        }
        group.position.set(
          ((index % columns) - (columns - 1) / 2) * VISUAL.cell,
          ((rows - 1) / 2 - Math.floor(index / columns)) * VISUAL.cell,
          0,
        );
        this.scene.add(group);
        this.dice.push({
          group,
          target,
          normal: new THREE.Vector3(...faces[descriptor.face].normal),
          label: descriptor.labels[descriptor.face],
          role: descriptor.role,
          base: group.position.clone(),
        });
      }
      this.renderer.domElement.setAttribute("aria-hidden", "true");
      this.renderer.domElement.addEventListener(
        "webglcontextlost",
        (event) => {
          event.preventDefault();
          failed();
        },
        { signal: this.listener.signal },
      ); // event cancels browser restoration; text fallback remains authoritative.
      host.append(this.renderer.domElement);
      this.render(0);
    } catch (error) {
      this.dispose();
      throw error;
    } // error must release partially constructed GPU resources too.
  }
  /** @param {object} resource Disposable GPU allocation; register immediately. */
  own(resource) {
    this.resources.push(resource);
    return resource;
  }
  /** @param {number} progress Presentation-only time0–1; authority values are never assigned here. */
  render(progress) {
    const remaining = 1 - progress; // Smooth convergence ends exactly at the mapped face quaternion.
    for (const die of this.dice) {
      // die references one physical model, including one half of D100.
      const tumble = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(
          remaining * VISUAL.turns * Math.PI * 2,
          remaining * Math.PI * 2,
          remaining * Math.PI,
        ),
      ); // Deterministic motion, no RNG or physics-derived values.
      die.group.quaternion.copy(die.target).multiply(tumble);
      die.group.position.copy(die.base);
      die.group.position.y += Math.sin(progress * Math.PI) * VISUAL.bounce;
    }
    this.renderer.render(this.scene, this.camera);
  }
  /** Diagnostics contain only resource counts/face alignment; consumers may inspect their already-authorized result. */
  stats() {
    return {
      geometries: this.renderer.info.memory.geometries,
      textures: this.renderer.info.memory.textures,
      calls: this.renderer.info.render.calls,
      faces: this.dice.map((die) => ({
        label: die.label,
        role: die.role,
        alignment: die.normal.clone().applyQuaternion(die.group.quaternion).z,
      })),
    }; // die verifies actual final polygon orientation, not a detached text overlay.
  }
  dispose() {
    this.listener.abort();
    this.scene?.clear();
    for (const resource of this.resources) resource.dispose(); // resource frees every buffer/material/texture exactly once.
    this.resources = [];
    this.dice = [];
    if (this.renderer) {
      this.renderer.dispose(); // Three also owns internal textures; measure only after its disposal completes.
      this.released = {
        geometries: this.renderer.info.memory.geometries,
        textures: this.renderer.info.memory.textures,
      };
      this.renderer.forceContextLoss();
      this.renderer.domElement.remove();
      this.renderer = null;
    }
  }
}
