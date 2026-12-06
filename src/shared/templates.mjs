import { DomainError, publicError, requireCondition } from "./errors.mjs";
import { ENGINE, LIMITS } from "./limits.mjs";
import { boundedText, entityId, exactObject, integer, serializedBytes } from "./validation.mjs";
import { parseFormula, evaluateFormula } from "./formula.mjs";
import { validateQuickRollRequest } from "./dice.mjs";
import { compatible, FIELD_SPECIALS, FIELD_TYPES } from "./template-editing.mjs";

/** Numerical purposes have unique bindings and token-only integer normalization. */
const NUMERIC_SPECIALS = Object.freeze(["maxHp", "hp", "tempHp", "ac"]);
/** Only these types have user-editable persisted values. */
const WRITABLE_TYPES = Object.freeze([
  "number",
  "boolean",
  "conditionalFormula",
  "string",
  "paragraph",
]);
/** Compiler results are capabilities, never accepted from JSON, PL or a browser request. */
const compiledPlans = new WeakSet();

/** @param {object} field Field definition from a validated template or an editor draft. */
export function isWritableField(field) {
  return WRITABLE_TYPES.includes(field.type);
}

/** @param {object} field Potential reference target in the same card template. */
export function isFormulaReferenceField(field) {
  return ["number", "boolean", "formula", "conditionalFormula"].includes(field.type);
}

/** @param {object} field Checkbox field definition. The omitted count preserves the original v1 schema. */
export function checkboxCount(field) {
  return field.checkboxCount ?? 1;
}

/** @param {object} field Validated writable definition. @param {unknown} value Filled data from any input path. */
export function validateFieldValue(field, value) {
  if (field.type === "number") {
    requireCondition(typeof value === "number" && Number.isFinite(value));
  } else if (field.type === "boolean" || field.type === "conditionalFormula") {
    const count = checkboxCount(field); // Conditional fields and legacy checkboxes both store one boolean.
    if (count === 1) requireCondition(typeof value === "boolean");
    else {
      requireCondition(Array.isArray(value) && value.length === count);
      for (const checked of value) requireCondition(typeof checked === "boolean"); // One independently saved position.
    }
  } else {
    boundedText(
      value,
      field.type === "paragraph" ? LIMITS.paragraphCharacters : LIMITS.stringCharacters,
    );
  }
}

/** @param {string} reference Validated stable ID or ID:index. @param {object} values Normalized card inputs.
 * @param {Function} readNumeric Resolves a plain ID from the current calculation, including dependency errors.
 */
function readReference(reference, values, readNumeric) {
  const separator = reference.indexOf(":"); // Only checkbox references can carry a position.
  if (separator === -1) return readNumeric(reference);
  const value = values[reference.slice(0, separator)]; // A validated boolean or boolean array.
  const index = Number(reference.slice(separator + 1)); // One-based position already checked during compilation.
  return Number(Array.isArray(value) ? value[index - 1] : value);
}

/** @param {unknown} value JSON tree to recursively freeze after cloning and validating. */
export function freezeTemplateTree(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTemplateTree(child); // child is one owned JSON member.
    Object.freeze(value);
  }
  return value;
}

/** Stable location metadata never contains formula text, titles or filled character data.
 * @param {Function} operation Validation to run. @param {object} location Safe row/column indices and property.
 */
function located(operation, location) {
  try {
    return operation();
  } catch (error) {
    // error receives structural location without leaking input contents.
    if (error instanceof DomainError)
      throw new DomainError(error.code, { ...location, ...error.params });
    throw error;
  }
}

/** All entry points share this schema, including world snapshots; invalid references never reach storage.
 * @param {object} template Untrusted JSON structure; caller receives the same validated object.
 */
export function validateTemplate(template) {
  compileTemplate(template);
  return template;
}

/** Validate, clone and compile one immutable template with an iterative dependency order.
 * @param {object} template Untrusted v1 template; not mutated.
 */
