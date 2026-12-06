import { validateTokenCard } from "../shared/tokens.mjs";
import { randomUUID, createHash } from "node:crypto";
import catalog from "../catalog.json" with { type: "json" };
import { LIMITS } from "../shared/limits.mjs";
import { requireCondition } from "../shared/errors.mjs";
import {
  exactObject,
  entityId,
  integer,
  nextRevision,
  canonicalJson,
} from "../shared/validation.mjs";
import {
  compileTemplate,
  defaultTemplateValues,
  calculateTemplate,
  prepareQuickRoll,
} from "../shared/templates.mjs";
import { snapshotHash } from "./templates.mjs";
import { validateCardRequest, CARD_LABEL_CHARACTERS } from "../shared/cards.mjs";

/** @param {string} name Complete validated name; stop early instead of allocating millions of codepoints just for a sidebar. */
function cardLabel(name) {
  let label = "";
  let count = 0; // Bounded display prefix and Unicode-codepoint count; saved data remains complete.
  for (const character of name) {
    if (count++ === CARD_LABEL_CHARACTERS) break;
    label += character;
  } // character is one complete codepoint.
  return label;
}

/** Commands share Authority's ledger; creation's template is a trusted local capability, never wire JSON. */
export const CARD_COMMANDS = Object.freeze([
  "card.create",
  "card.restore",
  "card.edit",
  "card.permissions",
  "card.copy",
  "card.delete",
  "card.roll",
  "card.image",
  "card.import",
]);

