/** Stable public error; never place paths, secrets or raw exception text in params. */
export class DomainError extends Error {
  /** @param {string} code Stable machine code. @param {object} params Safe interpolation values. */
  constructor(code, params = {}) {
    super(code);
    this.code = code; // Machine-readable classification.
    this.textId = `error.${code}`; // Single catalog lookup key.
    this.params = params; // Only explicitly safe metadata.
  }
}

/** @param {boolean} condition Required invariant. @param {string} code Failure classification. */
export function requireCondition(condition, code = "INVALID") {
  if (!condition) throw new DomainError(code);
}

/** @param {unknown} error Internal exception to sanitize. */
export function publicError(error) {
  return error instanceof DomainError
    ? { code: error.code, textId: error.textId, params: error.params }
    : { code: "IO", textId: "error.IO", params: {} };
}
