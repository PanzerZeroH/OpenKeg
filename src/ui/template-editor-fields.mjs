import { element } from "/components.mjs";
import { LIMITS } from "/limits.mjs";
import { checkboxCount, isFormulaReferenceField } from "/templates.mjs";
import {
  FIELD_TYPES,
  FIELD_SPECIALS,
  compatible,
  changeType,
  removeColumn,
} from "/template-editing.mjs";
/** @param {TemplateEditorUI} editor Page-owned draft controller; only bounded visible cells call this renderer. */
/** @param {object} row Mutable parent. @param {object} field Mutable field. @param {number} rowIndex Logical index. @param {number} columnIndex Logical column. */
export function renderTemplateField(editor, row, field, rowIndex, columnIndex) {
  const cell = element("div", "template-cell"); // Fixed cell, long form labels scroll inside it.
  cell.dataset.fieldId = field.fieldId;
  const title = element("input"); // Native text; Unicode length validated without silent truncation.
  title.value = field.title;
  title.dataset.property = "title";
  title.addEventListener("input", () => {
    field.title = title.value;
    editor.changed();
  });
  const type = element("select"); // Type/purpose combinations limited before mutation and validated again at save.
  for (const value of FIELD_TYPES) {
    // value is a stable schema enum; the option label uses the single catalog.
    const option = element("option", "", editor.text(`template.type.${value}`));
    option.value = value;
    option.disabled =
      !compatible(value, field.special) || (value === "paragraph" && row.columns.length !== 1);
    type.append(option);
  }
  type.value = field.type;
  type.addEventListener("change", () => editor.edit(() => changeType(row, field, type.value)));
  const special = element("select"); // Unique numeric purposes unavailable if already assigned elsewhere.
  for (const value of FIELD_SPECIALS) {
    // value is the stored purpose; existing references are never renamed by translations.
    const option = element("option", "", editor.text(`template.special.${value}`));
    option.value = value;
    option.disabled =
      !compatible(field.type, value) ||
      (!["none", "quickRoll"].includes(value) &&
        editor.draft.rows.some((candidate) =>
          candidate.columns.some((other) => other !== field && other.special === value),
        )); // candidate/other search unique numeric bindings.
    special.append(option);
  }
  special.value = field.special;
  special.addEventListener("change", () =>
    editor.edit(() => {
      field.special = special.value;
      if (field.special === "quickRoll") field.rollFormula ??= "1D20";
      else delete field.rollFormula;
    }),
  );
  cell.append(
    editor.labelled("template.fieldTitle", title),
    editor.labelled("template.type", type),
    editor.labelled("template.special", special),
  );
  if (field.type === "boolean") {
    const count = element("select"); // Missing metadata is displayed as one without altering existing JSON or hashes.
    count.dataset.property = "checkboxCount";
    for (let size = 1; size <= LIMITS.checkboxCount; size++) {
      const option = element("option", "", String(size)); // size is a legal integer column size.
      option.value = String(size);
      count.append(option);
    }
    count.value = String(checkboxCount(field));
    count.addEventListener("change", () =>
      editor.edit(() => {
        const size = Number(count.value); // Preserve the legacy shape for a single checkbox.
        if (size === 1) delete field.checkboxCount;
        else field.checkboxCount = size;
      }),
    );
    cell.append(editor.labelled("template.checkboxCount", count));
  }
  for (const property of ["formula", "checkedFormula", "uncheckedFormula", "rollFormula"]) {
    // property distinguishes independent expression budgets and error locations.
    if (!Object.hasOwn(field, property)) continue;
    const formula = element("textarea"); // Stable ID expressions are plain text, never evaluated as JavaScript.
    formula.value = field[property];
    formula.dataset.property = property;
    formula.addEventListener("input", () => {
      field[property] = formula.value;
      editor.changed();
    });
    const references = element("select"); // Display title, stable ID and optional checkbox index.
    references.append(element("option", "", editor.text("template.insertReference")));
    references.addEventListener("focus", () => {
      references.replaceChildren(element("option", "", editor.text("template.insertReference")));
      for (const candidate of editor.draft.rows.flatMap((entry) => entry.columns)) {
        // entry is a row; candidate is a possible reference target. Self-reference is meaningful only for quick rolls.
        if (
          !isFormulaReferenceField(candidate) ||
          (candidate === field && property !== "rollFormula")
        )
          continue;
        const count = checkboxCount(candidate); // Other numeric fields have one reference and no index.
        for (let index = 1; index <= count; index++) {
          const reference = count === 1 ? candidate.fieldId : `${candidate.fieldId}:${index}`; // One-based explicit position for multi-checkbox columns.
          const option = element("option", "", `${candidate.title} · ${reference}`); // Plain text keeps duplicate titles distinguishable.
          option.value = reference;
          references.append(option);
        }
      }
    }); // Build at most one focused selector's options on demand, rather than 2000 lists of 2000 fields.
    references.addEventListener("blur", () =>
      references.replaceChildren(element("option", "", editor.text("template.insertReference"))),
    );
    references.selectedIndex = 0;
    references.addEventListener("change", () => {
      if (!references.selectedIndex) return;
      formula.setRangeText(
        `@{${references.value}}`,
        formula.selectionStart,
        formula.selectionEnd,
        "end",
      );
      field[property] = formula.value;
      references.selectedIndex = 0;
      editor.changed();
      formula.focus();
    });
    cell.append(
      editor.labelled(`template.${property}`, formula),
      editor.labelled("template.references", references),
    );
  }
  if (field.type === "paragraph") {
    const height = element("input"); // Integer logical height, still one logical row.
    height.type = "number";
    height.min = "1";
    height.max = String(LIMITS.paragraphHeight);
    height.step = "1";
    height.value = String(field.heightRows);
    height.dataset.property = "heightRows";
    height.addEventListener("change", () =>
      editor.edit(() => {
        field.heightRows = Number(height.value);
      }),
    );
    cell.append(editor.labelled("template.height", height));
  }
  const remove = editor.action("template.removeColumn", async () => {
    if (await editor.dependencies.confirm("template.deleteTitle", "template.deleteBody"))
      editor.edit(() => removeColumn(editor.draft, row, columnIndex));
  }); // Last column removes its row, never repairs dependent formulas silently.
  cell.append(remove);
  for (const control of cell.querySelectorAll("input,select,textarea,button"))
    control.disabled ||= editor.busy; // control is bounded to one visible cell.
  cell.dataset.row = String(rowIndex);
  cell.dataset.column = String(columnIndex);
  return cell;
}
