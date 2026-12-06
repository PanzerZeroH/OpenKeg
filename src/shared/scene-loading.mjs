import { exactObject, entityId, revision } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";
import { validateSceneView } from "./scene-geometry.mjs";

/** Scene loading is transient; these identifiers never enter a saved world. */
export const SCENE_LOAD = Object.freeze({
  attempts: 4, // Approved D06: first attempt plus at most three retries.
});

/** @param {object} input Untrusted scene request. @param {boolean} report Whether a completion state is present. */
export function validateSceneRequest(input, report = false) {
  exactObject(input, [
    "worldId",
    "generation",
    "sceneId",
    "revision",
    "loadId",
    ...(report ? ["status"] : []),
  ]);
  for (const key of ["worldId", "sceneId", "loadId"]) entityId(input[key]); // key names opaque identities, never file paths.
  revision(input.generation);
  revision(input.revision);
  if (report) requireCondition(["ready", "substitute", "error"].includes(input.status));
  return input;
}

/** Reject a captured result after navigation/reset/revision changes, without replacing the ordered replica.
 * @param {object} projection Latest authoritative recipient projection. @param {object} input Captured load identity. */
export function currentSceneLoad(projection, input) {
  requireCondition(
    projection &&
      projection.worldId === input.worldId &&
      projection.generation === input.generation &&
      projection.navigation.sceneId === input.sceneId &&
      projection.currentScene?.revision === input.revision,
    "STALE",
  );
  return projection.currentScene;
}

/** @param {object} result Configuration reply. @param {object} input Expected request. @param {object} projection Latest ordered projection. @param {boolean} gm Trusted local role. */
export function validateSceneConfiguration(result, input, projection, gm = false) {
  exactObject(result, ["context", "sequence", "view"]);
  validateSceneRequest(result.context);
  revision(result.sequence);
  requireCondition(
    Object.keys(input).every((key) => result.context[key] === input[key]),
    "STALE",
  ); // key binds every request field, including load nonce.
  validateSceneView(result.view, input.sceneId, gm);
  requireCondition(
    JSON.stringify({
      ...result.view,
      tokens: undefined,
      tokenCards: undefined,
      objects: undefined,
      fog: undefined,
    }) ===
      JSON.stringify({
        ...currentSceneLoad(projection, input),
        tokens: undefined,
        tokenCards: undefined,
        objects: undefined,
        fog: undefined,
      }),
    "STALE",
  ); // Live tokens, objects and fog may advance past this baseline; only map configuration must match. UI replays the latest ordered state.
  return result;
}