export function compileTemplate(template) {
  serializedBytes(template, LIMITS.templateBytes);
  exactObject(template, ["formatVersion", "templateId", "templateName", "rows"]);
  requireCondition(template.formatVersion === ENGINE.formatVersion, "VERSION");
  entityId(template.templateId);
  requireCondition(
    typeof template.templateName === "string" && template.templateName.isWellFormed(),
  );
  requireCondition(
    Array.isArray(template.rows) && template.rows.length <= LIMITS.templateRows,
    "CAPACITY",
  );
  const rows = new Set(); // Row IDs unique within this template.
  const fields = new Map(); // Global field lookup includes safe location metadata.
  const specials = new Set(); // At most one field for each numeric purpose; quickRoll is repeatable.
  for (const [rowIndex, row] of template.rows.entries()) {
    // rowIndex is zero-based editor location; row is an untrusted logical row.
    located(
      () => {
        exactObject(row, ["rowId", "columns"]);
        entityId(row.rowId);
        requireCondition(!rows.has(row.rowId), "TEMPLATE_DUPLICATE");
        rows.add(row.rowId);
        requireCondition(Array.isArray(row.columns) && row.columns.length >= 1);
        requireCondition(row.columns.length <= LIMITS.rowColumns, "CAPACITY");
      },
      { row: rowIndex },
    );
    for (const [columnIndex, field] of row.columns.entries()) {
      // columnIndex locates one field; field is validated before reading conditional properties.
      const location = { row: rowIndex, column: columnIndex }; // No private user text in errors.
      located(() => {
        requireCondition(field !== null && typeof field === "object" && !Array.isArray(field));
        const keys = ["fieldId", "title", "type", "special"]; // Exact conditional schema.
        if (field.type === "formula") keys.push("formula");
        if (field.type === "conditionalFormula") keys.push("checkedFormula", "uncheckedFormula");
        if (field.type === "boolean" && Object.hasOwn(field, "checkboxCount"))
          keys.push("checkboxCount");
        if (field.special === "quickRoll") keys.push("rollFormula");
        if (field.type === "paragraph") keys.push("heightRows");
        exactObject(field, keys);
        entityId(field.fieldId);
        requireCondition(!["__proto__", "constructor", "prototype"].includes(field.fieldId));
        requireCondition(!fields.has(field.fieldId), "TEMPLATE_DUPLICATE");
        boundedText(field.title, LIMITS.fieldTitleCharacters);
        requireCondition(FIELD_TYPES.includes(field.type));
        requireCondition(FIELD_SPECIALS.includes(field.special));
        requireCondition(compatible(field.type, field.special), "TEMPLATE_SPECIAL");
        if (NUMERIC_SPECIALS.includes(field.special)) {
          requireCondition(!specials.has(field.special), "TEMPLATE_SPECIAL");
          specials.add(field.special);
        }
        if (Object.hasOwn(field, "checkboxCount"))
          located(() => integer(field.checkboxCount, 1, LIMITS.checkboxCount), {
            ...location,
            property: "checkboxCount",
          });
        if (field.type === "paragraph") {
          requireCondition(row.columns.length === 1);
          integer(field.heightRows, 1, LIMITS.paragraphHeight);
        }
      }, location);
      const automatic = []; // Automatic programs in unchecked/checked order for a conditional field.
      if (field.type === "formula" || field.type === "conditionalFormula") {
        const properties =
          field.type === "formula" ? ["formula"] : ["uncheckedFormula", "checkedFormula"]; // Each branch has its own validation location.
        for (const property of properties) {
          // The property identifies one independently bounded automatic formula.
          automatic.push([
            property,
            located(() => parseFormula(field[property]), { ...location, property }),
          ]);
        }
      }
      const roll =
        field.special === "quickRoll"
          ? located(() => parseFormula(field.rollFormula, true), {
              ...location,
              property: "rollFormula",
            })
          : null; // Independent 512-code-point quick-roll program.
      fields.set(field.fieldId, {
        field: freezeTemplateTree(structuredClone(field)),
        location,
        automatic,
        roll,
      });
    }
  }
  for (const entry of fields.values()) {
    // All programs use the same reference rules, even when their branch is inactive at runtime.
    for (const [property, program] of [...entry.automatic, ["rollFormula", entry.roll]]) {
      // property identifies the editor input; program is null for inapplicable types.
      for (const reference of program?.references ?? []) {
        const [fieldId, index] = reference.split(":"); // Optional index is one-based and applies only to checkbox columns.
        const target = fields.get(fieldId); // Missing IDs and non-numeric types cannot be coerced.
        if (
          !target ||
          !isFormulaReferenceField(target.field) ||
          (index !== undefined &&
            (target.field.type !== "boolean" || Number(index) > checkboxCount(target.field)))
        )
          throw new DomainError("FORMULA_REFERENCE", { ...entry.location, property });
      }
    }
  }
  const remaining = new Map(); // Formula ID to unresolved formula dependency count.
  const dependants = new Map(); // Reverse edges for bounded, non-recursive topological ordering.
  for (const [id, entry] of fields) {
    // id identifies one calculated field. The union of both branches must be acyclic.
    if (!entry.automatic.length) continue;
    const dependencies = new Set(); // A dependency shared by both branches contributes one edge.
    for (const [, program] of entry.automatic) {
      // Each program contributes references to other calculated fields. Indexed checkboxes are inputs.
      for (const reference of program.references)
        if (fields.get(reference)?.automatic.length) dependencies.add(reference);
    }
    remaining.set(id, dependencies.size);
    for (const dependency of dependencies) {
      // dependency is a prerequisite formula ID; each edge is emitted once.
      if (!dependants.has(dependency)) dependants.set(dependency, []);
      dependants.get(dependency).push(id);
    }
  }
  const order = [...remaining].filter(([, count]) => count === 0).map(([id]) => id); // count is unresolved prerequisites; id is a ready formula.
  for (let cursor = 0; cursor < order.length; cursor++) {
    // cursor indexes the expanding Kahn queue without quadratic shift operations.
    for (const dependant of dependants.get(order[cursor]) ?? []) {
      // dependant becomes ready exactly when its last incoming dependency is calculated.
      remaining.set(dependant, remaining.get(dependant) - 1);
      if (remaining.get(dependant) === 0) order.push(dependant);
    }
  }
  if (order.length !== remaining.size) {
    const cyclic = [...remaining].find(([, count]) => count > 0)[0]; // First field blocked by a cycle.
    const entry = fields.get(cyclic); // A blocked branch supplies a real editor input to focus.
    const [property] = entry.automatic.find(([, program]) =>
      program.references.some((reference) => remaining.get(reference) > 0),
    ); // program/reference locate an automatic expression with an unresolved predecessor.
    throw new DomainError("FORMULA_CYCLE", { ...entry.location, property });
  }
  const plan = Object.freeze({
    template: freezeTemplateTree(structuredClone(template)),
    fields: Object.freeze([...fields.values()].map(freezeTemplateTree)),
    order: Object.freeze(order),
  }); // Arrays and nested definitions are immutable; no mutable Map is exposed.
  compiledPlans.add(plan);
  return plan;
}

