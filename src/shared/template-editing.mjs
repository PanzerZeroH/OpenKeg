import { LIMITS } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";

/** UI geometry in CSS pixels; fixed cells are never compressed to fit twenty columns. */
export const TEMPLATE_EDITOR = Object.freeze({
  columnWidth: 320,
  rowHeight: 270, // Fixed CSS height reduced25% with the approved compact typography.
  handleWidth: 72,
  columnActionWidth: 48,
  overscan: 1,
  minimumHeight: 270, // One compact row remains the empty viewport geometry baseline.
});
/** Stored schema enums, independent of translated display labels. */
export const FIELD_TYPES = Object.freeze([
  "none",
  "formula",
  "conditionalFormula",
  "boolean",
  "number",
  "string",
  "paragraph",
]);
/** Stored purposes; the four numeric purposes are unique across the template. */
export const FIELD_SPECIALS = Object.freeze(["none", "maxHp", "hp", "tempHp", "ac", "quickRoll"]);

/** @param {string} type Stored field type. @param {string} special Stored purpose. */
export function compatible(type, special) {
  if (["hp", "tempHp"].includes(special)) return type === "number";
  if (["maxHp", "ac"].includes(special)) return ["number", "formula"].includes(type);
  if (special === "quickRoll")
    return ["none", "number", "formula", "conditionalFormula"].includes(type);
  return true;
}

/** @param {Function} uuid Browser/core UUID capability; IDs are generated only on creation. */
export function emptyTemplate(uuid) {
  return { formatVersion: 1, templateId: uuid(), templateName: "", rows: [] };
}
/** @param {object} template Mutable page-memory draft. @param {Function} uuid Fresh stable ID provider. */
export function appendRow(template, uuid) {
  requireCondition(template.rows.length < LIMITS.templateRows, "CAPACITY");
  template.rows.push({
    rowId: uuid(),
    columns: [{ fieldId: uuid(), title: "", type: "none", special: "none" }],
  });
}
/** @param {object} row Mutable logical row. @param {number} index Insert immediately after this column. @param {Function} uuid ID provider. */
export function appendColumn(row, index, uuid) {
  requireCondition(
    row.columns.length < LIMITS.rowColumns && row.columns[0].type !== "paragraph",
    "CAPACITY",
  );
  row.columns.splice(index + 1, 0, { fieldId: uuid(), title: "", type: "none", special: "none" });
}
/** @param {object} template Mutable draft. @param {object} row Existing row. @param {number} index Deleted column index. */
export function removeColumn(template, row, index) {
  row.columns.splice(index, 1);
  if (!row.columns.length) template.rows.splice(template.rows.indexOf(row), 1);
}
/** @param {object} template Mutable draft. @param {string} source Stable moved row ID. @param {string} target Stable destination row ID. */
export function moveRow(template, source, target) {
  const from = template.rows.findIndex((row) => row.rowId === source); // row locates the source by ID, never display title.
  const to = template.rows.findIndex((row) => row.rowId === target); // row locates the destination before removal.
  requireCondition(from >= 0 && to >= 0);
  const [moved] = template.rows.splice(from, 1); // moved retains every field ID and reference.
  template.rows.splice(to, 0, moved);
}
/** @param {object} row Owner; paragraph requires exactly one field. @param {object} field Mutable field. @param {string} type New legal type. */
export function changeType(row, field, type) {
  requireCondition(FIELD_TYPES.includes(type) && compatible(type, field.special));
  requireCondition(type !== "paragraph" || row.columns.length === 1);
  field.type = type;
  if (type === "formula") field.formula ??= "0";
  else delete field.formula;
  if (type === "conditionalFormula") {
    field.checkedFormula ??= "";
    field.uncheckedFormula ??= "";
  } else {
    delete field.checkedFormula;
    delete field.uncheckedFormula;
  }
  if (type !== "boolean") delete field.checkboxCount;
  if (type === "paragraph") field.heightRows ??= 1;
  else delete field.heightRows;
}
/** @param {object} template Current mutable draft; paragraph width follows ordinary rows only. */
export function rowGeometry(template) {
  const columns = Math.max(
    1,
    ...template.rows
      .filter((row) => row.columns[0].type !== "paragraph")
      .map((row) => row.columns.length),
  ); // row contributes ordinary width; paragraph never widens itself.
  let top = 0; // Accumulated fixed pixel height for virtual scrolling.
  const rows = template.rows.map((row) => {
    // row is one logical row irrespective of paragraph height.
    const requestedHeight = row.columns[0].heightRows; // Invalid temporary input remains in JSON for validation; display geometry stays finite and bounded.
    const height =
      TEMPLATE_EDITOR.rowHeight *
      (Number.isInteger(requestedHeight)
        ? Math.max(1, Math.min(LIMITS.paragraphHeight, requestedHeight))
        : 1); // Pixel height preserves fixed unit size.
    const layout = { row, top, height }; // Absolute position avoids laying out hidden rows.
    top += height;
    return layout;
  });
  return {
    columns,
    rows,
    height: top,
    width:
      TEMPLATE_EDITOR.handleWidth +
      columns * (TEMPLATE_EDITOR.columnWidth + TEMPLATE_EDITOR.columnActionWidth),
  };
}
