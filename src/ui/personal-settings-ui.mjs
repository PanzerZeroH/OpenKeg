import {
  DEFAULT_BINDINGS,
  KEY_CODES,
  TOOLS,
  validateToolColor,
  validateDistance,
} from "./scene-tools.mjs";
import { element, button } from "./components.mjs";

/** @param {Function} text Catalog translator. @param {object} bindings Actual current physical key map. */
export function bindingHint(text, bindings) {
  return Object.values(DEFAULT_BINDINGS)
    .map(
      (action) =>
        `${text(`keys.${action}`)}: ${Object.entries(bindings).find(([, candidate]) => candidate === action)?.[0] ?? text("keys.disabled")}`,
    )
    .join(" · "); // action/candidate are semantic input actions; physical codes are data, not translated commands.
}
/** Settings are persisted through the existing atomic local service; no browser storage or shared personal data. */
export class PersonalSettingsUI {
  /** @param {object} hooks Actual settings/room/translation/save/command/error services. */
  constructor(hooks) {
    this.hooks = hooks;
    this.busy = false;
  } // hooks and busy own one settings transaction at a time.
  /** @param {HTMLElement} host The mounted GM or PL settings panel. */
  renderToolColor(host) {
    const text = this.hooks.text; // Current catalog translator.
    let savedColor = validateToolColor(this.hooks.preferences().toolColor); // Last color confirmed by the local core.
    const form = element("form", "personal-settings"); // One explicit save for the color draft.
    const heading = element("div", "tool-color-heading"); // Wraps a translated label, swatch and draft status.
    const swatch = element("span", "tool-color-swatch"); // Shows the selected RGB beside the label.
    swatch.dataset.toolColorSwatch = "";
    swatch.setAttribute("role", "img");
    const status = element("span", "muted"); // Announces when the preview differs from the saved preference.
    status.setAttribute("role", "status");
    heading.append(element("span", "", text("tools.color")), swatch, status);

    const picker = element("input", "tool-color-picker"); // Native RGB picker stores the temporary selection.
    picker.type = "color";
    picker.value = savedColor;
    picker.tabIndex = -1; // The labeled trigger is the keyboard entry point.
    picker.setAttribute("aria-hidden", "true");
    picker.dataset.toolColor = "";
    const trigger = button(text("tools.changeColor"), () => picker.showPicker()); // Opens synchronously with the user's activation.
    trigger.dataset.toolColorTrigger = "";
    const pickerAnchor = element("div", "tool-color-anchor"); // Positions the native popup at the trigger.
    pickerAnchor.append(trigger, picker);
    const save = button(text("keys.save"), () => {}); // Native submit saves the selected draft.
    save.type = "submit";
    const actions = element("div", "actions"); // Allows the two buttons to wrap inside the sidebar.
    actions.append(pickerAnchor, save);
    form.append(heading, actions);

    /** Read the browser value, including the restored value when the picker cancels. */
    function updatePreview() {
      const color = validateToolColor(picker.value); // Only opaque six-digit RGB reaches the swatch.
      const pending = color !== savedColor; // A draft is pending while it differs from the confirmed value.
      swatch.style.backgroundColor = color;
      swatch.setAttribute("aria-label", text("tools.colorValue", { color }));
      status.textContent = pending ? text("tools.colorPending") : "";
      save.disabled = trigger.disabled || !pending;
    }

    picker.addEventListener("input", updatePreview);
    picker.addEventListener("change", updatePreview);
    form.addEventListener("submit", async (event) => {
      // event is the native submission. Hold the draft steady until the core replies.
      event.preventDefault();
      if (this.busy || save.disabled) return;
      trigger.disabled = true;
      try {
        const selectedColor = validateToolColor(picker.value); // Validate the RGB before sending it to the core.
        await this.save({ toolColor: selectedColor }, save);
        savedColor = selectedColor;
      } catch (error) {
        this.hooks.error(error); // Leave the draft available for retry and retain the last confirmed color.
      } finally {
        trigger.disabled = false;
        updatePreview();
      }
    });
    updatePreview();
    host.append(form);
  }

