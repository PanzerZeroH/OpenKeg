import { element, button } from "/components.mjs";
import { SECURITY } from "/security-policy.mjs";

/** Local incidents survive room teardown; one native modal aggregates a continuing flood. */
export class SecurityUI {
  /** @param {object} options Local API and catalog-backed text callbacks. */
  constructor(options) {
    this.options = options;
    this.dialog = null;
    this.count = null; // Detached from scene/workspace rendering.
    this.revision = 0;
    this.dismissedAt = -Infinity;
    this.cooldownMs = SECURITY.popupCooldownMs; // Shared policy prevents focus-stealing loops after acknowledgement.
  }
  /** @param {object} state Authenticated local-core incident counters, no remote strings. */
  observe(state) {
    if (!state?.pending) return;
    this.revision = Math.max(this.revision, state.revision);
    if (this.dialog?.open) {
      this.count.textContent = this.options.text("security.count", { count: state.count });
      return;
    }
    if (performance.now() - this.dismissedAt < this.cooldownMs) return;
    this.dialog?.remove();
    const dialog = element("dialog", "dialog security-dialog"); // Native modal provides focus containment and Escape handling.
    dialog.dataset.sizePolicy = "explicit"; // Content-sized new modal does not inherit legacy doubled panel geometry.
    const title = element("h2", "", this.options.text("security.title")); // Catalog only, never peer names or rejected bytes.
    title.id = "security-dialog-title";
    dialog.setAttribute("aria-labelledby", title.id);
    this.count = element("p", "", this.options.text("security.count", { count: state.count }));
    const acknowledge = () => {
      const revision = this.revision; // Acknowledge only the newest summary actually visible in this dialog.
      this.dismissedAt = performance.now();
      dialog.close();
      void this.options.api("/api/room/security-ack", { revision }).catch(this.options.error);
    }; // Error feedback is sanitized by the shared API adapter.
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      acknowledge();
    }); // event is the local Escape request.
    dialog.append(
      title,
      element("p", "", this.options.text("security.body")),
      this.count,
      button(this.options.text("security.ack"), acknowledge),
    );
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
  }
}
