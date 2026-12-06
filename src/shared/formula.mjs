import { DomainError } from "./errors.mjs";
import { ENGINE, LIMITS } from "./limits.mjs";
import { boundedText, entityId } from "./validation.mjs";

/** Fixed, non-executable numeric function allow-list. min/max require at least one argument. */
const FUNCTIONS = Object.freeze({
  min: Math.min,
  max: Math.max,
  floor: Math.floor,
  ceil: Math.ceil,
  abs: Math.abs,
});

/** @param {string} code Stable diagnostic. @param {number} position Zero-based UTF-16 source offset for editor selection. */
function fail(code, position) {
  throw new DomainError(code, { position });
}

/** Parse bounded text into postfix instructions: no eval, property access, strings or arbitrary calls.
 * Dice are permitted only in positive additive branches after the full tree has been validated.
 * @param {string} source Formula text. @param {boolean} quick Whether the caller is compiling a quick-roll field.
 */
export function parseFormula(source, quick = false) {
  boundedText(source, LIMITS.formulaCharacters, 1);
  let offset = 0; // Next UTF-16 input position, never a code-point capacity counter.
  let token; // Current lexical token, including its original editor offset.
  let nodes = 0; // Limits parser allocations independently of nesting depth.
  const references = new Set(); // Same-card stable IDs referenced by the expression.
  /** Scan one token; every successful branch advances offset or emits end-of-input. */
  function advance() {
    while (offset < source.length && /\s/u.test(source[offset])) offset++;
    const position = offset; // Start of the next token for error positioning.
    const remaining = source.slice(offset); // At most the bounded formula text.
    if (!remaining) {
      token = { kind: "end", position };
      return;
    }
    const reference = remaining.match(/^@\{([A-Za-z0-9_-]+)(?::[1-9][0-9]*)?\}/); // Stable ID with optional one-based checkbox index.
    if (reference) {
      entityId(reference[1]);
      token = { kind: "reference", value: reference[0].slice(2, -1), position };
      offset += reference[0].length;
      return;
    }
    const dice = remaining.match(/^(\d+)[dD](\d+)/); // Literal integer multiplicity and sides only.
    if (dice) {
      if (!quick) fail("FORMULA_SYNTAX", position);
      token = { kind: "dice", count: Number(dice[1]), sides: Number(dice[2]), position };
      offset += dice[0].length;
      return;
    }
    const numeric = remaining.match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/); // Decimal/scientific numeric constants.
    if (numeric) {
      const value = Number(numeric[0]); // Parse only the matched literal, not arbitrary coercible objects.
      if (!Number.isFinite(value)) fail("FORMULA_NONFINITE", position);
      token = { kind: "number", value, position };
      offset += numeric[0].length;
      return;
    }
    const name = remaining.match(/^[A-Za-z_][A-Za-z_0-9]*/); // Unknown identifiers fail at the function allow-list.
    if (name) {
      token = { kind: "name", value: name[0], position };
      offset += name[0].length;
      return;
    }
    if ("+-*/(),".includes(source[offset])) {
      token = { kind: source[offset++], position };
      return;
    }
    fail("FORMULA_SYNTAX", position);
  }
  /** @param {object} value AST instruction with children already validated. */
  function node(value) {
    if (++nodes > ENGINE.formulaNodes) fail("FORMULA_BUDGET", value.position);
    return value;
  }
  /** @param {string} kind Required punctuation token. */
  function expect(kind) {
    if (token.kind !== kind) fail("FORMULA_SYNTAX", token.position);
    advance();
  }
  /** @param {number} depth Nested unary/parenthesized/call depth, bounded before recursive descent. */
  function atom(depth) {
    if (depth > ENGINE.formulaDepth) fail("FORMULA_DEPTH", token.position);
    const current = token; // Captured before advancing; also owns source position.
    if (["number", "reference", "dice"].includes(current.kind)) {
      if (current.kind === "reference") references.add(current.value);
      advance();
      return node({ ...current, children: [], hasDice: current.kind === "dice" });
    }
    if (["+", "-"].includes(current.kind)) {
      advance();
      const child = atom(depth + 1); // Unary operators cannot turn dice into negative terms.
      if (current.kind === "-" && child.hasDice) fail("ROLL_SYNTAX", current.position);
      return node({
        kind: "unary",
        value: current.kind,
        position: current.position,
        children: [child],
        hasDice: child.hasDice,
      });
    }
    if (current.kind === "(") {
      advance();
      const nested = expression(depth + 1); // Parentheses retain arithmetic precedence.
      expect(")");
      return nested;
    }
    if (current.kind === "name" && Object.hasOwn(FUNCTIONS, current.value)) {
      advance();
      expect("(");
      const children = [expression(depth + 1)]; // Empty argument lists are invalid, including min/max.
      while (token.kind === ",") {
        advance();
        children.push(expression(depth + 1));
      }
      expect(")");
      if (!["min", "max"].includes(current.value) && children.length !== 1)
        fail("FORMULA_SYNTAX", current.position);
      if (children.some((child) => child.hasDice)) fail("ROLL_SYNTAX", current.position); // child is one numeric-only function argument.
      return node({
        kind: "call",
        value: current.value,
        position: current.position,
        children,
        hasDice: false,
      });
    }
    fail("FORMULA_SYNTAX", current.position);
  }
  /** @param {number} depth Current nesting. @param {Function} operand Next-higher-precedence parser.
   * @param {string[]} operators Operators at this precedence level. */
  function binary(depth, operand, operators) {
    let left = operand(depth); // Left-associated accumulated subtree.
    while (operators.includes(token.kind)) {
      const operator = token; // Operator position survives parsing the right operand.
      advance();
      const right = operand(depth); // Multiplication/division and subtraction never operate on a dice-bearing right branch.
      if (
        (["*", "/"].includes(operator.kind) && (left.hasDice || right.hasDice)) ||
        (operator.kind === "-" && right.hasDice)
      )
        fail("ROLL_SYNTAX", operator.position);
      left = node({
        kind: "binary",
        value: operator.kind,
        position: operator.position,
        children: [left, right],
        hasDice: left.hasDice || right.hasDice,
      });
    }
    return left;
  }
  /** @param {number} depth Current nesting depth. */
  function product(depth) {
    return binary(depth, atom, ["*", "/"]);
  }
  /** @param {number} depth Current nesting depth. */
  function expression(depth) {
    return binary(depth, product, ["+", "-"]);
  }
  advance();
  const root = expression(0); // Validated AST; never evaluated recursively.
  if (token.kind !== "end") fail("FORMULA_SYNTAX", token.position);
  const pending = [{ current: root, visited: false }]; // Explicit stack avoids left-associated expression stack overflow.
  const instructions = []; // Postfix numeric program; dice contribute zero while calculating the non-dice modifier.
  const groups = new Map(); // Canonical side count aggregation, counted before any random draw.
  let totalDice = 0; // Logical dice count; D100 is one die.
  while (pending.length) {
    const { current, visited } = pending.pop(); // current is one AST node; visited means its operands were emitted.
    if (!visited) {
      pending.push({ current, visited: true });
      for (let index = current.children.length - 1; index >= 0; index--)
        pending.push({ current: current.children[index], visited: false }); // index reverses push order for left-first evaluation.
      continue;
    }
    if (current.kind === "dice") {
      if (
        !LIMITS.diceSides.includes(current.sides) ||
        !Number.isSafeInteger(current.count) ||
        current.count < 1
      )
        fail("ROLL_SYNTAX", current.position);
      totalDice += current.count;
      if (totalDice > LIMITS.dicePerRoll) fail("ROLL_DICE_COUNT", current.position);
      groups.set(current.sides, (groups.get(current.sides) ?? 0) + current.count);
    }
    instructions.push(
      Object.freeze({
        kind: current.kind,
        value: current.value,
        arity: current.children.length,
        position: current.position,
      }),
    );
  }
  if (quick && totalDice < 1) fail("ROLL_DICE_COUNT", 0);
  return Object.freeze({
    instructions: Object.freeze(instructions),
    references: Object.freeze([...references]),
    dice: Object.freeze(
      [...groups]
        .sort(([left], [right]) => left - right)
        .map(([sides, count]) => Object.freeze({ sides, count })),
    ), // left/right sort sides; sides/count describe each group.
  });
}

