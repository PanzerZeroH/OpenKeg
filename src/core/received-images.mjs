import { imageRule } from "../shared/image-policy.mjs";
import { validateGamePng } from "../shared/png-validation.mjs";
import { requireCondition } from "../shared/errors.mjs";
import { sandboxImage } from "./image-sandbox.mjs";
import { imageHash } from "./assets.mjs";

/** Fixed wire image types, never suffixes or MIME claims from a peer. */
const CATEGORIES = Object.freeze({
  map: "Maps",
  token: "CharacterImages",
  object: "ObjectImages",
  icon: "StatusIcons",
});

/** Receiver-owned pre-decode admission and canonical game-image publication. */
export class ReceivedImages {
  /** @param {object} client Current authenticated replica owner. */
  constructor(client) {
    this.client = client;
    this.context = null;
    this.entries = new Map(); // Bounded scene-generation accounting, without retained pixel buffers.
  }
  /** @param {object} input Authorized request. @param {Buffer} bytes Source/canonical PNG. @param {string} hash Source content identity. */
  admit(input, bytes, hash) {
    const expected = this.client.resources.validateCurrent(input); // Existing domain guard determines type even for legacy map requests without a type field.
    const category = Object.hasOwn(CATEGORIES, expected.type) ? CATEGORIES[expected.type] : null; // Card/template JSON is validated by its existing typed consumer.
    if (!category) return null;
    const rule = imageRule(category); // Independent category budget before any native decode/browser allocation.
    const dimensions = validateGamePng(bytes, rule.gameEdge, rule.gamePixels); // Reject malformed/oversized headers first.
    const scene = this.client.snapshot?.projection.currentScene; // Already schema-validated visible scene.
    const context = `${input.worldId}:${input.generation}:${scene?.sceneId}:${scene?.revision}`; // Context changes release obsolete accounting.
    if (context !== this.context) {
      this.entries.clear();
      this.context = context;
    }
    const id = expected.type === "map" ? expected.id : hash; // Maps count placements; other categories share textures by content.
    const key = `${category}:${id}`; // One metadata row per bounded current-scene reference/content.
    const proposed = new Map(this.entries); // Publish accounting only after budget validation.
    proposed.set(key, { category, id, pixels: dimensions.width * dimensions.height });
    let total = 0; // Decoded pixels, including repeated map placements sharing one asset.
    for (const entry of proposed.values()) {
      // entry stores dimensions only; no remote path or allocation survives context change.
      if (entry.category !== category) continue;
      const count =
        category === "Maps"
          ? (scene?.maps.filter((map) => map.assetId === entry.id).length ?? 0)
          : 1; // map is a validated visible placement.
      total += entry.pixels * count;
    }
    requireCondition(
      total <= rule.scenePixels &&
        [...proposed.values()].filter((entry) => entry.category === category).length <= rule.count,
      "IMAGE_LIMIT",
    );
    this.entries = proposed;
    return category;
  }
  /** @param {object} input Current request. @param {Buffer} bytes Hash-verified wire bytes. @param {AbortSignal} signal Transfer lifetime. */
  async verify(input, bytes, signal) {
    const hash = imageHash(bytes); // Source identity is independent of rebuilt output encoding.
    const category = this.admit(input, bytes, hash); // Header and aggregate budget admission precede native work.
    if (!category) return { bytes: Buffer.from(bytes), category: null };
    const decoded = await sandboxImage(category, bytes, signal, { gameOnly: true }); // Complete decode in a restricted OS process.
    requireCondition(!signal.aborted, "CANCELLED");
    return { bytes: decoded.game, category };
  }
  /** @param {object} input Current request. @param {object} lease Previously verified canonical cache entry. */
  cached(input, lease) {
    // A hash reused under another category must pass that category's dimensions/budget again.
    this.admit(input, lease.bytes, lease.hash);
  }
}
