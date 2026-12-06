import { LIMITS, ENGINE } from "./limits.mjs";
import { exactObject, entityId, revision, boundedText, integer } from "./validation.mjs";
import { requireCondition } from "./errors.mjs";
import { validateDescriptor } from "./resource-policy.mjs";

/** Screen-space engineering policy; no distance hiding until chapter35 measured verification. */
export const STATUS_UI = Object.freeze({
  edge: 20, // CSS px per slot, independent of the 128px game texture.
  gap: 3, // CSS px between slots and rows.
  padding: 3, // CSS px inside each independent strip.
  informationGap: 4, // CSS px below actual health/AC DOM bounds.
  opacity: 0.28, // Same visual dimming as a locally translucent floor.
});
/** Locale-independent full-filename order, folding English case only.
 * @param {string} left First complete filename. @param {string} right Second complete filename. */
export function compareIconNames(left, right) {
  const fold = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()); // name/letter fold only the specified English range.
  const first = fold(left),
    second = fold(right); // Stable ordinal keys including extensions.
  return first < second ? -1 : first > second ? 1 : left < right ? -1 : left > right ? 1 : 0;
}
/** @param {unknown} icons Ordered IDs; unavailable-library IDs remain legal saved data. */
export function validateStatusIcons(icons) {
  requireCondition(Array.isArray(icons));
  requireCondition(icons.length <= LIMITS.iconsPerToken, "STATUS_LIMIT");
  for (const id of icons) entityId(id); // id is a stable original asset identity.
  requireCondition(new Set(icons).size === icons.length, "STATUS_DUPLICATE");
  return icons;
}
/** @param {unknown} library Untrusted public catalog with no paths or token positions. */
export function validateIconLibrary(library) {
  requireCondition(Array.isArray(library) && library.length <= LIMITS.statusIcons);
  const identities = new Set(); // No ambiguous IDs may enter the replica.
  for (const icon of library) {
    exactObject(icon, ["descriptor", "name", "width", "height"]); // icon is a publicly selectable type.
    validateDescriptor(icon.descriptor);
    requireCondition(
      icon.descriptor.type === "icon" && icon.descriptor.version === String(ENGINE.formatVersion),
    );
    boundedText(icon.name, ENGINE.fileNameCharacters, 1);
    requireCondition(
      !icon.name.includes("\\") &&
        !icon.name.includes("/") &&
        [...icon.name].every((character) => character.codePointAt(0) > 31),
    ); // character rejects controls without treating a name as markup.
    integer(icon.width, 1, LIMITS.iconGameEdge);
    integer(icon.height, 1, LIMITS.iconGameEdge);
    requireCondition(!identities.has(icon.descriptor.id));
    identities.add(icon.descriptor.id);
  }
  return library;
}
/** @param {unknown} input Room-scoped ID request, deliberately independent of scene. */
export function validateIconRequest(input) {
  exactObject(input, ["worldId", "generation", "statusLibraryRevision", "iconId"]);
  entityId(input.worldId);
  entityId(input.iconId);
  revision(input.generation);
  revision(input.statusLibraryRevision);
  return input;
}
