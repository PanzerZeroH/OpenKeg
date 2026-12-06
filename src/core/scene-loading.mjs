import {
  validateSceneRequest,
  currentSceneLoad,
  validateSceneConfiguration,
} from "../shared/scene-loading.mjs";
import { requireCondition, publicError } from "../shared/errors.mjs";
import { ENGINE, LIMITS } from "../shared/limits.mjs";
import { nextRevision } from "../shared/validation.mjs";

/** GM-only transient reports. Claimed completion is informational, never authority to operate a scene. */
export class SceneLoading {
  /** @param {object} host Existing room owner. */
  constructor(host) {
    this.host = host; // Sole authority and ordered sequence source.
    this.reports = new Map(); // At most one load per authenticated PL.
  }
  /** @param {object} session Trusted transport identity. @param {object} input Version-bound request. */
  configuration(session, input) {
    validateSceneRequest(input);
    const projection = this.host.authority.metadata(session); // Projection removes hidden geometry before serialization.
    const view = currentSceneLoad(projection, input); // Reject stale work before any state change.
    const sequence = nextRevision(this.host.sync.sequence); // Sequence exhaustion must reject before changing even transient readiness.
    this.host.authority.operationLocks.releaseOwner(session.connectionId); // A fresh same-revision load also cancels any uncommitted gesture.
    this.reports.set(session.connectionId, {
      ...input,
      navigationRevision: projection.navigation.revision,
      status: "loading",
    });
    this.host.sync.publish("participants", sequence); // Small existing roster event invalidates GM polling; no scene payload broadcast.
    const result = { context: { ...input }, sequence: this.host.sync.sequence, view }; // Same recipient-specific baseline as the ordered replica.
    if (
      session.role === "pl" &&
      Buffer.byteLength(
        JSON.stringify({ type: "result", requestId: "x".repeat(ENGINE.idCharacters), result }),
      ) > LIMITS.controlBytes
    ) {
      // Dynamic layers already arrived on the revision-bound snapshot stream. Only static geometry is needed for this acknowledgement.
      const { sceneId, revision, floorVisibility, maps } = view; // Bounded public geometry of this PL's current scene.
      result.view = { sceneId, revision, floorVisibility, maps };
    }
    return result;
  }
  /** @param {object} session Trusted identity. @param {object} input Completed load report. */
  report(session, input) {
    validateSceneRequest(input, true);
    const projection = this.host.authority.metadata(session); // Current navigation revision prevents returning to a scene from reviving a previous completion.
    currentSceneLoad(projection, input);
    const previous = this.reports.get(session.connectionId); // One server-owned active load.
    requireCondition(
      previous?.loadId === input.loadId &&
        previous.navigationRevision === projection.navigation.revision,
      "STALE",
    );
    const sequence = nextRevision(this.host.sync.sequence); // Validate the ordered publication before committing the report.
    this.reports.set(session.connectionId, {
      ...input,
      navigationRevision: projection.navigation.revision,
    });
    this.host.sync.publish("participants", sequence);
    return { accepted: true };
  }
  /** @param {object} session Actual PL identity. */
  status(session) {
    const member = this.host.authority.authenticated(session); // Navigation is server-owned.
    const gmScene = this.host.authority.authenticated(this.host.gm).navigation.sceneId; // Status is relative to GM's current scene.
    if (!gmScene || member.navigation.sceneId !== gmScene) return "other";
    const scene = this.host.authority.state.scenes.find((entry) => entry.sceneId === gmScene); // entry resolves current revision.
    const report = this.reports.get(session.connectionId); // Old revision reports never imply readiness.
    return report?.worldId === this.host.authority.worldId &&
      report.generation === this.host.authority.generation &&
      report.navigationRevision === member.navigation.revision &&
      report.sceneId === gmScene &&
      report.revision === scene?.revision
      ? report.status
      : "loading";
  }
  /** Readiness for commands follows the caller's own scene, even when the GM is elsewhere.
   * @param {object} session Authenticated operation owner. */
  interactive(session) {
    const member = this.host.authority.authenticated(session); // Current navigation cannot be claimed by a payload.
    const scene = this.host.authority.state.scenes.find(
      (entry) => entry.sceneId === member.navigation.sceneId,
    ); // entry is the caller's actual destination.
    const report = this.reports.get(session.connectionId); // Only a current successful completion can open this barrier.
    return Boolean(
      scene &&
      report &&
      report.worldId === this.host.authority.worldId &&
      report.generation === this.host.authority.generation &&
      report.sceneId === scene.sceneId &&
      report.revision === scene.revision &&
      report.navigationRevision === member.navigation.revision &&
      ["ready", "substitute"].includes(report.status),
    );
  }
  /** @param {string} connectionId Departing connection whose load report expires before roster publication. */
  disconnect(connectionId) {
    this.reports.delete(connectionId);
  }
  clear() {
    this.reports.clear();
  }
}

