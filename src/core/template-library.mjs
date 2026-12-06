import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { safeName } from "./files.mjs";
import { loadTemplate, readSelectedJson } from "./templates.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { exactObject } from "../shared/validation.mjs";

/** @param {Buffer|string} bytes Raw file bytes or filename; byte hashes detect even external formatting changes. */
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Editable originals use the same CardTemplates JSON directory and loadTemplate validator.
 * The old immutable asset index is metadata only here: external edits must be reloadable rather than hidden by its old hash.
 * Handles are derived from safe filenames, resolved by a fresh directory scan, never supplied as paths by a browser or PL.
 */
export class TemplateLibrary {
  /** @param {ManagedFiles} files Core-owned portable file capability. */
  constructor(files) {
    this.files = files; // Single local writer owns synchronous staging and commit.
  }

  list() {
    const directory = path.dirname(this.files.resolve("CardTemplates/library-probe.json")); // Checked category, including junction protection.
    return fs
      .readdirSync(directory)
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .map((name) => {
        // name is an on-disk single component, revalidated before use; unsafe files cannot become capabilities.
        safeName(name);
        const indexed = this.files
          .list("CardTemplates")
          .find((record) => record.relativePath === `CardTemplates/${name}`); // record preserves legacy display names.
        return { id: digest(name), name: indexed?.name ?? name };
      });
  }

  /** @param {string} id Opaque filename hash from list(), never a path. */
  relative(id) {
    requireCondition(typeof id === "string" && /^[a-f0-9]{64}$/.test(id));
    const directory = path.dirname(this.files.resolve("CardTemplates/library-probe.json")); // Recheck category on every use.
    const name = fs
      .readdirSync(directory)
      .find((candidate) => candidate.toLowerCase().endsWith(".json") && digest(candidate) === id); // candidate must match a real current file.
    requireCondition(Boolean(name), "NOT_FOUND");
    safeName(name);
    return `CardTemplates/${name}`;
  }

  /** @param {string} id Current local handle. @param {AbortSignal} signal Cancellation before/after bounded read. */
  open(id, signal) {
    const bytes = readSelectedJson(
      this.files.resolve(this.relative(id)),
      LIMITS.templateBytes,
      signal,
    ); // Descriptor checks prevent link/size/replacement attacks.
    return { id, etag: digest(bytes), template: loadTemplate(bytes, signal).template };
  }

  /** Validate before any file mutation. Save-as preserves field/row IDs but always generates a fresh template ID in the core.
   * @param {object} input Exact {id,etag,name,template}; null id/etag creates a new original, existing handles require observed raw hash.
   * @param {AbortSignal} signal Optional cancellation barrier; no asynchronous work survives this bounded synchronous operation.
   */
  save(input, signal) {
    exactObject(input, ["id", "etag", "name", "template"]);
    requireCondition(typeof input.name === "string");
    requireCondition(
      input.template !== null &&
        typeof input.template === "object" &&
        !Array.isArray(input.template),
    );
    const template = structuredClone(input.template); // Never mutate browser input or any retained room snapshot.
    const creating = input.id === null; // Only this branch may create a new identity.
    if (creating) {
      safeName(input.name);
      requireCondition(input.etag === null);
      template.templateId = randomUUID();
    } else requireCondition(typeof input.etag === "string" && /^[a-f0-9]{64}$/.test(input.etag));
    loadTemplate(JSON.stringify(template), signal);
    const name = creating
      ? safeName(input.name.toLowerCase().endsWith(".json") ? input.name : `${input.name}.json`)
      : null; // Filename independent of templateName.
    const relative = creating ? `CardTemplates/${name}` : this.relative(input.id); // Existing save cannot redirect to a browser-selected target.
    const target = this.files.resolve(relative); // Validate safe path before staging.
    const bytes = Buffer.from(JSON.stringify(template)); // Same bounded v1 JSON; no editor metadata in the original.
    const check = () => {
      // Last check runs after fsync/validation and fault hooks, immediately before replacement.
      const exists = fs.existsSync(target); // External removal also conflicts; never recreate silently.
      if (creating) {
        const names = fs.readdirSync(path.dirname(target)); // Windows case-insensitive collision check also holds in tests on other OSes.
        requireCondition(
          !names.some((candidate) => candidate.toLowerCase() === name.toLowerCase()),
          "CONFLICT",
        ); // candidate is an existing directory entry.
      } else {
        if (!exists) throw new DomainError("TEMPLATE_CHANGED");
        const current = readSelectedJson(
          this.files.resolve(relative),
          LIMITS.templateBytes,
          signal,
        ); // Detect raw changes even if external JSON is now invalid.
        if (digest(current) !== input.etag) throw new DomainError("TEMPLATE_CHANGED");
        requireCondition(
          loadTemplate(current, signal).template.templateId === template.templateId,
          "CONFLICT",
        );
      }
    };
    check();
    this.files.writeAtomic(relative, bytes, loadTemplate, signal, check);
    return { id: creating ? digest(name) : input.id, etag: digest(bytes), template };
  }

  /** Import only prepares an in-memory validated draft; only the user's later Save commits a JSON original.
   * @param {object} input Explicit selected browser file {name,text}. @param {AbortSignal} signal Cancellation barrier.
   */
  import(input, signal) {
    exactObject(input, ["name", "text"]);
    safeName(input.name);
    requireCondition(typeof input.text === "string" && input.text.isWellFormed());
    return {
      id: null,
      etag: null,
      name: input.name,
      template: loadTemplate(Buffer.from(input.text), signal).template,
    };
  }
}
