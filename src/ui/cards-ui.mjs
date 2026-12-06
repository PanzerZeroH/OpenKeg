import { element, button, preservePanelSize } from "/components.mjs";
import { CardWindow } from "/card-window.mjs";
import { LIMITS, ENGINE } from "/limits.mjs";

/** Approved enlargement relative to the old pre-preview natural dialog bounds. */
const CREATE_DIALOG_SCALE = 2;

/** One room lifetime for on-demand floating cards, independent of scene/sidebar selection. */
export class CardsUI {
  /** @param {object} hooks Shared API/translator/room/update/error/secret callbacks. */
  constructor(hooks) {
    this.hooks = hooks;
    this.windows = new Map(); // Hooks and authorized view owners.
    this.controller = new AbortController();
    this.worldId = null; // Cancel any old-world list/dialog work.
    this.list = null;
    this.listTag = null;
    this.frame = null;
    this.dialog = null; // Attached UI only, never persisted.
    this.management = new Map(); // Uncertain copy receipts retain the same envelope on retry.
  }
  text(id, params) {
    return this.hooks.text(id, params);
  } // id/params are catalog selectors.
  /** @param {object} card Manifest; unnamed cards use their complete unique ID. */
  label(card) {
    return card.label || this.text("card.number", { id: card.cardId });
  }
  panel() {
    this.list = element("section", "cards-panel");
    this.listTag = null;
    this.refresh();
    return this.list;
  }
  /** @param {HTMLElement} frame Current shell; reparent preserves windows on language changes. */
  mount(frame) {
    this.frame = frame;
    for (const view of this.windows.values()) {
      view.viewState.save(view.node);
      view.shellFocus = view.viewState.focus(view.node); // Reparenting may drop focus and nested offsets even when native nodes survive.
      view.render(); // Read and restore scroll offsets while the old frame is still connected and measurable.
      frame.append(view.node);
    }
  } // view is one independently draggable card.
  attached() {
    for (const view of this.windows.values()) {
      // view regains real layout only after the application installs its new frame.
      view.viewState.restoreFocus(view.node, view.shellFocus);
      view.viewState.restore(view.node);
      if (view.data) view.paint();
      view.shellFocus = null;
      view.clamp();
    }
  }
  clear() {
    this.controller.abort();
    this.controller = new AbortController();
    for (const view of this.windows.values()) view.close();
    this.windows.clear();
    this.management.clear();
    this.dialog?.close("cancel");
    this.dialog?.remove();
    this.dialog = null;
    this.list?.replaceChildren();
    this.listTag = null;
    this.worldId = null;
  }
  refresh() {
    const room = this.hooks.room();
    const projection = room.snapshot?.projection; // Authoritative metadata only.
    if (!projection || room.synchronizing) {
      this.clear();
      return;
    }
    if (this.worldId && this.worldId !== projection.worldId) this.clear();
    this.worldId = projection.worldId;
    for (const [id, view] of this.windows) {
      // id/view are revoked before any asynchronous resource reload starts.
      const card = projection.cards.find((item) => item.cardId === id); // item is a recipient-filtered manifest.
      if (!card) this.close(id);
      else {
        view.observe(card, projection.cardPermissionRevision);
        const tokenTag = JSON.stringify([
          projection.navigation,
          projection.currentScene?.tokens,
          projection.currentScene?.tokenCards,
          this.hooks.tokens?.().viewport.loading.interactive,
          this.hooks.tokens?.().busy,
        ]); // Scene presence changes generate/find without reloading card bodies.
        if (view.tokenTag !== tokenTag) {
          view.tokenTag = tokenTag;
          view.refreshTokenActions(); // Live token actions must not disable or detach a field while its previous receipt is held.
        }
      }
    }
    if (!this.list?.isConnected && this.list?.childNodes.length) return;
    const tag = JSON.stringify([projection.cards, projection.cardPermissionRevision, room.role]); // No card body is held in sidebar metadata.
    if (this.list && tag !== this.listTag) {
      this.listTag = tag;
      this.list.replaceChildren(
        element(
          "h2",
          "",
          this.text("card.list", { count: projection.cards.length, maximum: LIMITS.cards }),
        ),
      );
      if (room.role === "gm") {
        this.list.append(
          button(this.text("card.create"), () => void this.create()),
          button(this.text("export.importCard"), () => void this.restore()),
        );
      }
      for (const card of projection.cards) {
        const row = element("article", "card-list-row"); // One ordered room-wide entry, not tied to current scene.
        row.append(
          button(this.label(card), () => this.open(card.cardId)),
          element("span", "muted", this.text(card.public ? "card.public" : "card.private")),
        );
        if (room.role === "gm")
          row.append(
            button(this.text("card.copy"), () => void this.manage("card.copy", card.cardId, {})),
            button(this.text("card.delete"), () => void this.remove(card.cardId)),
          );
        this.list.append(row);
      }
    }
  }
  refreshSaves() {
    for (const view of this.windows.values()) view.paintSave(); // view updates save-only controls, never editable fields or scroll containers.
  }
  /** @param {string} id Card selected from current metadata. */
  canSaveCard(id) {
    const view = this.windows.get(id); // Closed cards have no outstanding native drafts; core still validates the selected revision.
    return (
      !view ||
      Boolean(
        view.data &&
        !view.loading &&
        !view.busy &&
        !view.pending &&
        !view.contentBusy &&
        !view.contentPending &&
        !view.error &&
        !view.editQueue.size &&
        !view.node.querySelector('[data-dirty="true"]') &&
        view.loadedRevision === view.meta?.revision,
      )
    );
  }
  /** @param {string} id Card selected from current metadata. */
  open(id) {
    const projection = this.hooks.room().snapshot?.projection;
    const card = projection?.cards.find((item) => item.cardId === id); // item is presently visible.
    if (!card) return;
    if (!this.windows.has(id)) {
      const view = new CardWindow(this, id);
      this.windows.set(id, view);
      this.frame?.append(view.node);
    }
    const view = this.windows.get(id);
    view.observe(card, projection.cardPermissionRevision);
    const focus = view.viewState.focus(view.node); // Raising an already-open card can detach native focus/offsets even within the same frame.
    view.viewState.save(view.node);
    this.frame?.append(view.node);
    view.viewState.restoreFocus(view.node, focus);
    view.viewState.restore(view.node);
    if (view.data) view.paint();
    view.clamp(); // Raising a view does not change room ordering.
  }
  /** @param {string} id Revoked or explicitly closed view. */
  close(id) {
    this.windows.get(id)?.close();
    this.windows.delete(id);
  }
  /** @param {object} view Current CardWindow. @param {string} type template/card. @param {AbortSignal} signal View lifetime. */
  async read(view, type, signal) {
    const projection = this.hooks.room().snapshot.projection; // Captured world/revisions cannot silently change in transit.
    return (
      await this.hooks.api(
        "/api/cards/read",
        {
          worldId: projection.worldId,
          generation: projection.generation,
          cardId: view.cardId,
          revision: view.meta.revision,
          permissionRevision: view.permissionRevision,
          type,
        },
        signal,
      )
    ).content;
  }
  /** @param {string} kind Command kind. @param {string} id Card/world ID. @param {object} payload Exact operation data. */
  envelope(kind, id, payload) {
    const snapshot = this.hooks.room().snapshot;
    const projection = snapshot.projection; // Ledger and world captured once for exact retry.
    const card = projection.cards.find((item) => item.cardId === id);
    return {
      windowId: snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: projection.worldId,
        generation: projection.generation,
        entityId: id,
        revision: ["card.create", "card.restore"].includes(kind)
          ? "1"
          : ["card.edit", "card.roll", "card.permissions", "card.image", "card.import"].includes(
                kind,
              )
            ? projection.cardPermissionRevision
            : card.revision,
        kind,
        payload,
      },
    };
  }
  /** @param {object} input Stable retry envelope. @param {AbortSignal} signal Caller lifetime. */
  async submit(input, signal = this.controller.signal) {
    const route = input.command.kind === "card.create" ? "/api/cards/create" : "/api/cards/command"; // Large optional names use bounded staging; ordinary fields use the same normal command gate.
    try {
      return await this.hooks.api(route, input, signal);
    } catch (error) {
      // error DEDUP_FULL proves no commit; all other failures retain the original identity.
      if (error.code !== "DEDUP_FULL") throw error;
      input.windowId = (
        await this.hooks.api("/api/room/window", { windowId: input.windowId }, signal)
      ).windowId;
      return this.hooks.api(route, input, signal);
    }
  }
  async update() {
    this.hooks.update((await this.hooks.api("/api/state", undefined, this.controller.signal)).room);
    this.refresh();
  }
  /** @param {string} kind GM action. @param {string} id Target. @param {object} payload Validated shape. */
  async manage(kind, id, payload) {
    const key = `${kind}:${id}`; // One in-flight management action per target.
    const pending = this.management.get(key) ?? {
      input: this.envelope(kind, id, payload),
      busy: false,
    };
    if (pending.busy) return;
    pending.busy = true;
    this.management.set(key, pending);
    try {
      const result = await this.submit(pending.input);
      this.management.delete(key);
      await this.update();
      if (["card.copy", "card.create"].includes(kind)) this.open(result.result.cardId);
    } catch (error) {
      if (
        !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
        error.name !== "TypeError"
      )
        this.management.delete(key);
      this.hooks.error(error);
    } finally {
      pending.busy = false;
    } // Core keeps the old world on all validation failures.
  }
  /** @param {string} title Catalog heading. Returns a locally-owned modal and action area. */
  modal(title) {
    this.dialog?.close("cancel");
    this.dialog?.remove();
    const dialog = element("dialog", "dialog card-dialog"); // Only one card management modal, independent of floating views.
    dialog.append(element("h2", "", this.text(title)));
    this.dialog = dialog;
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }
  /** Enumerated local .trpgcard picker; creates a private new identity rather than replacing the current card's values. */
  async restore() {
    try {
      const entries = (await this.hooks.api("/api/cards/files", undefined, this.controller.signal))
        .entries; // Local saved files only, no browser filesystem path.
      const dialog = this.modal("export.importCard"); // One owned modal, closed on reset/leave.
      const controller = new AbortController(); // Escape/cancel aborts native dependency work through HTTP.
      const signal = AbortSignal.any([this.controller.signal, controller.signal]); // Room and modal lifetimes both apply.
      dialog.addEventListener("close", () => controller.abort(), { once: true });
      const selector = element("select"); // Opaque local handles; names are displayed as text only.
      selector.dataset.savedCardChoice = "";
      selector.setAttribute("aria-label", this.text("export.importCard"));
      for (const entry of entries) {
        // entry was enumerated by CardContent with safe managed paths.
        const option = element("option", "", entry.name);
        option.value = entry.id;
        selector.append(option);
      }
      const status = element("p", "notification"); // Deterministic failures leave existing cards unchanged.
      const start = button(this.text("export.importCard"), async () => {
        const key = `restore:${selector.value}`; // Uncertain outcomes in this modal retry the exact command identity/hash.
        start.disabled = true;
        selector.disabled = true;
        try {
          let pending = this.management.get(key); // Retained only until a definite result or world clear.
          if (!pending) {
            const info = await this.hooks.api(
              "/api/cards/file-info",
              { id: selector.value },
              signal,
            ); // Exact whole-file hash binds the later core read.
            pending = {
              id: selector.value,
              envelope: this.envelope(
                "card.restore",
                this.hooks.room().snapshot.projection.worldId,
                { hash: info.hash },
              ),
            };
            this.management.set(key, pending);
          }
          const result = await this.hooks.api("/api/cards/restore", pending, signal); // GM-only validated dependency adapter, standard ledger receipt.
          this.management.delete(key);
          dialog.close();
          dialog.remove();
          await this.update();
          this.open(result.result.cardId);
        } catch (error) {
          // error retains exact retry identity only for uncertain delivery failures.
          if (
            !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
            error.name !== "TypeError"
          )
            this.management.delete(key);
          if (!signal.aborted)
            status.textContent = this.text(error.textId ?? "error.IO", error.params);
        } finally {
          if (!signal.aborted) {
            start.disabled = !selector.value;
            selector.disabled = false;
          }
        }
      });
      start.dataset.savedCardImport = "";
      start.disabled = !entries.length;
      dialog.append(
        element("p", "small", this.text("export.importHint")),
        selector,
        start,
        button(this.text("action.cancel"), () => {
          dialog.close();
          dialog.remove();
        }),
        status,
      );
    } catch (error) {
      this.hooks.error(error);
    } // No modal/room mutation on enumeration failure.
  }
  async create() {
    const signal = this.controller.signal; // Closing room cancels list/preview requests.
    try {
      const entries = (await this.hooks.api("/api/cards/templates", undefined, signal)).entries; // Core lists GM originals at this moment only.
      if (signal.aborted) return;
      const dialog = this.modal("card.create");
      const select = element("select"); // Local opaque handles, never paths or template content.
      select.setAttribute("aria-label", this.text("card.template"));
      for (const entry of entries) {
        const option = element("option", "", entry.name);
        option.value = entry.id;
        select.append(option);
      } // entry/option identify one original.
      const preview = element("div", "card-template-preview");
      const status = element("p", "notification"); // Read-only structure preview.
      let pending = null; // An uncertain create retries the exact template handle and command identity.
      const create = button(this.text("card.createOpen"), async () => {
        create.disabled = true;
        select.disabled = true;
        try {
          pending ??= this.envelope("card.create", this.hooks.room().snapshot.projection.worldId, {
            templateId: select.value,
          });
          const result = await this.submit(pending, signal);
          dialog.close();
          await this.update();
          this.open(result.result.cardId);
        } catch (error) {
          if (
            !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
            error.name !== "TypeError"
          )
            pending = null;
          status.textContent = this.text(error.textId ?? "error.NETWORK", error.params);
          select.disabled = Boolean(pending);
          create.textContent = this.text(pending ? "card.retryCommand" : "card.createOpen");
          create.disabled = false;
        }
      });
      let previewController = null; // Selection change cancels previous preview; stale completion never replaces the selected template.
      const load = async () => {
        previewController?.abort();
        previewController = new AbortController();
        const current = previewController;
        create.disabled = true;
        preview.replaceChildren();
        if (!select.value) {
          status.textContent = this.text("card.noTemplates");
          return;
        }
        try {
          const result = await this.hooks.api(
            "/api/cards/template-preview",
            { id: select.value },
            AbortSignal.any([signal, current.signal]),
          );
          if (current.signal.aborted || !dialog.open) return;
          preview.append(element("strong", "", result.template.templateName));
          for (const row of result.template.rows)
            preview.append(element("p", "", row.columns.map((field) => field.title).join(" · "))); // row/field display text only.
          create.disabled = false;
          status.textContent = "";
        } catch (error) {
          if (!current.signal.aborted)
            status.textContent = this.text(error.textId ?? "error.NETWORK", error.params);
        }
      };
      select.addEventListener("change", () => void load());
      dialog.addEventListener(
        "close",
        () => {
          previewController?.abort();
          dialog.remove();
        },
        { once: true },
      );
      dialog.append(
        select,
        preview,
        status,
        create,
        button(this.text("action.cancel"), () => dialog.close("cancel")),
      );
      preservePanelSize(dialog); // Measure old geometry after controls attach, before the asynchronous preview arrives.
      const originalWidth = parseFloat(dialog.style.getPropertyValue("--preserved-panel-width")),
        originalHeight = parseFloat(dialog.style.getPropertyValue("--preserved-panel-height")); // Original CSS-pixel bounds; never derive a baseline from an enlarged dialog.
      dialog.style.setProperty("--card-create-width", originalWidth * CREATE_DIALOG_SCALE + "px");
      dialog.style.setProperty("--card-create-height", originalHeight * CREATE_DIALOG_SCALE + "px");
      dialog.dataset.sizePolicy = "explicit"; // Generic resize measurement must not replace this dedicated geometry.
      dialog.classList.add("card-create-dialog");
      void load();
    } catch (error) {
      if (!signal.aborted) this.hooks.error(error);
    }
  }
  /** @param {string} id GM target; current online editor set loaded separately from public metadata. */
  async permissions(id) {
    try {
      const details = await this.hooks.api(
        "/api/cards/details",
        { cardId: id },
        this.controller.signal,
      );
      const room = this.hooks.room();
      const card = room.snapshot.projection.cards.find((item) => item.cardId === id); // item resolves current authority state.
      if (!card) return;
      const input = this.envelope("card.permissions", id, {}); // Epoch captured when showing the controls.
      const dialog = this.modal("card.permissions");
      const publicLabel = element("label", "card-field", this.text("card.public"));
      const publicInput = element("input");
      publicInput.type = "checkbox";
      publicInput.checked = card.public;
      publicLabel.append(publicInput);
      dialog.append(publicLabel);
      const editors = []; // Checkbox/id pairs use actual connection identity, including duplicate names.
      for (const person of room.snapshot.participants.filter(
        (item) => item.role === "pl" && item.online,
      )) {
        const label = element(
          "label",
          "card-field",
          `${person.displayName} · ${person.connectionId}`,
        );
        const control = element("input");
        control.type = "checkbox";
        control.checked = details.editors.includes(person.connectionId);
        control.disabled = !publicInput.checked;
        label.append(control);
        dialog.append(label);
        editors.push({ id: person.connectionId, control }); // person/label/control are one live PL grant choice.
      }
      publicInput.addEventListener("change", () => {
        for (const editor of editors) {
          editor.control.disabled = !publicInput.checked;
          if (!publicInput.checked) editor.control.checked = false;
        }
      });
      dialog.append(
        element("p", "notification", this.text("card.revokeWarning")),
        button(this.text("action.cancel"), () => dialog.close("cancel")),
        button(this.text("action.confirm"), async () => {
          input.command.payload = {
            public: publicInput.checked,
            editors: publicInput.checked
              ? editors.filter((editor) => editor.control.checked).map((editor) => editor.id)
              : [],
          }; // editor uses no user-supplied role.
          try {
            await this.submit(input);
            dialog.close();
            await this.update();
          } catch (error) {
            this.hooks.error(error);
            dialog.close();
          }
        }),
      );
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
    } catch (error) {
      this.hooks.error(error);
    }
  }
  /** @param {string} id Card whose cross-scene impact must be confirmed. */
  async remove(id) {
    try {
      const details = await this.hooks.api(
        "/api/cards/details",
        { cardId: id },
        this.controller.signal,
      ); // Hash guards associations changed while confirmation is open.
      const input = this.envelope("card.delete", id, { impactHash: details.impactHash });
      const dialog = this.modal("card.delete");
      dialog.append(element("p", "", this.text("card.deleteWarning")));
      if (!details.scenes.length) dialog.append(element("p", "", this.text("card.noTokens")));
      for (const scene of details.scenes)
        dialog.append(
          element(
            "p",
            "",
            `${scene.name} · ${scene.tokenIds.length} · ${scene.tokenIds.join(", ")}`,
          ),
        ); // scene names/IDs remain plain text.
      dialog.append(
        button(this.text("action.cancel"), () => dialog.close("cancel")),
        button(this.text("action.confirm"), async () => {
          try {
            await this.submit(input);
            dialog.close();
            await this.update();
          } catch (error) {
            this.hooks.error(error);
            dialog.close();
          }
        }),
      );
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
    } catch (error) {
      this.hooks.error(error);
    }
  }
}