/** Execute only a trusted parser-produced program with a shared whole-card budget.
 * @param {object} program Parsed postfix instructions. @param {Function} readReference Resolves validated same-card numeric values.
 * @param {object} budget Mutable remaining operation count owned by the current calculation.
 */
export function evaluateFormula(
  program,
  readReference,
  budget = { remaining: ENGINE.formulaOperations },
) {
  const stack = []; // At most formulaNodes finite numeric operands.
  for (const instruction of program.instructions) {
    // instruction is one compiler-produced postfix instruction.
    if (--budget.remaining < 0) fail("FORMULA_BUDGET", instruction.position);
    let value; // Candidate result must be finite before pushing, including intermediate results.
    if (instruction.kind === "number") value = instruction.value;
    else if (instruction.kind === "dice") value = 0;
    else if (instruction.kind === "reference") value = readReference(instruction.value);
    else if (instruction.kind === "unary")
      value = (instruction.value === "-" ? -1 : 1) * stack.pop();
    else if (instruction.kind === "call")
      value = FUNCTIONS[instruction.value](...stack.splice(-instruction.arity));
    else {
      const right = stack.pop(); // Right operand, particularly the divisor.
      const left = stack.pop(); // Left operand preserves non-commutative arithmetic.
      if (instruction.value === "/" && right === 0) fail("FORMULA_DIV_ZERO", instruction.position);
      value =
        instruction.value === "+"
          ? left + right
          : instruction.value === "-"
            ? left - right
            : instruction.value === "*"
              ? left * right
              : left / right;
    }
    if (typeof value !== "number" || !Number.isFinite(value))
      fail("FORMULA_NONFINITE", instruction.position);
    stack.push(value === 0 ? 0 : value); // Normalize negative zero without rounding legitimate decimals.
  }
  return stack[0];
}
