/** Browser-owned scene lifetime. No camera state ever enters a room command or browser storage. */
export class SceneSession {
  constructor() {
    this.sceneId = null; // Current authorized scene; null is waiting.
    this.controller = new AbortController(); // Future renderer/resource work must use this scene signal.
    this.listeners = new Set(); // Synchronous leave/enter hooks own camera capture and resource disposal.
    this.cameras = new Map(); // Per-user in-memory camera snapshots, filled by chapter13.
    this.worldId = null; // New generation clears all old camera/work state.
    this.spacing = null; // Last authoritative spacing; rescales every recorded scene before restoring one.
  }
  /** @param {Function} listener Receives {type,sceneId,reason,signal,camera}; returns an unregister callback. */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** @param {object} projection Latest authenticated projection, or null on disconnection.
   * @param {boolean} synchronizing Pause old scene work while repairing a replica. */
  observe(projection, synchronizing = false) {
    const worldId = projection?.worldId ?? (synchronizing ? this.worldId : null); // A temporary metadata repair pauses work without discarding known-world cameras.
    const reset = worldId !== this.worldId; // A world reset discards cameras even for reused scene IDs.
    const spacing = projection?.settings?.floorSpacing; // Missing in pure old lifecycle fixtures or during resync.
    if (!reset && spacing && this.spacing && spacing !== this.spacing) {
      for (const camera of this.cameras.values()) {
        // camera belongs only to this browser and is never submitted to authority.
        const delta = (camera.height * spacing) / this.spacing - camera.height; // Preserve relative continuous height, never snap.
        camera.height += delta;
        if (camera.position) camera.position.y += delta;
      }
      this.emit({ type: "spacing", previous: this.spacing, spacing });
    }
    if (spacing) this.spacing = spacing;
    const destination = synchronizing ? null : (projection?.navigation.sceneId ?? null); // No stale scene stays interactive during repair.
    if (reset || destination !== this.sceneId) {
      this.controller.abort();
      this.emit({ type: "leave", sceneId: this.sceneId, reason: reset ? "reset" : "switch" });
      if (reset) {
        this.cameras.clear();
        this.spacing = spacing ?? null;
      }
      this.worldId = worldId;
      this.sceneId = destination;
      this.controller = new AbortController();
      this.emit({
        type: destination ? "enter" : "waiting",
        sceneId: destination,
        signal: this.controller.signal,
        camera: this.cameras.get(destination),
      });
    }
    if (projection) {
      for (const sceneId of this.cameras.keys()) {
        if (!projection.scenes.some((scene) => scene.sceneId === sceneId))
          this.cameras.delete(sceneId); // sceneId/scene prune inaccessible/deleted camera entries.
      }
    }
  }
  /** @param {string} sceneId Scene just left by renderer. @param {object} camera Complete local camera snapshot. */
  saveCamera(sceneId, camera) {
    if (sceneId) this.cameras.set(sceneId, structuredClone(camera));
  }
  /** Notify every owner even if another cleanup fails; return failures for the caller's diagnostics.
   * @param {object} event Scene transition with no remote content. */
  emit(event) {
    const failures = []; // Failures are returned, never silently swallowed or logged with private scene data.
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        failures.push(error);
      } // listener/error refer to a local resource owner.
    }
    if (failures.length) throw new AggregateError(failures, "Scene lifecycle cleanup failed");
  }
}
