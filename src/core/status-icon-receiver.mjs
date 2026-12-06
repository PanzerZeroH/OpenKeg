import { validatePlayerIcon } from "./status-icons.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { SECURITY } from "../shared/security-policy.mjs";
import { LIMITS } from "../shared/limits.mjs";

// Share only half the aggregate refill among eight background readers; leave capacity for scene loads.
const backgroundIntervalMs = (2000 * LIMITS.players) / SECURITY.roomResourceRefillPerSecond;

/** Cancel one HTTP waiter without canceling the shared, independently authorized room background job.
 * @param {Promise} work Shared room job. @param {AbortSignal} signal Individual HTTP lifetime. */
function waitForIcon(work, signal) {
  requireCondition(!signal?.aborted, "CANCELLED");
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DomainError("CANCELLED")); // Rejects only this waiter's local request.
    signal?.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort)); // resolve/reject settle this waiter; no listener survives job completion.
  });
}

/** Room-wide PL prefetch owner: nonblocking join, visible used types first, one shared pin/hash. */
export class StatusIconReceiver {
  /** @param {object} client Current authenticated PL core; never a filesystem capability. */
  constructor(client) {
    this.client = client; // Current validated replica and existing single TLS receiver.
    this.context = null; // world/generation changes revoke the complete library.
    this.revision = null; // Current catalog request cursor within the world.
    this.controller = new AbortController(); // Background jobs stop on refresh, reset or close.
    this.loaded = new Map(); // Hash to one retained ResourceMemory lease.
    this.failed = new Map(); // Exhausted errors stop auto-retries until an explicit retry.
    this.active = null; // One shared download promise for both prefetch and local HTTP callers.
    this.nextStart = performance.now(); // Background virtual clock, retained across refresh/reset bursts.
    this.wake = null; // At most one timer to resume prefetch; explicit UI requests can still start immediately.
  }
  observe() {
    const projection = this.client.snapshot?.projection; // A partial bootstrap cannot start transfers.
    const context =
      this.client.joined && this.client.replica.phase === "ready" && projection
        ? JSON.stringify([projection.worldId, projection.generation])
        : null; // Joining never waits for icons.
    if (context !== this.context) {
      this.clear();
      this.context = context;
    }
    if (!context) return;
    if (projection.statusLibraryRevision !== this.revision) {
      this.controller.abort();
      this.controller = new AbortController();
      this.active = null;
      this.revision = projection.statusLibraryRevision;
      this.failed.clear(); // The GM refresh grants one new bounded attempt to failed versions.
      const hashes = new Set(projection.statusLibrary.map((icon) => icon.descriptor.hash)); // icon is a current public manifest.
      for (const [hash, lease] of this.loaded) {
        // Keep verified pins for hashes still shared by any selected alias.
        if (hashes.has(hash)) continue;
        lease.release();
        this.loaded.delete(hash);
      }
    }
    this.pump();
  }
  /** @param {object} icon Verified public manifest. */
  input(icon) {
    const projection = this.client.snapshot.projection; // Captures current room only.
    return {
      worldId: projection.worldId,
      generation: projection.generation,
      statusLibraryRevision: projection.statusLibraryRevision,
      iconId: icon.descriptor.id,
    };
  }
  pump() {
    if (this.active || this.wake || !this.context) return;
    const projection = this.client.snapshot.projection; // Latest visible markers reprioritize every next job without revealing hidden tokens.
    const used = new Set(
      projection.currentScene?.tokens?.flatMap((token) => token.statusIcons) ?? [],
    ); // token was filtered before transmission.
    const candidates = projection.statusLibrary.toSorted(
      (left, right) => Number(used.has(right.descriptor.id)) - Number(used.has(left.descriptor.id)),
    ); // left/right retain catalog order within priority.
    const next = candidates.find(
      (icon) => !this.loaded.has(icon.descriptor.hash) && !this.failed.has(icon.descriptor.hash),
    ); // icon aliases share bytes/pin.
    if (!next) return;
    const now = performance.now(); // Monotonic scheduler allows one token's markers as an initial background burst.
    const wait = this.nextStart - now - (LIMITS.iconsPerToken - 1) * backgroundIntervalMs;
    if (wait > 0) {
      this.wake = setTimeout(() => {
        this.wake = null;
        this.pump();
      }, wait);
      this.wake.unref();
      return;
    }
    this.nextStart = Math.max(now, this.nextStart) + backgroundIntervalMs;
    void this.ensure(next).catch(() => {}); // ensure records the classified failure for explicit retry.
  }
  /** Coalesce background and foreground requests into the same bounded transfer.
   * @param {object} icon Current validated manifest. */
  async ensure(icon) {
    const hash = icon.descriptor.hash; // Shared compressed-content identity.
    if (this.loaded.has(hash)) return;
    if (this.failed.has(hash)) throw this.failed.get(hash);
    if (this.active) {
      await this.active.promise.catch(() => {}); // Another hash finishes before starting; failures of that hash do not suppress this one.
      return this.ensure(icon);
    }
    const controller = this.controller; // Old catalog/world promises cannot populate a new cache.
    const job = { promise: null }; // Shared in-flight identity, separate from ResourceReceiver's allocation.
    this.active = job;
    job.promise = (async () => {
      try {
        const lease = await this.client.resources.request(this.input(icon), controller.signal); // One TLS resource at a time, with existing D06 retry/hash rules.
        if (controller.signal.aborted || this.controller !== controller) {
          lease.release();
          throw new DomainError("CANCELLED");
        }
        if (lease.descriptor.hash !== hash || lease.descriptor.bytes !== icon.descriptor.bytes) {
          lease.release();
          throw new DomainError("INTEGRITY");
        }
        this.loaded.set(hash, lease); // Keep this small room library pinned across ordinary scene changes.
      } catch (error) {
        if (this.controller === controller && !controller.signal.aborted)
          this.failed.set(hash, error); // error is already a stable domain error.
        throw error;
      } finally {
        if (this.active === job) {
          this.active = null;
          this.pump();
        }
      }
    })();
    return job.promise;
  }
  /** @param {object} input Exact room icon context. @param {AbortSignal} signal Local HTTP lifetime. */
  async request(input, signal) {
    validatePlayerIcon(this.client, input);
    const icon = this.client.snapshot.projection.statusLibrary.find(
      (entry) => entry.descriptor.id === input.iconId,
    ); // entry is public type metadata only.
    await waitForIcon(this.ensure(icon), signal);
    requireCondition(!signal?.aborted, "CANCELLED");
    validatePlayerIcon(this.client, input); // A reset while waiting cannot return old bytes.
    const lease = this.client.resources.memory.acquire(icon.descriptor.hash); // Independent HTTP pin, no byte copy or new transfer.
    return { ...lease, descriptor: icon.descriptor, name: icon.name, input };
  }
  retry() {
    this.failed.clear();
    this.pump();
  } // Explicit user action grants a new bounded set of attempts.
  clear() {
    clearTimeout(this.wake);
    this.wake = null;
    this.controller.abort();
    this.controller = new AbortController();
    for (const lease of this.loaded.values()) lease.release(); // lease is a room-wide pin; ResourceReceiver lifecycle zeroes the actual buffer.
    this.loaded.clear();
    this.failed.clear();
    this.active = null;
    this.context = null;
    this.revision = null;
  }
}
