import fs from "node:fs";
import { compareIconNames } from "../shared/status-icons.mjs";
import path from "node:path";
import { sandboxImage } from "./image-sandbox.mjs";
import { createHash, randomUUID } from "node:crypto";
import { DomainError, requireCondition, publicError } from "../shared/errors.mjs";
import { ENGINE, LIMITS } from "../shared/limits.mjs";
import { exactObject, parseJson, entityId } from "../shared/validation.mjs";
import {
  IMAGE_ENGINE,
  imageRule,
  validateImageSize,
  gameDimensions,
  imageBudget,
  imagePlaceholder,
} from "../shared/image-policy.mjs";
import { safeName } from "./files.mjs";

/** Local-only sidecar; persistent world references retain their existing five fields. */
const INDEX_PATH = "Settings/images.json";
/** Declared source suffixes. Internal imported UUID.asset files are checked by actual content. */
const FORMATS = Object.freeze({ ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" });

/** @param {Buffer} bytes Exact compressed content. */
export function imageHash(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** @param {object} record Local metadata proposed for persistence, checked again on startup. */
function validateRecord(record) {
  exactObject(record, ["id", "category", "name", "relativePath", "original", "game"]);
  entityId(record.id);
  imageRule(record.category);
  safeName(record.name);
  requireCondition(
    record.relativePath.startsWith(`${record.category}/`) &&
      record.relativePath.split("/").length === 2,
    "PATH",
  );
  safeName(record.relativePath.split("/")[1]);
  for (const [kind, metadata] of [
    ["original", record.original],
    ["game", record.game],
  ]) {
    // kind selects original/game rules; metadata is an untrusted persisted sidecar member.
    exactObject(
      metadata,
      kind === "original"
        ? ["format", "hash", "bytes", "width", "height"]
        : ["format", "hash", "bytes", "width", "height", "relativePath"],
    );
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(metadata.hash), "INTEGRITY");
    requireCondition(["png", "jpeg", "webp"].includes(metadata.format));
    requireCondition(Number.isSafeInteger(metadata.bytes) && metadata.bytes > 0, "CAPACITY");
    validateImageSize(
      record.category,
      kind === "original" ? metadata.bytes : record.original.bytes,
      metadata.width,
      metadata.height,
    );
  }
  const dimensions = gameDimensions(record.category, record.original.width, record.original.height); // Recompute; sidecar cannot raise pixel budgets.
  requireCondition(
    record.game.format === "png" &&
      record.game.width === dimensions.width &&
      record.game.height === dimensions.height,
    "INTEGRITY",
  );
  requireCondition(
    record.game.bytes <=
      imageRule(record.category).gamePixels * IMAGE_ENGINE.channels +
        IMAGE_ENGINE.encodedOverheadBytes,
    "CAPACITY",
  );
  requireCondition(
    record.game.relativePath === `GMCache/${record.game.hash.slice("sha256:".length)}.png`,
    "PATH",
  );
}

/** @param {Buffer} bytes Untrusted local index content, bounded before parsing. */
function validateIndex(bytes) {
  const index = parseJson(bytes, LIMITS.templateBytes); // Bounded independent local sidecar, not shared world data.
  exactObject(index, ["formatVersion", "assets"]);
  requireCondition(
    index.formatVersion === ENGINE.formatVersion && Array.isArray(index.assets),
    "VERSION",
  );
  const identities = new Set(); // No aliases silently overwrite stable identities.
  const paths = new Set(); // Windows filename comparison must also be unique.
  for (const record of index.assets) {
    // record is one original and its sole active derivative.
    validateRecord(record);
    requireCondition(
      !identities.has(record.id) && !paths.has(record.relativePath.toLowerCase()),
      "CONFLICT",
    );
    identities.add(record.id);
    paths.add(record.relativePath.toLowerCase());
  }
  return index;
}

/** Decode only bounded bytes in a disposable native process; no path is sent to the decoder.
 * @param {string} category Product class. @param {Buffer} bytes Original data. @param {AbortSignal} signal Owner cancellation. */
export async function decodeImage(category, bytes, signal) {
  const rule = imageRule(category); // Check byte capacity before IPC allocation.
  requireCondition(
    Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= rule.bytes,
    "IMAGE_LIMIT",
  );
  signal?.throwIfAborted();
  return sandboxImage(category, bytes, signal);
}

/** GM-only managed image service. Do not hand this capability to a PL transport or session cache.
 * Mutations serialize with BUSY; validate-before-commit lets future scene owners reject budget conflicts.
 */
export class AssetService {
  /** @param {ManagedFiles} files Existing safe filesystem capability. */
  constructor(files) {
    this.files = files; // Single portable UserData owner.
    this.busy = false; // No overlapping scan/import index writes.
    const index = files.readJson(
      INDEX_PATH,
      { formatVersion: ENGINE.formatVersion, assets: [] },
      LIMITS.templateBytes,
    ); // Persisted originals/derivative metadata.
    this.records = validateIndex(Buffer.from(JSON.stringify(index))).assets;
    for (const record of this.records) {
      // record paths are checked even if original is currently missing.
      files.resolve(record.relativePath);
      files.resolve(record.game.relativePath);
    }
  }

  /** @param {string} category Image class. Returns independent metadata copies. */
  list(category) {
    imageRule(category);
    return structuredClone(this.records.filter((record) => record.category === category)); // record is one local asset; never automatically sent to PL.
  }

  /** @param {string} id Stable original ID. @param {object[]} records Candidate registry for transaction validation. */
  record(id, records = this.records) {
    const record = records.find((entry) => entry.id === id); // entry is one service-owned original.
    requireCondition(Boolean(record), "NOT_FOUND");
    return structuredClone(record);
  }

  /** Existing persistent-world reference shape. @param {string} id Stable original ID. */
  reference(id) {
    const record = this.record(id); // Paths/hashes are local GM persistent metadata, not bootstrap data.
    return {
      id: record.id,
      category: record.category,
      relativePath: record.relativePath,
      hash: record.original.hash,
      bytes: record.original.bytes,
    };
  }

  /** @param {string} relativePath Safe managed original/cache path. @param {number} maximum Byte bound before read allocation. */
  readBounded(relativePath, maximum) {
    const target = this.files.resolve(relativePath); // Existing path/links validated by ManagedFiles.
    requireCondition(fs.existsSync(target), "IMAGE_MISSING");
    requireCondition(fs.statSync(target).size <= maximum, "IMAGE_LIMIT");
    return fs.readFileSync(target);
  }

  /** @param {object} record Committed metadata; verify original even when derivative already exists.
   * @param {'game'|'original'} kind Requested version; caller is responsible for recipient permission. */
  read(record, kind = "game") {
    requireCondition(["game", "original"].includes(kind));
    const original = this.readBounded(record.relativePath, imageRule(record.category).bytes); // Prevent stale cache masking external deletion/replacement.
    requireCondition(
      original.length === record.original.bytes && imageHash(original) === record.original.hash,
      "IMAGE_CORRUPT",
    );
    if (kind === "original") return original;
    let bytes; // Verified derivative bytes; a missing cache is distinct from a missing original.
    try {
      bytes = this.readBounded(record.game.relativePath, record.game.bytes);
    } catch (error) {
      // Only a derivative absence becomes local corruption/rebuild; preserve other failure codes.
      if (error.code === "IMAGE_MISSING") throw new DomainError("IMAGE_CORRUPT");
      throw error;
    }
    requireCondition(
      bytes.length === record.game.bytes && imageHash(bytes) === record.game.hash,
      "IMAGE_CORRUPT",
    );
    return bytes;
  }

  /** Presentation failure is classified without changing persistent reference/configuration.
   * @param {string} id Stable ID. @param {object} placement Unmodified configured dimensions/location. */
  resolve(id, placement) {
    const record = this.record(id); // Last good metadata survives missing/corrupt source.
    try {
      return { kind: "image", record, bytes: this.read(record) };
    } catch (error) {
      // error must be a known source/cache failure; IO and access failures are not hidden as missing images.
      if (!["IMAGE_MISSING", "IMAGE_CORRUPT", "IMAGE_LIMIT"].includes(error.code)) throw error;
      return imagePlaceholder(
        placement,
        record.name,
        error.code === "IMAGE_MISSING" ? "IMAGE_MISSING" : "IMAGE_CORRUPT",
      );
    }
  }

  /** Build an immutable new game version before touching the index. @param {string} category Image class.
   * @param {string} name Display filename. @param {string} relativePath Source location. @param {Buffer} bytes Original bytes.
   * @param {string} id Stable ID. @param {AbortSignal} signal Cancellation owner. */
  async prepare(category, name, relativePath, bytes, id, signal) {
    const decoded = await decodeImage(category, bytes, signal); // Full validation before any original/index writes.
    const suffix = name.slice(name.lastIndexOf(".")).toLowerCase(); // Declared format must agree with detected bytes.
    requireCondition(FORMATS[suffix] === decoded.original.format, "IMAGE_FORMAT");
    const hash = imageHash(decoded.game); // Game bytes, not source path, identify shared textures.
    const gamePath = `GMCache/${hash.slice("sha256:".length)}.png`; // Immutable content-addressed derivative; never overwrite a different version.
    const record = {
      id,
      category,
      name,
      relativePath,
      original: { ...decoded.original, hash: imageHash(bytes), bytes: bytes.length },
      game: {
        format: "png",
        hash,
        bytes: decoded.game.length,
        ...decoded.dimensions,
        relativePath: gamePath,
      },
    }; // Complete proposed registry entry.
    validateRecord(record);
    this.files.writeAtomic(
      gamePath,
      decoded.game,
      (content) => requireCondition(imageHash(content) === hash, "INTEGRITY"),
      signal,
    ); // content is staged derivative bytes.
    return record;
  }

  /** Atomic registry visibility: all aliases by ID observe the same version after one assignment.
   * @param {object[]} records Complete candidate registry. @param {Function} validate Synchronous GM scene budget guard.
   * @param {AbortSignal} signal Work owner cancellation. */
  commit(records, validate, signal) {
    const bytes = Buffer.from(
      JSON.stringify({ formatVersion: ENGINE.formatVersion, assets: records }),
    ); // Bounded sidecar, no image data.
    validateIndex(bytes);
    const publish = validate(structuredClone(records)); // Trusted validator may stage a no-throw synchronous world publication; existing validators' other return values remain ignored.
    signal?.throwIfAborted();
    this.files.writeAtomic(INDEX_PATH, bytes, validateIndex, signal);
    this.records = records;
    if (typeof publish === "function") publish(); // No await separates index visibility from matching scene revisions and world references.
  }

  /** Local explicit import; never accepts a remote filesystem path. Same-name conflicts do not overwrite.
   * @param {string} category Image class. @param {string} name Selected source filename.
   * @param {Buffer} bytes Selected source content. @param {object} options signal and synchronous validate callback. */
  async importBytes(category, name, bytes, options = {}) {
    requireCondition(!this.busy, "BUSY");
    imageRule(category);
    safeName(name);
    requireCondition(
      Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= imageRule(category).bytes,
      "IMAGE_LIMIT",
    );
    options.signal?.throwIfAborted();
    this.busy = true;
    let reservation = null; // Remote cumulative-disk admission released on every failure.
    let created = null; // Only this operation's uncommitted original may be removed after failure.
    let preparedCache = null; // Fully decoded but not-yet-registered game derivative, reclaimed on a rejected import.
    try {
      const existing = this.records.find(
        (record) =>
          record.category === category && record.name.toLowerCase() === name.toLowerCase(),
      ); // Windows logical name collision.
      if (existing) {
        requireCondition(imageHash(bytes) === existing.original.hash, "CONFLICT");
        this.read(existing, "original");
        return structuredClone(existing);
      }
      const duplicate = this.records.find(
        (record) => record.category === category && record.original.hash === imageHash(bytes),
      ); // Explicit imports can reuse verified same-category content.
      if (duplicate) {
        requireCondition(
          FORMATS[name.slice(name.lastIndexOf(".")).toLowerCase()] === duplicate.original.format,
          "IMAGE_FORMAT",
        );
        this.read(duplicate, "original");
        return structuredClone(duplicate);
      }
      reservation = options.remoteAdmission?.(
        this.files,
        bytes.length +
          imageRule(category).gamePixels * IMAGE_ENGINE.channels +
          IMAGE_ENGINE.encodedOverheadBytes,
      );
      const id = randomUUID(); // Path-independent identity.
      const relativePath = `${category}/${id}.asset`; // Imported original location, no caller-controlled write path.
      const record = await this.prepare(category, name, relativePath, bytes, id, options.signal); // Decode before writing original.
      preparedCache = record.game.relativePath;
      this.files.writeAtomic(
        relativePath,
        bytes,
        (content) => requireCondition(imageHash(content) === record.original.hash, "INTEGRITY"),
        options.signal,
      ); // content is staged original.
      created = relativePath;
      this.commit([...this.records, record], options.validate ?? (() => {}), options.signal);
      reservation?.(record.original.bytes + record.game.bytes);
      created = null;
      preparedCache = null;
      return structuredClone(record);
    } finally {
      reservation?.();
      this.busy = false;
      if (created) fs.unlinkSync(this.files.resolve(created));
      if (
        preparedCache &&
        !this.records.some((record) => record.game.relativePath === preparedCache)
      ) {
        const cleanup = this.pruneCache(); // Only service-owned unreferenced hash files/backups; never an original or live derivative.
        requireCondition(cleanup.errors.length === 0, "IO");
      } // record compares retained decoded references before releasing a newly rejected cache.
    }
  }

  /** Explicit local selection only. No network route exposes this path-taking capability.
   * @param {string} category Image class. @param {string} selectedPath User-selected local file.
   * @param {object} options signal and synchronous validate callback. */
  async importSelectedFile(category, selectedPath, options = {}) {
    options.signal?.throwIfAborted();
    this.files.assertRegular(selectedPath);
    requireCondition(fs.statSync(selectedPath).size <= imageRule(category).bytes, "IMAGE_LIMIT");
    return this.importBytes(
      category,
      path.basename(selectedPath),
      fs.readFileSync(selectedPath),
      options,
    );
  }

  /** Rescan a dedicated category on explicit reload; no watcher, no original rewrites.
   * External map replacement retains ID. Non-map same-name replacement is reported as a conflict.
   * @param {string} category Image class. @param {object} options signal and synchronous validate callback. */
  async scan(category, options = {}) {
    requireCondition(!this.busy, "BUSY");
    imageRule(category);
    options.signal?.throwIfAborted();
    this.busy = true;
    try {
      const directory = this.files.resolve(`${category}/scan-probe`); // Validates category directory without accepting arbitrary paths.
      const names = []; // Bounded flat category inventory, never recursive.
      const handle = fs.opendirSync(path.dirname(directory)); // Directory handle is always released, including cancellation/capacity errors.
      try {
        let entry; // Next untrusted directory entry, checked by safe resolve before reading.
        while ((entry = handle.readSync()) !== null) {
          options.signal?.throwIfAborted();
          requireCondition(names.length < ENGINE.jsonNodes, "CAPACITY");
          names.push(entry.name);
        }
      } finally {
        handle.closeSync();
      }
      const candidate = structuredClone(this.records); // Whole-scan candidate prevents partial version visibility.
      const errors = []; // Local UI diagnostics only; never general logs or shared snapshots.
      const selected = []; // Current successful candidates only; stale indexed icons never enter a new room.
      const maximum = options.roomIcons ? LIMITS.statusIcons : Infinity; // Fixed first 64 usable sources, without decoding excess files.
      for (const name of names.sort((left, right) =>
        options.roomIcons
          ? compareIconNames(
              candidate.find((record) => record.relativePath === `${category}/${left}`)?.name ??
                left,
              candidate.find((record) => record.relativePath === `${category}/${right}`)?.name ??
                right,
            )
          : left.toLowerCase().localeCompare(right.toLowerCase(), "en"),
      )) {
        // name is one local directory entry; left/right provide case-insensitive stable display ordering.
        if (selected.length >= maximum) break; // Do not read, decode or transfer the 65th available source.
        options.signal?.throwIfAborted();
        if (name.includes(".transaction-")) continue;
        const relativePath = `${category}/${name}`; // Safe resolve below rejects junctions and unsafe names.
        const previous = candidate.find(
          (record) => record.relativePath.toLowerCase() === relativePath.toLowerCase(),
        ); // Original ID follows same managed source location.
        const legacy = this.files
          .list(category)
          .find((record) => record.relativePath.toLowerCase() === relativePath.toLowerCase()); // Adopt chapter02 imported originals without changing their IDs.
        if (!previous && !legacy && !FORMATS[name.slice(name.lastIndexOf(".")).toLowerCase()])
          continue;
        try {
          const bytes = this.readBounded(relativePath, imageRule(category).bytes); // Bound allocation before native worker.
          const renamed =
            options.roomIcons && !previous
              ? candidate
                  .filter(
                    (entry) =>
                      entry.category === category &&
                      entry.original.hash === imageHash(bytes) &&
                      !fs.existsSync(this.files.resolve(entry.relativePath)),
                  )
                  .toSorted((left, right) => compareIconNames(left.name, right.name))[0]
              : null; // entry/left/right recover missing-path originals by exact original content; matching duplicate bytes use deterministic old-name order, never a different image.
          const displayName = renamed ? name : (previous?.name ?? legacy?.name ?? name); // Imported originals may use UUID.asset disk names while retaining their selected display filename.
          const collision = candidate.find(
            (record) =>
              record.category === category &&
              record.name.toLowerCase() === displayName.toLowerCase() &&
              record.relativePath.toLowerCase() !== relativePath.toLowerCase() &&
              record.original.hash !== imageHash(bytes),
          ); // record detects a distinct-source same-name import, not an explicit in-place map replacement.
          requireCondition(!collision, "CONFLICT");
          if (previous?.original.hash === imageHash(bytes)) {
            try {
              this.read(previous);
              selected.push(previous);
              continue;
            } catch (error) {
              // Only known cache failures are rebuildable; permission/path failures must remain visible.
              if (!["IMAGE_MISSING", "IMAGE_CORRUPT", "IMAGE_LIMIT"].includes(error.code))
                throw error;
            }
          }
          if (previous && previous.original.hash !== imageHash(bytes))
            requireCondition(category === "Maps" || options.roomIcons, "CONFLICT");
          const record = await this.prepare(
            category,
            displayName,
            previous?.relativePath ?? relativePath,
            bytes,
            options.roomIcons && previous && previous.original.hash !== imageHash(bytes)
              ? randomUUID()
              : (previous?.id ?? renamed?.id ?? legacy?.id ?? randomUUID()),
            options.signal,
          ); // Candidate version has immutable game hash/path.
          const position = candidate.findIndex(
            (entry) => entry.id === record.id || entry.relativePath === record.relativePath,
          ); // entry identifies the candidate being replaced.
          if (position < 0) candidate.push(record);
          else candidate[position] = record;
          selected.push(record);
        } catch (error) {
          // Invalid individual source is reported and not registered; cancellation aborts the entire batch.
          options.signal?.throwIfAborted();
          if (
            ![
              "IMAGE_FORMAT",
              "IMAGE_ANIMATED",
              "IMAGE_CORRUPT",
              "IMAGE_LIMIT",
              "PATH",
              "CONFLICT",
              "IMAGE_MISSING",
            ].includes(error.code)
          )
            throw error;
          errors.push({ name, ...publicError(error) });
        }
      }
      for (const record of options.roomIcons
        ? selected
        : candidate.filter((entry) => entry.category === category)) {
        // entry/record identify missing indexed sources without deleting their references.
        if (!fs.existsSync(this.files.resolve(record.relativePath)))
          errors.push({ name: record.name, ...publicError(new DomainError("IMAGE_MISSING")) });
      }
      this.commit(candidate, options.validate ?? (() => {}), options.signal);
      return {
        assets: options.roomIcons ? structuredClone(selected) : this.list(category),
        available: structuredClone(selected), // Only sources that passed this scan, independent of retained references.
        errors,
        cacheCleanup: this.pruneCache(),
      };
    } finally {
      this.busy = false;
    }
  }

  /** Remove only service-generated, unreferenced derivatives after a committed registry swap.
   * Existing renderers/transfers must own returned Buffer snapshots, never lazy reads of old paths.
   * Cleanup failure is reported separately and never misrepresents a successful commit as rolled back. */
  pruneCache() {
    const live = new Set(this.records.map((record) => record.game.relativePath)); // record identifies the sole active derivative per source.
    const errors = []; // Sanitized maintenance failures, independent from source validation failures.
    let removed = 0; // Successfully reclaimed files, not original assets.
    let handle; // Nonrecursive iterator, released if it was successfully acquired.
    try {
      const directory = path.dirname(this.files.resolve("GMCache/probe")); // Validate cache directory before enumerating.
      handle = fs.opendirSync(directory);
      let entry; // Next cache entry; unknown filenames belong to other features and are untouched.
      while ((entry = handle.readSync()) !== null) {
        if (!/^[a-f0-9]{64}\.png(?:\.transaction-backup)?$/.test(entry.name)) continue;
        const relativePath = `GMCache/${entry.name}`; // Only our exact content-addressed filename grammar can be removed.
        if (live.has(relativePath.replace(/\.transaction-backup$/, ""))) continue;
        try {
          const target = relativePath.endsWith(".transaction-backup")
            ? path.join(directory, entry.name)
            : this.files.resolve(relativePath); // Internal atomic backups cannot pass public safeName; validate regular inode explicitly.
          this.files.assertRegular(target);
          fs.unlinkSync(target);
          removed++;
        } catch (error) {
          errors.push(publicError(error));
        } // error preserves visible cleanup failure, without OS paths.
      }
    } catch (error) {
      errors.push(publicError(error));
    } finally {
      // Directory-level failure is also an explicit maintenance warning after commit.
      handle?.closeSync();
    }
    return { removed, errors };
  }

  /** Pre-commit gate over actual service-owned records, including hidden placements.
   * @param {object} state Validated persistent world. @param {object[]} records Candidate registry on reload. */
  validateWorldBudgets(state, records = this.records) {
    const budgets = []; // Per-scene diagnostics; separate limits cannot subsidize each other.
    for (const scene of state.scenes) {
      // scene is a complete authoritative scene, including hidden entities.
      const maps = scene.maps.map((map) => this.record(map.assetId, records)); // map resolves only by stable ID.
      const tokens = scene.tokens.flatMap((token) => {
        // token's image comes from the authoritative bound card.
        const card = state.cards.find((entry) => entry.cardId === token.cardId); // entry is the associated card.
        requireCondition(Boolean(card));
        return card.base.tokenImage ? [this.record(card.base.tokenImage, records)] : [];
      });
      const objects = scene.objects.map((object) => this.record(object.assetId, records)); // object resolves an independent image class.
      budgets.push({
        sceneId: scene.sceneId,
        maps: imageBudget("Maps", maps),
        tokens: imageBudget("CharacterImages", tokens),
        objects: imageBudget("ObjectImages", objects),
      });
    }
    return budgets;
  }
}
