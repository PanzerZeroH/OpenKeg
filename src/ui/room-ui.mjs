import { element, button, panel, disclosure, messageBody } from "/components.mjs";
import { NetworkGuide } from "/network-guide.mjs";

/** Transient form state stays in page memory; never localStorage/sessionStorage/logs. */
export class RoomUI {
  /** @param {object} hooks api, text, update, render, error and enter callbacks owned by app shell. */
  constructor(hooks) {
    this.hooks = hooks; // Shared API/translator; no second translation catalog.
    this.guide = new NetworkGuide(hooks.text); // Optional local-only manual forwarding and plain-language help.
    this.mode = null; // host/join form or homepage.
    this.password = "";
    this.code = "";
    this.displayName = ""; // Unsaved form values survive failures/language changes.
    this.visible = false; // Password always initially hidden on either entrance.
    this.busy = false; // Prevent duplicate submit while preserving cancellation.
    this.notice = null; // Stable status ID retained through language changes.
    this.ended = false; // PL disconnect acknowledgement; no old scene/resource survives this screen.
  }
  /** @param {string} mode Selected entrance, not authority. */
  open(mode) {
    if (mode !== this.mode) this.guide.reset();
    this.mode = mode;
    this.visible = false;
    this.notice = null;
    this.hooks.render();
  }
  /** @param {string} id Label ID. @param {string} key Form field. @param {string} type Native input type. */
  field(id, key, type = "text") {
    const label = element("label", "room-field", this.hooks.text(id)); // Accessible wrapped label.
    const input = element("input"); // Native keyboard/paste semantics; no DOM HTML injection.
    input.type = type;
    input.value = this[key];
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dataset.field = key;
    input.disabled = this.busy;
    input.addEventListener("input", () => {
      this[key] = input.value;
    });
    label.append(input);
    return label;
  }
  /** @param {object} room Authenticated local-core state. */
  view(room) {
    const container = element("section", "room-page"); // Internal scrolling keeps 16:9 and readable text.
    const card = panel(this.hooks.text(`menu.${this.mode ?? "host"}`)); // Same parchment component as main shell.
    if (this.ended) {
      card.dataset.roomEnded = "true";
      card.append(
        element("p", "notification", this.hooks.text("sceneLoad.ended")),
        button(this.hooks.text("action.confirm"), () => {
          this.ended = false;
          this.hooks.render();
        }),
      );
      container.append(card);
      return container;
    }
    if (room.phase === "hosting") {
      card.append(element("p", "", this.hooks.text("room.created")));
      const label = element("label", "room-field", this.hooks.text("room.code")); // Full code is selectable even without clipboard permission.
      const code = element("textarea", "connection-code"); // Continuous code wraps without clipping.
      code.value = room.code;
      code.readOnly = true;
      code.dataset.field = "connectionCode";
      label.append(code);
      card.append(label);
      card.append(
        button(this.hooks.text("room.copy"), async () => {
          try {
            await navigator.clipboard.writeText(room.code);
            this.notice = "room.copied";
          } catch {
            code.focus();
            code.select();
            this.notice = "room.copyManual";
          }
          this.hooks.render();
        }),
        button(this.hooks.text("room.enter"), () => this.hooks.enter()),
      );
      card.append(element("p", "muted", this.hooks.text("room.privacy")));
      if (room.network) card.append(this.networkView(room.network));
    } else {
      if (this.mode === "join")
        card.append(
          this.field("room.code", "code"),
          this.field("room.name", "displayName"),
          element("p", "muted", this.hooks.text("room.nameHelp")),
        );
      card.append(this.field("room.password", "password", this.visible ? "text" : "password"));
      const toggle = button(this.hooks.text(this.visible ? "room.hide" : "room.show"), () => {
        this.visible = !this.visible;
        this.hooks.render();
      }); // Toggle changes presentation only.
      toggle.disabled = this.busy;
      card.append(toggle);
      if (this.mode === "host") {
        const generate = button(this.hooks.text("room.generate"), async () => {
          // Core uses cryptographic randomness.
          try {
            this.password = (await this.hooks.api("/api/room/password", {})).password;
            this.hooks.render();
          } catch (error) {
            this.hooks.error(error);
          } // error is a stable local API result.
        });
        generate.disabled = this.busy;
        card.append(generate);
      }
      const submit = button(this.hooks.text(`menu.${this.mode}`), () => this.submit()); // No fake success; awaits full room bootstrap.
      submit.disabled = this.busy || ["creating", "joining", "closing"].includes(room.phase);
      // Keep the role-specific trust reminder visible before connecting, using the shared wrapping and catalog.
      card.append(
        element(
          "p",
          "notification room-trust",
          this.hooks.text(this.mode === "host" ? "room.hostTrust" : "room.joinTrust"),
        ),
        submit,
      );
      if (this.mode === "host") card.append(this.guide.view(null, this.busy));
      card.append(
        element(
          "p",
          "muted",
          this.hooks.text(this.mode === "host" ? "room.passwordHelp" : "room.joinPasswordHelp"),
        ),
      );
      if (this.busy || ["joining", "creating"].includes(room.phase))
        card.append(
          element(
            "p",
            "notification",
            this.hooks.text(this.mode === "join" ? "room.joining" : "room.creating"),
          ),
        );
    }
    card.append(
      button(
        this.hooks.text(room.phase === "hosting" ? "room.close" : "action.cancel"),
        async () => {
          try {
            const result = await this.hooks.api("/api/room/close", {}); // Waits for native socket release before another attempt.
            this.busy = false;
            this.mode = null;
            this.password = "";
            this.notice = null;
            this.hooks.update(result.room);
            this.hooks.render();
          } catch (error) {
            this.hooks.error(error);
          } // error retains form for retry.
        },
      ),
    );
    if (this.notice) card.append(element("p", "notification", this.hooks.text(this.notice)));
    if (room.error)
      card.append(
        element("p", "notification", this.hooks.text(room.error.textId, room.error.params)),
      );
    if (this.notice === "error.UNREACHABLE" || room.error?.textId === "error.UNREACHABLE")
      card.append(
        disclosure(
          this.hooks.text("help.troubleshooting"),
          messageBody(this.hooks.text("network.troubleshootingBody")),
        ),
      );
    container.append(card);
    return container;
  }
  /** @param {object} network Core-owned observations; no automatic claim of external reachability. */
  networkView(network) {
    const section = element("section", "network-status"); // Independently refreshed status region.
    section.id = "room-network";
    section.append(element("h3", "", this.hooks.text("network.title")));
    for (const key of ["listener", "router", "firewall", "external", "cleanup"]) {
      section.append(
        element(
          "p",
          "",
          `${this.hooks.text(`network.${key}`)}：${this.hooks.text(`network.state.${network[key]}`)}`,
        ),
      ); // key/state are fixed core enums, never remote text IDs.
    }
    const details = element("details"); // Technical endpoint inventory stays readable without dominating the form.
    details.append(element("summary", "", this.hooks.text("network.candidates")));
    for (const candidate of network.candidates)
      details.append(element("p", "connection-address", `${candidate.host} : ${candidate.port}`)); // candidate is validated IP/port; never HTML.
    section.append(details);
    section.append(this.guide.view(network));
    if (["lan", "shared"].includes(network.routerAddressScope))
      section.append(element("p", "notification", this.hooks.text("network.privateWan")));
    if (
      ["offered", "denied", "failed", "timeout"].includes(network.firewall) &&
      network.phase === "ready"
    ) {
      section.append(
        button(this.hooks.text("network.allow"), async () => {
          if (!(await this.hooks.confirm())) return;
          try {
            this.hooks.update(
              (await this.hooks.api("/api/room/firewall", { confirmed: true })).room,
            );
          } catch (error) {
            this.hooks.error(error);
          } // Failed/denied UAC does not destroy the hosted room.
        }),
      );
    }
    if (
      network.cleanup === "failed" ||
      ["cleanup_failed", "cleanup_unknown"].includes(network.firewall)
    )
      section.append(
        element("p", "notification", this.hooks.text("network.residue")),
        disclosure(
          this.hooks.text("help.details"),
          element("p", "", this.hooks.text("network.cleanupHelp")),
        ),
      ); // Cleanup instructions appear only for an observed failure, not on every successful host.
    return section;
  }
  /** Submit preserves inputs on every failure; successful authentication discards plaintext. */
  async submit() {
    if (this.busy) return;
    if (this.mode === "join") this.hooks.unlockAudio?.(); // Browser activation must be used before awaiting network login.
    this.busy = true;
    this.notice = null;
    this.hooks.render();
    try {
      const result = await this.hooks.api(
        `/api/room/${this.mode}`,
        this.mode === "host"
          ? { password: this.password, ...this.guide.configuration() }
          : { code: this.code, password: this.password, displayName: this.displayName },
      ); // Exact local schema.
      this.password = "";
      this.busy = false;
      this.hooks.update(result.room);
      this.hooks.render();
    } catch (error) {
      // error is sanitized and its ID survives subsequent renders.
      this.busy = false;
      if (error.code !== "CANCELLED") {
        this.notice = error.textId ?? "error.NETWORK";
        this.hooks.render();
      }
    }
  }
}