/** Read a fresh configuration over the existing authenticated TLS request channel.
 * @param {object} rooms Local room manager. @param {object} input Captured scene load. @param {AbortSignal} signal HTTP lifetime. */
export async function sceneConfiguration(rooms, input, signal) {
  validateSceneRequest(input);
  requireCondition(["hosting", "joined"].includes(rooms.phase), "DISCONNECTED");
  const client = rooms.client; // Capture the connection; never publish into a replacement room.
  const result =
    rooms.phase === "hosting"
      ? rooms.host.loading.configuration(rooms.host.gm, input)
      : await client.replica.request("scene.configuration", input, signal);
  signal.throwIfAborted();
  const validated = validateSceneConfiguration(
    result,
    input,
    rooms.state().snapshot?.projection,
    rooms.phase === "hosting",
  );
  // Restore the full local API shape from the ordered authorized replica if GM omitted dynamic layers.
  return { ...validated, view: currentSceneLoad(rooms.state().snapshot?.projection, input) };
}

/** Prepare compressed images sequentially while the browser may retain its old GPU scene.
 * Only the existing 128MB LRU holds bytes; failures are small metadata, never a second scene allocation.
 * @param {object} rooms Local manager. @param {object} input Current load. @param {AbortSignal} signal HTTP cancellation. */
export async function prepareScene(rooms, input, signal) {
  validateSceneRequest(input);
  const client = rooms.client; // Stable PL lifecycle; GM reads directly during its renderer build.
  const view = currentSceneLoad(rooms.state().snapshot?.projection, input); // Recheck before resource work.
  const failures = []; // At most one entry per configured placement, with sanitized text IDs.
  const seen = new Map(); // Same asset's prepared outcome can serve multiple placements.
  for (const map of view.maps) {
    // map was already permission-filtered by GM; no arbitrary resource ID/path is accepted from browser.
    signal.throwIfAborted();
    currentSceneLoad(rooms.state().snapshot?.projection, input);
    if (rooms.phase !== "joined") continue;
    requireCondition(rooms.client === client, "STALE");
    if (!seen.has(map.assetId)) {
      try {
        const lease = await client.resources.request(
          {
            worldId: input.worldId,
            generation: input.generation,
            sceneId: input.sceneId,
            revision: input.revision,
            mapId: map.mapId,
          },
          signal,
        ); // One receiver allocation at a time.
        lease.release();
        seen.set(map.assetId, null);
      } catch (error) {
        // Stale/canceled permission changes stop the entire load; only resource failures become playable substitutes.
        if (
          ![
            "IMAGE_TRANSFER",
            "IMAGE_MISSING",
            "IMAGE_CORRUPT",
            "IMAGE_TIMEOUT",
            "SANDBOX",
            "INTEGRITY",
            "CAPACITY",
          ].includes(error.code)
        )
          throw error;
        seen.set(map.assetId, publicError(error));
      }
    }
    if (seen.get(map.assetId)) failures.push({ mapId: map.mapId, error: seen.get(map.assetId) });
  }
  requireCondition(failures.length <= LIMITS.mapsPerScene);
  currentSceneLoad(rooms.state().snapshot?.projection, input);
  signal.throwIfAborted();
  return { failures };
}
