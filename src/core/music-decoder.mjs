import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { DomainError, requireCondition } from "../shared/errors.mjs";
import { MUSIC } from "../shared/music.mjs";

/** Verified directory cached for this core process; never search PATH or use prototype binaries. */
let verifiedDirectory;
/** Resolve the bundled, hash-pinned LGPL decoder independently of cwd. */
export function mediaDirectory() {
  if (verifiedDirectory) return verifiedDirectory;
  const root = fileURLToPath(new URL("../../", import.meta.url)); // Actual portable source root.
  const config = JSON.parse(fs.readFileSync(path.join(root, "src/media-runtime.json"), "utf8")); // Authored pin.
  const directory = fs.existsSync(path.join(root, "runtime/media"))
    ? path.join(root, "runtime/media")
    : path.join(root, config.developmentRoot, "bin"); // Same bytes in development and release.
  const buffer = Buffer.alloc(MUSIC.ioBytes); // Bounded hashing scratch.
  for (const [name, expected] of Object.entries(config.hashes)) {
    // name/expected identify a pinned executable or DLL.
    const descriptor = fs.openSync(path.join(directory, name), "r"); // Closed even on hash failure.
    const hash = createHash("sha256"); // Incremental integrity digest.
    try {
      let length;
      /* Current bounded read length. */ while ((length = fs.readSync(descriptor, buffer)) > 0)
        hash.update(buffer.subarray(0, length));
    } finally {
      fs.closeSync(descriptor);
    }
    requireCondition(hash.digest("hex") === expected, "INTEGRITY");
  }
  verifiedDirectory = directory;
  return directory;
}
/** Input is a pinned managed file descriptor. Forced demuxer and pipe-only protocol block media-driven external reads.
 * @param {number} descriptor Owned source handle; job closes it.
 * @param {string} format Sniffed mp3/ogg/wav demuxer.
 * @param {object} options Trusted probe/positionSeconds/signal. */
export function decoderJob(descriptor, format, options = {}) {
  const directory = mediaDirectory(); // Verify before handling untrusted media.
  const input = options.playback
    ? null
    : fs.createReadStream("", {
        fd: descriptor,
        autoClose: true,
        highWaterMark: MUSIC.ioBytes,
      }); // Pins source instead of reopening a path.
  const args = [
    "-v",
    "error",
    "-protocol_whitelist",
    options.playback ? "fd,pipe" : "pipe",
    "-f",
    format,
  ]; // Only a pinned inherited regular file or stdin, never a media-supplied path.
  if (options.playback)
    args.push("-ss", String(options.positionSeconds ?? 0), "-indexmem", String(MUSIC.indexBytes)); // Bounded native container/time index and input seek avoid prefix decoding on late join.
  if (options.playback) args.push("-fd", "0"); // fd protocol accepts its trusted inherited descriptor only as an option.
  args.push("-i", options.playback ? "fd:" : "pipe:0");
  if (options.probe)
    args.push(
      "-show_entries",
      "format=format_name,duration:stream=codec_type,codec_name,sample_rate,channels",
      "-of",
      "json",
    );
  else {
    args.splice(2, 0, "-xerror", "-err_detect", "explode", "-threads", "1");
    args.push(
      "-ss",
      String(options.playback ? 0 : (options.positionSeconds ?? 0)),
      "-map",
      "0:a:0",
      "-vn",
      "-sn",
      "-dn",
      "-threads",
      "1",
      "-f",
      "f32le",
      "-acodec",
      "pcm_f32le",
      "-ac",
      String(MUSIC.channels),
      "-ar",
      String(MUSIC.rate),
      "pipe:1",
    );
  }
  const child = spawn(path.join(directory, options.probe ? "ffprobe.exe" : "ffmpeg.exe"), args, {
    windowsHide: true,
    shell: false,
    stdio: [options.playback ? descriptor : "pipe", "pipe", "pipe"],
  }); // Job owns this native process only.
  if (options.playback) fs.closeSync(descriptor); // Child owns its inherited handle; close the parent's copy.
  let failed = false; // Diagnostics classified without retaining user metadata.
  let cancelled = false; // Separates lifecycle cancellation from decode failure.
  const cancel = () => {
    cancelled = true;
    input?.destroy();
    child.stdin?.destroy();
    child.stdout.destroy();
    child.kill();
  }; // Synchronous native teardown.
  const timer = setTimeout(cancel, MUSIC.validationMs); // Bounds pathological media work; active playback clears this deadline below.
  if (options.playback) clearTimeout(timer);
  options.signal?.addEventListener("abort", cancel, { once: true });
  input?.on("error", () => {
    failed = true;
    cancel();
  });
  child.stdin?.on("error", () => {}); // Decoder rejection closes stdin; done reports the exit.
  child.stderr.on("data", () => {
    failed = true;
  }); // Consume diagnostics without storing paths/tags.
  const done = new Promise((resolve, reject) => {
    // resolve/reject settle after native and pipe closure.
    child.once("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      // code is native status, never media-supplied executable text.
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      input?.destroy();
      if (cancelled || options.signal?.aborted) reject(new DomainError("CANCELLED"));
      else if (code !== 0 || failed) reject(new DomainError("MUSIC_CORRUPT"));
      else resolve();
    });
  });
  done.catch(() => {}); // Owner awaits done after reading stdout; prevent interim unhandled reporting.
  input?.pipe(child.stdin);
  if (options.signal?.aborted) cancel();
  return { output: child.stdout, done, cancel, child };
}
