import path from "node:path";
import fs from "node:fs";
import { SECURITY } from "../shared/security-policy.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Room-owned automatic remote-write accounting; reconnects cannot reset the aggregate. */
export class RemoteStorage {
  constructor() {
    this.used = 0;
    this.peers = new WeakMap(); // Room total and capability-scoped counters, including in-flight reservations.
  }
  /** @param {object} session Authenticated capability. Returns an AssetService admission adapter. */
  forPeer(session) {
    return (files, maximum) => {
      // files is the trusted managed root; maximum covers both original and worst-case game output.
      const peer = this.peers.get(session) ?? { used: 0 }; // Weak ownership prevents departed-session retention.
      this.peers.set(session, peer);
      requireCondition(
        peer.used + maximum <= SECURITY.peerStoredBytes &&
          this.used + maximum <= SECURITY.roomStoredBytes,
        "SECURITY_STORAGE",
      );
      let stored = 0; // Include orphan caches and transaction copies, not only registry rows.
      for (const category of [
        "Maps",
        "CharacterImages",
        "ObjectImages",
        "StatusIcons",
        "GMCache",
        "Cards",
      ]) {
        // category is fixed; local reparse points fail ManagedFiles resolution.
        const directory = path.dirname(files.resolve(`${category}/quota-probe`)); // Validate fixed directory, then count local transaction siblings too.
        for (const name of fs.readdirSync(directory)) {
          const target = path.join(directory, name);
          files.assertRegular(target); // name comes from local disk, never remote path input.
          const stat = fs.statSync(target); // Count managed regular bytes conservatively.
          requireCondition(stat.isFile(), "SECURITY_STORAGE");
          stored += stat.size;
          requireCondition(stored + maximum <= SECURITY.diskStoredBytes, "SECURITY_STORAGE");
        }
      }
      const disk = fs.statfsSync(files.root); // Free-space admission is additional to cumulative room limits.
      requireCondition(
        disk.bavail * disk.bsize >= maximum + SECURITY.diskReserveBytes,
        "SECURITY_STORAGE",
      );
      peer.used += maximum;
      this.used += maximum;
      let settled = false; // Exactly one reservation settlement, including cancellation/failure.
      return (committed = 0) => {
        // committed is trusted actual new original + derivative bytes; zero rolls back the reservation.
        if (settled) return;
        settled = true;
        peer.used += committed - maximum;
        this.used += committed - maximum;
      };
    };
  }
}
