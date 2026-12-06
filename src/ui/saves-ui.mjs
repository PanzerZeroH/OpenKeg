import { element, button, confirmDialog, disclosure } from "/components.mjs";
import { LIMITS } from "/limits.mjs";
import { SAVE } from "/save-policy.mjs";

/** GM file operations use core receipts; loading requires validated selection and an explicit impact confirmation. */
export class SavesUI {
  /** @param {object} options Existing API, translator, preferences and room providers. */
  constructor(options) {
    this.options = options; // No direct filesystem or room authority in the browser.
    this.kind = "manual"; // Local list selection only.
    this.page = 0; // Bounded paging, not persisted with the room.
    this.identity = null; // Room world lifetime for stale reply rejection.
    this.request = 0; // Latest list request sequence.
    this.saving = false; // Local in-flight manual click, prevents double submission before polling.
    this.configuring = false; // Serialize settings changes while controls are disabled.
    this.preferenceDraft = null; // Keep native toggle/selection stable until its atomic save is acknowledged.
    this.error = null; // Last current UI/network error.
    this.status = null; // Core-only job status/last successful receipt.
    this.root = null; // Current rendered panel, replaced on tab/language changes.
    this.selected = null; // Selected opaque file handle within this local directory/page.
    this.loading = false; // Covers validation, confirmation and recovery, never a simulated success state.
  }
  /** @param {object} room Local room projection with GM-only save status. */
  observe(room) {
    const identity = room.role === "gm" ? room.snapshot?.projection.worldId : null; // PL never polls the file service.
    if (identity !== this.identity) {
      this.identity = identity;
      this.request++;
      this.saving = false;
      this.loading = false;
      this.selected = null;
      this.error = null;
      this.page = 0;
      this.root = null;
    }
    const changed = JSON.stringify(this.status) !== JSON.stringify(room.saves); // Small status only, no world serialization.
    if (
      room.saves?.last &&
      !room.saves.error &&
      JSON.stringify(room.saves.last) !== JSON.stringify(this.status?.last)
    )
      this.error = null; // Later success clears an earlier cancelled/failed save notice.
    this.status = room.saves;
    if (changed && this.root?.isConnected) void this.refresh();
    this.paint();
  }
  panel() {
    const text = this.options.text; // Live unique-catalog accessor.
    const root = element("section", "save-panel"); // Independent scroll within the existing left panel.
    root.dataset.savePanel = "";
    this.root = root;
    root.append(element("h2", "", text("save.title")), element("p", "small", text("save.scope")));
    const manual = button(text("save.manual"), () => void this.manual(), "primary"); // Explicit core-backed save.
    manual.dataset.saveManual = "";
    const cancel = button(text("action.cancel"), () => void this.cancel()); // Cancels only a pending write; no file deletion.
    cancel.dataset.saveCancel = "";
    const enabled = element("input"); // Local autosave toggle.
    enabled.type = "checkbox";
    enabled.dataset.saveEnabled = "";
    const label = element("label", "checkline", text("save.enabled")); // Native accessible checkbox association.
    label.prepend(enabled);
    const interval = element("select"); // Fixed allowed minute values, no arbitrary interval.
    interval.dataset.saveInterval = "";
    interval.setAttribute("aria-label", text("save.interval"));
    for (const minutes of LIMITS.autosaveMinutes) {
      // minutes is one of the original specification's three choices.
      const option = element("option", "", text("save.minutes", { minutes })); // Translated value label.
      option.value = String(minutes);
      interval.append(option);
    }
    enabled.addEventListener(
      "change",
      () => void this.configure(enabled.checked, Number(interval.value)),
    );
    interval.addEventListener(
      "change",
      () => void this.configure(enabled.checked, Number(interval.value)),
    );
    const status = element("p", "small"); // Persistent job/error text, independent of list refresh.
    status.dataset.saveStatus = "";
    status.setAttribute("role", "status");
    const kind = element("select"); // Manual and automatic directories are visibly separate.
    kind.dataset.saveKind = "";
    kind.setAttribute("aria-label", text("save.files"));
    for (const value of ["manual", "automatic", "recovery"]) {
      // value chooses one fixed namespace; no arbitrary filesystem input.
      const option = element("option", "", text(`save.${value}Files`)); // Catalog-backed directory label.
      option.value = value;
      kind.append(option);
    }
    kind.value = this.kind;
    kind.addEventListener("change", () => {
      this.kind = kind.value;
      this.page = 0;
      this.selected = null;
      void this.refresh();
    });
    const list = element("div", "save-list"); // Plain text receipts only, no untrusted HTML.
    list.dataset.saveList = "";
    const previous = button(text("save.previous"), () => {
      this.page--;
      void this.refresh();
    }); // Previous bounded list page.
    previous.dataset.savePrevious = "";
    const next = button(text("save.next"), () => {
      this.page++;
      void this.refresh();
    }); // Next bounded list page.
    next.dataset.saveNext = "";
    const load = button(text("save.load"), () => void this.load(), "primary"); // Explicit selected-file load; recovery uses the same verified flow.
    load.dataset.saveLoad = "";
    root.append(
      manual,
      cancel,
      label,
      interval,
      element("p", "small", text("save.retention")),
      status,
      kind,
      list,
      previous,
      next,
      load,
      disclosure(text("help.recovery"), element("p", "small", text("save.recoveryScope"))),
    );
    this.paint();
    void this.refresh();
    return root;
  }
  paint() {
    if (!this.root) return;
    const settings = this.preferenceDraft ?? this.options.preferences(); // Active native change or last confirmed preferences.
    const busy = this.saving || this.loading || this.status?.busy; // Authoritative work or immediate click lock.
    this.root.querySelector("[data-save-manual]").disabled = !this.identity || busy;
    this.root.querySelector("[data-save-cancel]").disabled = !busy;
    this.root.querySelector("[data-save-load]").disabled = !this.selected || !this.identity || busy;
    this.root.querySelector("[data-save-kind]").disabled = busy;
    this.root.querySelector("[data-save-enabled]").checked = settings.autosave;
    this.root.querySelector("[data-save-enabled]").disabled = this.configuring;
    this.root.querySelector("[data-save-interval]").value = String(settings.autosaveMinutes);
    this.root.querySelector("[data-save-interval]").disabled =
      this.configuring || !settings.autosave;
    const error = this.error || this.status?.error; // Never claim success after a failed operation.
    this.root.querySelector("[data-save-status]").textContent = error
      ? this.options.text(error.textId ?? "error.IO", error.params)
      : busy
        ? this.options.text(this.loading ? "save.loading" : "save.writing")
        : this.status?.last
          ? this.options.text("save.saved", { bytes: this.status.last.bytes })
          : "";
  }
  async refresh() {
    if (!this.identity || !this.root) return;
    const request = ++this.request; // Protect against out-of-order tab/page/world replies.
    const root = this.root; // Captured DOM lifetime.
    try {
      const result = await this.options.api("/api/saves/list", {
        kind: this.kind,
        page: this.page,
      }); // Only file metadata crosses local API.
      if (request !== this.request || root !== this.root) return;
      const list = root.querySelector("[data-save-list]"); // Update rows without replacing native settings controls/focus.
      list.replaceChildren();
      for (const entry of result.entries) {
        // entry contains only safe generated filename, byte count and filesystem timestamp.
        const row = button(
          `${new Date(entry.modified).toLocaleString()} · ${entry.name} · ${this.options.text("save.bytes", { bytes: entry.bytes })}`,
          () => {
            this.selected = entry.name;
            for (const control of list.querySelectorAll("[data-save-entry]"))
              control.setAttribute(
                "aria-pressed",
                String(control.dataset.saveEntry === this.selected),
              ); // control reflects selection without changing file contents.
            this.paint();
          },
          "save-entry",
        ); // File metadata remains textContent, never HTML.
        row.dataset.saveEntry = entry.name;
        row.setAttribute("aria-pressed", String(entry.name === this.selected));
        list.append(row);
      }
      if (!result.entries.length)
        list.append(element("p", "small", this.options.text("save.empty")));
      if (!result.entries.some((entry) => entry.name === this.selected)) this.selected = null; // entry invalidates an automatic slot/page selection after it disappears.
      root.querySelector("[data-save-previous]").disabled = this.page === 0;
      root.querySelector("[data-save-next]").disabled =
        (this.page + 1) * SAVE.pageSize >= result.total;
      this.paint();
    } catch (error) {
      // error is sanitized by the local API, and never applied to an abandoned panel.
      if (request === this.request && root === this.root) {
        this.error = error;
        this.paint();
      }
    }
  }
  async manual() {
    if (this.saving || this.status?.busy) return;
    const identity = this.identity; // Ignore completions from a departed/reset world.
    this.saving = true;
    this.error = null;
    this.paint();
    try {
      const result = await this.options.api("/api/saves/manual", {}); // Success only after verified atomic publication.
      if (identity === this.identity)
        this.status = { ...this.status, last: result.saved, error: null, busy: false };
    } catch (error) {
      if (identity === this.identity) this.error = error; // error is a stable public failure.
    } finally {
      if (identity === this.identity) {
        this.saving = false;
        this.paint();
        void this.refresh();
      }
    }
  }
  async cancel() {
    try {
      await this.options.api("/api/saves/cancel", {});
    } catch (error) {
      this.error = error;
      this.paint();
    } // error is local cancellation failure.
  }
  async load() {
    if (!this.selected || this.loading || this.status?.busy) return;
    const identity = this.identity; // Every async completion must belong to the same visible world.
    let prepared; // Only this token can discard this dialog's candidate.
    this.loading = true;
    this.error = null;
    this.paint();
    try {
      prepared = await this.options.api("/api/saves/prepare", {
        kind: this.kind,
        name: this.selected,
      });
      if (identity !== this.identity) return;
      const missing = [...prepared.warnings.map((item) => item.assetId), ...prepared.missingIcons]; // item/missing contain only sanitized asset identities, never paths or card contents.
      const diagnostics = [
        element("p", "small", prepared.name),
        element("p", "small", this.options.text("save.missingImages", { count: missing.length })),
      ]; // File identity/count stay visible; long missing-ID lists are optional, separately scrollable.
      if (missing.length)
        diagnostics.push(
          disclosure(this.options.text("help.missingFiles"), element("p", "", missing.join("\n"))),
        );
      const confirmed = await confirmDialog(
        this.options,
        "save.load",
        "save.loadImpact",
        diagnostics,
      ); // id resolves through the sole catalog; the native modal traps focus and Escape cancels.
      if (!confirmed || identity !== this.identity) return;
      await this.options.api("/api/saves/commit", { token: prepared.token });
    } catch (error) {
      if (identity === this.identity) this.error = error; // Stable validation/recovery failures preserve the current room.
    } finally {
      if (prepared) {
        try {
          await this.options.api("/api/saves/discard", { token: prepared.token });
        } catch (error) {
          if (identity === this.identity) this.error ??= error;
        } // Leaving the room can revoke the discard request.
      }
      if (identity === this.identity) {
        this.loading = false;
        this.paint();
        void this.refresh();
      }
    }
  }
  /** @param {boolean} autosave Toggle value. @param {number} autosaveMinutes Fixed minute choice. */
  async configure(autosave, autosaveMinutes) {
    this.configuring = true;
    this.preferenceDraft = { autosave, autosaveMinutes };
    this.paint();
    try {
      await this.options.configure({ autosave, autosaveMinutes });
      this.error = null;
    } catch (error) {
      this.error = error;
    } finally {
      // Failed disk write keeps last confirmed settings.
      this.configuring = false;
      this.preferenceDraft = null;
      this.paint();
    }
  }
}
