import { renderTemplateField } from "/template-editor-fields.mjs";
import { renderTemplatePreview } from "/template-editor-preview.mjs";
import { element, button } from "/components.mjs";
import { LIMITS } from "/limits.mjs";
import { compileTemplate } from "/templates.mjs";
import {
  TEMPLATE_EDITOR,
  emptyTemplate,
  appendRow,
  appendColumn,
  moveRow,
  rowGeometry,
} from "/template-editing.mjs";

/** Offline editor owns only page-memory drafts. Core writes occur exclusively after Save and full validation.
 * Row virtualization bounds native controls to the visible rows; fixed-size cells scroll independently for long translations.
 */
export class TemplateEditorUI {
  /** @param {object} dependencies Shared api/text/render/confirm/error callbacks, not another translation or file system. */
  constructor(dependencies) {
    this.dependencies = dependencies; // Root app retains translator and authenticated local API ownership.
    this.active = false; // Homepage secondary entrance, separate from all room states.
    this.draft = null; // Mutable v1 JSON only, never a room snapshot.
    this.source = null; // {id,etag} last confirmed original; null denotes unsaved/new imported content.
    this.entries = []; // Last successful local directory list.
    this.dirty = false; // Uncommitted edits survive language changes and failed writes.
    this.busy = false; // No concurrent file operations or editable inputs during commit.
    this.conflict = false; // External edit requires explicit Reload or Save As.
    this.controller = null; // Abortable read/import request; invalidated on leave.
    this.scrollTop = 0; // Virtual viewport offset retained across language/structural renders.
    this.scrollLeft = 0; // Horizontal offset never scales fixed cells down.
    this.preview = false; // Temporary preview inputs are excluded from saved template JSON.
    this.previewValues = null; // Current preview values; reset when structure changes.
    this.dragId = null; // Current native row drag identity; never derived from translated labels.
    this.message = null; // Inline localized validation/save result.
  }
  /** @param {string} id Catalog ID. @param {object} params Safe interpolation data. */
  text(id, params) {
    return this.dependencies.text(id, params);
  }
  /** @param {string} id Action label ID. @param {Function} action Handler; UI errors always remain reviewable. */
  action(id, action) {
    const control = button(this.text(id), () => {
      if (!this.busy) void action();
    }); // Native accessible button, shared styling.
    control.disabled = this.busy;
    control.dataset.action = id;
    return control;
  }
  async open() {
    this.active = true;
    await this.run(async (signal) => {
      // signal limits list loading to this editor lifetime.
      this.entries = (
        await this.dependencies.api("/api/templates/list", undefined, signal)
      ).entries;
    });
  }
  /** Single asynchronous owner; synchronous local edits do not use a request queue.
   * @param {Function} operation Receives the current AbortSignal, never an arbitrary file capability.
   */
  async run(operation) {
    if (this.busy) return;
    this.busy = true;
    this.controller = new AbortController();
    this.dependencies.render();
    try {
      await operation(this.controller.signal);
    } catch (error) {
      // error is a stable core error or sanitized local validation error, no raw file paths.
      if (
        error.code === "TEMPLATE_CHANGED" ||
        (this.source && ["NOT_FOUND", "CONFLICT"].includes(error.code))
      )
        this.conflict = true;
      this.message = error;
      this.dependencies.error(error);
    } finally {
      this.busy = false;
      this.controller = null;
      if (this.active) this.dependencies.render();
    }
  }
  /** @param {object} value Validated opened/imported response. */
  adopt(value) {
    this.draft = structuredClone(value.template);
    this.source = value.id ? { id: value.id, etag: value.etag } : null;
    this.dirty = !value.id;
    this.conflict = false;
    this.preview = false;
    this.previewValues = null;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.message = null;
  }
  async leave() {
    if (this.busy) return;
    if (
      this.dirty &&
      !(await this.dependencies.confirm("template.unsavedTitle", "template.unsavedBody"))
    )
      return;
    if (this.draft) {
      this.draft = null;
      this.source = null;
      this.dirty = false;
      await this.open();
    } else {
      this.active = false;
      this.dependencies.render();
    }
  }
  /** @param {string} id Actual local list handle. */
  async load(id) {
    if (
      this.dirty &&
      !(await this.dependencies.confirm("template.unsavedTitle", "template.unsavedBody"))
    )
      return;
    await this.run(async (signal) =>
      this.adopt(await this.dependencies.api("/api/templates/open", { id }, signal)),
    ); // signal cancels the read on page exit.
  }
  changed() {
    this.dirty = true;
    this.message = null;
    this.previewValues = null;
    const status = document.querySelector(".template-dirty"); // Update text without replacing the focused native input.
    if (status) status.textContent = this.text("template.unsaved");
  }
  /** @param {Function} operation Small reversible structure edit; invalid reference drafts may remain until repaired. */
  edit(operation) {
    try {
      operation();
      this.changed();
      this.dependencies.render();
    } catch (error) {
      this.message = error;
      this.dependencies.error(error);
    } // error does not discard the draft.
  }
  validate() {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(this.draft)).byteLength; // UTF-8 uncompressed bytes, independent of DOM size or escaped transport.
      if (bytes > LIMITS.templateBytes) {
        this.message = {
          textId: "template.size",
          params: { bytes, maximum: LIMITS.templateBytes },
        };
        return false;
      }
      compileTemplate(this.draft);
      this.message = { textId: "template.valid", params: {} };
      return true;
    } catch (error) {
      // error params contain safe zero-based row/column/property/position.
      this.message = error;
      return false;
    }
  }
  /** @param {boolean} saveAs Explicit new-template operation. */
  async save(saveAs = false) {
    if (!this.validate()) {
      this.dependencies.render();
      this.focusError();
      return;
    }
    const creating = saveAs || !this.source; // Separate identity created only by core, never by a display-name change.
    if (
      !creating &&
      !(await this.dependencies.confirm("template.overwriteTitle", "template.overwriteBody"))
    )
      return;
    const name = creating ? await this.filename() : ""; // User-selected safe filename; cancellation makes no request.
    if (creating && name === null) return;
    await this.run(async (signal) => {
      // signal is checked before core commit; a confirmed write is adopted only after success.
      const saved = await this.dependencies.api(
        "/api/templates/save",
        {
          id: creating ? null : this.source.id,
          etag: creating ? null : this.source.etag,
          name,
          template: this.draft,
        },
        signal,
      );
      this.adopt(saved);
      this.message = { textId: "template.saved", params: {} };
    });
  }
  /** Native accessible modal collects a filename; Escape/Cancel never authorizes a write. */
  filename() {
    return new Promise((resolve) => {
      // resolve yields only explicit confirmed text or null.
      const dialog = element("dialog", "dialog"); // Removed on close; owns temporary filename input.
      const label = element("label", "", this.text("template.filename")); // Text label permits long translations.
      const input = element("input"); // No prompt() dependency; fully keyboard testable.
      input.value = this.draft.templateName;
      label.append(input);
      const actions = element("div", "actions"); // Shared wrapping button region.
      actions.append(
        button(this.text("action.cancel"), () => dialog.close("cancel")),
        button(this.text("action.confirm"), () => dialog.close("confirm"), "primary"),
      );
      dialog.append(label, actions);
      dialog.addEventListener(
        "close",
        () => {
          resolve(dialog.returnValue === "confirm" ? input.value : null);
          dialog.remove();
        },
        { once: true },
      );
      document.body.append(dialog);
      dialog.showModal();
      input.focus();
    });
  }
  /** @param {File} file Browser's explicit user-selected file, no filesystem paths are accepted. */
  async importFile(file) {
    if (!file) return;
    if (file.size > LIMITS.templateBytes) {
      this.dependencies.error({
        textId: "template.size",
        params: { bytes: file.size, maximum: LIMITS.templateBytes },
      });
      return;
    }
    await this.run(async (signal) => {
      // signal aborts reading and prevents a late file result from replacing the current view.
      const reader = new FileReader(); // Owned only during this import; freed when promise settles.
      const bytes = await new Promise((resolve, reject) => {
        // resolve returns bounded bytes; reject cancels safely without adopting partial text.
        const cancel = () => reader.abort(); // Import cancellation owner.
        signal.addEventListener("abort", cancel, { once: true });
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject({ textId: "error.IO" });
        reader.onabort = () => reject({ textId: "error.CANCELLED" });
        reader.onloadend = () => signal.removeEventListener("abort", cancel);
        reader.readAsArrayBuffer(file);
      });
      let text; // Strictly decoded selected JSON; invalid UTF-8 reports stable input error.
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw { textId: "error.INVALID", params: {} };
      }
      signal.throwIfAborted();
      this.adopt(
        await this.dependencies.api("/api/templates/import", { name: file.name, text }, signal),
      );
    });
  }
  /** @param {string} labelId Catalog label. @param {HTMLElement} input Native input/select/output. */
  labelled(labelId, input) {
    input.setAttribute("aria-label", this.text(labelId));
    const label = element("label", "template-label", this.text(labelId)); // Each label wraps exactly one native control.
    label.append(input);
    return label;
  }
  view() {
    const section = element("section", this.draft ? "template-editor" : "template-library panel"); // Flexible center row inside existing 16:9 frame.
    section.setAttribute("aria-busy", String(this.busy));
    section.append(
      element("h1", "", this.text(this.draft ? "template.title" : "template.library")),
    );
    if (!this.draft) {
      const list = element("div", "template-list"); // Independent scrolling local file list.
      for (const entry of this.entries) {
        // entry is core-returned local metadata, inserted only as plain text.
        const row = element("div", "template-library-entry");
        row.append(
          element("span", "", entry.name),
          this.action("template.open", () => this.load(entry.id)),
        );
        list.append(row);
      }
      if (!this.entries.length) list.append(element("p", "muted", this.text("template.empty")));
      if (this.message)
        section.append(
          element(
            "p",
            "template-message",
            this.text(this.message.textId ?? "error.INVALID", this.message.params),
          ),
        );
      const picker = element("input"); // Explicit JSON selection, uploaded to own loopback core only.
      picker.type = "file";
      picker.accept = ".json,application/json";
      picker.disabled = this.busy;
      picker.addEventListener("change", () => void this.importFile(picker.files[0]));
      const actions = element("div", "actions"); // Buttons never shrink the list into unreadable cells.
      actions.append(
        this.action("template.new", () => {
          this.adopt({ template: emptyTemplate(() => crypto.randomUUID()) });
          this.dependencies.render();
        }),
        this.action("template.refresh", () => this.open()),
        this.action("template.home", () => this.leave()),
      );
      section.append(
        list,
        this.labelled("template.import", picker),
        actions,
        element("p", "muted", this.text("template.localOnly")),
      );
      return section;
    }
    const name = element("input"); // Template display name has no artificial character limit, only total-byte limit.
    name.value = this.draft.templateName;
    name.disabled = this.busy;
    name.addEventListener("input", () => {
      this.draft.templateName = name.value;
      this.changed();
    });
    const actions = element("div", "actions template-actions"); // Wrapping toolbar outside virtual grid.
    actions.append(
      this.action("template.save", () => this.save()),
      this.action("template.saveAs", () => this.save(true)),
      this.action("template.validate", () => {
        this.validate();
        this.dependencies.render();
        this.focusError();
      }),
      this.action(this.preview ? "template.structure" : "template.preview", () => {
        if (!this.preview && !this.validate()) {
          this.dependencies.render();
          this.focusError();
          return;
        }
        this.preview = !this.preview;
        this.dependencies.render();
      }),
      this.action("template.leave", () => this.leave()),
    );
    const status = element(
      "span",
      "template-dirty",
      this.text(this.dirty ? "template.unsaved" : "template.clean"),
    ); // Live unsaved status, preserved during typing.
    actions.append(status);
    section.append(this.labelled("template.name", name), actions);
    if (this.conflict) {
      const conflict = element("div", "template-conflict"); // Both drafts retained until explicit choice.
      conflict.append(
        element("p", "", this.text("template.changed")),
        this.action("template.reload", () => this.load(this.source.id)),
        this.action("template.saveAs", () => this.save(true)),
      );
      section.append(conflict);
    }
    if (this.message) {
      const message = element(
        "p",
        "template-message",
        this.text(this.message.textId ?? "error.INVALID", this.message.params),
      ); // Safe reason plus separate readable editor location.
      if (Number.isInteger(this.message.params?.row))
        message.append(
          element(
            "span",
            "",
            this.text("template.location", {
              row: this.message.params.row + 1,
              column: (this.message.params.column ?? 0) + 1,
            }),
          ),
        );
      message.setAttribute("role", "status");
      section.append(message);
    }
    if (this.preview) section.append(renderTemplatePreview(this));
    else {
      if (!this.draft.rows.length)
        section.append(
          this.action("template.firstRow", () =>
            this.edit(() => appendRow(this.draft, () => crypto.randomUUID())),
          ),
        );
      section.append(this.grid());
      if (this.draft.rows.length) {
        const add = this.action("template.addRow", () =>
          this.edit(() => appendRow(this.draft, () => crypto.randomUUID())),
        ); // Only at bottom, never between rows.
        add.disabled ||= this.draft.rows.length >= LIMITS.templateRows;
        section.append(add);
      }
    }
    return section;
  }
  /** Virtualize entire logical rows; horizontal overflow retains native fixed column sizes. */
  grid() {
    const viewport = element("div", "template-viewport"); // Owns row scroll position and visible native control lifetime.
    const canvas = element("div", "template-canvas"); // Sized to the full logical document for scrollbars.
    viewport.append(canvas);
    const geometry = rowGeometry(this.draft); // Current paragraph widths/heights, not a second persisted layout.
    canvas.style.width = `${geometry.width}px`;
    canvas.style.height = `${Math.max(geometry.height, TEMPLATE_EDITOR.minimumHeight)}px`;
    const mounted = new Map(); // rowId -> currently mounted row; preserve focused inputs across scroll within a row.
    const paint = () => {
      const low = viewport.scrollTop - TEMPLATE_EDITOR.rowHeight * TEMPLATE_EDITOR.overscan; // Upper overscan edge.
      const high =
        viewport.scrollTop +
        (viewport.clientHeight || TEMPLATE_EDITOR.minimumHeight) +
        TEMPLATE_EDITOR.rowHeight * TEMPLATE_EDITOR.overscan; // Lower overscan edge.
      const visible = new Set(); // IDs needed in this frame.
      for (const [index, layout] of geometry.rows.entries()) {
        // index is logical row location; layout gives fixed pixels and unchanged draft reference.
        if (layout.top + layout.height < low || layout.top > high) continue;
        visible.add(layout.row.rowId);
        if (!mounted.has(layout.row.rowId)) {
          const row = this.rowView(layout, index, geometry.columns); // Native controls only for needed rows.
          canvas.append(row);
          mounted.set(layout.row.rowId, row);
        }
      }
      for (const [id, node] of mounted)
        if (!visible.has(id)) {
          node.remove();
          mounted.delete(id);
        } // id/node retire offscreen DOM only.
    };
    viewport.addEventListener("scroll", () => {
      this.scrollTop = viewport.scrollTop;
      this.scrollLeft = viewport.scrollLeft;
      paint();
    });
    queueMicrotask(() => {
      if (!viewport.isConnected) return;
      viewport.scrollTop = this.scrollTop;
      viewport.scrollLeft = this.scrollLeft;
      paint();
    });
    return viewport;
  }
  /** @param {object} layout Fixed top/height and draft row. @param {number} index Logical row index. @param {number} columns Maximum ordinary width. */
  rowView(layout, index, columns) {
    const row = element("div", "template-row"); // Absolute virtual row with draggable stable identity.
    row.dataset.rowId = layout.row.rowId;
    row.style.top = `${layout.top}px`;
    row.style.height = `${layout.height}px`;
    const handle = button(this.text("template.row", { row: index + 1 }), () => {}); // Arrow handle supports native drag and Alt+Arrow keyboard sorting.
    handle.draggable = !this.busy;
    handle.title = this.text("template.drag");
    handle.className = "template-handle";
    handle.addEventListener("dragstart", (event) => {
      this.dragId = layout.row.rowId;
      event.dataTransfer.setData("text/plain", this.dragId);
    }); // event carries only an internal ID.
    handle.addEventListener("dragend", () => {
      this.dragId = null;
    });
    handle.addEventListener("keydown", (event) => {
      // event provides equivalent keyboard access to the same move operation.
      if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const target = this.draft.rows[index + (event.key === "ArrowUp" ? -1 : 1)]; // Adjacent logical row, bounded by array.
      if (target) this.edit(() => moveRow(this.draft, layout.row.rowId, target.rowId));
    });
    row.addEventListener("dragover", (event) => {
      if (this.dragId && !this.busy) event.preventDefault();
    }); // event admits only this editor's live drag.
    row.addEventListener("drop", (event) => {
      event.preventDefault();
      if (this.dragId && !this.busy)
        this.edit(() => moveRow(this.draft, this.dragId, layout.row.rowId));
      this.dragId = null;
    }); // event never accepts external data as a template.
    row.append(handle);
    for (const [columnIndex, field] of layout.row.columns.entries()) {
      // columnIndex locates one field, field keeps its stable reference identity.
      const cell = renderTemplateField(this, layout.row, field, index, columnIndex); // Independently scrollable fixed cell.
      if (field.type === "paragraph")
        cell.style.width = `${columns * (TEMPLATE_EDITOR.columnWidth + TEMPLATE_EDITOR.columnActionWidth) - TEMPLATE_EDITOR.columnActionWidth}px`;
      row.append(cell);
      const add = this.action("template.addColumn", () =>
        this.edit(() => appendColumn(layout.row, columnIndex, () => crypto.randomUUID())),
      ); // One + after every ordinary column.
      add.className = "template-add-column";
      add.disabled ||= field.type === "paragraph" || layout.row.columns.length >= LIMITS.rowColumns;
      row.append(add);
    }
    return row;
  }
  focusError() {
    const location = this.message?.params; // Only schema/compiler-provided indices select a field.
    if (!Number.isInteger(location?.row) || !this.draft.rows[location.row]) return;
    const geometry = rowGeometry(this.draft); // Absolute virtual position for the erroneous logical row.
    const viewport = document.querySelector(".template-viewport"); // Current attached editor viewport.
    if (!viewport) return;
    viewport.scrollTop = geometry.rows[location.row].top;
    viewport.scrollLeft =
      (location.column ?? 0) * (TEMPLATE_EDITOR.columnWidth + TEMPLATE_EDITOR.columnActionWidth);
    viewport.dispatchEvent(new Event("scroll"));
    const cell = viewport.querySelector(
      `[data-row="${location.row}"][data-column="${location.column ?? 0}"]`,
    ); // Indices are trusted integers, never selectors from field text.
    const input = cell?.querySelector(
      `[data-property="${["title", "formula", "checkedFormula", "uncheckedFormula", "rollFormula", "heightRows", "checkboxCount"].includes(location.property) ? location.property : "title"}"]`,
    ); // Closed property allow-list.
    input?.focus();
    if (typeof input?.setSelectionRange === "function" && Number.isInteger(location.position))
      input.setSelectionRange(location.position, location.position + 1);
  }
  dispose() {
    this.controller?.abort();
  }
}
