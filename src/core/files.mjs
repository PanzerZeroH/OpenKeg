import fs from "node:fs";
import {
  DEFAULT_BINDINGS,
  TOOLS,
  validateBindings,
  validateToolColor,
} from "../shared/scene-tools.mjs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { ENGINE, LIMITS } from "../shared/limits.mjs";
import {
  exactObject,
  parseJson,
  serializedBytes,
  boundedText,
  entityId,
  integer,
} from "../shared/validation.mjs";

/** Versioned directory contract; only GM cache may persist received derivations. */
export const DIRECTORIES = Object.freeze([
  "CardTemplates",
  "Cards",
  "Maps",
  "CharacterImages",
  "ObjectImages",
  "StatusIcons",
  "Music",
  "Saves",
  "Backups",
  "Settings",
  "GMCache",
]);
/** Allowed original asset categories, separate from local settings and session memory. */
const ASSET_LIMITS = Object.freeze({
  CardTemplates: LIMITS.templateBytes,
  Cards: LIMITS.cardBytes,
  Maps: LIMITS.mapOriginalBytes,
  CharacterImages: LIMITS.tokenOriginalBytes,
  ObjectImages: LIMITS.objectOriginalBytes,
  StatusIcons: LIMITS.iconOriginalBytes,
  Music: LIMITS.musicBytes,
});
/** Internal transaction suffixes are not user-addressable. */
const TEMP_SUFFIX = ".transaction-tmp";
/** A verified previous complete file survives a failed replacement. */
const BACKUP_SUFFIX = ".transaction-backup";

