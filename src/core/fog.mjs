import { exactObject, revision } from "../shared/validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { fogKey, mappedCell, validateFogCell } from "../shared/fog.mjs";

/** Rechecked before dedup and commit; the locked target is a GM intent, never another user's camera.
 * @param {object} authority Sole state owner. @param {object} session Authenticated capability. @param {object} command Captured command. */
export function checkFogCommand(authority, session, command) {
  const member = authority.authenticated(session); // Trusted role/navigation.
  requireCondition(member.role === "gm", "FORBIDDEN");
  const payload = command.payload; // Exact rectangle and locked floor, no client-generated resulting cells.
  exactObject(payload, ["navigationRevision", "mode", "start", "end"]);
  revision(payload.navigationRevision);
  requireCondition(["create", "remove"].includes(payload.mode));
  validateFogCell(payload.start);
  validateFogCell(payload.end);
  requireCondition(payload.start.floor === payload.end.floor);
  const scene = authority.state.scenes.find((entry) => entry.sceneId === command.entityId); // entry resolves the captured scene.
  requireCondition(
    scene &&
      scene.revision === command.revision &&
      member.navigation.sceneId === scene.sceneId &&
      member.navigation.revision === payload.navigationRevision,
    "STALE",
  );
  requireCondition(mappedCell(scene.maps, payload.start));
  return scene;
}
/** @param {object} authority Sole state owner. @param {object} session Authenticated GM. @param {object} command Checked rectangle. */
export function prepareFogCommand(authority, session, command) {
  const scene = checkFogCommand(authority, session, command); // Revalidate immediately before staging.
  const { start, end, mode } = command.payload; // Captured endpoints and operation, never live camera state.
  const cells = new Map(scene.fog.map((cell) => [fogKey(cell), cell])); // Copy-on-write set; repeated rectangles are idempotent.
  for (let y = Math.min(start.y, end.y); y <= Math.max(start.y, end.y); y++)
    // y is rectangle GridY.
    for (let x = Math.min(start.x, end.x); x <= Math.max(start.x, end.x); x++) {
      // x is rectangle GridX.
      const cell = { floor: start.floor, x, y }; // Only the locked floor participates.
      if (!mappedCell(scene.maps, cell)) continue;
      if (mode === "create") cells.set(fogKey(cell), cell);
      else cells.delete(fogKey(cell));
    }
  const fog = [...cells.values()].sort((left, right) => fogKey(left) - fogKey(right)); // Canonical coordinates for persistence and deterministic receipts.
  return {
    state: {
      ...authority.state,
      scenes: authority.state.scenes.map((entry) => (entry === scene ? { ...scene, fog } : entry)),
    },
    result: {},
    changed: true,
  }; // entry preserves other scenes; Authority performs capacity validation before one commit.
}
