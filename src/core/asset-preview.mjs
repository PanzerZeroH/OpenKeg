import fs from "node:fs";
import { Translator } from "../shared/i18n.mjs";
import { IMAGE_ENGINE } from "../shared/image-policy.mjs";

import { escapeHtml } from "./html.mjs";

/** Core preview artifact consumes real verified service output; it is not a room/resource endpoint.
 * @param {AssetService} service GM-owned image service. @param {string} category Image class.
 * @param {string} language Catalog language. @param {object[]} errors Local scan diagnostics. */
export function assetPreview(service, category, language = "zh-TW", errors = []) {
  const catalog = JSON.parse(fs.readFileSync(new URL("../catalog.json", import.meta.url), "utf8")); // Same single editable language table as production.
  const translator = new Translator(catalog, language); // Missing translations follow the existing fallback contract.
  const text = (id, params) => escapeHtml(translator.text(id, params)); // id/params are catalog key and safe interpolation values.
  const cards = service
    .list(category)
    .map((record) => {
      // record is real indexed metadata, no demo-only service substitute.
      const result = service.resolve(record.id, {
        assetId: record.id,
        width: 3,
        height: 2,
        x: 0,
        y: 0,
        floor: 0,
        rotation: 0,
        public: false,
      }); // Grid rectangle illustrates same-size virtual replacement without creating a scene.
      const preview =
        result.kind === "image"
          ? `<img alt="${escapeHtml(record.name)}" src="data:image/png;base64,${result.bytes.toString("base64")}">`
          : `<div class="missing" style="background:${IMAGE_ENGINE.placeholderColor}">${text(result.textId)}<br>${escapeHtml(record.name)}</div>`; // Only generated verified PNG bytes can enter data URLs.
      return `<article data-kind="${result.kind}"><h2>${escapeHtml(record.name)}</h2><div class="preview">${preview}</div><p>${text("assets.dimensions", { original: `${record.original.width} × ${record.original.height}`, game: `${record.game.width} × ${record.game.height}` })}</p><p>${text("assets.sizes", { original: record.original.bytes, game: record.game.bytes })}</p><details><summary>${text("assets.identity")}</summary><code>${escapeHtml(record.id)}<br>${escapeHtml(record.original.hash)}<br>${escapeHtml(record.game.hash)}</code></details></article>`;
    })
    .join("");
  const warnings = errors
    .map((error) => `<li>${escapeHtml(error.name)}: ${text(error.textId, error.params)}</li>`)
    .join(""); // error contains local-only filename plus sanitized diagnostic.
  return `<!doctype html><html lang="${escapeHtml(language)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${text("assets.preview")}</title><style>
  /* Preview design constants in CSS units; automatic layout keeps long translations readable. */
  :root{--paper:#f5e7c7;--ink:#392719;--border:#9a7651;--gap:1rem;--gap-y:0.5rem;--text:12px;--text-min:10px;--card-min:17rem;--preview-height:13rem}
  *{box-sizing:border-box}body{margin:0;padding:clamp(1rem,3vw,3rem);color:var(--ink);background:#e9d4a6;font:var(--text)/1.2 'Microsoft JhengHei','Segoe UI',sans-serif;overflow-wrap:anywhere}header{border-bottom:double var(--border);margin-bottom:var(--gap)}h1{font-family:Georgia,serif;font-size:calc(clamp(1.5rem,3vw,2rem) - 4px)}h2{font-size:max(var(--text-min),calc(1.1rem - 4px))}p{margin-block:.3em}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--card-min)),1fr));gap:var(--gap-y) var(--gap)}article{min-width:0;padding:var(--gap-y) var(--gap);border:1px solid var(--border);background:var(--paper)}.preview{height:var(--preview-height);display:grid;place-items:center;overflow:auto;background:repeating-conic-gradient(#d8c5a7 0 25%,#f5e7c7 0 50%) 0/1rem 1rem}.preview img{max-width:100%;max-height:var(--preview-height);object-fit:contain}.missing{width:100%;height:100%;color:white;display:grid;place-content:center;text-align:center;padding:var(--gap)}summary{cursor:pointer}code{font-size:max(var(--text-min),calc(.8rem - 4px))}ul{padding-left:1.5rem}
  </style><header><h1>${text("assets.preview")}</h1><p>${text("assets.summary", { category, count: service.list(category).length })}</p><p>${text("assets.previewNote")}</p></header>${warnings ? `<ul role="alert">${warnings}</ul>` : ""}<main>${cards || `<p>${text("assets.empty")}</p>`}</main></html>`;
}
