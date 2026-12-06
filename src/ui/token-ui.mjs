import { StatusIconsUI } from "./status-icons-ui.mjs";
import { TokenHealthUI } from "./token-health-ui.mjs";
import { element, button, confirmDialog } from "./components.mjs";
import { focusFloor } from "./scene-geometry.mjs";
import { ENGINE } from "./limits.mjs";
import { TOKEN } from "./tokens.mjs";
import { TokenGesture } from "./token-gesture.mjs";
import { OPERATION } from "./token-operation.mjs";
import { setCardText } from "./card-view-state.mjs";

/** Formal card actions and local scene menu share one cancelable scene lifetime. */
export class TokenUI {
  /** @param {object} viewport Existing scene viewport with room/API/translation hooks. */
  constructor(viewport) {
    this.viewport = viewport; // Current scene/camera/loading owner.
    this.selected = null; // Stable selected ID, never an independent token data copy.
    this.pending = null; // Exact uncertain command remains reviewable/retryable with its captured target.
    this.pendingCardId = null; // Transient action target for canceling a revoked grant; never a separate control/owner list.
    this.busy = false; // Prevent accidental double click; GM independently deduplicates.
    this.controller = new AbortController(); // Aborts local transport on navigation/reset/leave.
    this.context = null; // Captures world and navigation, not merely scene ID.
    this.menu = element("div", "token-menu"); // Viewport-local wrapping/scrolling control region.
    this.menu.hidden = true;
    viewport.surface.append(this.menu);
    this.readableHits = []; // Visible overlapping IDs only; names come from currently authorized card manifests.
    this.viewing = false; // Whether the user explicitly requested the overlap chooser.
    this.health = new TokenHealthUI(this);
    this.status = new StatusIconsUI(this); // Room library persists beyond scene health/selection lifetime. // Owns numeric overlays and the selected-token draft.
    this.gesture = new TokenGesture(this); // Local preview and temporary lease owner.
  }
  /** @param {string} id Catalog ID. @param {object} params Safe interpolation. */
  text(id, params) {
    return this.viewport.text(id, params);
  }
  observe() {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Latest ordered metadata only.
    const context = projection
      ? JSON.stringify([
          projection.worldId,
          projection.generation,
          projection.navigation,
          projection.currentScene?.revision,
        ])
      : null; // Return-to-same-scene also cancels old work.
    if (context !== this.context) {
      this.health.clear();
      this.status.clearRows();
      this.gesture.cancel();
      this.readableHits = [];
      this.viewing = false;
      this.controller.abort();
      this.controller = new AbortController();
      this.pending = null;
      this.pendingCardId = null;
      this.busy = false;
      this.selected = null;
      this.context = context;
    }
    if (
      this.pending &&
      this.pending.command.kind !== "token.find" &&
      !projection?.cards.some((card) => card.cardId === this.pendingCardId && card.editable)
    ) {
      this.controller.abort();
      this.controller = new AbortController();
      this.pending = null;
      this.pendingCardId = null;
      this.busy = false;
    } // card grant withdrawal cancels held local requests before a later receipt can revive their controls.
    if (
      !projection?.currentScene?.tokens?.some(
        (token) => token.tokenId === this.selected && token.editable,
      )
    )
      this.selected = null; // token loses all UI immediately on hide/revoke/delete.
    this.health.observe(projection);
    this.paint();
  }
  /** @param {object} view Currently authorized floating CardWindow.
   * @param {HTMLButtonElement|null} current Mounted button to update in place while available. */
  cardActions(view, current) {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Capture only current scene presence; click captures actual height afresh.
    const existing =
      projection?.currentScene?.tokenCards?.includes(view.cardId) ||
      projection?.currentScene?.tokens?.some((token) => token.cardId === view.cardId); // token is already recipient-filtered; hidden existence has no coordinates.
    if (!existing && !view.meta.editable) return null;
    const mode = existing ? "find" : "create"; // Current scene determines the action, including after a live update.
    const action =
      current ??
      button(
        "",
        () => void this.run(`token.${action.dataset.tokenAction}`, { cardId: view.cardId }),
      ); // Read the latest mode at activation; run captures its scene and floor before awaiting.
    action.dataset.tokenAction = mode;
    setCardText(action, this.text(`token.${mode}`));
    action.disabled =
      this.busy ||
      Boolean(this.pending) ||
      Boolean(this.gesture.active) ||
      !this.viewport.loading.interactive; // An uncertain receipt must be resolved through its explicit same-ID retry before another token action.
    return action;
  }
  /** @param {string} kind Explicit token intent. @param {object} payload Target ID and optional public flag. */
  async run(kind, payload) {
    const hooks = this.viewport.owner.hooks; // Existing authenticated local core adapter.
    const snapshot = hooks.room().snapshot; // One immutable command context.
    if (
      !snapshot?.projection.currentScene ||
      this.busy ||
      this.gesture.active ||
      !this.viewport.loading.interactive
    )
      return;
    const projection = snapshot.projection; // Captured navigation, configuration revision and actual focus.
    const captured = this.context; // Late replies cannot move a new scene's camera.
    const controller = this.controller; // Replaced on scene/room transitions.
    this.pending ??= {
      windowId: snapshot.windowId,
      command: {
        protocolVersion: ENGINE.protocolVersion,
        commandId: crypto.randomUUID(),
        worldId: projection.worldId,
        generation: projection.generation,
        entityId: projection.currentScene.sceneId,
        revision: projection.currentScene.revision,
        kind,
        payload: {
          ...payload,
          navigationRevision: projection.navigation.revision,
          ...(kind === "token.create"
            ? { floor: focusFloor(this.viewport.state.height, projection.settings.floorSpacing) }
            : {}),
        },
      },
    };
    this.pendingCardId ??=
      payload.cardId ??
      projection.currentScene.tokens?.find((token) => token.tokenId === payload.tokenId)?.cardId; // token resolves the existing current card binding only.
    const input = this.pending; // Retries retain target/floor even if the user moves the camera while awaiting a receipt.
    this.busy = true;
    this.paint();
    hooks.refreshCards?.();
    try {
      let result; // Known full-ledger rejection permits one rollover; uncertain transport errors retain the exact original command.
      try {
        result = await hooks.api("/api/room/command", input, controller.signal);
      } catch (error) {
        if (error.code !== "DEDUP_FULL") throw error;
        input.windowId = (
          await hooks.api("/api/room/window", { windowId: input.windowId }, controller.signal)
        ).windowId;
        result = await hooks.api("/api/room/command", input, controller.signal);
      }
      if (controller.signal.aborted || captured !== this.context) return;
      this.pending = null;
      this.pendingCardId = null;
      this.health.receipt(input.command, result.result); // Local once-only feedback; never a chat/roll entry.
      hooks.update((await hooks.api("/api/state", undefined, controller.signal)).room);
      if (captured !== this.context || controller.signal.aborted) return;
      if (input.command.kind === "token.find") {
        const current = hooks
          .room()
          .snapshot.projection.currentScene?.tokens?.find(
            (token) => token.tokenId === result.result.tokenId,
          ); // token/current must still be visible after fetching the latest projection.
        if (!current) throw { textId: "error.TOKEN_LOCATE" };
        this.viewport.state.x = current.x + current.size / 2;
        this.viewport.state.y = current.y + current.size / 2;
        this.viewport.state.height = current.floor * this.viewport.spacing;
        this.viewport.input?.stop();
        this.viewport.paint(); // Azimuth/elevation/span/top/restore remain exactly unchanged.
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (
        !["NETWORK", "TIMEOUT", "DISCONNECTED", "SYNC"].includes(error.code) &&
        error.name !== "TypeError"
      )
        this.pending = null;
      hooks.error(error);
    } finally {
      if (this.controller === controller) {
        if (!this.pending) this.pendingCardId = null;
        this.busy = false;
        this.paint();
        hooks.refreshCards?.();
      }
    }
  }
  /** @param {object|null} token Actual current RayCast result. */
  select(token) {
    if (this.selected !== (token?.tokenId ?? null)) {
      this.health.close();
      this.status.opened = false;
      this.health.feedback = null;
    }
    this.selected = token?.tokenId ?? null;
    this.viewing = false;
    this.paint();
  }
  /** @param {number} clientX Real pointer X. @param {number} clientY Real pointer Y. @param {boolean} show Explicit view action versus selection capture. */
  readers(clientX, clientY, show = false) {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Only authorized card manifest IDs.
    const hits =
      this.viewport.renderer?.tokens.pickAll(
        clientX,
        clientY,
        false,
        new Set(projection?.cards.map((card) => card.cardId) ?? []),
      ) ?? []; // card is already permission-filtered by GM.
    if (show && hits.length && !hits.some((hit) => hit.tokenId === this.selected))
      this.select(null); // hit is a current ray result; an unrelated right-click closes the previous edit selection.
    this.readableHits = hits;
    this.viewing = show && hits.length > 0;
    this.paint();
  }
  paint() {
    const hooks = this.viewport.owner.hooks; // Current room and sole translator.
    const projection = hooks.room().snapshot?.projection; // No stale selection may survive visibility or control revocation.
    const sceneTokens = projection?.currentScene?.tokens ?? []; // Current recipient-filtered tokens, including read-only targets.
    const renderer = this.viewport.renderer; // The active scene camera owns both hit visibility and positioning.
    const token = sceneTokens.find((entry) => entry.tokenId === this.selected && entry.editable); // entry is current visual metadata.
    if (renderer?.tokens) renderer.tokens.selected = token?.tokenId ?? null;
    this.readableHits = this.readableHits.filter(
      (hit) =>
        sceneTokens.some(
          (entry) =>
            entry.tokenId === hit.tokenId &&
            renderer?.isFloorVisible(entry.floor) &&
            !renderer.state.translucent.includes(entry.floor),
        ) && projection.cards.some((card) => card.cardId === hit.cardId),
    ); // hit/entry/card prune revoked views before painting labels or opening a card.
    this.viewport.surface.dataset.selectedToken = token?.tokenId ?? ""; // Read-only diagnostics mirror the current authorized selection, never grant control.
    const rings = new Map(); // Project each visible information anchor once before changing layout for any token.
    for (const entry of sceneTokens)
      if (
        entry.health ||
        entry.statusIcons.length ||
        entry.tokenId === this.selected ||
        this.readableHits[0]?.tokenId === entry.tokenId
      )
        rings.set(entry.tokenId, renderer?.tokens?.rotationBounds(entry));
    this.health.paint(projection, rings);
    this.status.paint(projection, rings);
    if (!this.readableHits.length || !this.viewport.loading.interactive) this.viewing = false;
    const anchorToken =
      token ??
      (this.viewing
        ? sceneTokens.find((entry) => entry.tokenId === this.readableHits[0].tokenId)
        : null); // entry is the latest geometry for the top readable hit in the original ray order.
    const rotationBounds = anchorToken && rings.get(anchorToken.tokenId); // Same reserved circle geometry for editable and read-only menus.
    if (anchorToken && !rotationBounds?.visible) {
      this.menu.hidden = true;
      this.status.draw(); // Hide any icon-choice GPU quads after their menu becomes hidden in the same frame.
      delete this.menu.dataset.tag; // Preserve selection, drafts and pending receipts; rebuild controls after visibility and grants are rechecked.
      return;
    }
    const moving =
      this.gesture.active?.operation === "move" && this.gesture.active.phase !== "pressed"; // Actual movement hides controls; ordinary clicks and rotation retain their behavior.
    if (moving) {
      this.menu.hidden = true;
      delete this.menu.dataset.tag; // Recheck permissions and selection when the gesture ends.
      return;
    }
    const readChoices = this.viewing
      ? this.readableHits.map((hit) => {
          const card = projection.cards.find((entry) => entry.cardId === hit.cardId); // entry is the latest authorized manifest, pruned above.
          return { id: card.cardId, label: hooks.cardLabel(card) };
        })
      : []; // hit/label retain ray order, including distinct IDs for duplicate names.
    const chooserTitle = this.viewing && this.text("token.chooseCard"); // Current translation even if the other control labels match between languages.
    const tag = JSON.stringify([
      this.health.opened,
      this.status.opened,
      this.status.libraryRevision,
      Boolean(this.status.refreshJob),
      this.status.failed.size,
      this.status.warning,
      this.health.feedback,
      token,
      this.busy,
      this.pending,
      this.viewport.loading.interactive,
      this.text("token.delete"),
      chooserTitle,
      readChoices,
      this.readableHits.map((hit) => hit.tokenId),
      projection?.cards,
      Boolean(this.gesture.active),
      this.gesture.active?.phase,
      this.viewport.surface.dataset.tokenCandidate,
    ]); // Stable controls while the camera renders every frame; language changes still update labels.
    if (this.menu.dataset.tag !== tag) {
      this.menu.dataset.tag = tag;
      this.renderMenu(projection, token, chooserTitle, readChoices);
    }
    if (this.menu.hidden) return;
    if (anchorToken) this.positionMenu(anchorToken, rotationBounds);
    else {
      this.menu.style.removeProperty("left");
      this.menu.style.removeProperty("top");
      this.menu.style.removeProperty("bottom");
    } // A standalone pending-command retry uses the default location, never a previous token's coordinates.
  }
  /** Position both menus after the camera and visible information have been painted.
   * @param {object} token Current authorized menu anchor.
   * @param {object} rotationBounds Reserved circle bounds in viewport-local CSS pixels. */
  positionMenu(token, rotationBounds) {
    const surface = this.viewport.surface; // Layout dimensions before the workspace transform.
    const surfaceBounds = surface.getBoundingClientRect(); // Screen-space origin and size after the transform.
    const status = this.status.rows.get(token.tokenId); // Optional last row of the visible information stack.
    const health = this.health.nodes.get(token.tokenId); // Optional HP/AC panel for the same anchor.
    const information =
      status && !status.hidden ? status : health && !health.hidden ? health : null; // Hidden DOM nodes have no usable bottom edge.
    const minimumTop =
      information && surfaceBounds.height
        ? ((information.getBoundingClientRect().bottom - surfaceBounds.top) *
            surface.clientHeight) /
          surfaceBounds.height
        : rotationBounds.bottom; // Keep the menu outside the circle even when no health or status is defined.
    this.menu.style.left = `${Math.max(0, Math.min(rotationBounds.centerX, surface.clientWidth - this.menu.offsetWidth))}px`;
    this.menu.style.top = `${Math.max(minimumTop, Math.min(rotationBounds.centerY + surface.clientHeight * OPERATION.menuOffsetRatio, surface.clientHeight - this.menu.offsetHeight))}px`; // Clip at the scene edge without moving back above the information stack.
    this.menu.style.bottom = "auto";
  }
  /** @param {object|undefined} projection Current room snapshot projection.
   * @param {object|undefined} token Editable selection only.
   * @param {string|false} chooserTitle Current translated heading, or false when closed.
   * @param {{id: string, label: string}[]} readChoices Authorized buttons in hit order. */
  renderMenu(projection, token, chooserTitle, readChoices) {
    const hooks = this.viewport.owner.hooks; // Current room roles and the permission-checked card opener.
    this.menu.replaceChildren();
    this.menu.hidden = (!token && !this.viewing) || !this.viewport.loading.interactive;
    if (token) {
      this.health.controls(this.menu, token);
      this.status.controls(this.menu, token);
      this.menu.append(
        element(
          "small",
          "token-gesture-hint",
          this.text(
            this.gesture.active?.phase === "acquiring"
              ? "token.acquiring"
              : this.viewport.surface.dataset.tokenCandidate === "invalid"
                ? "token.invalidDrop"
                : this.gesture.active?.phase === "preview"
                  ? "token.preview"
                  : "token.gestureHint",
          ),
        ),
      );
      if (projection.cards.some((card) => card.cardId === token.cardId))
        this.menu.append(
          button(this.text("token.card"), () => {
            if (this.readableHits.length > 1) {
              this.viewing = true;
              this.paint();
            } else hooks.openCard?.(token.cardId);
          }),
        ); // card prevents a private card body from becoming available through artwork.
      if (hooks.room().role === "gm")
        this.menu.append(
          button(
            this.text(token.public ? "token.hide" : "token.publish"),
            () =>
              void this.run("token.visibility", { tokenId: token.tokenId, public: !token.public }),
          ),
        );
      this.menu.append(
        button(this.text("token.delete"), async () => {
          const context = this.context; // Modal approval applies only to this exact navigation/world.
          if (
            (await confirmDialog(
              { text: (id) => this.text(id) },
              "token.delete",
              "token.deleteConfirm",
            )) &&
            context === this.context
          )
            await this.run("token.delete", { tokenId: token.tokenId }); // id uses the sole catalog.
        }),
      );
      for (const control of this.menu.querySelectorAll("button"))
        control.disabled ||= this.busy || Boolean(this.pending) || Boolean(this.gesture.active); // Preserve the refresh action's own in-progress state.
    }
    if (chooserTitle) this.menu.append(element("strong", "", chooserTitle));
    for (const choice of readChoices) {
      // choice keeps the action bound to the card ID, and openCard rechecks current authorization.
      this.menu.append(button(choice.label, () => hooks.openCard?.(choice.id)));
    }
    if (this.pending && !this.busy) {
      this.menu.hidden = false;
      this.menu.append(
        button(
          this.text("card.retryCommand"),
          () => void this.run(this.pending.command.kind, this.pending.command.payload),
        ),
      );
    }
  }
  /** @param {HTMLElement} content GM dedicated settings region. */
  settings(content) {
    const projection = this.viewport.owner.hooks.room().snapshot?.projection; // Only current room settings, never per-card/per-token mode.
    if (!projection) return;
    const label = element("label", "room-field", this.text("token.mode")); // Native form wraps long translations.
    const select = element("select"); // GM-only control; server separately validates role and settings revision.
    select.dataset.tokenMode = "";
    for (const mode of TOKEN.modes) {
      const option = element("option", "", this.text(`token.${mode}`)); // mode/option define exactly two product choices.
      option.value = mode;
      select.append(option);
    }
    select.value = projection.settings.tokenMode ?? TOKEN.defaultMode;
    select.addEventListener("change", async () => {
      select.disabled = true;
      await this.viewport.owner.command("room.settings", null, { tokenMode: select.value });
      select.value =
        this.viewport.owner.hooks.room().snapshot?.projection.settings.tokenMode ??
        TOKEN.defaultMode;
      select.disabled = false;
    });
    label.append(select);
    content.append(label);
  }
}
