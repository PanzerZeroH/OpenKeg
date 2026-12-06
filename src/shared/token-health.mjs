import { calculateTemplate, normalizeTokenValue } from "./templates.mjs";
import { requireCondition } from "./errors.mjs";
import { exactObject, integer } from "./validation.mjs";
import { LIMITS } from "./limits.mjs";

/** Original numeric purposes; adjustment uses the same signed 32-bit normalization as HP. */
export const HEALTH_PURPOSES = Object.freeze(["hp", "maxHp", "tempHp", "ac"]);

/** Parse only on blur/confirmation. Invalid input restores the previously legal value.
 * @param {unknown} draft Local input text or wire number. @param {number} previous Legal prior value. */
export function healthInput(draft, previous = 0) {
  const number =
    typeof draft === "number"
      ? draft
      : typeof draft === "string" && draft.trim()
        ? Number(draft)
        : NaN; // Blank is invalid, never silently zero.
  return Number.isFinite(number) ? normalizeTokenValue(number, "hp") : previous;
}

/** A derived, disposable projection, never a second persistent numeric store.
 * @param {object} plan Fixed compiled card snapshot. @param {object} values Latest authoritative writable fields. */
export function healthView(plan, values) {
  const calculated = calculateTemplate(plan, values); // Failed formulas remain absent, never zero or an old cached value.
  return {
    values: calculated.tokenValues,
    errors: plan.fields
      .filter(
        ({ field }) => HEALTH_PURPOSES.includes(field.special) && calculated.errors[field.fieldId],
      )
      .map(({ field }) => field.special), // field maps diagnostics to purpose only, without leaking formula definitions.
  };
}

/** @param {object|null} health Recipient-authorized numeric projection. */
export function validateHealthView(health) {
  if (health === null) return;
  exactObject(health, ["values", "errors"]);
  requireCondition(
    health.values && typeof health.values === "object" && !Array.isArray(health.values),
  );
  for (const [purpose, value] of Object.entries(health.values)) {
    // purpose/value are exact successful numeric bindings only.
    requireCondition(HEALTH_PURPOSES.includes(purpose));
    integer(
      value,
      purpose === "maxHp" ? 1 : purpose === "tempHp" ? 0 : LIMITS.integerMin,
      LIMITS.integerMax,
    );
  }
  requireCondition(
    Array.isArray(health.errors) &&
      health.errors.length <= HEALTH_PURPOSES.length &&
      new Set(health.errors).size === health.errors.length,
  );
  for (const purpose of health.errors)
    requireCondition(HEALTH_PURPOSES.includes(purpose) && !Object.hasOwn(health.values, purpose)); // purpose cannot be successful and erroneous simultaneously.
}

/** Shared standard-length ratios; text continues to show the actual signed values.
 * @param {object|null} health Current authorized projection. */
export function healthBars(health) {
  const values = health?.values; // Private cards have no numeric projection at all.
  if (!values || !Object.hasOwn(values, "hp") || !Object.hasOwn(values, "maxHp")) return null;
  return {
    red: Math.max(0, Math.min(1, values.hp / values.maxHp)),
    blue: Object.hasOwn(values, "tempHp")
      ? Math.max(0, Math.min(1, values.tempHp / values.maxHp))
      : null,
  };
}

/** Atomic relative adjustment against current values, then recompute every dependant.
 * @param {object} plan GM-owned fixed snapshot. @param {object} values Current card values.
 * @param {number} delta Untrusted finite input; normalized again by authority. */
export function adjustHealth(plan, values, delta) {
  requireCondition(typeof delta === "number" && Number.isFinite(delta));
  const amount = healthInput(delta); // Clamp/truncate before any arithmetic; positive/negative zero is a no-op.
  const before = healthView(plan, values); // Successful maxHp is required even when damage would not use its magnitude.
  requireCondition(healthBars(before), "HEALTH_UNAVAILABLE");
  const current = before.values; // Always derived from the latest committed card.
  const next = { ...values }; // Only writable hp/tempHp bindings will be changed.
  const overMaximum = amount > 0 && current.hp > current.maxHp; // User decision: preserve over-cap HP and explain, without reducing it or healing further.
  if (amount !== 0 && !overMaximum) {
    const temporaryDamage = amount < 0 ? Math.min(current.tempHp ?? 0, -amount) : 0; // Damage consumes tempHp first; healing never creates tempHp.
    for (const { field } of plan.fields) {
      // field IDs, never titles/positions, select the two legally writable number purposes.
      if (field.special === "hp")
        next[field.fieldId] = normalizeTokenValue(
          amount > 0
            ? Math.min(current.maxHp, current.hp + amount)
            : current.hp + amount + temporaryDamage,
          "hp",
        );
      if (field.special === "tempHp" && amount < 0)
        next[field.fieldId] = current.tempHp - temporaryDamage;
    }
  }
  const calculated = calculateTemplate(plan, next); // Formula values are never inserted into the persisted writable object.
  return {
    values: calculated.values,
    health: calculated.tokenValues,
    amount,
    overMaximum,
    changed: Object.keys(values).some((fieldId) => values[fieldId] !== calculated.values[fieldId]),
  }; // fieldId compares actual persisted inputs for zero/capped no-op commits.
}
