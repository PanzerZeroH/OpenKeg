import { validateRollResult } from "./dice.mjs";

/** Reversible presentation budgets, not game limits; times are milliseconds and lengths are world units. */
export const VISUAL = Object.freeze({
  queue: 3,
  duration: 1000,
  catchup: 220,
  holdMs: 2000, // Spec 3.1.4:4–5: full visible milliseconds after settling or fallback.
  epsilon: 0.00001,
  pole: 1.2,
  labelOffset: 0.006,
  labelSize: 0.62,
  textureEdge: 128,
  fontPixels: 72,
  pixelRatio: 1.5,
  columns: 2,
  wideColumns: 4, // Wider popup keeps D100 pairs adjacent with a bounded render target for40 physical dice.
  wideTrayPixels: 400, // CSS-pixel threshold for four readable columns.
  cell: 3,
  cameraDepth: 40,
  near: 0.1,
  far: 100,
  turns: 2,
  bounce: 0.45,
  background: 0x382c24,
  ordinary: 0xe4c28e,
  tens: 0x789bba,
  units: 0xe6b46e,
  ink: "#261b13",
  lightColor: 0xffffff,
  ambient: 2,
  directional: 3,
  lightPosition: Object.freeze([-3, 5, 10]),
});

/** Visible-time hold; canceling invalidates even callbacks already delivered to the event loop. */
export class VisibleHold {
  /** @param {object} clock Monotonic now(), schedule(callback,ms), cancel(handle); trusted presentation/test capability. */
  constructor(
    clock = {
      now: () => performance.now(),
      schedule: (callback, milliseconds) => setTimeout(callback, milliseconds),
      cancel: (handle) => clearTimeout(handle),
    },
  ) {
    // callback/milliseconds/handle belong only to this presentation timer, never the authority.
    this.clock = clock; // Injectable scheduler for exact boundary/late-callback tests.
    this.version = 0; // Cancellation generation for one hold.
    this.cancel();
  }
  /** @param {Function} completed Close action for this result. @param {number} milliseconds Required visible hold. */
  start(completed, milliseconds = VISUAL.holdMs) {
    this.cancel();
    this.completed = completed; // Released before invocation so callbacks may start another hold.
    this.remaining = milliseconds; // Visible milliseconds left; frozen while the page is hidden.
    this.resume();
  }
  pause() {
    if (this.deadline !== null) this.remaining = Math.max(0, this.deadline - this.clock.now());
    this.clock.cancel(this.timer);
    this.version++;
    this.timer = null; // No background timer.
    this.deadline = null; // Null denotes paused/inactive, not timestamp zero.
  }
  resume() {
    if (!this.completed || this.deadline !== null) return;
    const version = ++this.version; // Exact scheduling epoch captured by the callback.
    this.deadline = this.clock.now() + this.remaining; // Monotonic close boundary.
    this.timer = this.clock.schedule(() => {
      if (version !== this.version) return;
      this.remaining = Math.max(0, this.deadline - this.clock.now());
      this.deadline = null;
      this.timer = null;
      if (this.remaining > 0) {
        this.resume();
        return;
      } // Early delivery must not shorten the hold.
      const completed = this.completed; // Local close action; may create the next result's timer.
      this.completed = null;
      this.version++; // Duplicate delivery of the completed callback must also be inert.
      completed();
    }, this.remaining);
  }
  cancel() {
    this.clock.cancel(this.timer);
    this.version++;
    this.timer = null;
    this.deadline = null;
    this.remaining = 0;
    this.completed = null; // Discard old-world result/DOM closures.
  }
}

/** @param {number[]} left First vector. @param {number[]} right Second vector. */
export const dot = (left, right) => left.reduce((sum, value, axis) => sum + value * right[axis], 0); // sum/value/axis accumulate a 3D scalar product.
/** @param {number[]} left First vector. @param {number[]} right Second vector. */
export const subtract = (left, right) => left.map((value, axis) => value - right[axis]); // value/axis select each coordinate.
/** @param {number[]} vector Nonzero direction. */
export const unit = (vector) => vector.map((value) => value / Math.hypot(...vector)); // value is normalized to one world unit.
/** @param {number[]} left First vector. @param {number[]} right Second vector. */
export const cross = (left, right) => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

/** Build convex faces from intrinsic vertices; no downloaded models or image budget.
 * @param {number} sides Physical face count (D100 uses D10 twice).
 */
