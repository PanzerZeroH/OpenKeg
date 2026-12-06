import { element, button, messageBody } from "/components.mjs";

/** Optional GM help. Draft settings live only in this page and apply to the next room creation. */
export class NetworkGuide {
  /** @param {Function} text Shared catalog translation callback. */
  constructor(text) {
    this.text = text; // Single application catalog, including newly added languages.
    this.reset();
  }
  /** Room close or changing entrance discards all optional settings, never persisting IPs. */
  reset() {
    this.open = false; // No automatic help opening, even after network failure.
    this.enabled = false; // Default room creation remains automatic.
    this.host = ""; // User-entered public address, no URL or password.
    this.port = ""; // External TCP forwarding port, validated by the core.
    this.localPort = ""; // Fixed local TCP port for a manually configured router rule.
  }
  /** Return only explicit opt-in settings; closing the help alone does not silently disable them. */
  configuration() {
    return this.enabled
      ? {
          manualNetwork: {
            host: this.host.trim(),
            port: Number(this.port),
            localPort: Number(this.localPort),
          },
        }
      : {};
  }
  /** @param {object|null} network Active GM diagnostics; null means pre-creation form.
   * @param {boolean} busy Room creation/closure prevents editing settings in flight. */
  view(network = null, busy = false) {
    const section = element("section", "network-guide"); // Self-contained optional UI, not a remote room command.
    const content = element("div", "network-guide-content"); // Hidden until a deliberate button press.
    content.id = "network-guide-content";
    content.hidden = !this.open;
    const toggle = button(this.text("network.guide.open"), () => {
      this.open = !this.open;
      content.hidden = !this.open;
      toggle.setAttribute("aria-expanded", String(this.open));
    }); // Native keyboard control retains focus and does not recreate the room form.
    toggle.setAttribute("aria-controls", content.id);
    toggle.setAttribute("aria-expanded", String(this.open));
    const status = element("p", "muted"); // Visible only when manual mode was deliberately enabled.
    status.textContent = this.text("network.guide.enabled");
    status.hidden = !this.enabled || Boolean(network);
    section.append(toggle, status, content);
    for (const key of ["intro", "check", "router", "isp", "limits"]) {
      // key selects a plain-language step from the single catalog.
      content.append(messageBody(this.text(`network.guide.${key}`)));
    }
    if (network) {
      content.append(element("h4", "", this.text("network.guide.current")));
      for (const family of ["ipv4", "ipv6"]) {
        // family reflects published endpoint presence, never a claim that internet tests passed.
        content.append(
          element(
            "p",
            "",
            this.text(`network.guide.${family}.${network[family] ?? "no_public_candidate"}`),
          ),
        );
      }
      content.append(
        element("p", "", this.text("network.guide.localPort", { port: network.localPort })),
      );
      for (const candidate of network.localCandidates ?? []) {
        // candidate is sanitized OS metadata visible only to the local GM.
        content.append(element("p", "connection-address", `${candidate.host} : ${candidate.port}`));
      }
      if (network.manual)
        content.append(
          element(
            "p",
            "",
            this.text("network.guide.manualActive", {
              host: network.manual.host,
              port: network.manual.port,
            }),
          ),
        );
      content.append(messageBody(this.text("network.guide.reopen")));
    } else {
      const label = element("label", "room-field network-manual-toggle"); // Explicit opt-in keeps ordinary hosting unchanged.
      const enabled = element("input"); // Native checkbox, not an inferred flag from filled fields.
      enabled.type = "checkbox";
      enabled.checked = this.enabled;
      enabled.disabled = busy;
      enabled.dataset.field = "manualEnabled";
      label.append(enabled, element("span", "", this.text("network.guide.useManual")));
      content.append(label, messageBody(this.text("network.guide.manualHelp")));
      const inputs = []; // Related controls update without losing draft values or keyboard focus.
      for (const key of ["host", "localPort", "port"]) {
        // key maps a translated field to page-memory state; core validates the complete object.
        const field = element("label", "room-field", this.text(`network.guide.field.${key}`));
        const input = element("input"); // Text input prevents native number controls from silently rounding ports.
        input.value = this[key];
        input.type = "text";
        input.inputMode = key === "host" ? "text" : "numeric";
        input.maxLength = key === "host" ? 45 : 5; // Maximum literal IPv6 / decimal TCP port display lengths.
        input.autocomplete = "off";
        input.spellcheck = false;
        input.dataset.field = `manual-${key}`;
        input.disabled = busy || !this.enabled;
        input.addEventListener("input", () => {
          this[key] = input.value;
        });
        inputs.push(input);
        field.append(input);
        content.append(field);
      }
      enabled.addEventListener("change", () => {
        this.enabled = enabled.checked;
        status.hidden = !this.enabled;
        for (const input of inputs) input.disabled = busy || !this.enabled; // input retains an ignored draft when automatic mode is selected.
      });
    }
    content.append(
      messageBody(this.text("network.guide.cleanup")),
      button(this.text("network.guide.close"), () => {
        this.open = false;
        content.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        toggle.focus();
      }),
    );
    return section;
  }
}
