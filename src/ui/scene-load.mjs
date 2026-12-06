import { SCENE_LOAD, currentSceneLoad, validateSceneConfiguration } from "./scene-loading.mjs";
import { TOKEN } from "./tokens.mjs";
import { element, button } from "./components.mjs";

/** One cancellable scene transaction; only compressed core resources coexist with the old GPU scene. */
export class SceneLoad {
  /** @param {object} viewport Existing single scene renderer owner. */
  constructor(viewport) {
    this.viewport = viewport; // Owns GPU/input/camera; this class owns only load jobs and overlay.
    this.job = null; // Latest nonce/controller, checked after every await.
    this.phase = "waiting"; // waiting/loading/updating/building/ready/substitute/error.
    this.overlay = element("div", "scene-load-overlay"); // Scene-local blocker never covers chat or the system panels.
    this.overlay.setAttribute("role", "status");
    this.overlay.hidden = true;
    viewport.surface.append(this.overlay);
  }
  cancel() {
    this.job?.controller.abort();
    this.job = null;
    this.phase = "waiting";
    this.overlay.hidden = true;
  }
  /** @param {string} route Exact local API. @param {object} input Version-bound input. @param {AbortSignal} signal Job lifetime. */
  async request(route, input, signal) {
    const response = await fetch(`/api/scene/${route}`, {
      method: "POST",
      headers: { "X-TRPG-Request": "1", "Content-Type": "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
      signal,
    }); // Same local authentication as every other room operation.
    const result = await response.json(); // Bounded server response contains geometry/errors, never image payloads.
    if (!response.ok) throw result.error;
    return result;
  }
  /** @param {object} job Captured owner. Throws before stale results touch GPU/UI. */
  check(job) {
    job.controller.signal.throwIfAborted();
    if (this.job !== job) throw new DOMException("Canceled", "AbortError");
    currentSceneLoad(this.viewport.owner.hooks.room().snapshot?.projection, job.input);
  }
  /** @param {string} phase Next visible state; no transfer filename/percentage is ever shown. */
  display(phase) {
    this.phase = phase;
    this.viewport.surface.dataset.loadState = phase;
    this.viewport.surface.dataset.ready = String(["ready", "substitute"].includes(phase));
    this.overlay.hidden = ["waiting", "ready", "substitute"].includes(phase);
    this.overlay.dataset.phase = phase;
    this.overlay.replaceChildren(
      element("span", phase === "error" ? "" : "scene-spinner"),
      element(
        "p",
        "",
        this.viewport.text(
          phase === "error"
            ? "sceneLoad.error"
            : phase === "updating"
              ? "sceneLoad.updating"
              : "sceneLoad.loading",
        ),
      ),
    );
    if (phase === "error")
      this.overlay.append(button(this.viewport.text("sceneLoad.retry"), () => this.retry()));
  }
  retry() {
    this.viewport.signature = null;
    this.viewport.observe(this.viewport.owner.hooks.room().snapshot?.projection);
  }
  /** @param {object} projection Current recipient projection. @param {object|null} camera Own preserved camera. */
  async start(projection, camera) {
    this.cancel();
    const viewport = this.viewport; // Stable owner, independent of sidebar reparenting.
    const job = {
      controller: new AbortController(),
      input: {
        worldId: projection.worldId,
        generation: projection.generation,
        sceneId: projection.currentScene.sceneId,
        revision: projection.currentScene.revision,
        loadId: crypto.randomUUID(),
      },
    }; // Every manual retry/new revision gets a distinct completion nonce.
    this.job = job;
    if (viewport.renderer?.entries.some((entry) => entry.status === "pending"))
      viewport.release(false); // entry belongs to an incomplete build, which must never be retained as a finished old scene.
    viewport.input?.suspend(true);
    viewport.hovered = null;
    viewport.selectedMapId = null; // Configuration changes cancel the local map-management target.
    this.display(viewport.renderer ? "updating" : "loading");
    viewport.owner.refresh(true);
    try {
      let configuration; // Only a successfully validated current reply reaches preparation.
      for (let attempt = 0; attempt < SCENE_LOAD.attempts; attempt++) {
        // attempt is bounded by approved D06; configuration failure never tears down chat or the room replica.
        try {
          configuration = await this.request("configuration", job.input, job.controller.signal);
          this.check(job);
          validateSceneConfiguration(
            configuration,
            job.input,
            viewport.owner.hooks.room().snapshot.projection,
            viewport.owner.hooks.room().role === "gm",
          );
          break;
        } catch (error) {
          this.check(job);
          if (
            ["STALE", "FORBIDDEN", "DISCONNECTED", "CANCELLED"].includes(error.code) ||
            attempt === SCENE_LOAD.attempts - 1
          )
            throw error;
        }
      }
      const prepared = await this.request("prepare", job.input, job.controller.signal); // Core fills only its bounded compressed LRU, sequentially.
      this.check(job);
      const synchronized = await fetch("/api/room/state", {
        headers: { "X-TRPG-Request": "1" },
        cache: "no-store",
        signal: job.controller.signal,
      }); // Read the latest ordered replica, not the earlier scene configuration snapshot.
      if (!synchronized.ok) throw (await synchronized.json()).error;
      viewport.owner.hooks.update((await synchronized.json()).room);
      this.check(job);
      this.display("building");
      const latest = viewport.owner.hooks.room().snapshot; // Future live token/object deltas stay in the ordered replica, never replaced with this captured configuration.
      if (BigInt(latest.sequence) < BigInt(configuration.sequence))
        throw new Error("Missing scene baseline");
      viewport.release(false); // Release old GPU scene BEFORE allocating its replacement.
      viewport.view = latest.projection.currentScene; // Keep token deltas newer than the captured configuration baseline.
      viewport.state = camera ?? viewport.initialCamera(configuration.view.maps);
      viewport.preparedFailures = new Map(
        prepared.failures.map((failure) => [failure.mapId, failure.error]),
      ); // failure is sanitized metadata only.
      viewport.build(projection);
      const renderer = viewport.renderer; // Completion is bound to this actual GPU owner.
      if (!renderer) throw new Error("Renderer unavailable");
      await renderer.ready;
      renderer.updateFog(viewport.owner.hooks.room().snapshot.projection.currentScene.fog ?? []);
      renderer.tokens?.update(
        viewport.owner.hooks.room().snapshot.projection.currentScene.tokens ?? [],
        viewport.owner.hooks.room().snapshot.projection.settings.tokenMode ?? TOKEN.defaultMode,
      ); // Replay live deltas received during map decoding before revealing this scene.
      await renderer.tokens?.ready;
      renderer.objects?.update(
        viewport.owner.hooks.room().snapshot.projection.currentScene.objects ?? [],
      );
      await renderer.objects?.ready; // Replay live object deltas received during map/token decoding.
      this.check(job);
      if (renderer !== viewport.renderer || renderer.disposed) throw new Error("Renderer replaced");
      const status =
        renderer.objects?.entries.some((entry) => entry.status !== "ready") ||
        renderer.entries.some((entry) => entry.status !== "ready") ||
        renderer.tokens?.entries.some((entry) => !["ready", "empty"].includes(entry.status))
          ? "substitute"
          : "ready"; // entry is decoded or a final playable substitute.
      this.display(status);
      viewport.surface.dataset.revision = job.input.revision; // Diagnostic committed revision, never a user-editable authority field.
      viewport.input?.suspend(false);
      viewport.paint();
      viewport.owner.refresh(true);
      viewport.owner.hooks.refreshCards?.(); // Generate/find actions become available only after the scene barrier.
      await this.request("report", { ...job.input, status }, job.controller.signal);
      this.check(job);
    } catch (error) {
      if (this.job !== job || job.controller.signal.aborted) return;
      if (["STALE", "CANCELLED", "DISCONNECTED"].includes(error.code)) return; // Next ordered poll owns the new destination; never restore the captured one.
      viewport.release(false);
      this.display("error");
      viewport.owner.refresh(true);
      try {
        await this.request("report", { ...job.input, status: "error" }, job.controller.signal);
      } catch (reportError) {
        if (!job.controller.signal.aborted && !["STALE", "DISCONNECTED"].includes(reportError.code))
          viewport.owner.hooks.error(reportError); // A failed status receipt remains visible, never fake ready.
      }
    }
  }
  get interactive() {
    return ["ready", "substitute"].includes(this.phase);
  }
}