/** @param {object} plan Compiler-owned capability, never a deserialized plan. */
function assertPlan(plan) {
  requireCondition(compiledPlans.has(plan));
}

/** @param {number} value Finite authoritative numeric value. @param {string} special Numeric token purpose. */
export function normalizeTokenValue(value, special) {
  requireCondition(NUMERIC_SPECIALS.includes(special));
  requireCondition(typeof value === "number" && Number.isFinite(value), "FORMULA_NONFINITE");
  const minimum = special === "maxHp" ? 1 : special === "tempHp" ? 0 : LIMITS.integerMin; // Product-specific tighter lower bound.
  return Math.max(minimum, Math.min(LIMITS.integerMax, Math.trunc(value))) || 0;
}

/** @param {object} plan Validated compiled template. Returns only writable default values, never formula results. */
export function defaultTemplateValues(plan) {
  assertPlan(plan);
  return Object.fromEntries(
    plan.fields
      .filter((entry) => isWritableField(entry.field))
      .map(({ field }) => [
        field.fieldId,
        field.type === "number"
          ? field.special === "maxHp"
            ? 1
            : 0
          : field.type === "boolean" || field.type === "conditionalFormula"
            ? checkboxCount(field) === 1
              ? false
              : Array(checkboxCount(field)).fill(false)
            : "",
      ]),
  ); // entry/field describe each writable definition.
}

/** Recompute in dependency order; a bad formula produces an explicit field error and poisons its dependants only.
 * @param {object} plan Compiler-owned immutable template. @param {object} values Exact authoritative writable fields.
 * @param {AbortSignal} signal Optional pre-cancelled synchronous-work barrier; no background jobs survive this call.
 */
