import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { SECURITY } from "../shared/security-policy.mjs";
import { IMAGE_ENGINE, imageRule } from "../shared/image-policy.mjs";
import { exactObject, parseJson } from "../shared/validation.mjs";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { validateGamePng } from "../shared/png-validation.mjs";
import { validateRebuiltImage } from "../shared/rebuilt-image.mjs";

/** Module-wide limiter includes all callers, rather than one independently bounded queue per peer. */
let running = 0;
/** Waiting jobs retain their caller's original buffer only, without additional native copies. */
const waiting = [];

/** @param {AbortSignal} signal Caller lifecycle. Returns a release function only after a slot is owned. */
function acquire(signal) {
  requireCondition(!signal?.aborted, "CANCELLED");
  requireCondition(waiting.length < SECURITY.decoderQueue, "BUSY");
  return new Promise((resolve, reject) => {
    const job = { start: null, abort: null }; // Queue identity; removed on admission or cancellation.
    job.abort = () => {
      const index = waiting.indexOf(job);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal?.reason ?? new DomainError("CANCELLED"));
    }; // index locates this sole pending job.
    job.start = () => {
      signal?.removeEventListener("abort", job.abort);
      running++;
      let released = false; // A settled native process releases its slot once.
      resolve(() => {
        if (released) return;
        released = true;
        running--;
        waiting.shift()?.start();
      });
    };
    if (running < SECURITY.decoderConcurrency) job.start();
    else {
      signal?.addEventListener("abort", job.abort, { once: true });
      waiting.push(job);
    }
  });
}

/** @param {string} category Fixed image category. @param {Buffer} bytes Untrusted encoded bytes.
 * @param {AbortSignal} signal Cancellation owner. @param {object} mode Trusted gameOnly/sanitize flags. */
export async function sandboxImage(category, bytes, signal, mode = {}) {
  const release = await acquire(signal); // Global admission before starting a broker/native process.
  try {
    try {
      return await execute(category, bytes, signal, mode);
    } catch (error) {
      // Windows can transiently return ERROR_FILE_NOT_FOUND during AppContainer process creation
      // under concurrent launches. Only this pre-decoder failure qualifies for one isolated retry.
      if (
        error.code !== "SANDBOX" ||
        error.params.stage !== "create" ||
        error.params.nativeCode !== 2
      )
        throw error;
      const startupRetryMs = 150; // Brief scheduling interval while retaining the same bounded admission slot.
      await delay(startupRetryMs, undefined, { signal }).catch(() => {
        throw new DomainError("CANCELLED");
      });
      return await execute(category, bytes, signal, mode);
    }
  } finally {
    release();
  }
}

