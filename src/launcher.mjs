import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { startCore, loadCatalog } from "./core/server.mjs";
import { Translator } from "./shared/i18n.mjs";
import { publicError, DomainError } from "./shared/errors.mjs";

/** Source root belongs to this release, never the current working directory. */
const sourceRoot = path.dirname(fileURLToPath(import.meta.url));
/** Release root is beside bundled runtime/Start.cmd; development uses the repository root. */
const releaseRoot = path.resolve(sourceRoot, "..");
/** Launcher initially uses default catalog, then adopts stored language after core startup. */
let translator = new Translator({}); // If the only catalog is corrupt, show text-ID markers without leaking a stack/path.
/** Process lock prevents two cores from recovering each other's active transactions. */
const lockPath = path.join(releaseRoot, ".core.lock");
/** True only after this launcher acquired the lock. */
let ownsLock = false;
/** Active core lifecycle handle. */
let core;

try {
  translator = new Translator(loadCatalog(sourceRoot));
  if (fs.existsSync(lockPath)) {
    const previous = Number(fs.readFileSync(lockPath, "utf8")); // Prior owner PID; no command is executed from file content.
    let alive = true; // Unknown/access-denied owners are conservatively treated as active.
    if (Number.isSafeInteger(previous) && previous > 0) {
      try {
        process.kill(previous, 0);
      } catch (error) {
        if (error.code === "ESRCH") alive = false;
      } // error classifies stale PID.
    }
    if (alive) throw new DomainError("BUSY");
    fs.unlinkSync(lockPath);
  }
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  } catch (error) {
    // If another launcher claimed the same root after our check, keep its lock and report it as busy.
    if (error.code === "EEXIST") throw new DomainError("BUSY");
    throw error;
  }
  ownsLock = true;
  core = await startCore({
    releaseRoot,
    sourceRoot,
    roomOptions: { network: { lanOnly: process.argv.includes("--lan-only") } },
  });
  translator = new Translator(
    loadCatalog(sourceRoot),
    core.files.readJson("Settings/personal.json", { language: "zh-TW" }).language,
  );
  console.log(translator.text("launcher.ready"));
  console.log(core.launchUrl);
  console.log(translator.text("launcher.stop"));
  if (!process.argv.includes("--no-browser")) {
    await new Promise((resolve) => {
      // resolve finishes the optional browser launch attempt.
      const browser = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:TRPG_LAUNCH_URL",
        ],
        {
          windowsHide: true,
          stdio: "ignore",
          env: { ...process.env, TRPG_LAUNCH_URL: core.launchUrl },
        },
      ); // URL passed as environment data, never interpolated into shell code.
      browser.once("error", () => {
        console.log(translator.text("launcher.browserFailed"));
        resolve();
      });
      browser.once("exit", (code) => {
        if (code !== 0) console.log(translator.text("launcher.browserFailed"));
        resolve();
      }); // code is OS browser launch status.
    });
  }
  const input = createInterface({ input: process.stdin, output: process.stdout }); // Visible launcher remains interactive.
  /** User-driven shutdown, including Ctrl+C; close is idempotent. */
  const stop = async () => {
    await core.close();
    input.close();
  };
  input.on("line", (line) => {
    if (line.trim().toLowerCase() === "q") void stop();
  }); // line is a local launcher command.
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await new Promise((resolve) => core.server.once("close", resolve)); // resolve waits for UI or terminal shutdown.
  input.close();
  console.log(translator.text("launcher.stopped"));
} catch (error) {
  // Startup errors become catalog messages; no sensitive raw stack.
  const runError = ["EACCES", "EPERM", "EROFS"].includes(error.code)
    ? new DomainError("PORTABLE_LOCATION")
    : error; // Map OS write denial to portable-folder guidance; retain specific format errors.
  const failure = publicError(runError); // Stable text ID and safe interpolation parameters.
  console.error(
    translator.text("launcher.failure", {
      reason: translator.text(failure.textId, failure.params),
    }),
  );
  process.exitCode = 1;
} finally {
  if (ownsLock) {
    try {
      fs.unlinkSync(lockPath);
    } catch (error) {
      // A later permission change can block cleanup even after the listener has stopped.
      if (error.code !== "ENOENT") {
        console.error(translator.text("launcher.lockCleanupFailed"));
        process.exitCode = 1;
      }
    }
  }
}
