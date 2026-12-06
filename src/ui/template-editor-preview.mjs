import { element } from "/components.mjs";
import {
  compileTemplate,
  defaultTemplateValues,
  calculateTemplate,
  prepareQuickRoll,
  isWritableField,
} from "/templates.mjs";
import { TEMPLATE_EDITOR, rowGeometry } from "/template-editing.mjs";

/** @param {object} editor Localized editor. @param {object} result Current formula calculation.
 * @param {string} fieldId Stable field whose preview is being shown.
 */
function formulaText(editor, result, fieldId) {
  const error = result.errors[fieldId]; // Failed branches retain their precise diagnostic.
  return error ? editor.text(error.textId, error.params) : String(result.numeric[fieldId]);
}

/** @param {TemplateEditorUI} editor Owns transient values; template originals contain no preview input. */
/** Preview is explicitly temporary, with no card creation, persistence, random draw or room command. */
export function renderTemplatePreview(editor) {
  const viewport = element("div", "template-viewport template-preview"); // Both axes scroll at fixed column size.
  try {
    const plan = compileTemplate(editor.draft); // Same compiler as core, imports and future GM cards.
    editor.previewValues ??= defaultTemplateValues(plan);
    const result = calculateTemplate(plan, editor.previewValues); // Formula failures remain explicit output errors.
    const outputs = new Map(); // Mounted formula outputs, refreshed without detaching focused checkbox controls.
    const refreshCheckboxResults = () => {
      const current = calculateTemplate(plan, editor.previewValues); // Calculation for the current temporary inputs.
      for (const [fieldId, output] of outputs)
        output.textContent = formulaText(editor, current, fieldId); // Patch each mounted field in place.
      for (const roll of viewport.querySelectorAll(".template-roll-preview")) roll.remove(); // An earlier preview is invalidated after a value change.
    };
    const geometry = rowGeometry(editor.draft); // Paragraph width follows ordinary columns in preview as well.
    for (const row of editor.draft.rows) {
      // row is one logical row; editable preview data stays in previewValues only.
      const rowNode = element("div", "template-preview-row");
      for (const field of row.columns) {
        // field determines the native input, calculated output and optional quick-roll preview.
        const cell = element("div", "template-preview-cell");
        cell.style.width = `${TEMPLATE_EDITOR.columnWidth * (field.type === "paragraph" ? geometry.columns : 1)}px`;
        cell.style.height = `${TEMPLATE_EDITOR.rowHeight * (field.heightRows ?? 1)}px`;
        cell.append(element("h2", "card-field-title", field.title)); // Share the room card's title weight while retaining heading navigation.
        const value = editor.previewValues[field.fieldId]; // Only the preview owns these temporary values.
        const conditional = field.type === "conditionalFormula"; // Only a conditional switch shares its row with a computed value.
        let formulaContainer = cell; // Keep the result in the same position as on a room card.
        if (field.type === "boolean" || conditional) {
          const multiple = Array.isArray(value); // Only multi-checkbox fields expose numbered positions.
          const group = element("div", multiple ? "card-checkboxes" : ""); // Ordered native controls.
          if (conditional) {
            group.className = "card-condition-value";
            formulaContainer = group;
          }
          for (const [offset, checked] of (multiple ? value : [value]).entries()) {
            // offset follows stored order. Each native checkbox has its own accessible name.
            const input = element("input");
            input.type = "checkbox";
            input.checked = checked;
            const title = field.title || field.fieldId; // Fallback name when the field title is blank.
            input.setAttribute(
              "aria-label",
              multiple ? editor.text("card.checkboxPosition", { title, index: offset + 1 }) : title,
            );
            input.addEventListener("change", () => {
              if (multiple) value[offset] = input.checked;
              else editor.previewValues[field.fieldId] = input.checked;
              refreshCheckboxResults();
            });
            if (multiple) {
              const label = element("label", "card-field"); // Visible position with a native clickable label.
              label.append(element("span", "", String(offset + 1)), input);
              group.append(label);
            } else group.append(input);
          }
          cell.append(group);
        } else if (isWritableField(field)) {
          const input = element(field.type === "paragraph" ? "textarea" : "input"); // Temporary native value editor.
          input.setAttribute("aria-label", field.title || field.fieldId);
          input.value = String(value);
          if (field.type === "number") {
            input.type = "number";
            input.step = "any";
          }
          input.addEventListener("change", () => {
            editor.previewValues[field.fieldId] =
              field.type === "number"
                ? input.value === ""
                  ? NaN
                  : Number(input.value)
                : input.value;
            editor.dependencies.render();
          });
          cell.append(input);
        }
        if (field.type === "formula" || conditional) {
          const output = element("output", "", formulaText(editor, result, field.fieldId)); // One current branch value or explicit error.
          outputs.set(field.fieldId, output);
          formulaContainer.append(output);
        }
        if (field.special === "quickRoll")
          cell.append(
            editor.action("template.previewRoll", () => {
              try {
                const request = prepareQuickRoll(plan, editor.previewValues, field.fieldId); // Validated expression preview, never an authoritative roll.
                const output = element(
                  "output",
                  "",
                  editor.text("template.rollResult", {
                    dice: request.dice.map((die) => `${die.count}D${die.sides}`).join(" + "),
                    constant: request.constant,
                  }),
                ); // die is a validated fixed die group.
                cell.querySelector(".template-roll-preview")?.remove();
                output.className = "template-roll-preview";
                cell.append(output);
              } catch (error) {
                editor.dependencies.error(error);
              } // Invalid dependency cannot be previewed as zero.
            }),
          );
        rowNode.append(cell);
      }
      viewport.append(rowNode);
    }
  } catch (error) {
    viewport.append(element("p", "", editor.text(error.textId ?? "error.INVALID", error.params)));
  } // Invalid preview never writes data.
  return viewport;
}