export function diceShape(sides) {
  const vertices = []; // Local unit-radius vertex positions.
  const golden = (1 + Math.sqrt(5)) / 2; // Exact golden ratio defining regular D12/D20.
  if (sides === 4) vertices.push([1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]);
  if (sides === 6 || sides === 12) {
    for (const horizontal of [-1, 1])
      for (const vertical of [-1, 1])
        for (const depth of [-1, 1]) vertices.push([horizontal, vertical, depth]); // horizontal/vertical/depth enumerate the cube corners.
  }
  if ([8, 12, 20].includes(sides)) {
    for (const first of [-1, 1])
      for (const second of [-1, 1]) {
        // first/second are signs of the golden rectangles or axis endpoints.
        if (sides === 8) {
          if (second === 1) vertices.push([first, 0, 0], [0, first, 0], [0, 0, first]);
        } else {
          const short = sides === 12 ? 1 / golden : 1; // Golden rectangle short edge.
          const long = golden; // Golden rectangle long edge.
          vertices.push(
            [0, first * short, second * long],
            [first * short, second * long, 0],
            [second * long, 0, first * short],
          );
        }
      }
  }
  if (sides === 10) {
    const halfStep = Math.PI / 5; // Ten alternating vertices form a pentagonal trapezohedron.
    const beltHeight = (VISUAL.pole * (1 - Math.cos(halfStep))) / (1 + Math.cos(halfStep)); // Ensures four vertices of each kite are coplanar.
    vertices.push([0, 0, VISUAL.pole], [0, 0, -VISUAL.pole]);
    for (let index = 0; index < 10; index++)
      vertices.push([
        Math.cos(index * halfStep),
        Math.sin(index * halfStep),
        index % 2 === 0 ? beltHeight : -beltHeight,
      ]); // index walks the alternating belt.
  }
  if (!vertices.length) throw new Error("Unsupported physical die");
  const scale = Math.max(...vertices.map((vertex) => Math.hypot(...vertex))); // vertex contributes to common circumscribed radius.
  for (const vertex of vertices) for (let axis = 0; axis < 3; axis++) vertex[axis] /= scale; // vertex/axis normalize geometry, preserving planes.
  const faces = []; // Unique outward supporting planes with ordered polygon vertices.
  for (let first = 0; first < vertices.length; first++)
    for (let second = first + 1; second < vertices.length; second++)
      for (let third = second + 1; third < vertices.length; third++) {
        // first/second/third choose candidate supporting planes; maximum20 vertices keeps enumeration bounded.
        let normal = cross(
          subtract(vertices[second], vertices[first]),
          subtract(vertices[third], vertices[first]),
        ); // Candidate outward normal.
        if (Math.hypot(...normal) < VISUAL.epsilon) continue;
        normal = unit(normal);
        let distance = dot(normal, vertices[first]); // Signed plane distance from origin.
        if (distance < 0) {
          normal = normal.map((value) => -value);
          distance = -distance;
        } // value flips inward normal.
        if (vertices.some((vertex) => dot(normal, vertex) - distance > VISUAL.epsilon)) continue; // vertex must lie inside every hull plane.
        if (faces.some((face) => dot(face.normal, normal) > 1 - VISUAL.epsilon)) continue; // face was already discovered by another triangle.
        const polygon = vertices.filter(
          (vertex) => Math.abs(dot(normal, vertex) - distance) < VISUAL.epsilon,
        ); // All coplanar vertices, including D12 pentagons and D10 kites.
        const center = normal.map((value) => value * distance); // value projects origin onto the face for a centered label.
        const tangent = unit(subtract(polygon[0], center)); // Face-local text horizontal axis.
        const vertical = cross(normal, tangent); // Face-local text vertical axis with outward winding.
        polygon.sort(
          (left, right) =>
            Math.atan2(
              dot(subtract(left, center), vertical),
              dot(subtract(left, center), tangent),
            ) -
            Math.atan2(
              dot(subtract(right, center), vertical),
              dot(subtract(right, center), tangent),
            ),
        ); // left/right sorted counterclockwise.
        faces.push({ normal, center, tangent, vertical, polygon });
      }
  if (faces.length !== sides) throw new Error("Invalid die hull");
  return faces;
}

/** Map a validated logical result into at most40 meshes; never draw randomness or change totals.
 * @param {object} result Authority result. @param {boolean} allowSecret Trusted GM-local permission.
 */
export function visualDice(result, allowSecret = false) {
  validateRollResult(result, allowSecret);
  const models = []; // Physical dice in authority's original logical order.
  let offset = 0; // Index into immutable authoritative values.
  for (const group of result.dice)
    for (let index = 0; index < group.count; index++) {
      // group/index enumerate logical dice, D100 still consumes exactly one value.
      const value = result.values[offset++]; // Already decided by GM, not animation.
      if (group.sides === 100) {
        const percentile = value % 100; // 100 displays00+0, while1 displays00+1.
        models.push({
          sides: 10,
          face: Math.floor(percentile / 10),
          labels: Array.from({ length: 10 }, (_, digit) => String(digit * 10).padStart(2, "0")),
          role: "tens",
        }); // _/digit build literal face labels.
        models.push({
          sides: 10,
          face: percentile % 10,
          labels: Array.from({ length: 10 }, (_, digit) => String(digit)),
          role: "units",
        }); // _/digit build units0–9.
      } else
        models.push({
          sides: group.sides,
          face: value - 1,
          labels: Array.from({ length: group.sides }, (_, digit) => String(digit + 1)),
          role: "ordinary",
        }); // _/digit build ordinary1–N labels.
    }
  return models;
}

/** Snapshot-to-animation bridge: bounded dedup, suppress join/resync history and hidden-screen replay. */
export class RollVisualFeed {
  constructor() {
    this.seen = null; // Null marks first baseline of this world/session.
    this.queue = []; // At most VISUAL.queue not-yet-started results.
  }
  /** @param {object[]} entries Recipient-filtered retained history. @param {boolean} active Whether playback is currently allowed. */
  observe(entries, active) {
    const fresh = this.seen ? entries.filter((entry) => !this.seen.has(entry.rollId)) : []; // entry is never historical on first observation.
    this.seen = new Set(entries.map((entry) => entry.rollId)); // entry IDs bounded by authoritative500-entry history.
    this.queue = active ? [...this.queue, ...fresh].slice(-VISUAL.queue) : []; // Animation skipping cannot remove core results.
    return fresh;
  }
}
