/** Shared catalog implementation for launcher, core and browser; one editable JSON table. */
export class Translator {
  /** @param {object} catalog Text IDs mapped to language columns. @param {string} language Local language code. */
  constructor(catalog, language = "zh-TW") {
    this.catalog = catalog; // Single loaded source of truth.
    this.languages = [...new Set(Object.values(catalog).flatMap(Object.keys))]; // Discover new columns automatically.
    this.language = this.languages.includes(language) ? language : "zh-TW"; // Safe default.
  }
  /** @param {string} id Permanent text identity. @param {object} params Plain-text interpolation values. */
  text(id, params = {}) {
    const row = Object.hasOwn(this.catalog, id) ? this.catalog[id] : {}; // Only authored IDs, including names shared with Object.prototype.
    const current = Object.hasOwn(row, this.language) ? row[this.language] : null; // A missing column uses the default, even for prototype property names.
    const template = current || row["zh-TW"] || `⟦${id}⟧`; // Visible missing-ID marker.
    // match is an interpolation token; name is its declared parameter name.
    return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (match, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : match,
    );
  }
}
