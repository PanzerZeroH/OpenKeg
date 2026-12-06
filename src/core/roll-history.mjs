import { randomInt, randomUUID } from "node:crypto";
import { LIMITS } from "../shared/limits.mjs";
import { nextRevision } from "../shared/validation.mjs";
import {
  validateRollResult,
  validateRollRequest,
  validateQuickRollRequest,
} from "../shared/dice.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Sole memory owner for mixed public/private results. No filesystem or browser persistence capability. */
export class RollHistory {
  /** @param {Function} draw Trusted test injection; production uses crypto.randomInt's unbiased rejection sampling. */
  constructor(draw = (sides) => randomInt(1, sides + 1)) {
    this.draw = draw; // sides is the supported die's inclusive maximum; result is 1..sides.
    this.clear();
  }
  clear() {
    this.entries = []; // Bounded chronological mixed history, shared 500-entry budget.
    this.revision = "1"; // GM-only mixed change cursor.
    this.publicRevision = "1"; // Advances only on public submissions, never exposes private activity.
    this.latest = null; // Synchronous publication handoff; immutable result.
  }
  /** @param {object} session Authenticated capability. @param {string} senderName Server-owned name.
   * @param {object} request Already validated intent. All allocations/overflow checks precede commit. */
  append(session, senderName, request) {
    // Validation precedes any draw even for internal callers; the room dispatcher still authenticates/deduplicates commands.
    if (Object.hasOwn(request, "mode")) validateQuickRollRequest(request);
    else validateRollRequest(request);
    requireCondition(!request.secret || session.role === "gm", "FORBIDDEN");
    const revision = nextRevision(this.revision); // GM cursor overflow cannot partially commit.
    const publicRevision = request.secret ? this.publicRevision : nextRevision(this.publicRevision); // Private results cannot create public gaps.
    const dice = request.dice
      .map((group) => Object.freeze({ ...group }))
      .sort((left, right) => left.sides - right.sides); // group/left/right canonicalize an immutable combination.
    const values = []; // Independent logical die results in canonical group order.
    for (const group of dice) {
      // group is a validated type/count pair.
      for (let index = 0; index < group.count; index++) values.push(this.draw(group.sides)); // index counts logical dice.
    }
    const result = Object.freeze({
      rollId: randomUUID(),
      senderId: session.connectionId,
      senderName,
      senderRole: session.role,
      dice: Object.freeze(dice),
      constant: request.constant,
      secret: request.secret,
      values: Object.freeze(values),
      total: values.reduce((sum, value) => sum + value, request.constant),
      ...(request.mode === "quick" ? { mode: "quick" } : {}),
    }); // sum/value accumulate <=20 bounded values; caller cannot nominate IDs/results.
    validateRollResult(result, true);
    const entries = [...this.entries, result].slice(-LIMITS.diceHistory); // Allocate replacement before mutating owner state.
    this.entries = entries;
    this.revision = revision;
    this.publicRevision = publicRevision;
    this.latest = result;
    return result;
  }
  /** @param {boolean} gm Trusted recipient role; filter before any serialization or network journal. */
  snapshot(gm = false) {
    return {
      revision: gm ? this.revision : this.publicRevision,
      entries: this.entries.filter((entry) => gm || !entry.secret),
    }; // entry has no mixed-stream revision.
  }
}
