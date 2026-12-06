import { randomUUID } from "node:crypto";
import { DomainError, publicError, requireCondition } from "../shared/errors.mjs";
import { exactObject, entityId, nextRevision, revision } from "../shared/validation.mjs";
import { StatusIconLibrary } from "./status-icons.mjs";

/** A confirmation cannot retain a large candidate or block autosaves indefinitely (milliseconds). */
const CONFIRMATION_MS = 5 * 60 * 1000;

/** Two-phase online load. All I/O precedes a synchronous authority reset; no PL acknowledgements are awaited. */
export class Loads {
  /** @param {Saves} saves Sole local file-job mutex and lifecycle owner. */
  constructor(saves) {
    this.saves = saves; // Reuse manual/automatic/recovery serialization, never a second competing queue.
    this.pending = null; // Sole validated candidate, capability and cancellation owner.
    saves.loads = this;
  }
  context() {
    const saves = this.saves; // Existing hosting/identity gate also protects direct core callers.
    requireCondition(saves.rooms.phase === "hosting" && saves.host === saves.rooms.host, "AUTH");
    saves.host.authority.authenticated(saves.host.gm);
    return saves.host;
  }
  /** Rescan the current GM catalog using the same file-job and asset-registry locks as online load.
   * @param {object} input Current world, generation and catalog revision, with no filesystem fields.
   * @param {AbortSignal} signal Local HTTP request lifetime. */
  async refreshIcons(input, signal) {
    exactObject(input, ["worldId", "generation", "statusLibraryRevision"]);
    entityId(input.worldId);
    revision(input.generation);
    revision(input.statusLibraryRevision);
    const host = this.context(); // The local core chooses and authenticates the GM capability.
    const previous = host.icons; // Keep serving frozen old bytes through the entire scan.
    requireCondition(
      host.authority.worldId === input.worldId &&
        host.authority.generation === input.generation &&
        previous.revision === input.statusLibraryRevision,
      "STALE",
    );
    requireCondition(!this.saves.active, "BUSY");
    const assets = host.options.loadIconAssets?.(); // Reuse the live registry, including its scan/import mutex.
    requireCondition(assets, "NOT_FOUND");
    const icons = new StatusIconLibrary(); // Own the entire candidate until synchronous publication.
    icons.revision = nextRevision(previous.revision);
    const controller = new AbortController(); // Saves cancels this job on reset, close or explicit file-job cancel.
    const scanSignal = AbortSignal.any([controller.signal, signal]); // Abandoning this HTTP request also cancels the scan.
    const job = { controller, promise: null }; // Hold the shared lock until native work and cleanup finish.
    this.saves.active = job;
    try {
      job.promise = icons.capture(assets, scanSignal);
      await job.promise;
      requireCondition(!scanSignal.aborted, "CANCELLED");
      requireCondition(
        this.context() === host &&
          host.authority.worldId === input.worldId &&
          host.icons === previous,
        "STALE",
      );
      const sequence = nextRevision(host.sync.sequence); // Other room activity could advance the event sequence during the scan.
      host.replaceIcons(icons);
      host.sync.publish("icons.refresh", sequence); // Same-world event, with the new catalog already available to all consumers.
    } catch (error) {
      // A cancelled job keeps the prior library and reports the same error as other local file work.
      throw scanSignal.aborted ? new DomainError("CANCELLED") : error;
    } finally {
      if (host.icons !== icons) icons.clear();
      if (this.saves.active === job) this.saves.active = null;
    }
  }
  /** @param {object} input Exact managed file selection; arbitrary paths never enter the codec. */
  async prepare(input) {
    exactObject(input, ["kind", "name"]);
    requireCondition(["manual", "automatic", "recovery"].includes(input.kind));
    const host = this.context(); // Authenticated host retained across asynchronous validation.
    const saves = this.saves; // One lock includes the confirmation interval.
    requireCondition(!saves.active, "BUSY");
    const job = {
      controller: new AbortController(),
      promise: null,
      phase: "validating",
      token: randomUUID(),
      worldId: host.authority.worldId,
      host,
      state: null,
      icons: new StatusIconLibrary(),
      timer: null,
    }; // job exclusively owns candidate/icon bytes until commit or disposal.
    this.pending = job;
    saves.active = job;
    saves.error = null;
    job.promise = (async () => {
      try {
        const candidate = await saves.store.read(input.kind, input.name, job.controller.signal); // Structure/hash/limits/images validated before any world change.
        this.check(job);
        job.state = candidate.state;
        if (host.options.iconAssets)
          await job.icons.capture(
            host.options.loadIconAssets?.() ?? host.options.iconAssets(),
            job.controller.signal,
          ); // Online hosts share the existing asset-registry mutex; concurrent imports return BUSY without replacing their service.
        this.check(job);
        job.phase = "confirming";
        job.timer = setTimeout(() => this.clear(), CONFIRMATION_MS);
        job.timer.unref?.();
        return {
          token: job.token,
          kind: input.kind,
          name: input.name,
          warnings: candidate.warnings,
          missingIcons: job.icons.missing(job.state),
        }; // No private scene/card values cross the confirmation API.
      } catch (error) {
        this.fail(job, error); // error is converted to a stable UI diagnostic without paths or content.
      }
    })();
    return job.promise;
  }
  /** @param {object} job Owned current load; every await must recheck its lifetime. */
  check(job) {
    requireCondition(this.pending === job && !job.controller.signal.aborted, "CANCELLED");
    requireCondition(
      this.context() === job.host && job.host.authority.worldId === job.worldId,
      "STALE",
    );
  }
  /** @param {object} input Opaque confirmation capability, never candidate state or a path. */
  async commit(input) {
    exactObject(input, ["token"]);
    entityId(input.token);
    this.context();
    const job = this.pending; // A second browser cannot guess/confirm a different validated selection.
    requireCondition(job && job.token === input.token && job.phase === "confirming", "STALE");
    this.check(job);
    clearTimeout(job.timer);
    job.phase = "recovery";
    const before = job.host.authority.state; // Immutable committed boundary; unchanged through synchronous final compare/reset.
    job.promise = (async () => {
      try {
        const recovery = await this.saves.store.write(before, "recovery", job.controller.signal); // Independent UUID file; failure cannot stop audio or notify PL reset.
        this.check(job);
        requireCondition(job.host.authority.state === before, "STALE"); // Concurrent accepted changes must not be lost outside the recovery snapshot: ask for a fresh attempt.
        job.phase = "committing";
        job.host.sync.reset(job.state, job.icons); // No await: validate counters, swap state/icons, revoke work, publish reset.
        job.icons = null; // Host now owns these bytes; lifecycle cleanup must not erase the new catalog.
        this.saves.error = null;
        this.saves.last = recovery;
        return {
          recovery,
          worldId: job.host.authority.worldId,
          generation: job.host.authority.generation,
        };
      } catch (error) {
        this.fail(job, error); // No rollback after commit; per-PL transport failures are already isolated by RoomSync.
      } finally {
        this.release(job);
      }
    })();
    return job.promise;
  }
  /** @param {object} job Failed operation. @param {unknown} error Native/domain exception. */
  fail(job, error) {
    const failure = job.controller.signal.aborted ? new DomainError("CANCELLED") : error; // Never leak a native path/message.
    if (this.pending === job) this.saves.error = publicError(failure);
    this.release(job);
    throw failure;
  }
  /** @param {object} job Candidate whose ownership has ended. */
  release(job) {
    clearTimeout(job.timer);
    job.icons?.clear();
    job.state = null;
    if (this.pending === job) this.pending = null;
    if (this.saves.active === job) this.saves.active = null;
  }
  clear() {
    const job = this.pending; // Successful own reset is synchronous; its replacement catalog is transferred by RoomSync.
    if (!job || job.phase === "committing") return;
    job.controller.abort();
    clearTimeout(job.timer);
    if (job.phase === "confirming") this.release(job); // In-flight work retains mutex until finally closes descriptors/workers.
  }
  /** @param {object} input Only the dialog owning this token may discard its pending confirmation. */
  discard(input) {
    exactObject(input, ["token"]);
    entityId(input.token);
    this.context();
    if (this.pending?.token === input.token && this.pending.phase === "confirming") this.clear();
    return { discarded: true };
  }
}