/** @param {object} snapshot Safe core projection. @param {Function} text Shared translator callback. */
export function peopleList(snapshot, text) {
  const list = element("ul", "people-list"); // Pure text, including arbitrary user display names.
  for (const person of snapshot?.participants ?? []) {
    // person carries display metadata, never permission proof.
    const duplicate =
      snapshot.participants.filter((other) => other.displayName === person.displayName).length > 1; // other is another visible participant.
    const row = element("li"); // Name/role/status remain visible; full opaque identity is available without truncation.
    row.append(
      element("strong", "", `${person.displayName}${duplicate ? ` · ${person.connectionId}` : ""}`),
    );
    row.append(
      element(
        "span",
        "participant-status",
        `${text(person.role === "gm" ? "room.gm" : "room.pl")} · ${text(person.sceneStatus ? `sceneLoad.${person.sceneStatus}` : "room.online")}`,
      ),
    );
    const identity = element("details"); // Long connection IDs do not crowd the default list.
    identity.append(
      element("summary", "", text("room.identity")),
      element("p", "connection-address", person.connectionId),
    );
    row.append(identity);
    list.append(row);
  }
  return list;
}

/** @param {string} code Full GM-only room code. @param {Function} text Shared catalog translator. */
export function roomCode(code, text) {
  const section = element("section", "participant-code"); // Lives outside polling roster updates, preserving selection.
  const label = element("label", "room-field", text("room.code")); // Accessible code control.
  const value = element("textarea", "connection-code"); // Full selectable fallback when clipboard permission is unavailable.
  value.readOnly = true;
  value.value = code;
  value.dataset.field = "participantCode";
  label.append(value);
  const notice = element("p", "muted", text("room.privacy")); // Shared disclosure/copy feedback.
  notice.setAttribute("role", "status");
  section.append(
    label,
    button(text("room.copy"), async () => {
      try {
        await navigator.clipboard.writeText(code);
        notice.textContent = text("room.copied");
      } catch {
        value.focus();
        value.select();
        notice.textContent = text("room.copyManual");
      }
    }),
    notice,
  );
  return section;
}