/** Card metadata and grants are transient; persistent data remains the original v1 card/snapshot schema. */
export class Cards {
  /** @param {object} authority Sole room state owner. */
  constructor(authority) {
    this.authority = authority; // Never supplied by a client.
    this.clear();
  }
  clear() {
    this.revisions = new Map(); // Content revisions reset with the world identity.
    this.permissionRevision = "1"; // Monotonic authorization epoch, also acknowledged by PL cores.
    this.plans = new Map(); // Compiled immutable templates, at most one per referenced hash.
  }
  /** @param {string} cardId Stable card identity. */
  revision(cardId) {
    return this.revisions.get(cardId) ?? "1";
  }
  /** @param {string} cardId Target. @param {object} session Authenticated reader. */
  get(cardId, session) {
    const card = this.authority.state.cards.find((candidate) => candidate.cardId === cardId); // candidate never leaves the authority before filtering.
    requireCondition(card && this.authority.allows(session, "card.view", card), "FORBIDDEN");
    return card;
  }
  /** @param {object} card Validated authority card. */
  plan(card) {
    if (!this.plans.has(card.templateSnapshotHash)) {
      const snapshot = this.authority.state.snapshots.find(
        (item) => item.hash === card.templateSnapshotHash,
      ); // item is the retained fixed version.
      this.plans.set(card.templateSnapshotHash, compileTemplate(snapshot.template));
    }
    return this.plans.get(card.templateSnapshotHash);
  }
  /** @param {object} session Authenticated recipient. */
  metadata(session) {
    return this.authority.state.cards
      .filter((card) => this.authority.allows(session, "card.view", card))
      .map((card) => ({
        // card contributes bounded list labels only; complete names and values use resource transport.
        cardId: card.cardId,
        templateSnapshotHash: card.templateSnapshotHash,
        label: cardLabel(card.base.name),
        revision: this.revision(card.cardId),
        public: card.public,
        editable: this.authority.allows(session, "card.edit", card),
      }));
  }
  /** @param {string} cardId Target. Returns the same cross-scene deletion pipeline used by future tokens. */
  impacts(cardId) {
    const scenes = this.authority.state.scenes
      .map((scene) => ({
        // scene is persistent; token IDs bind confirmation to exactly the shown associations.
        sceneId: scene.sceneId,
        name: scene.name,
        tokenIds: scene.tokens
          .filter((token) => token.cardId === cardId)
          .map((token) => token.tokenId),
      }))
      .filter((scene) => scene.tokenIds.length); // scene is an affected scene summary.
    return {
      scenes,
      impactHash: `sha256:${createHash("sha256").update(canonicalJson(scenes)).digest("hex")}`,
    };
  }
  /** @param {object} session Capability. @param {object} command Validated envelope. @param {object} template Local-only selected original. */
  prepare(session, command, template) {
    const authority = this.authority; // All validation precedes state/grant mutation.
    const payload = command.payload; // Untrusted operation-specific data.
    const gm = session.role === "gm"; // Transport-owned role.
    let card = null; // Existing source, never looked up by name.
    let state = authority.state; // Copy-on-write candidate.
    let permissionRevision = this.permissionRevision; // Staged authorization epoch.
    let changedId = null; // Content revision owner; deleted IDs are removed on commit.
    let resultRevision = "1"; // Receipt revision.
    let grants = null; // Null leaves grants untouched; otherwise replaces only this card's grants.
    let roll = null; // Prepared dice request; random draw happens once after validation.
    let deleted = false; // Final owner release after successful validation.
    if (["card.create", "card.restore"].includes(command.kind)) {
      const restoring = command.kind === "card.restore"; // Only the local validated saved-card adapter may supply complete content.
      exactObject(payload, restoring ? ["hash"] : ["templateId"]);
      requireCondition(gm && template, "FORBIDDEN");
      if (restoring) requireCondition(template.contentHash === payload.hash, "FORBIDDEN");
      requireCondition(command.entityId === authority.worldId && command.revision === "1", "STALE");
      const plan = compileTemplate(restoring ? template.template : template); // Validate imported dependency exactly as original templates.
      const hash = snapshotHash(plan.template); // Same content shares one persistent snapshot.
      card = {
        cardId: randomUUID(),
        templateSnapshotHash: hash,
        base: restoring
          ? { ...template.base, tokenImage: template.imageId }
          : { name: "", tokenImage: null, tokenSize: 1 },
        values: restoring
          ? calculateTemplate(plan, template.values).values
          : defaultTemplateValues(plan),
        public: false,
      };
      state = {
        ...state,
        assets:
          restoring &&
          template.reference &&
          !state.assets.some((item) => item.id === template.reference.id)
            ? [...state.assets, template.reference]
            : state.assets, // item is an already retained managed dependency; no permission or scene token is imported.
        snapshots: state.snapshots.some((item) => item.hash === hash)
          ? state.snapshots
          : [...state.snapshots, { hash, template: plan.template }],
        cards: [...state.cards, card],
      }; // item is a retained snapshot.
      changedId = card.cardId;
    } else {
      card = this.get(command.entityId, session);
      if (["card.edit", "card.roll", "card.image", "card.import"].includes(command.kind)) {
        requireCondition(authority.allows(session, "card.edit", card), "FORBIDDEN");
        requireCondition(command.revision === this.permissionRevision, "STALE"); // Content edits intentionally do NOT compare whole-card revisions: different fields cannot overwrite each other.
      } else {
        requireCondition(gm, "FORBIDDEN");
        requireCondition(
          command.revision ===
            (command.kind === "card.permissions"
              ? this.permissionRevision
              : this.revision(card.cardId)),
          "STALE",
        );
      }
      if (command.kind === "card.roll") {
        exactObject(payload, ["fieldId", "secret"]);
        requireCondition(
          typeof payload.secret === "boolean" && (!payload.secret || gm),
          "FORBIDDEN",
        );
        roll = prepareQuickRoll(this.plan(card), card.values, payload.fieldId, payload.secret);
      } else if (["card.image", "card.import"].includes(command.kind)) {
        exactObject(payload, ["hash"]);
        requireCondition(template?.contentHash === payload.hash, "FORBIDDEN"); // Only the core adapter can supply a validated content capability, never wire JSON.
        const next = structuredClone(card); // One atomic replacement retains identity/public state and grants.
        if (command.kind === "card.import") {
          requireCondition(template.snapshotHash === card.templateSnapshotHash, "CARD_TEMPLATE");
          next.base = { ...template.base, tokenImage: template.imageId };
          next.values = calculateTemplate(this.plan(card), template.values).values;
        } else next.base.tokenImage = template.imageId;
        if (template.reference && !state.assets.some((item) => item.id === template.reference.id))
          state = { ...state, assets: [...state.assets, template.reference] }; // item is an already retained managed original reference.
        validateTokenCard(state, next);
        authority.options.validateCardChange?.(card, next, state); // All affected scenes must pass before the single commit.
        state = {
          ...state,
          cards: state.cards.map((item) => (item.cardId === card.cardId ? next : item)),
        }; // item retains unrelated cards verbatim.
        changedId = card.cardId;
        resultRevision = nextRevision(this.revision(changedId));
      } else if (command.kind === "card.edit") {
        const indexed = payload != null && Object.hasOwn(payload, "checkboxIndex"); // Only a multi-checkbox edit carries a position.
        const keys = ["section", "fieldId", "value"]; // Exact command keys before touching the authoritative card.
        if (indexed) keys.push("checkboxIndex");
        exactObject(payload, keys);
        const next = structuredClone(card); // Apply the smallest edit against the latest authoritative revision.
        if (payload.section === "values") {
          requireCondition(Object.hasOwn(next.values, payload.fieldId));
          const current = next.values[payload.fieldId]; // Current value already validated against the fixed snapshot.
          requireCondition(indexed === Array.isArray(current));
          if (indexed) {
            integer(payload.checkboxIndex, 1, current.length);
            requireCondition(typeof payload.value === "boolean");
            current[payload.checkboxIndex - 1] = payload.value;
          } else next.values[payload.fieldId] = payload.value;
          next.values = calculateTemplate(this.plan(card), next.values).values;
        } else {
          requireCondition(
            !indexed &&
              payload.section === "base" &&
              ["name", "tokenSize"].includes(payload.fieldId),
          );
          next.base[payload.fieldId] = payload.value; // Images require chapter20's validated asset adapter.
        }
        validateTokenCard(state, next);
        authority.options.validateCardChange?.(card, next, state); // Future all-scene token geometry/budget guard, still before commit.
        state = {
          ...state,
          cards: state.cards.map((item) => (item.cardId === card.cardId ? next : item)),
        }; // item is an existing card.
        changedId = card.cardId;
        resultRevision = nextRevision(this.revision(changedId));
      } else if (command.kind === "card.permissions") {
        exactObject(payload, ["public", "editors"]);
        requireCondition(
          typeof payload.public === "boolean" &&
            Array.isArray(payload.editors) &&
            payload.editors.length <= LIMITS.players,
        );
        requireCondition(
          new Set(payload.editors).size === payload.editors.length &&
            (payload.public || !payload.editors.length),
          "FORBIDDEN",
        );
        for (const connectionId of payload.editors) {
          // connectionId must identify a currently joined PL; names and supplied roles grant nothing.
          const recipient = authority.sessions.get(connectionId);
          requireCondition(recipient?.role === "pl" && recipient.sceneOnline, "FORBIDDEN");
        }
        grants = new Set(payload.editors);
        permissionRevision = nextRevision(this.permissionRevision);
        resultRevision = permissionRevision;
        state = {
          ...state,
          cards: state.cards.map((item) =>
            item.cardId === card.cardId ? { ...item, public: payload.public } : item,
          ),
        };
      } else if (command.kind === "card.copy") {
        exactObject(payload, []);
        const suffix = authority.options.copySuffix?.() ?? catalog["card.copySuffix"]["zh-TW"]; // Single editable catalog, locale supplied only by local core.
        const copy = {
          ...structuredClone(card),
          cardId: randomUUID(),
          public: false,
          values: calculateTemplate(this.plan(card), card.values).values,
        }; // New ID and no token/grant ownership.
        if (copy.base.name) copy.base.name += suffix;
        state = { ...state, cards: [...state.cards, copy] };
        changedId = copy.cardId;
      } else {
        exactObject(payload, ["impactHash"]);
        requireCondition(payload.impactHash === this.impacts(card.cardId).impactHash, "STALE");
        const cards = state.cards.filter((item) => item.cardId !== card.cardId); // Remaining owners determine retained snapshots.
        state = {
          ...state,
          cards,
          snapshots: state.snapshots.filter((item) =>
            cards.some((owner) => owner.templateSnapshotHash === item.hash),
          ),
          scenes: state.scenes.map((scene) => ({
            ...scene,
            tokens: scene.tokens.filter((token) => token.cardId !== card.cardId),
          })),
        }; // item/owner/scene/token are staged association records.
        grants = new Set();
        permissionRevision = nextRevision(this.permissionRevision);
        resultRevision = permissionRevision;
        deleted = true;
      }
    }
    return {
      state,
      cardId: changedId ?? card.cardId,
      resultRevision,
      roll,
      commit: () => {
        this.permissionRevision = permissionRevision;
        if (changedId) this.revisions.set(changedId, resultRevision);
        if (grants)
          for (const [connectionId, recipient] of authority.sessions) {
            // connectionId/recipient are trusted current grants, replaced atomically with public state.
            recipient.editCards.delete(card.cardId);
            recipient.viewCards.delete(card.cardId);
            if (grants.has(connectionId)) recipient.editCards.add(card.cardId);
          }
        if (deleted) this.revisions.delete(card.cardId);
        for (const hash of this.plans.keys())
          if (!state.snapshots.some((item) => item.hash === hash)) this.plans.delete(hash); // hash/item release unreferenced compiled versions.
      },
    };
  }
  /** @param {object} session Reader. @param {object} input Strict generation/revision resource identity. */
  resource(session, input) {
    validateCardRequest(input);
    requireCondition(
      input.worldId === this.authority.worldId && input.generation === this.authority.generation,
      "STALE",
    );
    const card = this.get(input.cardId, session); // Rechecked before every fragment, including cache hits.
    requireCondition(
      input.permissionRevision === this.permissionRevision &&
        (input.type === "template" || input.revision === this.revision(card.cardId)),
      "STALE",
    );
    const content =
      input.type === "template"
        ? this.plan(card).template
        : { base: card.base, values: card.values }; // No grants, paths or client formula results in bodies.
    const bytes = Buffer.from(canonicalJson(content)); // Bound independently by template/card validation before publication.
    const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`; // Integrity bound to this immutable revision.
    return {
      descriptor: {
        id:
          input.type === "template"
            ? card.templateSnapshotHash.slice("sha256:".length)
            : card.cardId,
        type: input.type,
        hash,
        bytes: bytes.length,
        version: input.type === "template" ? "1" : input.revision,
      },
      name: "",
      read: () => Buffer.from(bytes),
    };
  }
}
