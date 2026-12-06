import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { NETWORK } from "../shared/network-policy.mjs";
import { parseJson } from "../shared/validation.mjs";

/** Fixed platform helper location, never influenced by browser/room input. */
const directory = path.dirname(fileURLToPath(import.meta.url));
/** Use Windows' own executable, independent of developer/user PATH. */
export const powershell = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32/WindowsPowerShell/v1.0/powershell.exe",
);

/** @param {string} script Fixed script filename. @param {string[]} args Validated literal argv.
 * @param {AbortSignal} signal Cancellation owner. @param {number} timeoutMs Bounded subprocess duration.
 */
export function runHelper(script, args, signal, timeoutMs = NETWORK.commandMs) {
  return new Promise((resolve) => {
    // resolve always returns a sanitized finite result, never raw OS diagnostics.
    if (process.platform !== "win32") {
      resolve({ state: "unavailable" });
      return;
    }
    if (signal?.aborted) {
      resolve({ state: "cancelled" });
      return;
    }
    const child = spawn(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(directory, script),
        ...args,
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    ); // No interpolated shell commands.
    let output = ""; // Bounded stdout JSON only; scripts never print sensitive values.
    let settled = false; // Prevent duplicate result from timeout/error/exit races.
    let stopped = null; // Cancellation/timeout classification retained until the child has actually exited.
    /** @param {object} result Sanitized helper state. */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      resolve(result);
    };
    const abort = () => {
      stopped = { state: "cancelled" };
      child.kill();
    }; // Wait for process termination before mapping cleanup.
    const deadline = setTimeout(() => {
      stopped = { state: "timeout" };
      child.kill();
    }, timeoutMs); // No retries/indefinite COM discovery.
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", () => finish({ state: "unavailable" }));
    child.stdout.on("data", (bytes) => {
      // bytes is OS JSON, never command source.
      output += bytes.toString();
      if (Buffer.byteLength(output) > NETWORK.outputBytes) {
        stopped = { state: "rejected" };
        child.kill();
      }
    });
    child.once("close", () => {
      if (stopped) {
        finish(stopped);
        return;
      }
      try {
        finish(parseJson(output.trim().replace(/^\uFEFF/, ""), NETWORK.outputBytes));
      } catch {
        finish({ state: "rejected" });
      }
    });
    if (signal?.aborted) abort();
  });
}

/** OS-backed network adapter. Tests inject their own adapter without altering OS/router state. */
export class WindowsNetwork {
  /** @param {AbortSignal} signal Whole preparation cancellation. @param {boolean} nativeRouting Whether to query Windows routing preferences. */
  async interfaces(signal, nativeRouting = true) {
    const native = nativeRouting
      ? await runHelper("network-os.ps1", ["-Operation", "interfaces"], signal)
      : { state: "disabled" }; // LAN-only keeps read-only Node inventory without spawning OS helpers.
    const fallback = Object.values(os.networkInterfaces())
      .flat()
      .filter((entry) => entry && !entry.internal)
      .map((entry) => ({
        address: entry.address,
        netmask: entry.netmask,
        metric: Number.MAX_SAFE_INTEGER,
      })); // entry is trusted OS interface data.
    return native.state === "ready" && Array.isArray(native.interfaces)
      ? native.interfaces
      : fallback;
  }
  /** @param {object} lease Exact per-room mapping owner. @param {AbortSignal} signal Cancelable bounded operation. */
  map(lease, signal) {
    return runHelper("network-os.ps1", this.arguments("map", lease), signal);
  }
  /** @param {object} lease Previously attempted owner; removes only matching description/address/port. */
  remove(lease) {
    return runHelper("network-os.ps1", this.arguments("remove", lease));
  }
  /** @param {string} operation Fixed map/remove literal. @param {object} lease Trusted validated room values. */
  arguments(operation, lease) {
    return [
      "-Operation",
      operation,
      "-Port",
      String(lease.port),
      "-Address",
      lease.address,
      "-RoomId",
      lease.roomId,
    ];
  }
  /** @param {object} request One consented firewall lease. @param {AbortSignal} signal Room cancellation. */
  firewall(request, signal) {
    return runHelper(
      "network-firewall.ps1",
      [
        "-ParentPid",
        String(process.pid),
        "-ApiPort",
        String(request.apiPort),
        "-RoomPort",
        String(request.port),
        "-RoomId",
        request.roomId,
        "-Token",
        request.token,
      ],
      signal,
      NETWORK.elevationMs,
    );
  }
}
