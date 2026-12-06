import { element, button } from "/components.mjs";
import { exportPanelEntries } from "/exports.mjs";

/** PL-only material view; the room-scoped SaveWork also serves direct card saves. */
export class ExportsUI {
  /** @param {object} options Shared room/text callbacks and sole save-work owner. */
  constructor(options) {
    this.options = options; // Presentation callbacks; no request lifetime belongs to this panel.
    this.root = null; // Current translated panel; may be detached while its job continues.
    this.selection = null; // Material choice, independent of the in-flight job target.
    this.tag = null; // Choice fingerprint avoids unrelated select/DOM replacement.
  }
  panel() {
    this.root = element("section", "exports-panel");
    const selector = element("select"); // Current authorized non-card choices only.
    selector.dataset.exportChoice = "";
    selector.setAttribute("aria-label", this.options.text("export.choice"));
    selector.addEventListener("change", () => {
      this.selection = selector.value;
      this.paint();
    });
    const start = button(
      this.options.text("export.save"),
      () => void this.options.work.saveMaterial(this.selection),
    ); // Explicit material click starts one core-owned save.
    start.dataset.exportSave = "";
    const cancel = button(this.options.text("action.cancel"), () => this.options.work.cancel()); // Cancels the displayed active job, including a card job.
    cancel.dataset.exportCancel = "";
    const progress = element("progress"); // Real receive counts shared with the active target.
    progress.dataset.exportProgress = "";
    const status = element("p", "notification"); // Full target label prevents confusing a card job with the selected material.
    status.dataset.exportStatus = "";
    status.setAttribute("role", "status");
    const label = element("p", "small"); // Selected material remains separate from current job feedback.
    label.dataset.exportLabel = "";
    this.root.append(
      element("h2", "", this.options.text("export.title")),
      element("p", "small", this.options.text("export.materialScope")),
      element("p", "small", this.options.text("export.sanitized")),
      selector,
      label,
      start,
      cancel,
      progress,
      status,
    );
    this.tag = null;
    this.paint();
    return this.root;
  }
  paint() {
    if (!this.root) return;
    const entries = exportPanelEntries(
      this.options.room().snapshot?.projection,
      this.options.room().role,
    ); // UI-only filtering cannot remove card authorization.
    const tag = JSON.stringify(entries); // Only actual choice changes rebuild the selector.
    const selector = this.root.querySelector("[data-export-choice]"); // Current language panel's native selection.
    if (tag !== this.tag) {
      this.tag = tag;
      selector.replaceChildren();
      for (const entry of entries) {
        // entry carries only safe metadata; the core revalidates originals and access.
        const option = element(
          "option",
          "",
          `${this.options.text(`export.${entry.input.kind}`)} · ${entry.label}`,
        ); // Localized kind and full item label.
        option.value = `${entry.input.kind}:${entry.input.id}`;
        selector.append(option);
      }
    }
    if (!entries.some((entry) => `${entry.input.kind}:${entry.input.id}` === this.selection))
      this.selection = selector.options[0]?.value ?? null; // entry fallback changes only the idle material choice, never the job.
    const work = this.options.work; // Shared busy/target/result owner survives panel switching.
    selector.value = this.selection ?? "";
    selector.disabled = Boolean(work.controller);
    this.root.querySelector("[data-export-label]").textContent =
      selector.selectedOptions[0]?.textContent ?? this.options.text("export.empty");
    this.root.querySelector("[data-export-save]").disabled =
      !this.selection || Boolean(work.controller);
    this.root.querySelector("[data-export-cancel]").disabled = !work.controller || !work.target;
    const progress = this.root.querySelector("progress"); // No simulated network progress for GM or canceled/obsolete jobs.
    progress.max = work.status?.total || 1;
    progress.value = work.status?.completed || 0;
    const feedback = work.feedback(); // Sanitized ID/params, translated on each actual view update.
    this.root.querySelector("[data-export-status]").textContent =
      work.target && feedback
        ? `${this.options.text(`export.${work.target.input.kind}`)} · ${work.target.label} — ${this.options.text(feedback.textId, feedback.params)}`
        : "";
  }
}
