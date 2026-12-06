import { requireCondition } from "./errors.mjs";
import { boundedText, entityId, exactObject, integer, revision } from "./validation.mjs";
import { LIMITS } from "./limits.mjs";

/** Fixed product limits (3.1); numeric constants are signed 32-bit, totals use safe JS integers. */
export const DICE = Object.freeze({
  sides: LIMITS.diceSides,
  maximum: LIMITS.dicePerRoll,
  minimumConstant: -(2 ** 31),
  maximumConstant: 2 ** 31 - 1,
  quickMagnitude: Number.MAX_SAFE_INTEGER, // Approved D03: finite decimal modifiers/totals within JS's safe integer magnitude.
});

/** @param {unknown} input UI numeric text; invalid/blank becomes zero, decimals truncate toward zero. */
export function normalizeConstant(input) {
  const parsed = typeof input === "string" || typeof input === "number" ? Number(input) : NaN; // No coercion of arbitrary objects.
  return Number.isNaN(parsed)
    ? 0
    : Math.max(DICE.minimumConstant, Math.min(DICE.maximumConstant, Math.trunc(parsed))) || 0;
}

/** @param {object} request Exact untrusted roll intent; authority never accepts client results. */
export function validateRollRequest(request) {
  exactObject(request, ["dice", "constant", "secret"]);
  requireCondition(
    Array.isArray(request.dice) &&
      request.dice.length > 0 &&
      request.dice.length <= DICE.sides.length,
  );
  requireCondition(typeof request.secret === "boolean");
  integer(request.constant, DICE.minimumConstant, DICE.maximumConstant);
  const kinds = new Set(); // Unique dice types keep each combination canonical.
  let count = 0; // Total logical dice, including one per D100.
  for (const group of request.dice) {
    // group is one supported dice type and its requested multiplicity.
    exactObject(group, ["sides", "count"]);
    requireCondition(DICE.sides.includes(group.sides) && !kinds.has(group.sides));
    integer(group.count, 1, DICE.maximum);
    kinds.add(group.sides);
    count += group.count;
  }
  requireCondition(count <= DICE.maximum, "CAPACITY");
  return request;
}

/** Core-only prepared quick intent: ordinary dice.roll never accepts this tagged decimal format.
 * Worst-case total is checked before randomness, so validity cannot depend on the drawn faces.
 * @param {object} request Authoritative modifier resolved from a fixed template and current card values.
 */
export function validateQuickRollRequest(request) {
  exactObject(request, ["mode", "dice", "constant", "secret"]);
  requireCondition(request.mode === "quick");
  validateRollRequest({ dice: request.dice, constant: 0, secret: request.secret });
  requireCondition(
    typeof request.constant === "number" && Number.isFinite(request.constant),
    "ROLL_RANGE",
  );
  const maximumDiceTotal = request.dice.reduce((sum, group) => sum + group.sides * group.count, 0); // sum/group bound every possible outcome independently of random draws.
  requireCondition(
    request.constant >= -DICE.quickMagnitude &&
      request.constant <= DICE.quickMagnitude - maximumDiceTotal,
    "ROLL_RANGE",
  );
  return request;
}

/** @param {object} result Authority-created roll. @param {boolean} allowSecret Only a GM-local consumer may receive secrets. */
export function validateRollResult(result, allowSecret = false) {
  exactObject(result, [
    "rollId",
    "senderId",
    "senderName",
    "senderRole",
    "dice",
    "constant",
    "secret",
    "values",
    "total",
    ...(Object.hasOwn(result, "mode") ? ["mode"] : []),
  ]);
  entityId(result.rollId);
  entityId(result.senderId);
  boundedText(result.senderName, LIMITS.displayNameCharacters, 1);
  requireCondition(["gm", "pl"].includes(result.senderRole));
  if (Object.hasOwn(result, "mode"))
    validateQuickRollRequest({
      mode: result.mode,
      dice: result.dice,
      constant: result.constant,
      secret: result.secret,
    });
  else validateRollRequest({ dice: result.dice, constant: result.constant, secret: result.secret });
  requireCondition(!result.secret || (allowSecret && result.senderRole === "gm"), "FORBIDDEN");
  requireCondition(Array.isArray(result.values));
  let offset = 0; // Flat value index follows canonical dice group order.
  let total = result.constant; // At most INT32_MAX + 20*100, safely below JS integer precision limit.
  for (const group of result.dice) {
    // group owns exactly count independently generated values.
    for (let index = 0; index < group.count; index++) {
      // index iterates logical dice inside the group.
      integer(result.values[offset], 1, group.sides);
      total += result.values[offset++];
    }
  }
  requireCondition(
    offset === result.values.length &&
      (result.mode === "quick"
        ? Number.isFinite(result.total) && Math.abs(result.total) <= DICE.quickMagnitude
        : Number.isSafeInteger(result.total)) &&
      result.total === total,
  );
  return result;
}

/** @param {object} history Recipient-specific bounded projection. @param {boolean} allowSecret Trusted recipient role. */
export function validateRollHistory(history, allowSecret = false) {
  exactObject(history, ["revision", "entries"]);
  revision(history.revision);
  requireCondition(Array.isArray(history.entries) && history.entries.length <= LIMITS.diceHistory);
  const identities = new Set(); // UUIDs contain no mixed-stream ordinal or secret count.
  for (const entry of history.entries) {
    // entry is one visible retained result; private evictions can leave a shorter public projection.
    validateRollResult(entry, allowSecret);
    requireCondition(!identities.has(entry.rollId));
    identities.add(entry.rollId);
  }
  return history;
}
