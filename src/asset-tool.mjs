import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ManagedFiles } from "./core/files.mjs";
import { AssetService } from "./core/assets.mjs";
import { assetPreview } from "./core/asset-preview.mjs";
import { DomainError, publicError } from "./shared/errors.mjs";
import { imageRule } from "./shared/image-policy.mjs";

/** Explicit local GM/developer tool, shipped alongside the existing core, with the same process lock. */
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    category: { type: "string", default: "Maps" },
    output: { type: "string" },
    language: { type: "string", default: "zh-TW" },
  },
}); // values contains only declared CLI flags.
/** Owns cancellation of scan and its native workers. */
const controller = new AbortController();
/** Shared launcher lock, only removed if this process successfully created it. */
let lockPath;
/** Exclusive handle proves ownership of the process lock. */
let lock;
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
try {
  if (!values.root || !values.output) throw new DomainError("INVALID");
  imageRule(values.category);
  const root = path.resolve(values.root); // Explicitly selected local release root; never a network request.
  fs.mkdirSync(root, { recursive: true });
  lockPath = path.join(root, ".core.lock");
  try {
    lock = fs.openSync(lockPath, "wx");
  } catch (error) {
    // error distinguishes live/stale lock from IO failure; tool conservatively refuses both existing locks.
    if (error.code === "EEXIST") throw new DomainError("BUSY");
    throw error;
  }
  fs.writeFileSync(lock, String(process.pid));
  const files = new ManagedFiles(root); // Same path, atomic transaction and recovery services as the application.
  const service = new AssetService(files); // Local-only capability; no PL cache writes or remote endpoints.
  const result = await service.scan(values.category, { signal: controller.signal }); // Atomic scan reports per-source validation failures.
  fs.writeFileSync(
    path.resolve(values.output),
    assetPreview(service, values.category, values.language, result.errors),
  ); // Explicit user-requested preview export may contain original filenames; never exported automatically by room sessions.
  console.log(
    JSON.stringify({
      assets: result.assets.length,
      rejectedOrMissing: result.errors.length,
      cacheCleanupFailures: result.cacheCleanup.errors.length,
      preview: "written",
    }),
  );
} catch (error) {
  // CLI emits stable codes only, never native messages or OS paths.
  console.error(JSON.stringify(publicError(error)));
  process.exitCode = 1;
} finally {
  if (lock !== undefined) {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}
