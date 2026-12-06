import { element, button } from "./components.mjs";
import { healthBars, healthInput } from "./token-health.mjs";

/** Geometry marker precision in CSS pixels; never used to round authoritative numeric values. */
const NUMBER_FIT = Object.freeze({ geometryDecimals: 3, widthTolerance: 0.01 });

/** Camera-facing DOM overlays share the existing canvas and recipient-filtered live token list. */
export class TokenHealthUI {
  /** @param {object} owner Current TokenUI; supplies selection, cancellation, authority commands and translator. */
  constructor(owner) {
    this.owner = owner; // Same scene/navigation lifetime as the operation menu.
    this.layer = element("div", "token-health-layer"); // Viewport-clipped, pointer-transparent numeric UI.
    owner.viewport.surface.append(this.layer);
    this.nodes = new Map(); // At most one compact numeric region per currently visible token.
    this.pendingNumberPanels = new Set(); // Coalesce track/badge resize notifications by their owning authorized panel.
    this.numberFrame = null; // At most one scheduled fit; clear cancels it before scene/permission teardown.
    this.numberObserver = new ResizeObserver((entries) => {
      for (const entry of entries) this.queueNumberFit(entry.target.closest(".token-health")); // entry identifies a changed track or badge; the panel orders HP before AC.
    }); // Fit outside ResizeObserver delivery: widening a badge cannot create a resize-loop error.
    this.opened = false; // Only the selected editable token can open a draft.
    this.draft = "0"; // Unnormalized text survives typing and metadata refreshes.
    this.previous = 0; // Last confirmed legal adjustment for invalid-input restoration.
    this.feedback = null; // Only the current authorized selection may retain one receipt notice.
    this.target = null; // Prevent a late blur from submitting against a different token.
  }
  clear() {
    this.close();
    this.feedback = null;
    this.numberObserver.disconnect(); // No detached or permission-withdrawn numeric region remains observed.
    if (this.numberFrame !== null) cancelAnimationFrame(this.numberFrame);
    this.numberFrame = null;
    this.pendingNumberPanels.clear();
    this.nodes.clear();
    this.layer.replaceChildren();
  }
  close() {
    this.opened = false;
    this.target = null;
    this.draft = "0";
    this.previous = 0;
  }
  /** @param {object} projection Latest already-authorized metadata. */
  observe(projection) {
    const token = projection?.currentScene?.tokens?.find(
      (entry) => entry.tokenId === this.owner.selected,
    ); // entry is authorized now, never a cached body.
    if (!token?.editable || !healthBars(token.health)) this.feedback = null;
    if (!token?.editable || !healthBars(token.health) || !this.owner.viewport.loading.interactive)
      this.close();
  }
  /** @param {string} id Catalog ID. @param {object} params Plain interpolation. */
  text(id, params) {
    return this.owner.text(id, params);
  }
  /** @param {HTMLElement} node Information panel whose old numeric regions are about to be removed. */
  unobserveNumbers(node) {
    this.pendingNumberPanels.delete(node); // Do not retain a withdrawn panel until the next animation frame.
    for (const region of node.querySelectorAll(".token-health-track, .token-health-ac"))
      this.numberObserver.unobserve(region); // region belongs only to this disposable authorized projection.
  }
  /** @param {HTMLElement|null} panel Authorized information panel whose geometry changed. */
  queueNumberFit(panel) {
    if (!panel?.isConnected) return;
    this.pendingNumberPanels.add(panel);
    if (this.numberFrame !== null) return;
    this.numberFrame = requestAnimationFrame(() => {
      this.numberFrame = null;
      const panels = [...this.pendingNumberPanels]; // Snapshot before a fit can enqueue a new badge-width observation.
      this.pendingNumberPanels.clear();
      for (const current of panels) {
        // current is discarded immediately if permissions or scene lifetime removed it before this frame.
        if (!current.isConnected || current.closest("[hidden]")) continue;
        const track = current.querySelector(".token-health-track"); // HP fitting and bar dimensions remain unchanged.
        const badge = current.querySelector(".token-health-ac"); // AC may widen to retain the same actual glyph height.
        const referenceHeight = track ? this.fitNumber(track) : null; // Actual HP glyph height, including long-value fitting.
        if (badge) this.fitNumber(badge, referenceHeight);
      }
    });
  }
  /** Fit HP as before; match AC to HP's actual glyph height and widen only the badge when needed.
   * @param {HTMLElement} region Authorized track or badge.
   * @param {number|null} referenceHeight Rendered HP glyph height, null for an AC-only token. */
  fitNumber(region, referenceHeight = null) {
    if (!region.isConnected || region.closest("[hidden]")) return;
    const number = region.querySelector(".token-health-number"); // Isolated absolute label, never part of intrinsic panel sizing.
    if (!number) return;
    let bounds = region.getBoundingClientRect(); // Actual CSS-pixel space; a badge may grow horizontally during fitting.
    if (!bounds.width || !bounds.height) return;
    const style = getComputedStyle(region); // Original border-box dimensions provide the physical-to-local conversion.
    const scaleX = bounds.width / Number.parseFloat(style.width); // Region-local X units to rendered CSS pixels.
    const scaleY = bounds.height / Number.parseFloat(style.height); // Region-local Y units; badge and HP glyphs both compensate the panel squeeze.
    const inset = Number.parseFloat(
      getComputedStyle(number).getPropertyValue("--health-number-inset"),
    ); // Configured clear space in rendered CSS pixels.
    const borderX = Number.parseFloat(style.borderLeftWidth) * scaleX; // Actual horizontal border thickness, not the unscaled CSS width.
    const borderY = Number.parseFloat(style.borderTopWidth) * scaleY; // Actual vertical border thickness.
    const availableWidth = bounds.width - (inset + borderX) * 2; // Full black track or current badge width after symmetric clearance.
    const availableHeight = bounds.height - (inset + borderY) * 2; // Independent vertical limit preserves the approved height.
    if (availableWidth <= 0 || availableHeight <= 0) return;
    number.style.setProperty("--health-number-fit", "1");
    number.style.setProperty("--health-number-offset-x", "0px");
    number.style.setProperty("--health-number-offset-y", "0px");
    const range = document.createRange(); // Measure actual font glyph metrics rather than estimating width from character count.
    range.selectNodeContents(number);
    const natural = range.getBoundingClientRect(); // Baseline glyph rectangle with HP's horizontal squeeze compensated.
    if (!natural.width || !natural.height) return;
    const armor = region.classList.contains("token-health-ac"); // AC follows a shared font-height target, not independent width-limited shrinking.
    const targetHeight = armor
      ? (referenceHeight ??
        Number.parseFloat(getComputedStyle(region, "::before").height) * scaleY - inset * 2)
      : null; // AC-only badges use the CSS-resolved virtual HP row height; HP never needs the probe.
    const fit = armor
      ? Math.min(targetHeight, availableHeight) / natural.height
      : Math.min(availableWidth / natural.width, availableHeight / natural.height); // HP rule is identical; AC has sufficient width allocated below.
    if (armor) {
      const requiredWidth = Math.max(bounds.height, natural.width * fit + (inset + borderX) * 2); // Ordinary values form a square; long values widen into a readable rectangle.
      if (Math.abs(requiredWidth - bounds.width) > NUMBER_FIT.widthTolerance) {
        region.style.width = `${requiredWidth / scaleX}px`; // Convert physical width back through the unchanged panel transform.
        bounds = region.getBoundingClientRect();
      }
      number.dataset.referenceHeight = targetHeight.toFixed(NUMBER_FIT.geometryDecimals); // Verify equal rendered HP/AC heights without retaining any numeric value.
    }
    number.style.setProperty("--health-number-fit", String(fit));
    const fitted = range.getBoundingClientRect(); // Font ascenders/descenders need optical-box centering after scaling.
    number.style.setProperty(
      "--health-number-offset-x",
      `${(bounds.left + bounds.width / 2 - fitted.left - fitted.width / 2) / scaleX}px`,
    );
    number.style.setProperty(
      "--health-number-offset-y",
      `${(bounds.top + bounds.height / 2 - fitted.top - fitted.height / 2) / scaleY}px`,
    );
    number.dataset.fitWidth = bounds.width.toFixed(NUMBER_FIT.geometryDecimals); // Verification observes completed geometry without reading private values.
    number.dataset.fitHeight = bounds.height.toFixed(NUMBER_FIT.geometryDecimals);
    number.dataset.fitted = "true"; // Only reveal after fitting, so oversized long values cannot flash on the scene.
    return fitted.height; // AC on this panel uses the same real HP glyph height, not a guessed base font size.
  }
  /** @param {object} projection Current world/navigation projection. @param {Map} rings Projected camera bounds for this paint. */
  paint(projection, rings) {
    const viewport = this.owner.viewport; // Existing geometry/camera; no second scene.
    const tokens = projection?.currentScene?.tokens ?? []; // No old numerical overlays survive leave/reset/hide.
    const visible = new Set(tokens.map((token) => token.tokenId)); // token is recipient-filtered by GM.
    for (const [id, node] of this.nodes)
      if (!visible.has(id)) {
        this.unobserveNumbers(node);
        node.remove();
        this.nodes.delete(id);
      } // id/node are disposed synchronously on metadata withdrawal.
    for (const token of tokens) {
      const health = token.health; // Null for a private card, even when its artwork remains public.
      const bars = healthBars(health); // Missing maxHp suppresses the entire HP/tempHp UI.
      if (!health || (!bars && !Object.hasOwn(health.values, "ac"))) {
        const previous = this.nodes.get(token.tokenId); // Withdraw any old authorized regions and their observer references together.
        if (previous) {
          this.unobserveNumbers(previous);
          previous.remove();
        }
        this.nodes.delete(token.tokenId);
        continue;
      }
      let node = this.nodes.get(token.tokenId); // Reuse DOM until this specific health projection or language changes.
      if (!node) {
        node = element("div", "token-health");
        node.dataset.healthToken = token.tokenId;
        this.nodes.set(token.tokenId, node);
        this.layer.append(node);
      }
      node.dataset.healthEditable = String(token.editable); // Current projected control state, useful to accessibility/verification without granting authority.
      const tag = JSON.stringify([health, this.text("health.adjust")]); // Stable per-language labels keep camera frames cheap.
      if (node.dataset.tag !== tag) {
        node.dataset.tag = tag;
        this.unobserveNumbers(node);
        node.replaceChildren();
        if (bars) {
          const track = element("div", "token-health-track"); // Fixed standard width; red and blue share the same left edge.
          const temporary = health.values.tempHp > 0; // A bound zero remains authoritative data, but adds no visible suffix.
          const label = `${health.values.hp}/${health.values.maxHp}${temporary ? ` + ${health.values.tempHp}` : ""}`; // Actual signed values; only bar lengths clamp.
          track.setAttribute("role", "img");
          track.setAttribute(
            "aria-label",
            `${this.text("health.hp", health.values)}${temporary ? `; ${this.text("health.temp", health.values)}` : ""}`,
          ); // Translatable accessible names remain available without adding visible prose.
          const red = element("div", "token-health-red"); // Negative/zero HP has exactly zero width.
          red.style.width = `${bars.red * 100}%`;
          track.append(red);
          if (bars.blue !== null) {
            const blue = element("div", "token-health-blue");
            blue.style.width = `${bars.blue * 100}%`;
            track.append(blue);
          } // blue exists only for an actual tempHp binding.
          const text = element("span", "token-health-text"); // Fixed absolute overlay keeps label font metrics out of the track's intrinsic dimensions.
          text.append(element("span", "token-health-number", label)); // Separate glyph layer counteracts the panel's horizontal squeeze.
          track.append(text);
          node.append(track);
          this.numberObserver.observe(track);
        }
        if (Object.hasOwn(health.values, "ac")) {
          const armorText = String(health.values.ac); // Zero and negative AC are valid successful projections, never a truthiness gate.
          const armor = element("span", "token-health-ac"); // Independent square badge; long AC values may widen without shrinking the shared glyph height.
          armor.append(element("span", "token-health-number", armorText));
          armor.setAttribute("role", "img");
          armor.setAttribute("aria-label", this.text("health.ac", health.values));
          node.append(armor);
          this.numberObserver.observe(armor);
        } // Formula diagnostics remain in the readable card window; errors never become zero, stale values or empty scene panels.
      }
      const bounds = rings.get(token.tokenId); // Projected ring bottom in this frame, including tokens without artwork.
      node.hidden = !bounds?.visible || !viewport.renderer;
      if (bounds) {
        node.style.left = `${bounds.centerX}px`;
        node.style.top = `${bounds.bottom}px`; // CSS adds the named fixed gap; the viewport clips overflow without edge clamping or side switching.
      }
      node.classList.toggle(
        "translucent",
        viewport.state?.translucent.includes(
          viewport.renderer?.tokens.displayToken(token).floor ?? token.floor,
        ) ?? false, // Match the image and ring candidate floor.
      );
    }
  }
  /** @param {HTMLElement} menu Existing attached local menu. @param {object} token Currently selected editable token. */
  controls(menu, token) {
    if (!healthBars(token.health)) return;
    if (this.feedback?.tokenId === token.tokenId) {
      const notice = element(
        "p",
        "token-health-feedback",
        this.text(this.feedback.textId, this.feedback.params),
      );
      notice.setAttribute("role", "status");
      menu.append(notice);
    } // notice never outlives current selection/readability.
    const toggle = button(this.text("health.adjust"), () => {
      this.opened = !this.opened;
      this.target = this.opened ? token.tokenId : null;
      this.owner.paint();
    }); // Opening does not normalize or submit.
    toggle.dataset.healthAction = "open";
    menu.append(toggle);
    if (!this.opened) return;
    const form = element("form", "token-health-form"); // Local child, never an independent window.
    const label = element("label", "", this.text("health.adjust")); // Native accessible input label wraps with translations.
    const input = element("input"); // Text permits '-', decimals and temporarily incomplete drafts.
    input.type = "text";
    input.inputMode = "decimal";
    input.disabled = this.owner.busy || Boolean(this.owner.pending);
    input.dataset.healthInput = "";
    input.value = this.draft;
    input.addEventListener("input", () => {
      this.draft = input.value;
    });
    input.addEventListener("blur", () => {
      if (this.opened && this.target === token.tokenId) {
        this.previous = healthInput(input.value, this.previous);
        this.draft = String(this.previous);
        input.value = this.draft;
      }
    });
    label.append(input);
    const confirm = button(this.text("health.confirm"), () => {}); // Submit handler covers pointer and Enter with one authority request.
    confirm.type = "submit";
    confirm.dataset.healthAction = "confirm";
    const cancel = button(this.text("health.cancel"), () => {
      this.close();
      this.owner.paint();
    }); // Cancel never sends an adjustment.
    cancel.dataset.healthAction = "cancel";
    form.append(label, element("small", "", this.text("health.hint")), confirm, cancel);
    form.addEventListener("submit", (event) => {
      event.preventDefault(); // event is a native form confirmation, not scene navigation.
      if (
        this.target !== token.tokenId ||
        this.owner.selected !== token.tokenId ||
        this.owner.pending ||
        this.owner.busy
      )
        return;
      this.previous = healthInput(input.value, this.previous);
      this.draft = String(this.previous);
      input.value = this.draft;
      void this.owner.run("token.health", { tokenId: token.tokenId, delta: this.previous });
    });
    form.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        this.close();
        this.owner.paint();
      }
    }); // event keeps scene hotkeys out of the numeric input.
    menu.append(form);
  }
  /** @param {object} command Successfully acknowledged original intent. @param {object} result Caller-only receipt. */
  receipt(command, result) {
    if (command.kind !== "token.health") return;
    this.close();
    const receipt = result.health; // Only operator receives this result; no global/chat/roll history.
    if (!receipt || receipt.amount === 0) return;
    this.feedback = {
      tokenId: command.payload.tokenId,
      textId: receipt.overMaximum
        ? "health.overMaximum"
        : Object.hasOwn(receipt.values, "tempHp")
          ? "health.resultTemp"
          : "health.result",
      params: {
        amount: receipt.amount > 0 ? `+${receipt.amount}` : receipt.amount,
        ...receipt.values,
      },
    };
  }
}
