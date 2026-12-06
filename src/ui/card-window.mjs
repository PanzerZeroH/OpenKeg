import { element, button } from "/components.mjs";
import { compileTemplate, calculateTemplate, isWritableField } from "/templates.mjs";
import { LIMITS } from "/limits.mjs";
import { renderCardContent, renderCardImage } from "/card-content-ui.mjs";
import { CardViewState, setCardText } from "/card-view-state.mjs";

/** Fixed readable cells and pointer bounds in CSS pixels; paragraph height uses the same row unit. */
const GEOMETRY = Object.freeze({
  column: 180,
  row: 90, // Fixed CSS height reduced25%; column width and logical paragraph multiples stay unchanged.
  overscan: 1,
  margin: 12,
  visibleHeader: 64,
});

/** @param {string} section Data region. @param {string} fieldId Stable ID.
 * @param {number|null} checkboxIndex Optional one-based position, separated from the field ID for draft bookkeeping.
 */
function fieldKey(section, fieldId, checkboxIndex) {
  return `${section}.${fieldId}${checkboxIndex === null ? "" : `:${checkboxIndex}`}`;
}

/** One independent floating view. The parent owns metadata/transport; this owner retains only authorized data. */
export class CardWindow {
  /** @param {object} owner CardsUI. @param {string} cardId Stable identity. */
  constructor(owner, cardId) {
    this.owner = owner;
    this.cardId = cardId; // Parent lifetime and immutable target.
    this.controller = new AbortController(); // Fetch/event cancellation owner.
    this.node = element("section", "card-window"); // Reparented across translations, never recreated on tab changes.
    this.node.dataset.cardId = cardId;
    this.node.setAttribute("role", "dialog");
    this.node.addEventListener("keydown", (event) => event.stopPropagation()); // event belongs to form input, never scene shortcuts.
    this.node.addEventListener("keyup", (event) => event.stopPropagation());
    this.resize = () => this.clamp(); // Window resize cannot strand its close/title controls.
    window.addEventListener("resize", this.resize);
    this.data = null;
    this.plan = null;
    this.meta = null; // Data is installed only after current-context validation.
    this.loading = false;
    this.closed = false; // Explicit async ownership flags.
    this.pending = null; // Exact command identity retained on uncertain outcome.
    this.editQueue = new Map(); // Latest draft per field or checkbox position while the previous receipt is pending.
    this.viewState = new CardViewState(); // Offset-only memory belongs to this open card.
    this.settledEdits = new Map(); // Submitted snapshots waiting for matching authority data; never persisted.
    this.render();
  }
  text(id, params) {
    return this.owner.hooks.text(id, params);
  } // id/params use the single catalog.
  /** @param {object} metadata Latest authorized manifest. @param {string} permissionRevision Current epoch. */
  observe(metadata, permissionRevision) {
    const changed =
      !this.meta ||
      metadata.revision !== this.meta.revision ||
      permissionRevision !== this.permissionRevision; // Field and permission updates have separate revisions.
    const revokedEdit = this.meta?.editable && !metadata.editable; // Read-only transition must remove unfinished edits immediately.
    if (this.permissionRevision && permissionRevision !== this.permissionRevision) {
      this.contentController?.abort();
      this.contentController = null;
      this.contentPending = null;
      this.contentChoices = null;
      this.contentBusy = false;
      this.editQueue.clear(); // Queued edits belong to the previous authorization epoch.
      this.pending = null;
      this.pendingDraft = null;
      this.settledEdits.clear();
      for (const input of this.node.querySelectorAll("[data-field]")) delete input.dataset.dirty; // A previous authorization epoch cannot replay local drafts.
    } // A new permission epoch invalidates selected local sources and in-flight content operations immediately.
    this.meta = metadata;
    this.permissionRevision = permissionRevision;
    this.node.dataset.permissionRevision = permissionRevision; // DOM reflects the installed authorization epoch before asynchronous body loading.
    if (revokedEdit) {
      this.pending = null;
      this.render();
    }
    if (changed) {
      this.controller.abort();
      this.controller = new AbortController();
      this.loading = false;
      void this.load();
    }
  }
  async load() {
    if (this.loading || this.closed) return;
    this.loading = true;
    const controller = this.controller; // Stable epoch protects from late HTTP completion.
    try {
      const template =
        this.plan?.template ?? (await this.owner.read(this, "template", controller.signal)); // Same open card never refetches an immutable template.
      const data = await this.owner.read(this, "card", controller.signal); // Only latest revision is accepted by both cores.
      if (controller.signal.aborted || this.closed) return;
      this.plan = compileTemplate(template);
      this.data = data;
      this.loadedRevision = this.meta.revision; // Body and metadata share the validated request revision.
      this.calculated = calculateTemplate(this.plan, data.values); // Display derives from validated authority inputs, never submits formula values.
      this.loading = false;
      this.error = null;
      this.render();
    } catch (error) {
      if (controller.signal.aborted || this.closed) return;
      this.loading = false;
      this.error = error;
      this.render();
    }
  }
  /** @param {string} section base/values. @param {string} fieldId One writable field. @param {unknown} value User draft.
   * @param {object|null} submittedDraft Original native snapshot of a queued change event.
   * @param {number|null} checkboxIndex One position within a multi-checkbox value.
   */
  async edit(section, fieldId, value, submittedDraft = null, checkboxIndex = null) {
    if (!this.meta.editable) return;
    const key = fieldKey(section, fieldId, checkboxIndex); // Distinguish queued edits to different positions of the same field.
    const input = [...this.node.querySelectorAll("[data-field]")].find(
      (control) => control.dataset.field === key,
    ); // control/input resolve the native draft at change-event time, before any queue delay.
    const snapshot =
      submittedDraft ?? (input ? { key, value: input.value, checked: input.checked } : null); // A later queue dequeue must never resnapshot newer unsubmitted typing.
    if (this.busy || this.pending) {
      this.editQueue.set(key, { section, fieldId, value, submittedDraft: snapshot, checkboxIndex });
      return;
    } // A user can tab to the next field before the previous HTTP receipt; preserve that field's change instead of dropping it.
    const payload = { section, fieldId, value }; // Scalar edits use the original command shape.
    if (checkboxIndex !== null) payload.checkboxIndex = checkboxIndex;
    await this.run("card.edit", payload, snapshot);
  }
  /** @param {string} kind Operation. @param {object} payload Exact one-operation payload. @param {object|null} submittedDraft Native snapshot captured at the original change event. */
  async run(kind, payload, submittedDraft = null) {
    if (this.busy || !this.meta?.editable) return;
    this.busy = true;
    for (const control of this.node.querySelectorAll(
      ".card-content-actions button,.card-content-actions input,.card-content-actions select",
    ))
      control.disabled = true; // control cannot start a replacement until an earlier field receipt is resolved; writable field drafts still queue normally.
    const controller = this.controller; // Revocation aborts HTTP but cannot undo an already committed authority operation.
    try {
      if (!this.pending && kind === "card.edit") this.pendingDraft = submittedDraft; // Bind a receipt to its original event, including when that event waited in the edit queue.
      this.pending ??= this.owner.envelope(kind, this.cardId, payload);
      const receipt = await this.owner.submit(this.pending, controller.signal); // Only a successful receipt can settle this exact draft.
      if (controller.signal.aborted || this.closed) return; // Late receipts cannot resurrect a revoked or closed view.
      if (this.pendingDraft)
        this.settledEdits.set(this.pendingDraft.key, {
          ...this.pendingDraft,
          revision: receipt.result.revision,
        });
      this.pendingDraft = null;
      this.pending = null;
      await this.owner.update();
    } catch (error) {
      if (controller.signal.aborted || this.closed) return;
      if (
        !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
        error.name !== "TypeError"
      ) {
        this.pending = null;
        if (this.pendingDraft)
          this.settledEdits.set(this.pendingDraft.key, {
            ...this.pendingDraft,
            revision: this.loadedRevision,
          });
        this.pendingDraft = null;
      }
      this.error = error;
      this.owner.hooks.error(error);
    } finally {
      this.busy = false;
      if (!this.closed) {
        this.render();
        if (!this.pending && this.meta?.editable && this.editQueue.size) {
          const [key, draft] = this.editQueue.entries().next().value; // key/draft are the earliest queued stable field and latest local value for it.
          this.editQueue.delete(key);
          queueMicrotask(() => {
            if (!this.closed && this.meta?.editable)
              void this.edit(
                draft.section,
                draft.fieldId,
                draft.value,
                draft.submittedDraft,
                draft.checkboxIndex,
              );
          }); // Reenter the same single-field authority path after current cleanup.
        }
      }
    }
  }
  /** Build the fixed shell once; ordinary updates never detach focused fields or scroll containers. */
  buildSaveControls() {
    this.saveButton = button("", () => this.owner.hooks.saveCard(this.cardId)); // Read-only readers may explicitly save; edit permission is unrelated.
    this.saveButton.dataset.cardSave = "";
    this.saveRegion = element("div", "card-save-controls"); // Save-only status never contaminates load/edit errors or rebuilds fields.
    this.saveCancel = button("", () => this.owner.hooks.saveWork().cancel()); // Shared job lifetime is independent of this window's fetch controller.
    this.saveCancel.dataset.cardSaveCancel = "";
    this.saveProgress = element("progress"); // Core-reported verified receive bytes; GM uses its own validation text.
    this.saveProgress.dataset.cardSaveProgress = "";
    this.saveStatus = element("p", "notification"); // Safe feedback belongs only to the captured card target.
    this.saveStatus.dataset.cardSaveStatus = "";
    this.saveStatus.setAttribute("role", "status");
    this.saveRegion.append(this.saveButton, this.saveCancel, this.saveProgress, this.saveStatus);
  }
  buildLayout() {
    this.body.replaceChildren(); // Loading-only content has no editable fields or user scroll state.
    this.details = element("div", "card-details"); // Upper basic data scrolls independently, reserving space for the specification.
    this.details.dataset.scrollKey = "details";
    this.mode = element("p", "card-mode"); // Current authorization mode, translated in render.
    this.notice = element("p", "notification"); // Classified error, without replacing the card body.
    this.retry = button(
      "",
      () => void this.run(this.pending.command.kind, this.pending.command.payload),
    ); // Same uncertain envelope is reused.
    this.contentRegion = element("div", "card-content-region"); // Import/image choices own a small replaceable region.

    this.nameField = this.field(
      "base",
      "name",
      this.text("card.name"),
      "string",
      this.data.base.name,
    ); // Stable editable base field.
    this.sizeLabel = element("label", "room-field"); // Stable native size control and separate translated text.
    this.sizeTitle = element("span", "card-field-title"); // The fixed size field uses the same title style as custom fields.
    this.sizeInput = element("select");
    this.sizeInput.dataset.field = "base.tokenSize";
    this.sizeInput.dataset.scrollKey = "field.base.tokenSize";
    for (const value of LIMITS.tokenSizes) {
      const option = element("option", "", `${value} × ${value}`); // value/option are legal fixed grid sizes.
      option.value = String(value);
      this.sizeInput.append(option);
    }
    this.sizeInput.addEventListener(
      "change",
      () => void this.edit("base", "tokenSize", Number(this.sizeInput.value)),
    );
    this.sizeLabel.append(this.sizeTitle, this.sizeInput);
    this.imageRegion = element("div", "card-image-preview"); // Existing decoded canvas survives unrelated field revisions.
    this.imageRegion.dataset.scrollKey = "image";
    this.permissionsButton = button("", () => void this.owner.permissions(this.cardId)); // GM-only action; server remains authoritative.
    this.details.append(
      this.mode,
      this.notice,
      this.retry,
      this.contentRegion,
      this.saveRegion,
      this.nameField,
      this.sizeLabel,
      this.imageRegion,
      this.permissionsButton,
    );
    this.grid = element("div", "card-grid"); // Persistent two-axis specification viewport.
    this.grid.dataset.scrollKey = "grid";
    this.grid.tabIndex = 0;
    this.canvas = element("div", "card-grid-canvas"); // Fixed full logical geometry, even while rows are recycled.
    this.grid.append(this.canvas);
    this.body.append(this.details, this.grid);
    this.grid.addEventListener("scroll", () => this.paint());
    this.observer = new ResizeObserver(() => {
      if (!this.closed && this.rows) this.paint();
    }); // Geometry changes reveal additional rows without rebuilding existing ones.
    this.observer.observe(this.grid);
  }
  render() {
    this.viewState.save(this.node);
    const focus = this.viewState.focus(this.node); // Focus/selection is independent of accepted/unsent field values.
    if (!this.body) {
      this.header = element("header", "card-titlebar"); // Stable title and actions remain outside content scrolling.
      this.header.dataset.scrollKey = "title";
      this.title = element("strong");
      const actions = element("div", "card-titlebar-actions"); // Keep token and close controls together on the right.
      this.tokenActions = element("div", "card-token-actions"); // Scene updates are confined to this slot.
      this.closeButton = button("", () => this.owner.close(this.cardId));
      this.closeButton.dataset.cardClose = ""; // Identify Close independently of other titlebar actions and language.
      actions.append(this.tokenActions, this.closeButton);
      this.header.append(this.title, actions);
      this.header.addEventListener("pointerdown", (event) => this.drag(event, this.header)); // event starts only on the title region.
      this.body = element("div", "card-body");
      this.body.dataset.scrollKey = "body";
      this.buildSaveControls();
      this.node.append(this.header, this.body);
    }
    this.title.textContent = this.owner.label(this.meta ?? { cardId: this.cardId });
    setCardText(this.closeButton, this.text("action.close"));
    this.node.setAttribute("aria-label", this.title.textContent);
    this.paintSave();
    if (!this.data) {
      this.body.replaceChildren(
        this.saveRegion,
        element(
          "p",
          "notification",
          this.text(this.error?.textId ?? "card.loading", this.error?.params),
        ),
      );
      if (this.error) this.body.append(button(this.text("card.retry"), () => void this.load()));
      return;
    }
    if (!this.grid) this.buildLayout();
    this.paintSave();
    setCardText(this.mode, this.text(this.meta.editable ? "card.editable" : "card.readonly"));
    this.notice.hidden = !this.error;
    this.notice.textContent = this.error
      ? this.text(this.error.textId ?? "error.NETWORK", this.error.params)
      : "";
    this.retry.hidden = !this.pending;
    setCardText(this.retry, this.text("card.retryCommand"));
    this.nameField.firstElementChild.textContent = this.text("card.name");
    this.sizeTitle.textContent = this.text("card.size");
    this.permissionsButton.hidden = this.owner.hooks.room().role !== "gm";
    setCardText(this.permissionsButton, this.text("card.permissions"));
    const contentTag = JSON.stringify([
      this.meta.editable,
      this.contentBusy,
      this.contentChoices,
      this.contentNotice,
      Boolean(this.contentPending),
      this.text("card.importData"),
    ]); // Only content controls change with these local states/language.
    if (this.contentTag !== contentTag) {
      const sourceValue =
        this.renderedChoices === this.contentChoices
          ? this.contentRegion.querySelector("[data-card-source]")?.value
          : null; // Preserve an unchanged local-source selection across translation, not across an explicit new scan.
      this.contentRegion.replaceChildren();
      renderCardContent(this, this.contentRegion);
      const selector = this.contentRegion.querySelector("[data-card-source]"); // Rebuilt native local-source selector, if still authorized.
      if (selector && sourceValue !== null && sourceValue !== undefined)
        selector.value = sourceValue;
      this.renderedChoices = this.contentChoices;
      this.contentTag = contentTag;
    }
    for (const control of this.contentRegion.querySelectorAll("button,input,select")) {
      if (!control.hasAttribute("data-content-cancel"))
        control.disabled = Boolean(this.contentBusy || this.busy || this.pending);
    } // Re-enable existing content controls after a field receipt without detaching a focused source selector.
    const imageTag = JSON.stringify([
      this.data.base.tokenImage,
      this.permissionRevision,
      this.text("card.imageNext"),
    ]); // Hash/authorization/language determine decoded-image lifetime, not an unrelated numeric field revision.
    if (
      this.imageTag !== imageTag ||
      (!this.imageRegion.querySelector("canvas") && this.imageController !== this.controller)
    ) {
      this.imageTag = imageTag;
      this.imageController = this.controller;
      renderCardImage(this, this.imageRegion);
    }
    this.refreshTokenActions();
    const ordinary = this.plan.template.rows.filter((row) => row.columns[0].type !== "paragraph"); // row determines immutable paragraph width.
    const columns = Math.max(1, ...ordinary.map((row) => row.columns.length)); // Maximum fixed-column count.
    let top = 0; // Cumulative CSS-pixel row offset.
    this.rows = this.plan.template.rows.map((row) => {
      const paragraph = row.columns[0].type === "paragraph"; // One logical row with a fixed height multiplier.
      const height = GEOMETRY.row * (paragraph ? row.columns[0].heightRows : 1); // CSS pixels, never inferred from text.
      const layout = {
        row,
        top,
        height,
        width: (paragraph ? columns : row.columns.length) * GEOMETRY.column,
      }; // Immutable-template row geometry.
      top += height;
      return layout;
    });
    this.canvas.style.height = `${top}px`;
    this.canvas.style.width = `${columns * GEOMETRY.column}px`;
    this.paint();
    this.viewState.restoreFocus(this.node, focus);
    this.viewState.restore(this.node); // Selection restoration can scroll a textarea; offsets are restored last.
    this.clamp();
  }
  /** Patch confirmed values without discarding a newer local draft or replacing native controls. */
  updateFields() {
    for (const input of this.node.querySelectorAll("[data-field]")) {
      const key = input.dataset.field; // Stable base/values field key.
      const separator = key.indexOf("."); // First separator preserves dots inside user-defined field IDs.
      const section = key.slice(0, separator); // Base or values.
      const [fieldId, index] = key.slice(separator + 1).split(":"); // Optional one-based position in the local draft key.
      const confirmed = this.data[section][fieldId]; // Latest validated authority value.
      const value = index === undefined ? confirmed : confirmed[Number(index) - 1]; // One input never overwrites another input's checked state.
      if (index !== undefined)
        input.setAttribute(
          "aria-label",
          this.text("card.checkboxPosition", {
            title: input.dataset.checkboxTitle,
            index,
          }),
        );
      const settled = this.settledEdits.get(key); // Original submitted draft plus the authority revision acknowledging/rejecting it.
      if (
        settled &&
        this.loadedRevision &&
        BigInt(this.loadedRevision) >= BigInt(settled.revision)
      ) {
        if (input.value === settled.value && input.checked === settled.checked)
          delete input.dataset.dirty;
        this.settledEdits.delete(key); // Newer local typing remains dirty and must not be replaced by this older receipt.
      }
      if (!this.meta.editable) delete input.dataset.dirty; // Revocation discards unfinished drafts synchronously.
      if (!input.dataset.dirty) {
        if (input.type === "checkbox") input.checked = value;
        else if (input.value !== String(value)) input.value = String(value);
      }
      input.disabled = !this.meta.editable || Boolean(this.pending);
    }
    for (const output of this.node.querySelectorAll("[data-formula]")) {
      const fieldId = output.dataset.formula; // Read-only computed field from the shared formula engine.
      output.textContent = this.calculated.errors[fieldId]
        ? this.text("card.calculationError")
        : String(this.calculated.numeric[fieldId]);
    }
    for (const roll of this.node.querySelectorAll("[data-quick-roll]")) {
      setCardText(roll, this.text("card.roll")); // Existing button and width observer survive translation.
      roll.disabled = !this.meta.editable || this.busy || Boolean(this.pending);
    }
  }
  refreshTokenActions() {
    if (!this.data) return;
    const current = this.tokenActions.firstElementChild; // Keep the mounted native control through scene and language updates.
    const action = this.owner.hooks.tokens?.().cardActions(this, current) ?? null; // Current scene authority, independent of writable fields.
    if (action !== current) this.tokenActions.replaceChildren(...(action ? [action] : []));
  }
  paint() {
    const minimum = this.grid.scrollTop - GEOMETRY.row * GEOMETRY.overscan; // Virtualization retains the focused row to avoid losing edits while scrolling.
    const maximum = this.grid.scrollTop + this.grid.clientHeight + GEOMETRY.row * GEOMETRY.overscan;
    if (this.closed || !this.rows) return;
    for (const node of [...this.canvas.children]) {
      const layout = this.rows.find((entry) => entry.row.rowId === node.dataset.rowId); // entry/layout resolve the mounted immutable row.
      if (
        (!layout || layout.top + layout.height < minimum || layout.top > maximum) &&
        !node.contains(document.activeElement)
      ) {
        this.viewState.save(node); // Recycled rows keep only local offsets, not draft/character values.
        node.remove();
      }
    }
    for (const layout of this.rows) {
      if (
        layout.top + layout.height < minimum ||
        layout.top > maximum ||
        [...this.canvas.children].some((node) => node.dataset.rowId === layout.row.rowId)
      )
        continue; // node/layout bind one retained row.
      const rowNode = element("div", "card-grid-row");
      rowNode.dataset.rowId = layout.row.rowId;
      Object.assign(rowNode.style, {
        top: `${layout.top}px`,
        height: `${layout.height}px`,
        width: `${layout.width}px`,
      });
      for (const field of layout.row.columns) {
        const cell = element("div", "card-cell"); // field/cell preserve template order and stable keys.
        cell.dataset.scrollKey = `cell.${field.fieldId}`;
        cell.style.width = `${field.type === "paragraph" ? layout.width : GEOMETRY.column}px`;
        const value = this.data.values[field.fieldId]; // Filled data for writable fields, including the condition switch.
        let formulaContainer = cell; // Conditional outputs share their checkbox row. Ordinary formulas use the cell.
        if (field.type === "boolean" && Array.isArray(value)) {
          const group = element("div", "card-checkboxes"); // Number and input pairs flow in four columns.
          for (const [offset, checked] of value.entries()) {
            // offset is zero-based storage. Each control identifies one position to the authority.
            group.append(
              this.field("values", field.fieldId, field.title, "boolean", checked, offset + 1),
            );
          }
          cell.append(element("div", "card-field-title", field.title), group);
        } else if (field.type === "conditionalFormula") {
          const input = this.fieldInput("values", field.fieldId, field.title, "boolean", value); // Use the same authoritative update path as an ordinary checkbox.
          input.id = `card-switch:${this.cardId}:${field.fieldId}`; // Distinct label target even across multiple card windows.
          const label = element("label", "card-field-title", field.title); // Keep the title clickable without wrapping the output in its label.
          label.htmlFor = input.id;
          if (!field.title) input.setAttribute("aria-label", field.fieldId);
          formulaContainer = element("div", "card-condition-value");
          formulaContainer.append(input);
          cell.append(label, formulaContainer);
        } else if (isWritableField(field))
          cell.append(this.field("values", field.fieldId, field.title, field.type, value));
        else cell.append(element("div", "card-field-title", field.title));
        if (field.type === "formula" || field.type === "conditionalFormula") {
          const output = element("output", "card-formula"); // Stable read-only value patched on each confirmed update.
          output.dataset.formula = field.fieldId;
          formulaContainer.append(output);
        }
        if (field.special === "quickRoll") {
          const roll = button(
            this.text("card.roll"),
            () =>
              void this.run("card.roll", {
                fieldId: field.fieldId,
                secret: this.owner.hooks.room().role === "gm" && this.owner.hooks.secret(),
              }),
          );
          roll.disabled = !this.meta.editable || this.busy;
          roll.dataset.quickRoll = field.fieldId;
          cell.append(roll);
        }
        rowNode.append(cell);
      }
      this.canvas.append(rowNode);
      this.viewState.restore(rowNode); // Restore a returning row only after its native fields have measurable layout.
    }
    this.updateFields();
  }
  /** @param {string} section Base or values. @param {string} id Stable field ID. @param {string} title Plain user title.
   * @param {string} type Native input kind. @param {unknown} value Confirmed authority value.
   * @param {number|null} checkboxIndex One-based position for controls inside a shared field.
   */
  field(section, id, title, type, value, checkboxIndex = null) {
    const label = element("label", "card-field"); // Title text is never HTML.
    label.append(
      element("span", "card-field-title", checkboxIndex === null ? title : String(checkboxIndex)),
      this.fieldInput(section, id, title, type, value, checkboxIndex),
    );
    return label;
  }
  /** @param {string} section Base or values. @param {string} id Stable field ID.
   * @param {string} title Name for numbered checkboxes. @param {string} type Native input kind.
   * @param {unknown} value Confirmed authority value. @param {number|null} checkboxIndex Optional one-based position.
   */
  fieldInput(section, id, title, type, value, checkboxIndex = null) {
    const input = element(type === "paragraph" ? "textarea" : "input"); // Native fields retain readable fonts and internal scrolling.
    if (type === "boolean") {
      input.type = "checkbox";
      input.checked = value;
    } else {
      if (type !== "paragraph") input.type = "text"; // textarea.type is a read-only browser property; paragraphs use their native multiline control.
      input.value = String(value);
    }
    if (type === "number") input.inputMode = "decimal";
    if (checkboxIndex !== null) input.dataset.checkboxTitle = title || id;
    const key = fieldKey(section, id, checkboxIndex); // Distinct focus, scrolling and receipt identity for each position.
    input.dataset.field = key;
    input.dataset.scrollKey = `field.${key}`;
    input.addEventListener("input", () => {
      input.dataset.dirty = "true";
    }); // Newer typing survives asynchronous receipts for an earlier draft.
    input.disabled = !this.meta.editable || Boolean(this.pending);
    input.addEventListener("change", () => {
      const next =
        type === "boolean"
          ? input.checked
          : type === "number"
            ? input.value.trim()
              ? Number(input.value)
              : NaN
            : input.value; // Parse only on commit; NaN never becomes a normal value.
      const current = this.data[section][id]; // Read live data, not the value captured at construction.
      const confirmed = checkboxIndex === null ? current : current[checkboxIndex - 1];
      if (type === "number" && !Number.isFinite(next)) {
        input.value = String(confirmed);
        delete input.dataset.dirty;
        this.owner.hooks.error({ textId: "error.INVALID" });
        return;
      }
      if (next !== confirmed) void this.edit(section, id, next, null, checkboxIndex);
      else delete input.dataset.dirty;
    });
    return input;
  }
  /** @param {PointerEvent} event Initial pointer. @param {HTMLElement} header Capture owner. */
  drag(event, header) {
    if (event.target.closest("button") || event.button !== 0 || !event.isPrimary) return;
    const bounds = this.node.getBoundingClientRect(); // CSS pixels, independent of scene camera.
    const offsetX = event.clientX - bounds.left; // Horizontal pointer offset in CSS pixels.
    const offsetY = event.clientY - bounds.top; // Pointer offset preserves grab position.
    header.setPointerCapture(event.pointerId);
    const move = (next) => {
      this.node.style.left = `${next.clientX - offsetX}px`;
      this.node.style.top = `${next.clientY - offsetY}px`;
      this.clamp();
    }; // next is the captured pointer.
    const stop = () => {
      header.removeEventListener("pointermove", move);
      header.removeEventListener("pointerup", stop);
      header.removeEventListener("pointercancel", stop);
      header.removeEventListener("lostpointercapture", stop);
    }; // Completion, cancellation or capture loss all release drag ownership.
    header.addEventListener("pointermove", move);
    header.addEventListener("pointerup", stop);
    header.addEventListener("pointercancel", stop);
    header.addEventListener("lostpointercapture", stop);
    event.preventDefault();
  }
  clamp() {
    if (!this.node.isConnected) return; // Initial construction and shell reparenting have no measurable viewport bounds.
    const bounds = this.node.getBoundingClientRect(); // Current card geometry in viewport CSS pixels.
    const frame = this.node.closest(".frame").getBoundingClientRect(); // Letterboxed work surface.
    // Prefer the work surface on each axis. On short or narrow frames the approved card size
    // can extend into the margins, using the browser viewport as the outer constraint.
    const insideWidth = bounds.width + GEOMETRY.margin * 2 <= frame.width;
    const insideHeight = bounds.height + GEOMETRY.margin * 2 <= frame.height;
    const maximumLeft = Math.max(
      0,
      (insideWidth ? frame.right : window.innerWidth) - bounds.width - GEOMETRY.margin,
    ); // Rightmost origin keeping the entire card visible.
    const maximumTop = Math.max(
      0,
      (insideHeight ? frame.bottom : window.innerHeight) -
        (bounds.height <= window.innerHeight
          ? bounds.height + GEOMETRY.margin
          : GEOMETRY.visibleHeader),
    ); // For extremely short viewports retain the title even if the card cannot fit.
    const minimumLeft = Math.min((insideWidth ? frame.left : 0) + GEOMETRY.margin, maximumLeft); // Left work margin.
    const minimumTop = Math.min((insideHeight ? frame.top : 0) + GEOMETRY.margin, maximumTop); // Top work margin.
    this.node.style.left = `${Math.max(minimumLeft, Math.min(bounds.left, maximumLeft))}px`;
    this.node.style.top = `${Math.max(minimumTop, Math.min(bounds.top, maximumTop))}px`;
  }
  paintSave() {
    if (!this.saveRegion || this.closed) return;
    const room = this.owner.hooks.room(); // Latest local role/download permission controls visibility only.
    const work = this.owner.hooks.saveWork(); // Room-owned single request, not this window's loading controller.
    const own = work.target?.input.kind === "card" && work.target.input.id === this.cardId; // Target identity is fixed independently of PL material selection.
    const feedback = own ? work.feedback() : null; // Another card or material result must never be presented as this card's success.
    this.saveRegion.hidden =
      (!this.data && !own) ||
      (room.role !== "gm" &&
        (room.role !== "pl" || !room.snapshot?.projection.settings.allowDownloads));
    this.saveButton.disabled =
      !this.data || this.loading || Boolean(work.controller) || Boolean(room.synchronizing);
    setCardText(this.saveButton, this.text("export.save"));
    this.saveCancel.hidden = !own || !work.controller;
    this.saveCancel.disabled = Boolean(work.controller?.signal.aborted);
    setCardText(this.saveCancel, this.text("action.cancel"));
    this.saveProgress.hidden = !own || !work.controller || room.role === "gm";
    this.saveProgress.max = work.status?.total || 1;
    this.saveProgress.value = work.status?.completed || 0;
    this.saveStatus.hidden = !feedback;
    setCardText(this.saveStatus, feedback ? this.text(feedback.textId, feedback.params) : "");
  }
  close() {
    this.closed = true;
    this.observer?.disconnect();
    this.viewState.clear();
    this.settledEdits.clear();
    this.pendingDraft = null;
    this.controller.abort();
    this.contentController?.abort();
    this.contentPending = null;
    this.contentChoices = null; // Private local selected bytes are never retained after close/revoke/reset.
    window.removeEventListener("resize", this.resize);
    this.node.replaceChildren();
    this.node.remove();
    this.data = null;
    this.plan = null;
    this.calculated = null;
    this.pending = null;
    this.editQueue.clear();
    this.rows = [];
  }
}
