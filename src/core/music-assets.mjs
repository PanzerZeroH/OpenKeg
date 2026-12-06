import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { LIMITS, ENGINE } from "../shared/limits.mjs";
import { MUSIC } from "../shared/music.mjs";
import { DomainError, requireCondition, publicError } from "../shared/errors.mjs";
import { exactObject, entityId, parseJson, boundedText } from "../shared/validation.mjs";
import { decoderJob, mediaDirectory } from "./music-decoder.mjs";
import { safeName } from "./files.mjs";

/** @param {unknown} index Persisted local metadata, validated before any path use. */
function validateIndex(index) {
  exactObject(index, ["formatVersion", "entries"]);
  requireCondition(
    index.formatVersion === ENGINE.formatVersion && Array.isArray(index.entries),
    "VERSION",
  );
  const ids = new Set(); // Reject ambiguous persisted IDs.
  const names = new Set(); // Windows names compare without case.
  for (const entry of index.entries) {
    // entry is metadata only; decode trust is never persisted.
    exactObject(entry, [
      "id",
      "name",
      "relativePath",
      "hash",
      "bytes",
      "format",
      "codec",
      "durationSeconds",
    ]);
    entityId(entry.id);
    safeName(entry.name);
    requireCondition(!ids.has(entry.id) && !names.has(entry.name.toLowerCase()), "CONFLICT");
    ids.add(entry.id);
    names.add(entry.name.toLowerCase());
    requireCondition(entry.relativePath === `Music/${entry.name}`, "PATH");
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(entry.hash));
    requireCondition(
      Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= LIMITS.musicBytes,
      "CAPACITY",
    );
    requireCondition(
      ["mp3", "ogg", "wav"].includes(entry.format) &&
        /^(mp3|vorbis|opus|pcm_(?:s|u|f)\d+(?:le|be)?)$/.test(entry.codec),
    );
    requireCondition(
      Number.isFinite(entry.durationSeconds) &&
        entry.durationSeconds > 0 &&
        entry.durationSeconds <= LIMITS.musicDurationSeconds,
      "CAPACITY",
    );
  }
  return index;
}
/** Music originals stay in place. Hashing/full validation are streaming, never whole-file/whole-PCM allocations. */
export class MusicAssets {
  /** @param {object} files Existing managed filesystem capability. */
  constructor(files) {
    this.files = files; // Sole disk capability; no browser paths accepted.
    this.index = { formatVersion: 1, entries: [] }; // Safe empty metadata is never treated as successful recovery of a damaged index.
    this.indexError = null; // Isolate optional music metadata failures from core/room startup.
    try {
      this.reloadIndex();
    } catch {
      this.indexError = new DomainError("MUSIC_INDEX");
    }
    this.available = new Set(); // Only this scan's successfully validated picker entries are offered.
    this.validated = new Set(); // Hashes fully decoded in this process; persisted metadata alone is not proof.
    this.busy = false; // One library scan/validation at a time.
  }
  /** Read only bounded, fully validated local metadata. Failed reads never overwrite the original index. */
  reloadIndex() {
    try {
      this.index = validateIndex(
        this.files.readJson(
          "Settings/music.json",
          { formatVersion: 1, entries: [] },
          MUSIC.indexBytes,
        ),
      );
      this.indexError = null;
    } catch {
      this.indexError = new DomainError("MUSIC_INDEX");
      throw this.indexError;
    }
  }
  /** @param {string} relativePath Exact managed Music/name. Returns an owned regular-file handle. */
  open(relativePath) {
    requireCondition(relativePath.startsWith("Music/"), "PATH");
    const target = this.files.resolve(relativePath); // Reject paths, links, hardlinks and unsafe Windows names.
    let descriptor; // Closed on every preflight error.
    try {
      descriptor = fs.openSync(target, "r");
      const metadata = fs.fstatSync(descriptor); // Check actual opened file, not only a prior path observation.
      const current = fs.lstatSync(this.files.resolve(relativePath)); // Verify path still points to the pinned file.
      requireCondition(
        metadata.isFile() &&
          metadata.nlink === 1 &&
          metadata.ino === current.ino &&
          metadata.dev === current.dev,
        "PATH",
      );
      requireCondition(metadata.size > 0 && metadata.size <= LIMITS.musicBytes, "MUSIC_SIZE");
      return { descriptor, metadata };
    } catch (error) {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (error.code === "ENOENT") throw new DomainError("MUSIC_MISSING");
      throw error;
    } // error never leaks a path.
  }
  /** @param {string} relativePath Validated managed original. @param {AbortSignal} signal Scan/control lifetime. */
  async inspect(relativePath, signal) {
    signal?.throwIfAborted();
    const { descriptor, metadata } = this.open(relativePath); // descriptor/metadata pin this exact version.
    const header = Buffer.alloc(12); // Magic sniff, independent of suffix.
    fs.readSync(descriptor, header, 0, header.length, 0);
    const format =
      header.toString("ascii", 0, 4) === "OggS"
        ? "ogg"
        : header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE"
          ? "wav"
          : header.toString("ascii", 0, 3) === "ID3" ||
              (header[0] === 255 && (header[1] & 224) === 224)
            ? "mp3"
            : null; // Only supported container signatures reach the decoder.
    const hash = createHash("sha256"); // Full original digest, bounded chunks.
    let bytes = 0; // Actual read total guards file growth after stat.
    const buffer = Buffer.alloc(MUSIC.ioBytes); // One bounded original read buffer; numeric handle has exactly one close owner.
    try {
      requireCondition(format, "MUSIC_FORMAT");
      while (true) {
        signal?.throwIfAborted();
        const length = await new Promise((resolve, reject) => {
          // resolve/reject settle one native file read.
          fs.read(descriptor, buffer, 0, buffer.length, bytes, (error, count) =>
            error ? reject(error) : resolve(count),
          ); // error/count are native I/O outcome and actual byte count.
        }); // length never exceeds the configured read buffer.
        if (!length) break;
        bytes += length;
        requireCondition(bytes <= LIMITS.musicBytes, "MUSIC_SIZE");
        hash.update(buffer.subarray(0, length));
      }
      const final = fs.fstatSync(descriptor); // Detect edits before trusting metadata.
      requireCondition(
        bytes === metadata.size &&
          final.size === metadata.size &&
          final.mtimeMs === metadata.mtimeMs &&
          final.ctimeMs === metadata.ctimeMs,
        "INTEGRITY",
      );
      return {
        hash: `sha256:${hash.digest("hex")}`,
        bytes,
        format,
        stamp: `${final.ino}:${final.size}:${final.mtimeMs}:${final.ctimeMs}`,
      };
    } finally {
      fs.closeSync(descriptor);
    }
  }

