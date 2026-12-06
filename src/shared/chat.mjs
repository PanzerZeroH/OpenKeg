import { LIMITS } from "./limits.mjs";
import { requireCondition } from "./errors.mjs";
import { boundedText, entityId, exactObject, nextRevision, revision } from "./validation.mjs";

/** Internal flood protection and local UI timings, not configurable product capacities. */
export const CHAT = Object.freeze({
  messagesPerWindow: 5,
  windowMs: 1000,
  pollMs: 500,
  scrollTolerance: 8,
});

/** @param {unknown} text Untrusted plain text; preserve whitespace and never silently truncate. */
export function validateChatText(text) {
  boundedText(text, LIMITS.chatCharacters, 1);
  requireCondition(text.trim().length > 0);
  return text;
}

/** @param {object} entry Authority-created immutable public message, including historical sender identity. */
export function validateChatEntry(entry) {
  exactObject(entry, ["messageId", "revision", "senderId", "senderName", "senderRole", "text"]);
  entityId(entry.messageId);
  entityId(entry.senderId);
  revision(entry.revision);
  boundedText(entry.senderName, LIMITS.displayNameCharacters, 1);
  requireCondition(["gm", "pl"].includes(entry.senderRole));
  validateChatText(entry.text);
  return entry;
}

/** @param {object} history Untrusted snapshot suffix of a single world's append-only chat stream. */
export function validateChatHistory(history) {
  exactObject(history, ["revision", "entries"]);
  revision(history.revision);
  requireCondition(Array.isArray(history.entries) && history.entries.length <= LIMITS.chatHistory);
  const identities = new Set(); // A repeated message identity can never represent a second submission.
  let previous = null; // Last revision within the retained suffix; older evicted messages are unavailable.
  for (const entry of history.entries) {
    // entry is one retained public message; sender need not still be online.
    validateChatEntry(entry);
    requireCondition(!identities.has(entry.messageId));
    requireCondition(BigInt(entry.revision) > 1n);
    if (previous) requireCondition(entry.revision === nextRevision(previous));
    identities.add(entry.messageId);
    previous = entry.revision;
  }
  requireCondition(previous ? previous === history.revision : history.revision === "1");
  requireCondition(
    history.entries.length === Math.min(LIMITS.chatHistory, Number(BigInt(history.revision) - 1n)),
  );
  return history;
}
