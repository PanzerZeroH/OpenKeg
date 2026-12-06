/** Per-open-card UI offsets only. No character values, disk storage or room synchronization. */
export class CardViewState {
  constructor() {
    this.positions = new Map(); // Stable region/field keys survive bounded virtual-row recycling.
  }
  /** @param {HTMLElement} root Current card or one row about to leave the virtual viewport. */
  save(root) {
    for (const node of this.regions(root)) {
      // node is an authorized mounted scroll container; textarea resizing is local presentation only.
      this.positions.set(node.dataset.scrollKey, {
        top: node.scrollTop,
        left: node.scrollLeft,
        height: node.tagName === "TEXTAREA" ? node.style.height : "",
      });
    }
  }
  /** Restore after attachment/layout and focus restoration; native limits clamp shortened content.
   * @param {HTMLElement} root Reused card or newly mounted virtual row. */
  restore(root) {
    const regions = this.regions(root); // Size all descendants before restoring parent offsets; otherwise native clamping loses cell scroll.
    for (const node of regions) {
      const position = this.positions.get(node.dataset.scrollKey); // Stable local presentation state.
      if (position?.height && node.tagName === "TEXTAREA") node.style.height = position.height;
    }
    for (const node of regions) {
      const position = this.positions.get(node.dataset.scrollKey); // Never restore into an unrelated field.
      if (!position) continue;
      node.scrollTop = position.top;
      node.scrollLeft = position.left;
    }
  }
  /** @param {HTMLElement} root Card or row, including its own keyed region. */
  regions(root) {
    return [
      ...(root.matches("[data-scroll-key]") ? [root] : []),
      ...root.querySelectorAll("[data-scroll-key]"),
    ];
  }
  /** @param {HTMLElement} root Card whose focus may be lost during shell reparenting. */
  focus(root) {
    const node = root.contains(document.activeElement) ? document.activeElement : null; // Current native control, independent of submitted values.
    return node
      ? {
          node,
          field: node.dataset.field,
          key: node.dataset.scrollKey,
          start: node.selectionStart,
          end: node.selectionEnd,
        }
      : null;
  }
  /** @param {HTMLElement} root Attached card. @param {object|null} focus Previous native focus/selection. */
  restoreFocus(root, focus) {
    if (!focus) return;
    const node = focus.node.isConnected
      ? focus.node
      : [...root.querySelectorAll("[data-field],[data-scroll-key]")].find(
          (control) =>
            (focus.field && control.dataset.field === focus.field) ||
            (focus.key && control.dataset.scrollKey === focus.key),
        ); // control resolves a stable field only; revoked controls cannot regain focus.
    if (!node || !root.contains(node) || node.disabled) return;
    // Reapplying an unchanged selection schedules a caret scroll in Firefox even when the
    // textarea stayed mounted. Restore only the focus or selection that actually changed.
    if (document.activeElement !== node) node.focus({ preventScroll: true });
    if (
      typeof focus.start === "number" &&
      (node.selectionStart !== focus.start || node.selectionEnd !== focus.end)
    )
      node.setSelectionRange?.(focus.start, focus.end);
  }
  clear() {
    this.positions.clear(); // Close/revoke/reset releases every local offset.
  }
}

/** @param {HTMLElement} node Persistent native label. @param {string} text Translated plain text. */
export function setCardText(node, text) {
  if (node.textContent !== text) node.textContent = text; // Avoid needless width measurements and transient baseline reflow.
}