/** @param {string} name Single Windows-safe component. */
export function safeName(name) {
  boundedText(name, ENGINE.fileNameCharacters, 1);
  requireCondition(!/[<>:"/\\|?*\x00-\x1f]/.test(name), "PATH");
  requireCondition(!/[. ]$/.test(name) && name !== "." && name !== "..", "PATH");
  requireCondition(!/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name), "PATH");
  requireCondition(!name.includes(".transaction-"), "PATH");
  return name;
}

/** Core-only managed filesystem. No browser API accepts an arbitrary source path.
 * One process owns a UserData directory; synchronous commits cannot interleave.
 */
export class ManagedFiles {
  /** @param {string} releaseRoot Executable's release root. @param {object} hooks Test-only filesystem fault hooks. */
  constructor(releaseRoot, hooks = {}) {
    this.root = path.resolve(releaseRoot, "UserData"); // Portable root; never AppData.
    this.hooks = hooks; // Optional injection used only by integration tests.
    fs.mkdirSync(this.root, { recursive: true });
    this.assertRegular(this.root, true);
    // Check the actual Windows ACL before recovery and before opening any listener. A read-only
    // existing UserData can otherwise look usable until the first save or settings write.
    const writeProbe = path.join(this.root, `.write-check-${randomUUID()}`); // Owned, unique and outside managed asset categories.
    fs.writeFileSync(writeProbe, "", { flag: "wx" });
    fs.unlinkSync(writeProbe);
    // directory is an approved managed category.
    for (const directory of DIRECTORIES) {
      const target = path.join(this.root, directory); // Validated category path.
      if (!fs.existsSync(target)) fs.mkdirSync(target);
      this.assertRegular(target, true);
    }
    this.recover();
    this.index = this.readJson(
      "Settings/assets.json",
      { formatVersion: 1, assets: [] },
      LIMITS.templateBytes,
    );
    exactObject(this.index, ["formatVersion", "assets"]);
    requireCondition(this.index.formatVersion === 1 && Array.isArray(this.index.assets), "VERSION");
    // asset is persisted metadata, hence untrusted even though this process originally wrote it.
    for (const asset of this.index.assets) {
      exactObject(asset, ["id", "category", "name", "relativePath", "hash", "bytes"]);
      requireCondition(Object.hasOwn(ASSET_LIMITS, asset.category), "INVALID");
      safeName(asset.name);
      requireCondition(/^sha256:[a-f0-9]{64}$/.test(asset.hash), "INVALID");
      requireCondition(/^[a-f0-9-]{36}$/.test(asset.id), "INVALID");
      requireCondition(
        asset.relativePath ===
          `${asset.category}/${asset.id}.${asset.category === "CardTemplates" ? "json" : "asset"}`,
        "PATH",
      );
      requireCondition(
        Number.isSafeInteger(asset.bytes) &&
          asset.bytes >= 0 &&
          asset.bytes <= ASSET_LIMITS[asset.category],
        "CAPACITY",
      );
      this.resolve(asset.relativePath);
    }
  }

  /** @param {string} target File or directory. @param {boolean} directory Expected kind. */
  assertRegular(target, directory = false) {
    const metadata = fs.lstatSync(target); // lstat rejects junctions/symlinks without following.
    requireCondition(
      !metadata.isSymbolicLink() && (directory ? metadata.isDirectory() : metadata.isFile()),
      "PATH",
    );
    if (!directory) requireCondition(metadata.nlink === 1, "PATH");
  }

  /** @param {string} relativePath Exactly category/name; no nested arbitrary paths. */
  resolve(relativePath) {
    requireCondition(typeof relativePath === "string", "PATH");
    const parts = relativePath.split("/"); // Exactly two validated path components.
    requireCondition(parts.length === 2 && DIRECTORIES.includes(parts[0]), "PATH");
    safeName(parts[1]);
    this.assertRegular(this.root, true);
    this.assertRegular(path.join(this.root, parts[0]), true);
    const target = path.join(this.root, ...parts); // Cannot escape approved category.
    if (fs.existsSync(target)) this.assertRegular(target);
    return target;
  }

  /** @param {string} relativePath Managed destination. @param {Buffer} bytes Validated content.
   * @param {Function} validate Content validator; called before and after disk write.
   * @param {AbortSignal} signal Cancellation before commit preserves the original file.
   * @param {Function} guard Optional synchronous optimistic concurrency check after staging and immediately before replacement.
   */
  writeAtomic(relativePath, bytes, validate, signal, guard) {
    signal?.throwIfAborted();
    validate(bytes);
    const target = this.resolve(relativePath); // Final destination.
    const temporary = target + TEMP_SUFFIX; // Same-directory staging for atomic rename.
    const backup = target + BACKUP_SUFFIX; // Previous verified version.
    try {
      requireCondition(!fs.existsSync(temporary), "BUSY");
      const descriptor = fs.openSync(temporary, "wx"); // Exclusive create blocks preplanted links.
      try {
        fs.writeFileSync(descriptor, bytes);
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      validate(fs.readFileSync(temporary));
      this.hooks.beforeReplace?.();
      signal?.throwIfAborted();
      this.resolve(relativePath);
      guard?.();
      if (fs.existsSync(target)) {
        if (fs.existsSync(backup)) {
          this.assertRegular(backup);
          fs.unlinkSync(backup);
        }
        fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
      }
      fs.renameSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) {
        this.assertRegular(temporary);
        fs.unlinkSync(temporary);
      }
    }
  }

  /** Crash recovery only removes our staging files; backups remain for diagnosis/restoration. */
  recover() {
    // directory is an approved category; entry is one directory entry, never recursive.
    for (const directory of DIRECTORIES)
      for (const entry of fs.readdirSync(path.join(this.root, directory))) {
        const target = path.join(this.root, directory, entry); // Recovery candidate under UserData.
        if (entry.endsWith(TEMP_SUFFIX)) {
          this.assertRegular(target);
          fs.unlinkSync(target);
        }
        if (entry.endsWith(BACKUP_SUFFIX)) {
          this.assertRegular(target);
          const original = target.slice(0, -BACKUP_SUFFIX.length); // Missing destination only.
          if (!fs.existsSync(original))
            fs.copyFileSync(target, original, fs.constants.COPYFILE_EXCL);
        }
      }
  }

  /** @param {string} relativePath Managed JSON file. @param {unknown} fallback Missing-file default.
   * @param {number} maximum Byte ceiling; corrupt existing files never silently become defaults.
   */
  readJson(relativePath, fallback, maximum = ENGINE.settingsBytes) {
    const target = this.resolve(relativePath); // Safe absolute path, not exposed to frontend.
    if (!fs.existsSync(target)) return structuredClone(fallback);
    requireCondition(fs.statSync(target).size <= maximum, "CAPACITY");
    return parseJson(fs.readFileSync(target), maximum);
  }

  /** @param {string} category Asset class. Returns copies, not the authoritative index. */
  list(category) {
    requireCondition(Object.hasOwn(ASSET_LIMITS, category));
    // asset is an indexed original asset.
    return this.index.assets
      .filter((asset) => asset.category === category)
      .map((asset) => structuredClone(asset));
  }

  /** Import is a core capability invoked only after explicit local selection, never by room clients.
   * @param {string} category Managed category. @param {string} name Proposed display/file name.
   * @param {Buffer} bytes Selected file bytes. @param {Function} validate Format-specific validator.
   * @param {AbortSignal} signal Cancellation before index commit removes the uncommitted original.
   */
  importBytes(category, name, bytes, validate, signal) {
    requireCondition(Object.hasOwn(ASSET_LIMITS, category));
    safeName(name);
    requireCondition(Buffer.isBuffer(bytes) && bytes.length <= ASSET_LIMITS[category], "CAPACITY");
    signal?.throwIfAborted();
    validate(bytes);
    const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`; // Original content identity.
    // asset is a stored record; Windows names compare case-insensitively.
    const conflict = this.index.assets.find(
      (asset) =>
        asset.category === category &&
        asset.name.toLowerCase() === name.toLowerCase() &&
        asset.hash !== hash,
    );
    requireCondition(!conflict, "CONFLICT");
    const duplicate = this.index.assets.find(
      (asset) => asset.category === category && asset.hash === hash,
    ); // Category-specific dedup.
    if (duplicate) {
      this.readAsset(duplicate.id);
      return structuredClone(duplicate);
    }
    const id = randomUUID(); // Stable identity is independent of file/display name.
    const record = {
      id,
      category,
      name,
      relativePath: `${category}/${id}.${category === "CardTemplates" ? "json" : "asset"}`,
      hash,
      bytes: bytes.length,
    }; // Portable index entry.
    this.writeAtomic(record.relativePath, bytes, validate, signal);
    try {
      const next = { formatVersion: 1, assets: [...this.index.assets, record] }; // Commit index only after complete asset write.
      const encoded = Buffer.from(JSON.stringify(next)); // Bounded small metadata index.
      this.writeAtomic(
        "Settings/assets.json",
        encoded,
        (content) => parseJson(content, LIMITS.templateBytes),
        signal,
      ); // content is staged index JSON.
      this.index = next;
      return structuredClone(record);
    } catch (error) {
      // error preserves original transaction failure.
      fs.unlinkSync(this.resolve(record.relativePath));
      throw error;
    }
  }

  /** @param {string} id Stable indexed ID; content is verified on every read. */
  readAsset(id) {
    const asset = this.index.assets.find((entry) => entry.id === id); // entry is index metadata.
    requireCondition(Boolean(asset), "NOT_FOUND");
    const target = this.resolve(asset.relativePath); // Validated managed location.
    requireCondition(fs.existsSync(target), "NOT_FOUND");
    requireCondition(fs.statSync(target).size === asset.bytes, "INTEGRITY");
    const bytes = fs.readFileSync(target); // Bounded by the indexed format-specific maximum.
    requireCondition(
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` === asset.hash,
      "INTEGRITY",
    );
    return bytes;
  }

  /** @param {string} category Local file drop-in category. @param {string} name Existing filename.
   * @param {Function} validate Format-specific validator. @param {AbortSignal} signal Import cancellation.
   */
  registerManaged(category, name, validate, signal) {
    const target = this.resolve(`${category}/${name}`); // Explicit local source inside UserData.
    requireCondition(
      Object.hasOwn(ASSET_LIMITS, category) && fs.statSync(target).size <= ASSET_LIMITS[category],
      "CAPACITY",
    );
    return this.importBytes(category, name, fs.readFileSync(target), validate, signal);
  }

  /** Core-only external import after explicit local selection; never exposed to remote callers.
   * @param {string} category Target category. @param {string} selectedPath Explicit source file.
   * @param {Function} validate Actual content-format validator. @param {AbortSignal} signal Cancellation.
   */
  importSelectedFile(category, selectedPath, validate, signal) {
    signal?.throwIfAborted();
    requireCondition(Object.hasOwn(ASSET_LIMITS, category));
    this.assertRegular(selectedPath);
    requireCondition(fs.statSync(selectedPath).size <= ASSET_LIMITS[category], "CAPACITY");
    return this.importBytes(
      category,
      path.basename(selectedPath),
      fs.readFileSync(selectedPath),
      validate,
      signal,
    );
  }
}

