import { element, button, disclosure } from "./components.mjs";

/** Metadata polling interval in milliseconds; mounted panel owns the single timer. */
const POLL_MS = 500;
/** Complete-backup controls use native streaming upload/download; private content never enters browser storage. */
export class BackupsUI {
  /** @param {object} options Existing authorized API and live unique-catalog accessor. */
  constructor(options) {
    this.options = options; // Shared translation and authenticated small-intent API.
    this.root = null; // Current sidebar panel, recreated on language/tab changes.
    this.controller = new AbortController(); // Native upload/export request owner.
    this.timer = null; // One metadata poll while mounted.
    this.identity = null; // World identity invalidates late UI receipts on reset/leave.
    this.busy = false; // Immediate click lock before core metadata catches up.
    this.status = null; // Bounded safe core progress only.
    this.error = null; // Current sanitized error, including approved missing-ID list.
    this.last = null; // Verified successful import/export receipt.
    window.addEventListener("pagehide", () => {
      clearTimeout(this.timer);
      this.controller.abort();
    });
  }
  /** @param {object} room Actual local room projection, never a requested role. */
  observe(room) {
    const identity = room.role === "gm" ? room.snapshot?.projection.worldId : null; // PL has no file capability.
    if (identity !== this.identity) {
      this.controller.abort();
      this.controller = new AbortController();
      clearTimeout(this.timer);
      this.identity = identity;
      this.root = null;
      this.busy = false;
      this.error = null;
      this.last = null;
    }
  }
  panel() {
    clearTimeout(this.timer);
    const text = this.options.text; // Live language, no duplicate text table.
    const root = element("section", "save-panel"); // Existing scrollable left sidebar styling.
    this.root = root;
    root.dataset.backupPanel = "";
    const exportButton = button(text("backup.export"), () => void this.perform(), "primary"); // Current committed state -> complete verified file.
    exportButton.dataset.backupExport = "";
    const input = element("input"); // Explicit local selection; browser never sends a filesystem path.
    input.type = "file";
    input.accept = ".trpgbackup";
    input.dataset.backupImport = "";
    input.setAttribute("aria-label", text("backup.import"));
    input.addEventListener("change", () => {
      if (input.files[0]) void this.perform(input.files[0]);
    });
    const label = element("label", "", text("backup.import")); // Native associated chooser with wrapping label.
    label.append(input);
    const cancel = button(text("action.cancel"), () => void this.cancel()); // Cancel staged work; completed publications remain valid.
    cancel.dataset.backupCancel = "";
    const progress = element("progress"); // Actual core bytes, no fake timer progress.
    progress.dataset.backupProgress = "";
    progress.setAttribute("aria-label", text("backup.progress"));
    const status = element("p", "small"); // Text always wraps long IDs/translations within panel.
    status.dataset.backupStatus = "";
    status.setAttribute("role", "status");
    const missing = disclosure(text("help.missingFiles"), element("p")); // Missing IDs are text-only diagnostics, not an ever-growing status paragraph.
    missing.dataset.backupMissing = "";
    const openSaves = button(text("backup.openSaves"), () => this.options.openSaves()); // Successful imports navigate to the actual load panel on explicit request.
    openSaves.dataset.backupOpenSaves = "";
    const download = element("a", ""); // Native browser save path/streaming; never fetch(...).blob() for large files.
    download.dataset.backupDownload = "";
    download.textContent = text("backup.download");
    root.append(
      element("h2", "", text("backup.title")),
      element("p", "small", text("backup.scope")),
      exportButton,
      label,
      cancel,
      progress,
      status,
      missing,
      download,
      openSaves,
      element("p", "warning", text("backup.privacy")),
      element("p", "small", text("backup.loadHint")),
    );
    this.paint();
    queueMicrotask(() => void this.refresh());
    return root;
  }
  paint() {
    if (!this.root) return;
    const busy = this.busy || this.status?.busy; // Local request or shared core save/import/load lock.
    for (const control of this.root.querySelectorAll("[data-backup-export],[data-backup-import]"))
      control.disabled = !this.identity || busy; // control is a mutation entry point.
    this.root.querySelector("[data-backup-cancel]").disabled = !busy;
    const progress = this.root.querySelector("progress"); // Native max/value reflect real completed bytes.
    progress.max = this.status?.total || 1;
    progress.value = this.status?.completed || 0;
    const error = this.error || this.status?.error; // A failed/cancelled job never displays success.
    const missing = this.root.querySelector("[data-backup-missing]"); // Stable disclosure retains expansion during progress/status polling.
    missing.hidden = error?.textId !== "error.BACKUP_MISSING";
    const missingIds = missing.hidden ? "" : (error.params?.ids ?? ""); // Stable content must not destroy a user's ID selection during polling.
    if (missing.lastElementChild.textContent !== missingIds)
      missing.lastElementChild.textContent = missingIds;
    this.root.querySelector("[data-backup-open-saves]").hidden = !this.last?.kind || busy;
    this.root.querySelector("[data-backup-status]").textContent = error
      ? this.options.text(error.textId ?? "error.IO", error.params)
      : busy
        ? this.options.text("backup.working", {
            bytes: this.status?.completed ?? 0,
            total: this.status?.total ?? 0,
          })
        : this.last
          ? this.options.text(this.last.kind ? "backup.imported" : "backup.exported", {
              name: this.last.name,
            })
          : "";
    const download = this.root.querySelector("[data-backup-download]"); // Only complete export receipts enable a link.
    download.hidden = !this.last || Boolean(this.last.kind);
    if (!download.hidden) download.href = `/api/backups/file/${this.last.name}`;
  }
  async refresh() {
    clearTimeout(this.timer);
    const root = this.root; // Late poll must not update another language/world panel.
    if (!root?.isConnected || !this.identity) return;
    try {
      const status = await this.options.api("/api/backups/state"); // Small metadata, no originals or card values.
      if (root !== this.root) return;
      this.status = status;
      this.paint();
    } catch (error) {
      if (root === this.root) {
        this.error = error;
        this.paint();
      }
    } // error is already sanitized by shared API.
    if (root === this.root && root.isConnected)
      this.timer = setTimeout(() => void this.refresh(), POLL_MS);
  }
  /** @param {File|undefined} file Explicit input; undefined selects current-state export. */
  async perform(file) {
    if (this.busy) return;
    const identity = this.identity; // Reject late responses following lifecycle reset.
    const controller = this.controller; // Captured request lifetime, independent of later replacement controller.
    this.busy = true;
    this.error = null;
    this.last = null;
    this.paint();
    try {
      let result; // Verified publication receipt, assigned only after HTTP success.
      if (file) {
        const upload = await this.options.api(
          "/api/backups/upload/start",
          { bytes: file.size },
          controller.signal,
        ); // One bounded local upload session, held only in page memory.
        for (let offset = 0; offset < file.size; offset += upload.chunkBytes) {
          // offset is an exact byte cursor; bounded requests preserve the existing HTTP deadlines even for multi-GiB selections.
          const response = await fetch("/api/backups/upload/chunk", {
            method: "POST",
            headers: {
              "X-TRPG-Request": "1",
              "X-Backup-Token": upload.token,
              "X-Backup-Offset": String(offset),
              "Content-Type": "application/octet-stream",
            },
            body: file.slice(offset, offset + upload.chunkBytes),
            signal: controller.signal,
          }); // Native slices avoid whole-file base64/Blob allocation.
          const receipt = await response.json(); // Small exact byte acknowledgement.
          if (!response.ok) throw receipt.error;
        }
        result = await this.options.api(
          "/api/backups/upload/finish",
          { token: upload.token },
          controller.signal,
        );
      } else result = await this.options.api("/api/backups/export", {}, controller.signal);
      if (identity === this.identity && !controller.signal.aborted) this.last = result;
    } catch (error) {
      // Browser AbortError becomes the same catalog error as explicit core cancellation.
      if (identity === this.identity)
        this.error = controller.signal.aborted ? { textId: "error.CANCELLED" } : error;
    } finally {
      if (identity === this.identity) {
        this.busy = false;
        this.paint();
        void this.refresh();
      }
    }
  }
  async cancel() {
    this.controller.abort();
    this.controller = new AbortController();
    try {
      await this.options.api("/api/backups/cancel", {});
    } catch (error) {
      this.error = error;
    } // error is safe core metadata.
    void this.refresh();
  }
}