export function calculateTemplate(plan, values, signal) {
  assertPlan(plan);
  signal?.throwIfAborted();
  serializedBytes(values, LIMITS.cardBytes);
  const writable = plan.fields.filter((entry) => isWritableField(entry.field)); // entry selects persisted user inputs.
  exactObject(
    values,
    writable.map((entry) => entry.field.fieldId),
  ); // entry supplies expected keys; forged formula values are rejected.
  const normalized = {}; // New persisted writable values after special-purpose normalization; input is never mutated.
  const results = new Map(); // Private per-calculation numeric/boolean lookup with errors kept separately.
  const errors = {}; // Field-ID keyed stable diagnostics; never converted into numeric zero.
  const budget = { remaining: ENGINE.formulaOperations }; // Shared across the whole card calculation.
  for (const { field, location } of writable) {
    // field defines input type; location identifies invalid values without echoing content.
    let value = values[field.fieldId]; // Authoritative filled value, not a supplied formula result.
    located(() => {
      validateFieldValue(field, value);
      if (NUMERIC_SPECIALS.includes(field.special))
        value = normalizeTokenValue(value, field.special);
    }, location);
    normalized[field.fieldId] = Array.isArray(value) ? [...value] : value; // Freeze only owned values.
    if (field.type === "number") results.set(field.fieldId, value);
    if (field.type === "boolean")
      results.set(field.fieldId, Number(Array.isArray(value) ? value[0] : value));
  }
  const fields = new Map(plan.fields.map((entry) => [entry.field.fieldId, entry])); // entry indexes immutable field definitions.
  for (const id of plan.order) {
    // id visits each automatic field after all its prerequisites.
    signal?.throwIfAborted();
    const entry = fields.get(id); // Formula owner and safe error location.
    const [property, program] =
      entry.automatic[entry.field.type === "conditionalFormula" && normalized[id] ? 1 : 0]; // Evaluate only the selected program.
    try {
      let result = evaluateFormula(
        program,
        (reference) =>
          readReference(reference, normalized, (fieldId) => {
            // Resolve only a finite predecessor, never a failed formula or an uncomputed branch.
            if (Object.hasOwn(errors, fieldId)) throw new DomainError("FORMULA_DEPENDENCY");
            return results.get(fieldId);
          }),
        budget,
      );
      if (NUMERIC_SPECIALS.includes(entry.field.special))
        result = normalizeTokenValue(result, entry.field.special);
      results.set(id, result);
    } catch (error) {
      // error is recoverable only for a known formula-domain failure; programmer faults remain visible.
      if (!(error instanceof DomainError)) throw error;
      errors[id] = publicError(
        new DomainError(error.code, { ...entry.location, property, ...error.params }),
      );
    }
  }
  const tokenValues = {}; // Only successfully computed numeric purposes are offered to later token chapters.
  for (const { field } of plan.fields) {
    // field may have no special purpose or a failed formula.
    if (NUMERIC_SPECIALS.includes(field.special) && results.has(field.fieldId))
      tokenValues[field.special] = results.get(field.fieldId);
  }
  return freezeTemplateTree({
    values: normalized,
    numeric: Object.fromEntries(results),
    errors,
    tokenValues,
  });
}

/** Build a roll intent exclusively from a compiled snapshot and current authoritative filled values.
 * No public endpoint accepts this result as evidence of card permission; chapter19 must resolve cardId and fieldId first.
 * @param {object} plan Compiled fixed snapshot. @param {object} values Current GM-owned filled values.
 * @param {string} fieldId Quick-roll field. @param {boolean} secret Trusted GM shared toggle (PL must be false).
 * @param {AbortSignal} signal Cancels before calculation/intent generation.
 */
export function prepareQuickRoll(plan, values, fieldId, secret = false, signal) {
  assertPlan(plan);
  const entry = plan.fields.find((candidate) => candidate.field.fieldId === fieldId); // candidate selects an explicitly configured quick-roll field.
  requireCondition(Boolean(entry?.roll), "NOT_FOUND");
  const calculation = calculateTemplate(plan, values, signal); // Never accept a caller's computed formula results.
  const constant = located(
    () =>
      evaluateFormula(entry.roll, (reference) =>
        readReference(reference, calculation.values, (fieldId) => {
          // A roll can reference its own already calculated result. Bad dependencies block rolling.
          if (Object.hasOwn(calculation.errors, fieldId))
            throw new DomainError("FORMULA_DEPENDENCY");
          return calculation.numeric[fieldId];
        }),
      ),
    { ...entry.location, property: "rollFormula" },
  );
  const request = {
    mode: "quick",
    dice: entry.roll.dice.map((group) => ({ ...group })),
    constant,
    secret,
  }; // group copies immutable validated literal dice multiplicities.
  validateQuickRollRequest(request); // Includes worst-case total bounds before any draw.
  signal?.throwIfAborted();
  return freezeTemplateTree(request);
}