/** Player session cache deliberately has no filesystem reference or persistence method. */
export class SessionMemory {
  constructor() {
    this.entries = new Map(); // Session-owned LRU data.
    this.bytes = 0; // Compressed memory byte usage.
  }
  /** @param {string} id Resource identity. @param {Buffer} bytes Verified resource bytes. */
  put(id, bytes) {
    requireCondition(bytes.length <= LIMITS.playerCacheBytes, "CAPACITY");
    this.bytes -= this.entries.get(id)?.length ?? 0;
    this.entries.delete(id);
    while (this.bytes + bytes.length > LIMITS.playerCacheBytes) {
      const oldest = this.entries.keys().next().value; // Least recently used identity.
      this.bytes -= this.entries.get(oldest).length;
      this.entries.delete(oldest);
    }
    this.entries.set(id, Buffer.from(bytes));
    this.bytes += bytes.length;
  }
  /** @param {string} id Requested resource. */
  get(id) {
    const bytes = this.entries.get(id); // Borrowed data is copied to prevent mutation.
    if (!bytes) return undefined;
    this.entries.delete(id);
    this.entries.set(id, bytes);
    return Buffer.from(bytes);
  }
  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}

/** @param {unknown} entry One local position, measured from the room layer in CSS pixels. */
export function validateDicePopupPosition(entry) {
  exactObject(entry, ["roomId", "x", "y"]);
  entityId(entry.roomId);
  integer(entry.x, 0, ENGINE.dicePopupCoordinate);
  integer(entry.y, 0, ENGINE.dicePopupCoordinate);
  return entry;
}