  /** @param {string} relativePath Managed original. @param {object} inspected Its current hash. @param {AbortSignal} signal Owner cancellation. */
  async decode(relativePath, inspected, signal) {
    mediaDirectory(); // Integrity failure occurs before opening a handle for native work.
    const probe = decoderJob(this.open(relativePath).descriptor, inspected.format, {
      probe: true,
      signal,
    }); // Real container/codec metadata.
    const pieces = []; // At most headerBytes of JSON metadata.
    let total = 0; // Cumulative probe bytes, independent of stdout chunking.
    try {
      for await (const piece of probe.output) {
        // piece is bounded by stdout highWaterMark.
        total += piece.length;
        requireCondition(total <= MUSIC.headerBytes, "CAPACITY");
        pieces.push(piece);
      }
      await probe.done;
    } catch (error) {
      probe.cancel();
      throw error;
    }
    const info = parseJson(Buffer.concat(pieces), MUSIC.headerBytes); // Complete bounded probe JSON.
    const audio = info.streams?.filter((stream) => stream.codec_type === "audio"); // stream identifies actual encoded audio, excluding embedded cover art.
    requireCondition(audio?.length === 1, "MUSIC_FORMAT");
    const codec = audio[0].codec_name; // Decoder-reported actual codec, not filename or user claim.
    requireCondition(
      inspected.format === "mp3"
        ? codec === "mp3"
        : inspected.format === "ogg"
          ? ["vorbis", "opus"].includes(codec)
          : /^pcm_(?:s|u|f)\d+(?:le|be)?$/.test(codec),
      "MUSIC_FORMAT",
    );
    const job = decoderJob(this.open(relativePath).descriptor, inspected.format, { signal }); // Full decode to a discard counter catches errors beyond headers.
    let pcmBytes = 0; // Number of validated decoded bytes; PCM itself is discarded immediately.
    try {
      for await (const piece of job.output) {
        // piece is a single short PCM buffer.
        pcmBytes += piece.length;
        requireCondition(
          pcmBytes <= LIMITS.musicDurationSeconds * MUSIC.rate * MUSIC.frameBytes,
          "MUSIC_DURATION",
        );
      }
      await job.done;
    } catch (error) {
      job.cancel();
      throw error;
    }
    requireCondition(pcmBytes > 0 && pcmBytes % MUSIC.frameBytes === 0, "MUSIC_CORRUPT");
    const after = await this.inspect(relativePath, signal); // Reject changes between hash, probe and full decode.
    requireCondition(after.hash === inspected.hash && after.stamp === inspected.stamp, "INTEGRITY");
    return { codec, durationSeconds: pcmBytes / MUSIC.frameBytes / MUSIC.rate };
  }
  /** Explicit refresh is cancellable and atomic; errors are visible, no automatic substitute track.
   * @param {AbortSignal} signal Local request/lifecycle cancellation. */
  async scan(signal) {
    requireCondition(!this.busy, "BUSY");
    if (this.indexError) this.reloadIndex(); // Explicit refresh can retry after the user restores the bad metadata; no silent reset.
    this.busy = true;
    const entries = []; // Newly validated records staged until the entire scan commits.
    const errors = []; // Local-only filenames and sanitized errors, never room/chat logs.
    try {
      this.files.assertRegular(path.join(this.files.root, "Music"), true);
      for (const name of fs.readdirSync(path.join(this.files.root, "Music"))) {
        // name is an untrusted drop-in filename.
        signal?.throwIfAborted();
        try {
          safeName(name);
          const relativePath = `Music/${name}`; // Two managed components only.
          const inspected = await this.inspect(relativePath, signal); // Full source hash and magic.
          const previous = this.index.entries.find(
            (entry) => entry.name.toLowerCase() === name.toLowerCase(),
          ); // entry preserves identity across content updates.
          const decoded =
            previous?.hash === inspected.hash && this.validated.has(inspected.hash)
              ? { codec: previous.codec, durationSeconds: previous.durationSeconds }
              : await this.decode(relativePath, inspected, signal); // Only process-verified hashes can reuse decode results.
          entries.push({
            id: previous?.id ?? randomUUID(),
            name,
            relativePath,
            hash: inspected.hash,
            bytes: inspected.bytes,
            format: inspected.format,
            ...decoded,
          });
          requireCondition(
            Buffer.byteLength(JSON.stringify(entries)) <= MUSIC.indexBytes,
            "CAPACITY",
          );
          this.validated.add(inspected.hash);
        } catch (error) {
          if (signal?.aborted || error.code === "CANCELLED") throw new DomainError("CANCELLED");
          errors.push({ name, ...publicError(error) });
        }
      }
      for (const previous of this.index.entries) {
        // previous retains its ID when temporarily missing or damaged.
        if (
          !entries.some((entry) => entry.name.toLowerCase() === previous.name.toLowerCase()) &&
          !errors.some((error) => error.name.toLowerCase() === previous.name.toLowerCase())
        )
          errors.push({ name: previous.name, ...publicError(new DomainError("MUSIC_MISSING")) }); // entry/error keep missing originals visible as errors, never substitute tracks.
      }
      const retained = this.index.entries.filter(
        (previous) =>
          !entries.some((entry) => entry.name.toLowerCase() === previous.name.toLowerCase()),
      ); // previous/entry retain unplayable identity only, with no decode trust.
      const index = validateIndex({ formatVersion: 1, entries: [...entries, ...retained] }); // Complete metadata staged before atomic replacement.
      this.files.writeAtomic(
        "Settings/music.json",
        Buffer.from(JSON.stringify(index)),
        (bytes) => validateIndex(parseJson(bytes, MUSIC.indexBytes)),
        signal,
      ); // bytes are bounded staged metadata, not audio.
      this.index = index;
      this.available = new Set(entries.map((entry) => entry.id)); // entry is verified in the committed scan.
      return { entries: this.list(), errors };
    } finally {
      this.busy = false;
    }
  }
  list() {
    return this.index.entries
      .filter((entry) => this.available.has(entry.id))
      .map(({ id, name, hash, durationSeconds }) => ({
        id,
        name,
        hash,
        durationSeconds,
      }));
  } // id/name/hash/durationSeconds are local picker metadata only.
  /** @param {string} id Stable managed asset ID. @param {AbortSignal} signal Playback preflight lifetime. */
  async prepare(id, signal) {
    if (this.indexError) throw this.indexError; // Music failure must not pretend a different track is available.
    entityId(id);
    const entry = this.index.entries.find((record) => record.id === id); // record resolves a core-controlled path.
    requireCondition(entry, "MUSIC_MISSING");
    const inspected = await this.inspect(entry.relativePath, signal); // Missing/tampered file never changes the current track.
    requireCondition(inspected.hash === entry.hash && inspected.bytes === entry.bytes, "INTEGRITY");
    if (!this.validated.has(entry.hash)) {
      const decoded = await this.decode(entry.relativePath, inspected, signal);
      /* decoded proves persisted metadata again after restart. */ requireCondition(
        decoded.codec === entry.codec && decoded.durationSeconds === entry.durationSeconds,
        "INTEGRITY",
      );
      this.validated.add(entry.hash);
    }
    return { ...entry, stamp: inspected.stamp };
  }
  /** @param {object} entry Previously prepared trusted metadata. Descriptor ownership transfers to caller. */
  openPrepared(entry) {
    const opened = this.open(entry.relativePath); // A file replacement after preflight fails closed.
    const stamp = `${opened.metadata.ino}:${opened.metadata.size}:${opened.metadata.mtimeMs}:${opened.metadata.ctimeMs}`; // Current source identity/version.
    if (stamp !== entry.stamp) {
      fs.closeSync(opened.descriptor);
      throw new DomainError("INTEGRITY");
    }
    return opened.descriptor;
  }
}
