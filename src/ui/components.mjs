/** Missing sources are already absent from picker options. Keep warnings for other scan failures.
 * @param {object[]} warnings Diagnostics returned by a managed image picker scan.
 */
export function visibleImageScanWarnings(warnings) {
  return warnings.filter((warning) => warning.code !== "IMAGE_MISSING"); // warning is a scan diagnostic, not a failed image request.
}

/** @param {string} tag Native HTML element. @param {string} className Design token class.
 * @param {string} text Plain text only; never interpreted as HTML.
 */
export function element(tag, className = "", text = "") {
  const node = document.createElement(tag); // Owned by the caller's component.
  node.className = className;
  node.textContent = text;
  if (tag === "dialog") {
    const dialogObserver = new MutationObserver(() => {
      if (node.open) preservePanelSize(node);
    }); // Node-owned observer measures each modal when opened; no persistent global dialog registry.
    dialogObserver.observe(node, { attributes: true, attributeFilter: ["open"] });
  }
  return node;
}

/** @param {string} text Accessible label. @param {Function} action Click handler.
 * @param {string} className Semantic button variant.
 */
export function button(text, action, className = "") {
  const node = element("button", className, text); // Native keyboard-operable button.
  node.type = "button";
  const widthObserver = new MutationObserver(() => queueWidthMeasurement(node)); // Node-owned label observer; no global reference survives the next microtask.
  widthObserver.observe(node, { childList: true, characterData: true, subtree: true });
  queueWidthMeasurement(node); // Batch connected new controls before paint, after their parent layout has been attached.
  node.addEventListener("click", action);
  return node;
}

/** A single dialog system; browser modal semantics trap focus and Escape cancels.
 * @param {object} translator Catalog accessor. @param {string} titleId Heading ID.
 * @param {string} bodyId Body text ID. @param {HTMLElement[]} extraContent Optional safe contextual diagnostics.
 * @returns {Promise<boolean>} User's explicit choice.
 */
export function confirmDialog(translator, titleId, bodyId, extraContent = []) {
  return new Promise((resolve) => {
    // resolve returns only the selected action.
    const dialog = element("dialog", "dialog"); // Owned until closed.
    const title = element("h2", "", translator.text(titleId)); // Accessible dialog heading.
    title.id = "confirmation-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const actions = element("div", "actions"); // Wrapping action row.
    actions.append(
      button(translator.text("action.cancel"), () => dialog.close("cancel")),
      button(translator.text("action.confirm"), () => dialog.close("confirm"), "primary"),
    );
    dialog.append(title, messageBody(translator.text(bodyId)), ...extraContent, actions);
    dialog.addEventListener(
      "close",
      () => {
        resolve(dialog.returnValue === "confirm");
        dialog.remove();
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
    actions.firstElementChild.focus();
  });
}

/** Native disclosure keeps optional instructions out of the main flow while retaining keyboard access.
 * @param {string} label Localized accessible summary. @param {HTMLElement[]} content Safe caller-owned nodes. */
export function disclosure(label, ...content) {
  const node = element("details", "ui-details"); // Local DOM state only; no room or browser persistence.
  node.append(element("summary", "", label), ...content);
  return node;
}

/** The catalog uses a first-line summary followed by explicit impact items, never HTML.
 * @param {string} text Translated plain text with optional newline-separated impacts. */
export function messageBody(text) {
  const lines = text.split("\n"); // Translated line boundaries determine presentation, not domain behavior.
  const body = element("div", "message-body"); // Each confirmation owns its text-only contents.
  body.append(element("p", "", lines.shift()));
  if (lines.length) {
    const list = element("ul"); // Consequences remain readable as separate semantic list items.
    for (const line of lines) list.append(element("li", "", line)); // line is inserted as text, including untrusted interpolation.
    body.append(list);
  }
  return body;
}

/** @param {string} label Accessible section heading. */
export function panel(label) {
  const node = element("section", "panel"); // Region owned by containing shell.
  node.append(element("h2", "", label));
  return node;
}

/** Connected controls awaiting one synchronous layout measurement; cleared before returning to the browser. */
const pendingWidths = new Set();
/** Only one microtask is queued even when a scene/sidebar builds many controls. */
let widthMeasurementQueued = false;
/** @param {HTMLElement} node Newly attached or relabelled native button. */
function queueWidthMeasurement(node) {
  pendingWidths.add(node);
  if (widthMeasurementQueued) return;
  widthMeasurementQueued = true;
  queueMicrotask(() => {
    widthMeasurementQueued = false;
    const controls = [...pendingWidths]; // Copy once, then release every pending node reference even on measurement errors.
    pendingWidths.clear();
    reserveGeometry(controls);
  });
}
/** Measure the original cascade once for a whole batch, then restore compact rendering before paint.
 * @param {HTMLElement[]} nodes Connected outer panels, shell rows, selectors and native buttons. */
function reserveGeometry(nodes) {
  const compactSheet = document.getElementById("compact-style")?.sheet; // CSSStyleSheet switching is synchronous and never refetches the local CSS resource.
  if (!compactSheet) return;
  const scrollPositions = [...document.querySelectorAll("[data-scroll-key]")].map((node) => ({
    node,
    top: node.scrollTop,
    left: node.scrollLeft,
  })); // node/top/left preserve native scroll while the legacy cascade temporarily changes layout.
  const wasDisabled = compactSheet.disabled; // Restore the previous cascade even if native layout fails.
  let measurements; // Bounds are captured before any reservation writes can influence compact layout.
  try {
    compactSheet.disabled = true;
    measurements = nodes
      .filter(
        (node) =>
          node.isConnected &&
          node.dataset.sizePolicy !== "explicit" &&
          (node.tagName !== "DIALOG" || node.open),
      ) // Explicit dialog sizes use CSS viewport caps; never measure and double them again.
      .map((node) => ({ node, bounds: node.getBoundingClientRect() })); // node/bounds contain no room data and live for this synchronous call only.
  } finally {
    compactSheet.disabled = wasDisabled;
  }
  for (const { node, bounds } of measurements) {
    // Hidden controls receive no zero-width reservation; they are measured when attached/opened.
    if (!bounds.width || !bounds.height) continue;
    if (node.tagName === "BUTTON")
      node.style.setProperty("--preserved-button-width", bounds.width + "px");
    else {
      node.style.setProperty("--preserved-panel-width", bounds.width + "px");
      if (node.tagName !== "SELECT")
        node.style.setProperty("--preserved-panel-height", bounds.height + "px");
    }
  }
  for (const { node, top, left } of scrollPositions) {
    node.scrollTop = top;
    node.scrollLeft = left;
  } // Restore after all reservation writes; geometry measurement is never a user scroll operation.
}
/** @param {HTMLElement} node Newly opened dialog or connected natural-size panel. */
export function preservePanelSize(node) {
  reserveGeometry([node, ...node.querySelectorAll("button")]);
}
/** Refresh after shell translation or viewport resize; hidden/detached controls retain no registry. */
export function preservePanelSizes() {
  reserveGeometry([
    ...document.querySelectorAll(
      ".frame > .header, .frame > .footer, dialog[open], .room-page > .panel, .language select, button",
    ),
  ]);
}
