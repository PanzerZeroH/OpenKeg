import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { BACKUP } from "../shared/backup-policy.mjs";
import { requireCondition, DomainError, publicError } from "../shared/errors.mjs";
import { exactObject, integer, parseJson } from "../shared/validation.mjs";
import { encodeSave, readSave } from "./save-codec.mjs";
import { decodeImage, imageHash } from "./assets.mjs";
import { hashFile, readBackupIndex, copyExtent } from "./backup-codec.mjs";

/** Actual references, including hidden worlds; a stale asset registry is not evidence of use.
 * @param {object} state Already validated committed/candidate world. */
export function referencedAssets(state) {
  const used = new Set(); // IDs used by maps/cards/objects/marks only.
  const icons = new Set(); // Marks must resolve to original StatusIcons, not another category sharing an ID.
  for (const card of state.cards) if (card.base.tokenImage) used.add(card.base.tokenImage); // card includes private cards.
  for (const scene of state.scenes) {
    // scene includes hidden scenes and every persisted floor.
    for (const map of scene.maps) used.add(map.assetId); // map owns a map original.
    for (const object of scene.objects) used.add(object.assetId); // object owns an object original.
    for (const token of scene.tokens)
      for (const id of token.statusIcons) {
        used.add(id);
        icons.add(id);
      } // token/id preserve unavailable old marks too.
  }
  return {
    assets: state.assets.filter((asset) => used.has(asset.id)),
    missing: [...used].filter(
      (id) =>
        !state.assets.some(
          (asset) => asset.id === id && (!icons.has(id) || asset.category === "StatusIcons"),
        ),
    ),
  }; // asset/id are matched by identity, never display name.
}

/** Share large values/templates while changing only reference-bearing containers.
 * @param {object} state Validated frozen source. @param {object[]} assets Selected/remapped references.
 * @param {Map} mapping Original ID -> imported ID. */
function remapWorld(state, assets, mapping = new Map()) {
  const remap = (id) => mapping.get(id) ?? id; // id preserves unchanged entity/unknown-mark identities.
  const snapshots = new Set(state.cards.map((card) => card.templateSnapshotHash)); // card selects only referenced snapshots.
  return Object.freeze({
    ...state,
    assets,
    snapshots: state.snapshots.filter((snapshot) => snapshots.has(snapshot.hash)), // snapshot payload remains shared.
    cards: state.cards.map((card) => ({
      ...card,
      base: { ...card.base, tokenImage: remap(card.base.tokenImage) },
    })), // card values are never cloned.
    scenes: state.scenes.map((scene) => ({
      ...scene,
      maps: scene.maps.map((map) => ({ ...map, assetId: remap(map.assetId) })), // map keeps geometry/order/publicity.
      objects: scene.objects.map((object) => ({ ...object, assetId: remap(object.assetId) })), // object keeps all persisted state.
      tokens: scene.tokens.map((token) => ({
        ...token,
        statusIcons: token.statusIcons.map(remap),
      })), // token order and mark order survive remapping.
    })),
  });
}

/** @param {object} state Immutable world. @param {string} filename Exclusive private save output.
 * @param {AbortSignal} signal Job lifetime. */
async function writeWorld(state, filename, signal) {
  const handle = await promises.open(filename, "wx"); // Private stage owns this descriptor.
  try {
    for await (const chunk of encodeSave(state, signal)) await handle.writeFile(chunk); // chunk is bounded by the ordinary save codec.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await readSave(
    filename,
    signal,
    false,
    (await hashFile(filename, signal)).slice("sha256:".length),
  );
}

