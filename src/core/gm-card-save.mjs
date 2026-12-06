import { authorizeGmCardExport } from "../shared/exports.mjs";
import { requireCondition, DomainError, publicError } from "../shared/errors.mjs";
import { encodeCardFile } from "./card-file.mjs";
import { decodeImage } from "./assets.mjs";

/** Explicit local GM export; no PL projection relaxation, room command, remote download or world mutation.
 * @param {object} owner Sole SavedItems service. @param {object} input Revision-bound card choice. @param {AbortSignal} signal HTTP/page lifetime. */
export async function saveGmCard(owner, input, signal) {
  requireCondition(owner.rooms.phase === "hosting", "FORBIDDEN");
  requireCondition(!owner.active && !owner.importing, "BUSY");
  const host = owner.rooms.host; // Captured authority, never a caller-supplied role.
  const controller = new AbortController(); // Local cancel endpoint owns this operation only.
  const work = host.authority.beginWork(host.gm); // Reset/close cancels native validation and prevents late publication.
  const combined = AbortSignal.any([signal, controller.signal, work.signal]); // HTTP, explicit cancel and world lifetime all apply.
  const job = { controller, completed: 0, total: 0 }; // Metadata-only local progress; originals never enter the browser.
  const guard = () => {
    requireCondition(!combined.aborted, "CANCELLED");
    requireCondition(
      owner.rooms.phase === "hosting" && owner.rooms.host === host && !host.closed,
      "STALE",
    );
    host.authority.authenticated(host.gm); // Trust only the core-established GM capability.
    authorizeGmCardExport(host.authority.metadata(host.gm), input);
  }; // Check before reading, after native await, and inside each atomic-file publication guard.
  let original = null; // Required original copy, wiped in every outcome.
  let bytes = null; // One bounded portable container, never a resource LRU entry.
  try {
    guard();
    owner.active = job;
    owner.last = null;
    owner.error = null;
    const card = host.authority.cards.get(input.id, host.gm); // Full immutable confirmed card, including private cards.
    const template = host.authority.cards.plan(card).template; // Preserve the fixed snapshot, regardless of current original JSON.
    const record = card.base.tokenImage ? owner.assets().record(card.base.tokenImage) : null; // A required dependency cannot silently disappear.
    if (record) {
      requireCondition(record.category === "CharacterImages", "FORBIDDEN");
      original = owner.assets().read(record, "original"); // Full original hash/path/length verification; never a thumbnail or placeholder.
      const metadata = await decodeImage("CharacterImages", original, combined); // Reject actual malformed/oversized/animated containers before writing anything.
      guard();
      requireCondition(metadata.original.format === record.original.format, "IMAGE_FORMAT");
    }
    bytes = encodeCardFile(
      template,
      card,
      record ? { bytes: original, format: record.original.format } : null,
    );
    job.total = bytes.length;
    guard();
    owner.last = owner.writeDocument("card", bytes, combined, guard); // Same content-addressed v1 registry, atomic write and conflict policy as PL saves.
    job.completed = job.total;
    return owner.last;
  } catch (error) {
    const failure = combined.aborted ? new DomainError("CANCELLED") : error; // Native AbortError never becomes misleading IO/success.
    owner.error = publicError(failure);
    throw failure;
  } finally {
    original?.fill(0);
    bytes?.fill(0);
    work.dispose();
    if (owner.active === job) owner.active = null; // An old cancellation cannot release another operation's slot.
  }
}