/** Same parameters as sandboxImage; always fail closed when the Windows broker is unavailable. */
function execute(category, bytes, signal, mode) {
  const root = fileURLToPath(new URL("../../", import.meta.url)); // Program location, never cwd or a remote path.
  const bundled = path.join(root, "runtime/image-decoder"); // Portable release location.
  const directory = fs.existsSync(bundled) ? bundled : path.join(root, ".toolchain/image-decoder"); // Development uses the identical build artifact.
  const broker = path.join(directory, "ImageSandbox.exe"); // Fixed trusted launcher.
  if (process.platform !== "win32") throw new DomainError("SANDBOX", { stage: "platform" });
  if (!fs.existsSync(broker)) throw new DomainError("SANDBOX", { stage: "bundle", nativeCode: 2 });
  requireCondition(!signal?.aborted, "CANCELLED");
  const rule = imageRule(category); // Fixed limits also bound an exploited worker's output.
  const maximum =
    rule.gamePixels * IMAGE_ENGINE.channels +
    IMAGE_ENGINE.encodedOverheadBytes +
    rule.bytes +
    SECURITY.workerHeaderBytes +
    5; // One readiness byte plus the four-byte metadata prefix.
  return new Promise((resolve, reject) => {
    const child = spawn(broker, [directory], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    }); // No shell; broker restricts child handles/token/environment.
    const chunks = []; // Bounded result fragments until complete child exit.
    let stopped = null; // Failure is settled only after broker close, keeping the global native slot occupied.
    let length = 0,
      settled = false,
      ready = false,
      diagnostic = ""; // Output byte count, settlement guard and bounded numeric broker failure.
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
      for (const chunk of chunks) chunk.fill(0); // chunk is an owned temporary output copy.
      if (error) reject(error);
      else resolve(result);
    }; // error/result are validated local outcomes only.
    const stop = (error) => {
      if (!stopped) stopped = error;
      child.stdin.destroy();
      child.kill();
    }; // error is retained until native tree cleanup completes.
    const abort = () => stop(signal?.reason ?? new DomainError("CANCELLED")); // Killing the broker closes its kill-on-close job handle.
    const timer = setTimeout(() => stop(new DomainError("IMAGE_TIMEOUT")), IMAGE_ENGINE.timeoutMs); // Absolute worker lifetime.
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", () => finish(new DomainError("SANDBOX", { stage: "broker-spawn" })));
    child.stdin.on("error", () => {}); // Closed input is classified with the broker's exit result.
    child.stderr.on("data", (chunk) => {
      if (diagnostic.length < SECURITY.workerHeaderBytes)
        diagnostic += chunk.toString().slice(0, SECURITY.workerHeaderBytes - diagnostic.length);
    }); // chunk never reaches user diagnostics or logs.
    child.stdout.on("data", (chunk) => {
      if (stopped) {
        chunk.fill(0);
        return;
      }
      if (length === 0) ready = chunk[0] === IMAGE_ENGINE.workerReady; // Readiness precedes any image validation or decoding.
      length += chunk.length;
      if (length > maximum) {
        chunk.fill(0);
        stop(new DomainError("IMAGE_LIMIT"));
      } else chunks.push(chunk);
    }); // chunk is bounded before retaining it.
    child.once("close", (code) => {
      if (settled) return;
      if (stopped) {
        finish(stopped);
        return;
      }
      let output; // Owned contiguous response; copied image buffers are the only published bytes.
      try {
        if (!ready) {
          // Only a pre-readiness broker failure may report an allow-listed native stage or qualify for retry.
          const failure =
            /^SANDBOX_OS:(bundle|runtime-path|profile-lock|profile|runtime-acl|attributes|capabilities|handles|job-limits|create|assign|resume|wait):(\d{1,10})(?:\r?\n|$)/.exec(
              diagnostic,
            );
          throw new DomainError("SANDBOX", {
            stage: failure?.[1] ?? "worker-init",
            ...(failure || Number.isInteger(code)
              ? { nativeCode: Number(failure?.[2] ?? code) }
              : {}),
          });
        }
        requireCondition(code === 0, "IMAGE_CORRUPT");
        output = Buffer.concat(chunks, length);
        const metadataOffset = 5; // One ready byte followed by the four-byte metadata length.
        requireCondition(output.length >= metadataOffset, "IMAGE_CORRUPT");
        const headerBytes = output.readUInt32BE(1); // Check the declared metadata length after readiness.
        requireCondition(
          headerBytes > 0 &&
            headerBytes <= SECURITY.workerHeaderBytes &&
            headerBytes + metadataOffset <= output.length,
          "IMAGE_CORRUPT",
        );
        const gameOffset = metadataOffset + headerBytes; // Exact end of bounded metadata and start of game PNG bytes.
        const result = parseJson(
          output.subarray(metadataOffset, gameOffset),
          SECURITY.workerHeaderBytes,
        ); // A compromised worker cannot inject extra objects/paths.
        if (result.error) {
          exactObject(result, ["error", "gameBytes", "sanitizedBytes"]);
          const allowed = ["IMAGE_FORMAT", "IMAGE_LIMIT", "IMAGE_ANIMATED", "IMAGE_CORRUPT"]; // Only authored image errors cross the sandbox boundary.
          throw new DomainError(
            allowed.includes(result.error.code) ? result.error.code : "IMAGE_CORRUPT",
          );
        }
        exactObject(result, ["original", "dimensions", "gameBytes", "sanitizedBytes"]);
        exactObject(result.original, ["format", "width", "height"]);
        exactObject(result.dimensions, ["width", "height"]);
        requireCondition(["png", "jpeg", "webp"].includes(result.original.format), "IMAGE_FORMAT");
        for (const dimension of [result.original.width, result.original.height])
          requireCondition(
            Number.isSafeInteger(dimension) &&
              dimension > 0 &&
              dimension <= (mode.gameOnly ? rule.gameEdge : rule.edge),
            "IMAGE_LIMIT",
          ); // dimension is independently bounded before trusting area.
        requireCondition(
          result.original.width * result.original.height <=
            (mode.gameOnly ? rule.gamePixels : rule.pixels),
          "IMAGE_LIMIT",
        );
        requireCondition(
          Number.isSafeInteger(result.gameBytes) &&
            result.gameBytes > 0 &&
            Number.isSafeInteger(result.sanitizedBytes) &&
            result.sanitizedBytes >= 0 &&
            result.sanitizedBytes <= rule.bytes &&
            gameOffset + result.gameBytes + result.sanitizedBytes === output.length,
          "IMAGE_LIMIT",
        );
        requireCondition(
          Boolean(result.sanitizedBytes) === Boolean(mode.sanitize),
          "IMAGE_CORRUPT",
        );
        const game = Buffer.from(output.subarray(gameOffset, gameOffset + result.gameBytes)); // Fresh bounded game bytes, independent of response cleanup.
        const dimensions = validateGamePng(game, rule.gameEdge, rule.gamePixels, true); // Parent verifies generated PNG without invoking a native decoder.
        requireCondition(
          dimensions.width === result.dimensions.width &&
            dimensions.height === result.dimensions.height,
          "IMAGE_CORRUPT",
        );
        const sanitized = Buffer.from(output.subarray(gameOffset + result.gameBytes)); // Optional full-resolution rebuilt original.
        if (mode.sanitize) validateRebuiltImage(sanitized, result.original, category);
        finish(null, { original: result.original, dimensions, game, sanitized });
      } catch (error) {
        finish(error instanceof DomainError ? error : new DomainError("IMAGE_CORRUPT"));
      } finally {
        output?.fill(0);
      }
    }); // code is the local broker status, not remote input.
    const header = Buffer.from(
      JSON.stringify({
        category,
        bytes: bytes.length,
        gameOnly: Boolean(mode.gameOnly),
        sanitize: Boolean(mode.sanitize),
      }),
    ); // Fixed request schema.
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(header.length); // Explicit binary input framing.
    child.stdin.write(prefix);
    child.stdin.write(header);
    child.stdin.end(bytes);
    if (signal?.aborted) abort();
  });
}