/** @param {unknown} settings Persisted personal preferences, never room state. */
export function validateSettings(settings) {
  exactObject(settings, [
    "formatVersion",
    "language",
    "volume",
    "autosave",
    "autosaveMinutes",
    ...(Object.hasOwn(settings, "toolColor") ? ["toolColor"] : []),
    ...(Object.hasOwn(settings, "bindings") ? ["bindings"] : []),
    ...(Object.hasOwn(settings, "dicePopupPositions") ? ["dicePopupPositions"] : []),
  ]);
  validateToolColor(settings.toolColor ?? TOOLS.color);
  validateBindings(settings.bindings ?? DEFAULT_BINDINGS);
  requireCondition(settings.formatVersion === ENGINE.formatVersion, "VERSION");
  boundedText(settings.language, ENGINE.idCharacters, 1);
  requireCondition(
    Number.isInteger(settings.volume) &&
      settings.volume >= 0 &&
      settings.volume <= LIMITS.volumeMax,
  );
  requireCondition(
    typeof settings.autosave === "boolean" &&
      LIMITS.autosaveMinutes.includes(settings.autosaveMinutes),
  );
  const positions = Object.hasOwn(settings, "dicePopupPositions")
    ? settings.dicePopupPositions
    : []; // Older v1 files omit the list.
  requireCondition(Array.isArray(positions));
  requireCondition(positions.length <= ENGINE.dicePopupPositions, "CAPACITY");
  const roomIds = new Set(); // Each verified room has at most one position.
  for (const entry of positions) {
    validateDicePopupPosition(entry); // entry is an untrusted persisted position.
    requireCondition(!roomIds.has(entry.roomId));
    roomIds.add(entry.roomId);
  }
  serializedBytes(settings, ENGINE.settingsBytes);
  return {
    ...settings,
    toolColor: settings.toolColor ?? TOOLS.color,
    bindings: settings.bindings ?? { ...DEFAULT_BINDINGS },
    dicePopupPositions: positions,
  }; // Legacy v1 files receive defaults in memory; disk is changed only by explicit save.
}

/** Default local settings defined by 1.1.3, 4.2 and 5.7. */
export const DEFAULT_SETTINGS = Object.freeze({
  toolColor: TOOLS.color,
  bindings: DEFAULT_BINDINGS,
  formatVersion: 1,
  language: "zh-TW",
  volume: LIMITS.volumeDefault,
  autosave: true,
  autosaveMinutes: LIMITS.autosaveDefaultMinutes,
});

/** Only allow-listed diagnostic event codes are logged; caller payloads cannot enter the log. */
export class SafeLog {
  constructor() {
    this.entries = []; /* Bounded in-memory operational events; never persisted. */
  }
  /** @param {string} code Diagnostic category from the fixed allow-list. */
  record(code) {
    requireCondition(["START", "STOP", "IO", "AUTH", "INVALID", "CAPACITY"].includes(code));
    this.entries.push({ code, time: new Date().toISOString() });
    if (this.entries.length > ENGINE.logEntries) this.entries.shift();
  }
}
