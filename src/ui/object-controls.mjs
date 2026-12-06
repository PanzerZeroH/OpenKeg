import * as THREE from "./three.module.js";
import { OBJECT, objectBounds } from "./scene-objects.mjs";
import { OPERATION } from "./token-operation.mjs";
import { projectedRingBounds } from "./token-overlay.mjs";
import { SCENE_DRAW_ORDER } from "./scene-draw-order.mjs";

/** Actual depth-tested geometry, sharing the scene's context and quad; owned by ObjectRenderer. */
export class ObjectControls {
  /** @param {object} owner ObjectRenderer instance. */
  constructor(owner) {
    this.owner = owner; // Scene lifetime and current selection authority.
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(
        OPERATION.objectRingInnerRadius,
        OPERATION.objectRingInnerRadius + OPERATION.ringWidth,
        OPERATION.ringSegments,
      ),
      new THREE.MeshBasicMaterial({
        color: OBJECT.controlColor,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: OPERATION.ringOpacity,
        depthTest: true,
        depthWrite: false,
      }),
    ); // Unit annulus, scaled to current footprint.
    this.ring.renderOrder = SCENE_DRAW_ORDER.rotation;
    this.corners = Array.from(
      { length: 4 },
      () =>
        new THREE.Mesh(
          owner.parent.quad,
          new THREE.MeshBasicMaterial({
            color: OBJECT.controlColor,
            side: THREE.DoubleSide,
            transparent: true,
            depthTest: true,
            depthWrite: false,
          }),
        ),
    ); // Four actual image corners, no screen-space hit proxy.
    owner.parent.scene.add(this.ring, ...this.corners);
    for (const corner of this.corners) corner.renderOrder = SCENE_DRAW_ORDER.rotation; // corner participates after content but keeps map occlusion.
    this.object = null; // Current authorized display geometry, cleared on lost permission.
  }
  /** @param {object|null} object Authorized current preview or committed object. */
  render(object) {
    this.object = object;
    const parent = this.owner.parent; // Current camera and bottom-floor translucency.
    const visible = Boolean(object?.editable && parent.isFloorVisible(object.floor)); // Retained controls inherit bottom-floor opacity but are excluded from picking.
    this.ring.visible = visible;
    for (const corner of this.corners) corner.visible = visible; // corner disappears with revoked permission/selection.
    if (!visible) return;
    const translucent = parent.state.translucent.includes(object.floor); // Entire object/controls follow the original bottom floor.
    this.ring.material.opacity = translucent ? OBJECT.opacity : OPERATION.ringOpacity;
    for (const corner of this.corners) corner.material.opacity = translucent ? OBJECT.opacity : 1; // corner is visible but never interactive on translucent floors.
    const bounds = objectBounds(object); // Shared pivot in grid units.
    const ringScale =
      Math.hypot(object.width, object.mode === "flat" ? object.height : 1) / 2 +
      OPERATION.ringMargin; // World-grid scale of the unit annulus around the footprint.
    this.ring.position.set(
      bounds.centerX,
      object.floor * parent.spacing + OBJECT.controlHeight,
      bounds.centerY,
    );
    this.ring.rotation.set(-Math.PI / 2, 0, 0);
    this.ring.scale.set(ringScale, ringScale, 1);
    const mesh = this.owner.entries.find(
      (entry) => entry.object.objectId === object.objectId,
    )?.mesh; // entry supplies exact final rotated image transform.
    if (!mesh) return;
    mesh.updateMatrixWorld(true);
    for (const [index, corner] of this.corners.entries()) {
      // index/corner enumerate the four image vertices.
      const point = new THREE.Vector3(
        index % 2 ? 0.5 : -0.5,
        index < 2 ? 0.5 : -0.5,
        0,
      ).applyMatrix4(mesh.matrixWorld); // Unit quad vertex mapped to actual artwork.
      corner.position.copy(point);
      corner.quaternion.copy(parent.camera.quaternion);
      const size = parent.state.span * OBJECT.handleRatio; // Readable handle size, grid units scaled with orthographic span.
      corner.scale.set(size, size, 1);
      corner.updateMatrixWorld(true);
    }
    this.ring.updateMatrixWorld(true);
  }
  /** @param {number} clientX Pointer CSS X. @param {number} clientY Pointer CSS Y. */
  pick(clientX, clientY) {
    if (
      !this.object ||
      !this.ring.visible ||
      !this.owner.parent.isFloorVisible(this.object.floor) ||
      this.owner.parent.state.translucent.includes(this.object.floor)
    )
      return null;
    const parent = this.owner.parent; // Reused ray and effective-map occlusion.
    const map = parent.pick(clientX, clientY); // Map-only RayCast sets the same native ray.
    const hits = parent.raycaster
      .intersectObjects([...this.corners, this.ring], false)
      .filter((hit) => !map || hit.distance <= map.distance + OBJECT.controlHeight * 2); // hit cannot select a control through a higher normal floor.
    const hit = hits.find((entry) => this.corners.includes(entry.object)) ?? hits[0]; // entry prioritizes a corner over the annulus.
    return hit
      ? {
          object: this.object,
          operation: hit.object === this.ring ? "rotate" : "resize",
          corner: this.corners.indexOf(hit.object),
        }
      : null;
  }
  /** @param {number} clientX Pointer CSS X. @param {number} clientY Pointer CSS Y. @param {object} object Captured geometry. */
  angle(clientX, clientY, object) {
    this.owner.parent.pick(clientX, clientY);
    const bounds = objectBounds(object); // Fixed starting pivot, independent of current focus height.
    const point = this.owner.parent.raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), -object.floor * this.owner.parent.spacing),
      new THREE.Vector3(),
    ); // Pointer projected onto bottom-floor plane.
    return point
      ? Math.atan2(point.z - bounds.centerY, point.x - bounds.centerX) / OBJECT.radians
      : null;
  }
  /** Four corners adjust integer width/second dimension around the fixed opposite image corner.
   * @param {number} clientX Pointer CSS X. @param {number} clientY Pointer CSS Y. @param {object} object Starting geometry. @param {number} index Dragged corner. */
  resize(clientX, clientY, object, index) {
    const parent = this.owner.parent; // Own camera and map ray.
    parent.pick(clientX, clientY);
    const mesh = this.owner.entries.find(
      (entry) => entry.object.objectId === object.objectId,
    )?.mesh; // entry may visually preview, so reconstruct original matrix.
    if (!mesh) return null;
    const rotation = object.rotation * OBJECT.radians; // Shared clockwise angle.
    const bounds = objectBounds(object); // Starting center in GridX/GridY.
    const horizontal = new THREE.Vector3(Math.cos(rotation), 0, Math.sin(rotation)); // Artwork width direction.
    const vertical =
      object.mode === "flat"
        ? new THREE.Vector3(Math.sin(rotation), 0, -Math.cos(rotation))
        : new THREE.Vector3(0, 1, 0); // Quad local positive Y.
    const center = new THREE.Vector3(
      bounds.centerX,
      object.floor * parent.spacing + (object.mode === "standing" ? object.height / 2 : 0),
      bounds.centerY,
    ); // Original image center.
    const point = parent.raycaster.ray.intersectPlane(
      new THREE.Plane().setFromNormalAndCoplanarPoint(
        new THREE.Vector3().crossVectors(horizontal, vertical),
        center,
      ),
      new THREE.Vector3(),
    ); // Actual image plane, even for a tall standing image.
    if (!point) return null;
    const signX = index % 2 ? 1 : -1,
      signY = index < 2 ? 1 : -1; // Which opposite vertex remains anchored.
    const delta = point.clone().sub(center); // Pointer relative to original image center.
    const width = Math.round(signX * delta.dot(horizontal) + object.width / 2); // Integer-grid final width.
    const height =
      object.mode === "standing"
        ? Math.round(
            index < 2
              ? point.y - object.floor * parent.spacing
              : object.height - (point.y - object.floor * parent.spacing),
          )
        : Math.round(signY * delta.dot(vertical) + object.height / 2); // Every standing corner changes height by its drag delta while retaining original bottom floor.
    const nextCenter = center
      .clone()
      .addScaledVector(horizontal, (signX * (width - object.width)) / 2); // Retain opposite width edge.
    if (object.mode === "flat")
      nextCenter.addScaledVector(vertical, (signY * (height - object.height)) / 2);
    return {
      ...object,
      width,
      height,
      x: Math.round(nextCenter.x - width / 2),
      y: Math.round(nextCenter.z - (object.mode === "flat" ? height / 2 : OBJECT.anchorDepth)),
    };
  }
  /** Use the current camera to keep the attached menu below both the artwork corners and the rendered ring. */
  anchor() {
    if (!this.object || !this.owner.parent.isFloorVisible(this.object.floor)) return null;
    const parent = this.owner.parent; // Current projection already installed by viewport paint.
    const width = parent.host.clientWidth; // Viewport-local CSS width.
    const height = parent.host.clientHeight; // Viewport-local CSS height.
    const center = this.ring.position; // World center at the ring's actual control height.
    const radius = this.ring.geometry.parameters.outerRadius * this.ring.scale.x; // World-grid outer radius of the displayed mesh.
    const xEdge = center
      .clone()
      .add(new THREE.Vector3(radius, 0, 0))
      .project(parent.camera); // First projected world radius.
    const yEdge = center
      .clone()
      .add(new THREE.Vector3(0, 0, radius))
      .project(parent.camera); // Second projected world radius on the same floor.
    const ringBounds = projectedRingBounds(
      center.clone().project(parent.camera),
      xEdge,
      yEdge,
      width,
      height,
    ); // Full ellipse bounds, including oblique camera angles.
    const cornerBottom = Math.max(
      ...this.corners.map((corner) => {
        const point = corner.position.clone().project(parent.camera); // Each actual artwork corner in normalized device coordinates.
        return ((1 - point.y) * height) / 2;
      }),
    ); // Lower CSS edge of the artwork, including large standing images.
    return {
      x: ringBounds.centerX,
      y: Math.max(cornerBottom, ringBounds.bottom) + OBJECT.menuGap,
    }; // The viewport clips overflow; positioning never pushes the menu upward over a control.
  }
  dispose() {
    this.owner.parent.scene.remove(this.ring, ...this.corners);
    this.ring.geometry.dispose();
    this.ring.material.dispose();
    for (const corner of this.corners) corner.material.dispose(); // corner uses the parent's quad, never dispose shared geometry here.
  }
}