/** GM-only export/import transactions. The ordinary save mutex and asset mutex protect all publication. */
export class Backups {
  /** @param {Saves} saves Existing save/load/lifecycle owner. @param {Function} assets Current shared AssetService. */
  constructor(saves, assets) {
    this.saves = saves; // Hosting and sole local file-job authority.
    this.files = saves.store.files; // Existing portable root/link policy.
    this.assets = assets; // Resolve fresh service after new-room capture.
    this.status = { phase: "idle", completed: 0, total: 0, error: null, last: null }; // Safe metadata only.
    this.upload = null; // One local selected-file session, never exposed to the room transport.
    this.recover();
  }
  context() {
    requireCondition(
      this.saves.rooms.phase === "hosting" && this.saves.host === this.saves.rooms.host,
      "AUTH",
    );
    this.saves.host.authority.authenticated(this.saves.host.gm);
    return this.saves.host;
  }
  directory() {
    this.files.assertRegular(this.files.root, true);
    const directory = path.join(this.files.root, "Backups"); // Fixed managed namespace.
    this.files.assertRegular(directory, true);
    return directory;
  }
  /** @param {string} name Opaque generated backup handle. */
  resolve(name) {
    requireCondition(typeof name === "string" && /^[a-f0-9-]{36}\.trpgbackup$/.test(name), "PATH");
    return this.files.resolve(`Backups/${name}`);
  }
  /** A stage contains only generated flat files; verify the absolute parent before deletion.
   * @param {string} directory Internally generated owned stage. */
  clean(directory) {
    requireCondition(
      path.dirname(path.resolve(directory)) === this.directory() &&
        /^stage-[a-f0-9-]{36}$/.test(path.basename(directory)),
      "PATH",
    );
    if (!fs.existsSync(directory)) return;
    this.files.assertRegular(directory, true);
    for (const entry of fs.readdirSync(directory)) {
      // entry must remain a regular private file; never follow nested directories or planted links.
      const filename = path.join(directory, entry); // Validated direct child.
      this.files.assertRegular(filename);
      fs.unlinkSync(filename);
    }
    fs.rmdirSync(directory);
  }
  /** Crash journal never overwrites existing originals; save publication is the transaction commit point.
   * @param {string} directory Owned stage. @param {object} assets Current registry service. */
  rollback(directory, assets) {
    const journalPath = path.join(directory, "journal.json"); // Fixed internal name, not archive controlled.
    if (!fs.existsSync(journalPath)) return;
    this.files.assertRegular(journalPath);
    requireCondition(fs.statSync(journalPath).size <= BACKUP.indexBytes, "CAPACITY");
    const journal = parseJson(fs.readFileSync(journalPath), BACKUP.indexBytes); // Bounded before trusted cleanup decisions.
    exactObject(journal, ["save", "originals", "ids", "caches"]);
    const save = this.saves.store.resolve("manual", journal.save); // Validated opaque UUID handle.
    requireCondition(
      Array.isArray(journal.originals) &&
        Array.isArray(journal.ids) &&
        journal.originals.length < BACKUP.entries,
      "INVALID",
    );
    if (fs.existsSync(save)) return; // Entire import committed; leave verified files/registry intact.
    for (const original of [...journal.originals, ...journal.caches]) {
      // original is restricted to generated unique originals/cache, never arbitrary settings or user filenames.
      requireCondition(
        /^(?:(?:Maps|CharacterImages|ObjectImages|StatusIcons)\/[a-f0-9-]{36}\.asset|GMCache\/[a-f0-9]{64}\.png)$/.test(
          original,
        ),
        "PATH",
      );
      const target = this.files.resolve(original); // Reject links even during recovery.
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
    const remaining = assets.records.filter((record) => !journal.ids.includes(record.id)); // record removes only transaction-created IDs.
    if (remaining.length !== assets.records.length) assets.commit(remaining, () => {});
  }
  recover() {
    const assets = this.assets(); // Initialized production registry before any room can open.
    for (const entry of fs.readdirSync(this.directory())) {
      // entry identifies only this service's known stage namespace.
      if (!/^stage-[a-f0-9-]{36}$/.test(entry)) continue;
      const directory = path.join(this.directory(), entry); // Verified by clean/rollback before touching contents.
      this.files.assertRegular(directory, true);
      this.rollback(directory, assets);
      this.clean(directory);
    }
  }
  /** @param {string} phase Export/import operation label. @param {Function} operation Async owned body. */
  async run(phase, operation) {
    const host = this.context(); // Bound authority cannot silently change across I/O.
    requireCondition(!this.saves.active, "BUSY");
    const assets = this.assets(); // Shared map/card/icon registry mutation lock.
    requireCondition(!assets.busy, "BUSY");
    const state = host.authority.state; // O(1) synchronous committed snapshot capture.
    const job = { controller: new AbortController(), promise: null }; // Existing reset/close/cancel abort owner.
    const directory = path.join(this.directory(), `stage-${randomUUID()}`); // Exclusive private flat staging.
    fs.mkdirSync(directory);
    this.saves.active = job;
    assets.busy = true;
    this.status = { phase, completed: 0, total: 0, error: null, last: null };
    job.promise = (async () => {
      let cleanup = true; // A failed rollback retains its durable journal for the next startup instead of losing recovery intent.
      try {
        const result = await operation({ directory, signal: job.controller.signal, state, assets }); // result is a verified publication receipt.
        this.status = { ...this.status, phase: "idle", last: result };
        return result;
      } catch (error) {
        // error contains no private contents; missing IDs are the only optional public metadata.
        this.status = {
          ...this.status,
          phase: "idle",
          error: publicError(job.controller.signal.aborted ? new DomainError("CANCELLED") : error),
        };
        try {
          this.rollback(directory, assets);
        } catch (rollbackError) {
          cleanup = false;
          throw rollbackError;
        } // rollbackError must remain visible; never claim a cleaned import.
        throw job.controller.signal.aborted ? new DomainError("CANCELLED") : error;
      } finally {
        try {
          if (cleanup) this.clean(directory);
        } finally {
          assets.busy = false;
          if (this.saves.active === job) this.saves.active = null;
        }
      }
    })();
    return job.promise;
  }
  export() {
    return this.run("exporting", async ({ directory, signal, state }) => {
      // directory/signal/state belong to the captured job; later room changes do not enter this backup.
      const references = referencedAssets(state); // Strict approved missing-original policy.
      const missing = [...references.missing]; // All unavailable IDs are reported together.
      const sources = new Map(); // Hash -> verified source path/byte count; aliases deduplicate payloads.
      for (const asset of references.assets) {
        // asset is validated in the committed state, but its on-disk original may have changed.
        signal.throwIfAborted();
        try {
          const source = this.files.resolve(asset.relativePath); // Recheck links and managed category.
          requireCondition(
            fs.statSync(source).size === asset.bytes &&
              (await hashFile(source, signal)) === asset.hash,
            "INTEGRITY",
          );
          sources.set(asset.hash, { source, bytes: asset.bytes });
        } catch {
          signal.throwIfAborted();
          missing.push(asset.id);
        }
      }
      if (missing.length) throw new DomainError("BACKUP_MISSING", { ids: missing.join(", ") });
      const savePath = path.join(directory, "world"); // Ordinary save contains its own referenced snapshots.
      await writeWorld(remapWorld(state, references.assets), savePath, signal);
      const entries = [
        {
          path: "world.trpgsave",
          hash: await hashFile(savePath, signal),
          bytes: fs.statSync(savePath).size,
          offset: 0,
        },
      ]; // Index begins with the independently valid save.
      const payloads = [savePath]; // Trusted source paths corresponding to index entries.
      let total = entries[0].bytes; // Stored/expanded payload size, not complete file overhead.
      for (const [hash, source] of sources) {
        // hash/source describe one deduplicated verified original.
        entries.push({
          path: `originals/${hash.slice("sha256:".length)}`,
          hash,
          bytes: source.bytes,
          offset: total,
        });
        payloads.push(source.source);
        total += source.bytes;
      }
      const index = Buffer.from(
        JSON.stringify({
          formatVersion: 1,
          compression: "none",
          storedBytes: total,
          expandedBytes: total,
          entries,
          assets: references.assets,
        }),
      ); // Small bounded metadata, never world JSON.
      requireCondition(
        index.length <= BACKUP.indexBytes &&
          entries.length <= BACKUP.entries &&
          total + index.length + Buffer.byteLength(BACKUP.signature) + BACKUP.lengthBytes <=
            BACKUP.totalBytes,
        "CAPACITY",
      );
      this.status.total = total;
      const temporary = path.join(directory, "archive"); // Published only after a complete recheck.
      const handle = await promises.open(temporary, "wx"); // Exclusive private output.
      try {
        const length = Buffer.alloc(BACKUP.lengthBytes); // Fixed-width index length.
        length.writeUInt32BE(index.length);
        await handle.writeFile(Buffer.from(BACKUP.signature));
        await handle.writeFile(length);
        await handle.writeFile(index);
        for (const [position, source] of payloads.entries()) {
          // position/source link trusted filesystem source to its immutable expected digest.
          this.files.assertRegular(source); // Recheck original/save links immediately before the copy verification pass.
          const digest = await hashFile(source, signal); // A source changed after capture must fail, never claim completeness.
          requireCondition(
            digest === entries[position].hash &&
              fs.statSync(source).size === entries[position].bytes,
            "INTEGRITY",
          );
          for await (const chunk of fs.createReadStream(source, {
            end: entries[position].bytes - 1,
            highWaterMark: BACKUP.chunkBytes,
            signal,
          })) {
            // chunk remains bounded under native file backpressure.
            signal.throwIfAborted();
            await handle.writeFile(chunk);
            this.status.completed += chunk.length;
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const verified = await readBackupIndex(temporary, signal); // Physical length and every copied digest before publication.
      for (const entry of verified.index.entries)
        requireCondition(
          (await hashFile(
            temporary,
            signal,
            verified.start + entry.offset,
            verified.start + entry.offset + entry.bytes,
          )) === entry.hash,
          "INTEGRITY",
        ); // entry is a fixed verified extent.
      const name = `${randomUUID()}.trpgbackup`; // No display-name overwrite policy.
      signal.throwIfAborted();
      fs.renameSync(temporary, this.resolve(name));
      return { name, bytes: fs.statSync(this.resolve(name)).size, originals: sources.size };
    });
  }
  /** @param {object} input Exact declared selected-file size; cannot choose filesystem paths. */
  beginUpload(input) {
    exactObject(input, ["bytes"]);
    integer(input.bytes, 1, BACKUP.totalBytes);
    this.context();
    requireCondition(!this.saves.active && !this.upload, "BUSY");
    requireCondition(!this.assets().busy, "BUSY");
    const stream = new PassThrough({ highWaterMark: BACKUP.chunkBytes }); // Bounded bridge lets each native HTTP request finish within the existing deadline.
    stream.on("error", () => {}); // The disk consumer reports the error; also cover abort before its first awaited open completes.
    const upload = {
      token: randomUUID(),
      stream,
      bytes: input.bytes,
      offset: 0,
      writing: false,
      timer: null,
      promise: null,
    }; // Owned session cursor, capability and cleanup.
    const pending = this.import(stream, input.bytes); // Acquires the existing file/asset mutex immediately.
    upload.promise = pending;
    this.upload = upload;
    this.touchUpload(upload);
    void pending.then(
      () => this.clearUpload(upload),
      () => this.clearUpload(upload),
    ); // Completion/failure always drops the bridge/token/timer; the caller still receives the original rejection.
    return { token: upload.token, chunkBytes: BACKUP.uploadBytes };
  }
  /** @param {object} upload Current owned session. */
  touchUpload(upload) {
    clearTimeout(upload.timer);
    upload.timer = setTimeout(
      () => upload.stream.destroy(new DomainError("CANCELLED")),
      BACKUP.uploadIdleMs,
    );
    upload.timer.unref?.();
  }
  /** @param {object} upload Completed or failed session. */
  clearUpload(upload) {
    clearTimeout(upload.timer);
    upload.stream.destroy();
    if (this.upload === upload) this.upload = null;
  }
  /** @param {string} token Unguessable local upload capability. @param {number} offset Exact sequential byte cursor.
   * @param {AsyncIterable<Buffer>} stream One bounded native HTTP body. */
  async uploadChunk(token, offset, stream) {
    this.context();
    const upload = this.upload; // Bound session; another browser cannot use a stale token.
    requireCondition(upload && upload.token === token && !upload.writing, "STALE");
    requireCondition(offset === upload.offset, "STALE");
    upload.writing = true;
    let received = 0; // Independent per-request cap, regardless of headers or total file size.
    try {
      for await (const chunk of stream) {
        // chunk is a native network segment; the PassThrough backpressure limits queued bytes.
        received += chunk.length;
        requireCondition(
          received <= BACKUP.uploadBytes && upload.offset + chunk.length <= upload.bytes,
          "CAPACITY",
        );
        this.touchUpload(upload);
        if (!upload.stream.write(chunk)) await once(upload.stream, "drain");
        upload.offset += chunk.length;
      }
      requireCondition(received > 0, "INVALID");
      return { offset: upload.offset };
    } catch (error) {
      upload.stream.destroy(error);
      throw error;
    } finally {
      // error cancels the entire uncommitted session, never leaves an ambiguous retry cursor.
      upload.writing = false;
    }
  }
  /** @param {object} input Exact upload capability; finishing still validates all archive/image/save contents. */
  async finishUpload(input) {
    exactObject(input, ["token"]);
    this.context();
    const upload = this.upload; // Capture promise before completion clears the public session slot.
    requireCondition(upload && upload.token === input.token && !upload.writing, "STALE");
    requireCondition(upload.offset === upload.bytes, "INTEGRITY");
    clearTimeout(upload.timer);
    upload.stream.end();
    return upload.promise;
  }
  /** @param {AsyncIterable<Buffer>} stream Explicit local upload. @param {number} total Declared physical length. */
  import(stream, total) {
    integer(total, 1, BACKUP.totalBytes);
    return this.run("importing", async ({ directory, signal, assets, state }) => {
      // directory/signal/assets are exclusive until final synchronous publication or rollback.
      this.status.total = total;
      const archive = path.join(directory, "archive"); // Upload is never a selectable backup or save.
      const handle = await promises.open(archive, "wx"); // Bounded disk stream, no full browser/core buffer.
      const abort = () => stream.destroy?.(new DomainError("CANCELLED")); // Interrupt a stalled native upload when lifecycle or explicit cancel fires.
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); // A cancel/reset may arrive while exclusive file open is still awaiting the OS.
      try {
        for await (const chunk of stream) {
          // chunk is untrusted native input; cumulative cap includes lying/absent body lengths.
          signal.throwIfAborted();
          this.status.completed += chunk.length;
          requireCondition(this.status.completed <= total, "CAPACITY");
          await handle.writeFile(chunk);
        }
        requireCondition(this.status.completed === total, "INTEGRITY");
        await handle.sync();
      } finally {
        signal.removeEventListener("abort", abort);
        await handle.close();
      }
      const { index, start } = await readBackupIndex(archive, signal); // Only strict v1 no-compression extents are supported.
      for (const [position, entry] of index.entries.entries()) {
        // position is a generated flat filename, never entry.path.
        await copyExtent(
          archive,
          path.join(directory, `payload-${position}`),
          signal,
          start + entry.offset,
          entry.bytes,
          entry.hash,
        );
      }
      const candidate = await readSave(path.join(directory, "payload-0"), signal); // Complete ordinary-save/schema/snapshot validation.
      const referenced = referencedAssets(candidate); // Container and world must describe the exact same actual originals.
      requireCondition(
        !referenced.missing.length &&
          referenced.assets.length === candidate.assets.length &&
          isDeepStrictEqual(referenced.assets, index.assets),
        "INTEGRITY",
      );
      const records = []; // Fully decoded proposed registry entries, not visible until all succeed.
      const references = []; // Rewritten ordinary-save image references.
      const mapping = new Map(); // Every entity reference follows collision remapping, including status marks.
      const moves = []; // Staged original/game file -> unique managed destination.
      for (const asset of index.assets) {
        // asset IDs may conflict with the target registry; never overwrite target identities or paths.
        const position = index.entries.findIndex(
          (entry) => entry.hash === asset.hash && entry.path !== "world.trpgsave",
        ); // entry locates deduplicated original bytes.
        const bytes = await promises.readFile(path.join(directory, `payload-${position}`)); // One original at a time, bounded by existing category ceilings.
        const decoded = await decodeImage(asset.category, bytes, signal); // Native worker validates all pixels and category limits before commit.
        const id =
          assets.records.some((record) => record.id === asset.id) ||
          state.assets.some((reference) => reference.id === asset.id)
            ? randomUUID()
            : asset.id; // record/reference prevent replacing existing or currently missing originals.
        const filename = randomUUID(); // Unique write path independent of archive names/IDs.
        const relativePath = `${asset.category}/${filename}.asset`; // Old same-name files remain byte-identical.
        const gameHash = imageHash(decoded.game); // Rebuild derived cache locally, never trust embedded executable/derivative files.
        const gamePath = `GMCache/${gameHash.slice("sha256:".length)}.png`; // Content-addressed immutable derivative.
        const record = {
          id,
          category: asset.category,
          name: `${filename}.${decoded.original.format === "jpeg" ? "jpg" : decoded.original.format}`,
          relativePath,
          original: { ...decoded.original, hash: asset.hash, bytes: asset.bytes },
          game: {
            format: "png",
            hash: gameHash,
            bytes: decoded.game.length,
            ...decoded.dimensions,
            relativePath: gamePath,
          },
        }; // Matches existing AssetService index schema.
        const stagedOriginal = path.join(directory, `original-${filename}`); // Alias categories get independent managed references, shared archive bytes.
        await copyExtent(
          path.join(directory, `payload-${position}`),
          stagedOriginal,
          signal,
          0,
          asset.bytes,
          asset.hash,
        ); // Durable original staging; aliases never publish an unsynced copy.
        moves.push({ source: stagedOriginal, destination: relativePath });
        if (
          !fs.existsSync(this.files.resolve(gamePath)) &&
          !moves.some((move) => move.destination === gamePath)
        ) {
          // move avoids duplicate same-hash cache publication.
          const stagedGame = path.join(directory, `game-${filename}`); // Small bounded decoded PNG.
          const gameHandle = await promises.open(stagedGame, "wx"); // Each derived cache is durable before publication too.
          try {
            await gameHandle.writeFile(decoded.game);
            await gameHandle.sync();
          } finally {
            await gameHandle.close();
          }
          moves.push({ source: stagedGame, destination: gamePath });
        } else if (fs.existsSync(this.files.resolve(gamePath)))
          requireCondition(
            (await hashFile(this.files.resolve(gamePath), signal)) === gameHash,
            "INTEGRITY",
          );
        records.push(record);
        references.push({
          id,
          category: asset.category,
          relativePath,
          hash: asset.hash,
          bytes: asset.bytes,
        });
        mapping.set(asset.id, id);
      }
      const rewritten = remapWorld(candidate, references, mapping); // Large card values/template payloads remain shared.
      assets.validateWorldBudgets(rewritten, [...assets.records, ...records]);
      const stagedSave = path.join(directory, "rewritten"); // Validate remapped world before any publication.
      await writeWorld(rewritten, stagedSave, signal);
      const name = `${randomUUID()}.trpgsave`; // Imported save is manual, retained across future rooms.
      const journal = {
        save: name,
        originals: moves
          .filter((move) => !move.destination.startsWith("GMCache/"))
          .map((move) => move.destination),
        caches: moves
          .filter((move) => move.destination.startsWith("GMCache/"))
          .map((move) => move.destination),
        ids: records.map((record) => record.id),
      }; // move/record enumerate only newly created resources.
      const journalHandle = fs.openSync(path.join(directory, "journal.json"), "wx"); // Durable rollback intent precedes the first move.
      try {
        fs.writeFileSync(journalHandle, JSON.stringify(journal));
        fs.fsyncSync(journalHandle);
      } finally {
        fs.closeSync(journalHandle);
      }
      signal.throwIfAborted();
      for (const move of moves) {
        // move destinations must still be absent; no await separates all final checks and publication.
        requireCondition(!fs.existsSync(this.files.resolve(move.destination)), "CONFLICT");
      }
      for (const move of moves) fs.renameSync(move.source, this.files.resolve(move.destination)); // move publishes only previously absent originals/cache.
      assets.commit([...assets.records, ...records], () => {}, signal);
      fs.renameSync(stagedSave, this.saves.store.resolve("manual", name)); // Commit point: never calls reset/load or changes current room state.
      return {
        kind: "manual",
        name,
        bytes: fs.statSync(this.saves.store.resolve("manual", name)).size,
        originals: records.length,
      };
    });
  }
}
