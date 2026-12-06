import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { SAVE } from "../shared/save-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition, publicError, DomainError } from "../shared/errors.mjs";
import { exactObject, integer } from "../shared/validation.mjs";
import { encodeSave, readSave } from "./save-codec.mjs";

/** Dedicated nested save namespace; no broadening of the general category/name API. */
const KINDS = Object.freeze(["manual", "automatic", "recovery"]);
/** Internal transaction files never appear as selectable saves. */
const TEMP = ".transaction-tmp";
/** Previous complete automatic slot remains recoverable across a failed rename. */
const BACKUP = ".transaction-backup";

/** Safe storage/codec boundary, usable by chapter32 without touching a running world. */
export class SaveStore {
  /** @param {ManagedFiles} files Portable managed root. @param {object} hooks Trusted test-only fault injection. */
  constructor(files, hooks = {}) {
    this.files = files; // Owner of the existing root/link policy.
    this.hooks = hooks; // No HTTP request can set these fault hooks.
    for (const kind of KINDS) {
      // kind is a fixed directory name, never an external path.
      const directory = this.directory(kind); // Validated save namespace.
      for (const entry of fs.readdirSync(directory)) {
        // entry is admitted before recovery touches any file.
        if (!entry.endsWith(TEMP) && !entry.endsWith(BACKUP)) continue;
        const suffix = entry.endsWith(TEMP) ? TEMP : BACKUP; // Known transaction suffix only.
        const name = entry.slice(0, -suffix.length); // Original opaque save handle.
        const target = this.resolve(kind, name); // Reject planted arbitrary recovery names.
        const internal = target + suffix; // Same-directory internal transaction path.
        files.assertRegular(internal);
        if (suffix === BACKUP && !fs.existsSync(target))
          fs.copyFileSync(internal, target, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(internal);
      }
    }
  }
  /** @param {string} kind Closed namespace. */
  directory(kind) {
    requireCondition(KINDS.includes(kind), "PATH");
    this.files.assertRegular(this.files.root, true);
    const parent = path.join(this.files.root, "Saves"); // Existing root must remain a real directory.
    this.files.assertRegular(parent, true);
    const directory = path.join(parent, kind); // Fixed child only.
    if (!fs.existsSync(directory)) fs.mkdirSync(directory);
    this.files.assertRegular(directory, true);
    return directory;
  }
  /** @param {string} kind Namespace. @param {string} name Opaque generated filename. */
  resolve(kind, name) {
    requireCondition(
      typeof name === "string" && /^(?:[a-f0-9-]{36}|slot-[123])\.trpgsave$/.test(name),
      "PATH",
    );
    const target = path.join(this.directory(kind), name); // Cannot escape its fixed managed namespace.
    if (fs.existsSync(target)) this.files.assertRegular(target);
    return target;
  }
  /** @param {string} kind Namespace. @param {number} page Zero-based bounded listing page. */
  list(kind, page = 0) {
    integer(page, 0, Number.MAX_SAFE_INTEGER);
    const entries = []; // File metadata only, never private world contents.
    for (const name of fs.readdirSync(this.directory(kind))) {
      // name is a possible selectable save, not a path supplied by the browser.
      if (!/^(?:[a-f0-9-]{36}|slot-[123])\.trpgsave$/.test(name)) continue;
      const metadata = fs.statSync(this.resolve(kind, name)); // Link/hardlink policy enforced before stat.
      entries.push({ kind, name, bytes: metadata.size, modified: metadata.mtimeMs });
    }
    entries.sort(
      (left, right) => right.modified - left.modified || left.name.localeCompare(right.name),
    ); // left/right are deterministic file ordering keys.
    return {
      entries: entries.slice(page * SAVE.pageSize, (page + 1) * SAVE.pageSize),
      total: entries.length,
      page,
    };
  }
  /** @param {string} kind Namespace. @param {string} name Selected opaque handle. @param {AbortSignal} signal Cancellation. */
  async read(kind, name, signal) {
    try {
      const state = await readSave(this.resolve(kind, name), signal); // Candidate validated before any online reset.
      const warnings = []; // Missing/mismatched images preserve their original references.
      for (const asset of state.assets) {
        // asset paths have already passed validateAsset; compare streamed original bytes, never decode or execute them.
        signal?.throwIfAborted();
        try {
          const target = this.files.resolve(asset.relativePath); // Recheck safe portable source.
          requireCondition(fs.statSync(target).size === asset.bytes, "INTEGRITY");
          const digest = createHash("sha256"); // Bounded original verification, no whole-image duplication.
          const stream = fs.createReadStream(target, { highWaterMark: SAVE.chunkBytes, signal }); // Owner releases automatically on exit.
          for await (const chunk of stream) digest.update(chunk); // chunk is one bounded original segment.
          requireCondition(`sha256:${digest.digest("hex")}` === asset.hash, "INTEGRITY");
        } catch (error) {
          // error becomes a safe warning only if this job is still active.
          signal?.throwIfAborted();
          warnings.push({ assetId: asset.id, ...publicError(error) });
        }
      }
      return { state, warnings };
    } catch (error) {
      // Native JSON/UTF-8 exceptions are malformed content, never raw messages in the UI.
      if (error instanceof SyntaxError || error instanceof TypeError)
        throw new DomainError("INVALID");
      throw error;
    }
  }
  /** @param {object} state Frozen validated authority root captured synchronously by Saves.
   * @param {string} kind manual/automatic/recovery. @param {AbortSignal} signal Room/job cancellation. */
  async write(state, kind, signal) {
    requireCondition(Object.isFrozen(state), "INVALID");
    let name = `${randomUUID()}.trpgsave`; // Manual/recovery never overwrite an existing named save.
    if (kind === "automatic") {
      const entries = this.list(kind).entries; // Only three generated slots are eligible for rotation.
      const names = Array.from(
        { length: LIMITS.autosaveCopies },
        (_, index) => `slot-${index + 1}.trpgsave`,
      ); // index maps to the fixed three-slot policy.
      name =
        names.find((candidate) => !entries.some((entry) => entry.name === candidate)) ??
        entries.filter((entry) => names.includes(entry.name)).at(-1).name; // candidate/entry compare only managed automatic handles.
    }
    const target = this.resolve(kind, name); // Destination and namespace verified before staging.
    const temporary = target + TEMP; // Exclusive same-directory staging.
    const backup = target + BACKUP; // Crash-safe previous slot.
    const digest = createHash("sha256"); // Exact complete container digest for verification without a second world tree.
    let owned = false; // Never clean a pre-existing staging file belonging to another operation.
    let handle; // Native descriptor closed on success/failure/cancel.
    try {
      signal?.throwIfAborted();
      handle = await promises.open(temporary, "wx");
      owned = true;
      for await (const chunk of encodeSave(state, signal)) {
        // chunk is at most SAVE.chunkBytes apart from the fixed header/footer.
        signal?.throwIfAborted();
        await this.hooks.chunk?.(chunk);
        await handle.writeFile(chunk);
        digest.update(chunk);
      }
      await handle.sync();
      await handle.close();
      handle = null;
      await this.hooks.staged?.(temporary);
      this.files.assertRegular(temporary);
      await readSave(temporary, signal, false, digest.digest("hex"));
      await this.hooks.beforeReplace?.();
      signal?.throwIfAborted();
      this.resolve(kind, name);
      if (fs.existsSync(target)) {
        requireCondition(kind === "automatic", "CONFLICT");
        if (fs.existsSync(backup)) {
          this.files.assertRegular(backup);
          fs.unlinkSync(backup);
        }
        await promises.copyFile(target, backup, fs.constants.COPYFILE_EXCL); // Large prior slots must not freeze the room's event loop.
      }
      // No await between the last cancellation/path check and atomic publication.
      signal?.throwIfAborted();
      this.resolve(kind, name);
      this.files.assertRegular(temporary);
      fs.renameSync(temporary, target);
      owned = false;
      if (fs.existsSync(backup)) {
        this.files.assertRegular(backup);
        fs.unlinkSync(backup);
      }
      const metadata = fs.statSync(target); // Safe completion receipt, not world contents.
      return { kind, name, bytes: metadata.size, modified: metadata.mtimeMs };
    } finally {
      await handle?.close();
      if (owned && fs.existsSync(temporary)) {
        this.files.assertRegular(temporary);
        fs.unlinkSync(temporary);
      }
    }
  }
}

/** Room lifetime coordinator: one manual/automatic job, independently persisted local preferences. */
export class Saves {
  /** @param {RoomManager} rooms Current local role/host capability. @param {SaveStore} store Safe disk service.
   * @param {Function} preferences Latest committed personal settings. @param {object} clock Trusted fake-clock seam. */
  constructor(rooms, store, preferences, clock = {}) {
    this.rooms = rooms; // Browser cannot choose a host or GM capability.
    this.store = store; // Safe store, shared with future offline/online load validation.
    this.preferences = preferences; // Local settings provider, never part of a world snapshot.
    this.clock = { now: Date.now, setTimeout, clearTimeout, ...clock }; // Production real clock; bounded one-shot scheduler.
    this.host = null; // Current attached host; stopped on leave/reset.
    this.timer = null; // At most one future autosave timeout.
    this.active = null; // At most one job/promise/controller, including manual operations.
    this.error = null; // Stable GM-visible failure, retained until next successful save.
    this.last = null; // Last successful file receipt.
    this.nextAt = null; // Local scheduling metadata only.
    this.policy = null; // Last enabled/interval pair, unrelated preference writes do not restart timers.
    this.epoch = 0; // A late cancelled write cannot update a new world or restart its timer.
  }
  /** Attach only after successful room creation; chapter32 resets reuse this cleanup hook. */
  attach() {
    this.stop();
    this.host = this.rooms.host;
    this.error = null;
    this.last = null;
    this.unregister = this.host.sync.lifecycle.register((event) => {
      // event is trusted room lifecycle, never a browser event.
      if (event.type === "close") this.stop();
      else if (event.type === "reset") {
        this.epoch++;
        this.loads?.clear();
        this.active?.controller.abort();
        this.schedule();
      }
    });
    this.configure();
  }
  configure() {
    const settings = this.preferences(); // Only validated persisted local settings.
    const policy = `${settings.autosave}:${settings.autosaveMinutes}`; // Ignore language/volume changes.
    if (policy !== this.policy) {
      this.policy = policy;
      this.schedule();
    }
  }
  schedule() {
    this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.nextAt = null;
    const settings = this.preferences(); // Interval measured from activation/completion/reset.
    if (!this.host || !settings.autosave) return;
    const delay = settings.autosaveMinutes * SAVE.minuteMs; // One of the fixed 5/10/30 minute choices.
    this.nextAt = this.clock.now() + delay;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.nextAt = null;
      if (this.active) this.schedule();
      else void this.save("automatic").catch(() => {}); // save retains the safe error for every GM panel, no unbounded retry.
    }, delay);
    this.timer?.unref?.();
  }
  /** @param {string} kind Trusted invocation: HTTP exposes manual only. */
  async save(kind = "manual") {
    requireCondition(this.rooms.phase === "hosting" && this.rooms.host === this.host, "AUTH");
    this.host.authority.authenticated(this.host.gm);
    requireCondition(!this.active, "BUSY");
    const state = this.host.authority.state; // O(1) capture at a committed JS operation boundary; immutable descendants retain consistency.
    const epoch = this.epoch; // Bind completion/status/timer effects to this specific room world.
    const controller = new AbortController(); // Lifecycle and explicit cancel share one owner.
    const job = { controller, promise: null }; // Identity prevents old completions replacing newer room status.
    this.active = job;
    job.promise = this.store.write(state, kind, controller.signal);
    try {
      const result = await job.promise; // Complete verification and atomic publication precede success.
      if (this.active === job && this.epoch === epoch) {
        this.error = null;
        this.last = result;
      }
      return result;
    } catch (error) {
      // error never contains a path/world value in the public projection.
      if (this.active === job && this.epoch === epoch)
        this.error = controller.signal.aborted
          ? publicError(new DomainError("CANCELLED"))
          : publicError(error);
      throw controller.signal.aborted ? new DomainError("CANCELLED") : error;
    } finally {
      if (this.active === job) this.active = null;
      if (kind === "automatic" && this.host && this.epoch === epoch) this.schedule();
    }
  }
  /** @param {object} input Strict local-list request; never accepts a source path. */
  view(input = { kind: "manual", page: 0 }) {
    requireCondition(this.rooms.phase === "hosting" && this.host === this.rooms.host, "AUTH");
    exactObject(input, ["kind", "page"]);
    requireCondition(["manual", "automatic", "recovery"].includes(input.kind));
    return {
      ...this.store.list(input.kind, input.page),
      busy: Boolean(this.active),
      error: this.error,
      last: this.last,
      nextAt: this.nextAt,
    };
  }
  cancel() {
    requireCondition(this.rooms.phase === "hosting" && this.host === this.rooms.host, "AUTH");
    this.active?.controller.abort();
    this.loads?.clear();
  }
  stop() {
    this.loads?.clear();
    this.epoch++;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.nextAt = null;
    this.active?.controller.abort();
    this.unregister?.();
    this.unregister = null;
    this.host = null;
    this.policy = null;
  }
}