  /** @param {HTMLElement} host Existing narrow left-column settings panel. */
  render(host) {
    const text = this.hooks.text; // Single catalog translator, current language.
    this.renderToolColor(host);
    const form = element("form", "personal-settings key-settings"),
      selects = new Map(); // form/selects retain one native selector per action, with disabled as an explicit choice.
    form.append(element("h3", "", text("keys.title")));
    for (const action of Object.values(DEFAULT_BINDINGS)) {
      // action lists every specified scene keyboard operation.
      const label = element("label", "", text(`keys.${action}`)),
        select = element("select"); // label/select wrap independently inside the actual sidebar.
      select.dataset.keyAction = action;
      const disabled = element("option", "", text("keys.disabled")); // disabled removes this action from the effective map.
      disabled.value = "";
      select.append(disabled);
      for (const code of KEY_CODES) {
        const option = element("option", "", code);
        option.value = code;
        select.append(option);
      } // code/option expose physical key IDs without browser-specific key names.
      select.value =
        Object.entries(this.hooks.preferences().bindings).find(
          ([, candidate]) => candidate === action,
        )?.[0] ?? ""; // candidate maps this existing action, if enabled.
      selects.set(action, select);
      label.append(select);
      form.append(label);
    }
    const message = element("p", "form-error");
    message.setAttribute("role", "status"); // Live conflict feedback never silently overwrites another row.
    const save = button(text("keys.save"), () => {});
    save.type = "submit"; // save atomically replaces the validated complete map.
    const reset = button(text("keys.defaults"), () => {
      for (const [action, select] of selects)
        select.value = Object.entries(DEFAULT_BINDINGS).find(
          ([, candidate]) => candidate === action,
        )[0];
      message.textContent = "";
    }); // action/select/candidate restore drafts only, until explicit save.
    const disable = button(text("keys.disableAll"), () => {
      for (const select of selects.values()) select.value = "";
      message.textContent = "";
    }); // select removes each keyboard action while mouse controls remain.
    form.append(message, save, reset, disable);
    host.append(form);
    form.addEventListener("submit", async (event) => {
      // event leaves all saved bindings intact when any code conflicts.
      event.preventDefault();
      if (this.busy) return;
      const bindings = {}; // New validated physical-key map, never mutate current preferences optimistically.
      for (const [action, select] of selects) {
        // action/select preserve exact row source for a specific conflict message.
        if (!select.value) continue;
        if (bindings[select.value]) {
          message.textContent = text("keys.conflict", {
            first: text(`keys.${bindings[select.value]}`),
            second: text(`keys.${action}`),
            key: select.value,
          });
          select.focus();
          return;
        }
        bindings[select.value] = action;
      }
      try {
        await this.save({ bindings }, save);
        message.textContent = text("keys.saved");
      } catch (error) {
        this.hooks.error(error);
      }
    });
    if (this.hooks.room().role === "gm") {
      const distanceForm = element("form", "personal-settings"),
        label = element("label", "", text("tools.distance")),
        input = element("input"); // distanceForm/label/input submit only the GM-owned multiplier.
      input.type = "number";
      input.min = String(TOOLS.distanceMin);
      input.max = String(TOOLS.distanceMax);
      input.step = String(1 / TOOLS.scale);
      input.required = true;
      input.value = String(this.hooks.room().snapshot.projection.settings.distancePerGrid);
      input.dataset.distancePerGrid = "";
      const apply = button(text("keys.save"), () => {});
      apply.type = "submit"; // apply follows the existing authoritative command receipt.
      label.append(input);
      distanceForm.append(label, element("p", "muted", text("tools.distanceRange")), apply);
      host.prepend(distanceForm);
      distanceForm.addEventListener("submit", async (event) => {
        // event keeps rejected draft and reports stable errors.
        event.preventDefault();
        if (this.busy) return;
        try {
          const value = validateDistance(Number(input.value)); // Exact approved decimal multiplier; never silently round a draft.
          await this.hooks.command("room.settings", null, { distancePerGrid: value });
        } catch (error) {
          this.hooks.error(error);
        }
      });
    }
  }
  /** @param {object} patch Validated personal fields. @param {HTMLButtonElement} control Save action to disable during disk commit. */
  async save(patch, control) {
    this.busy = true;
    control.disabled = true;
    try {
      await this.hooks.save(patch);
    } finally {
      this.busy = false;
      control.disabled = false;
    }
  }
}
