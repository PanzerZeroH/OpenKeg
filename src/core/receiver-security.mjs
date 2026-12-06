import { SECURITY } from "../shared/security-policy.mjs";
import { requireCondition } from "../shared/errors.mjs";

/** Monotonic expensive-work admission; cancellation never refunds performed work. */
export class WorkBudget {
  /** @param {number} burst Maximum tokens. @param {number} rate Tokens/second. @param {Function} clock Monotonic testable clock. */
  constructor(burst, rate, clock = () => performance.now()) {
    this.burst = burst;
    this.rate = rate;
    this.clock = clock; // Fixed trusted policy and monotonic time source.
    this.tokens = burst;
    this.at = clock(); // Remaining work and previous accounting instant.
  }
  take() {
    const now = this.clock(); // Remote clocks cannot refill a budget.
    this.tokens = Math.min(
      this.burst,
      this.tokens + (Math.max(0, now - this.at) * this.rate) / 1000,
    );
    this.at = now;
    requireCondition(this.tokens >= 1, "SECURITY_RATE");
    this.tokens--;
  }
}

/** Local-only fixed-code incident summary; no payloads, peer names, addresses or paths. */
export class SecurityNotices {
  constructor() {
    this.revision = 0;
    this.count = 0;
    this.acknowledged = 0; // Saturating counts; acknowledgement does not discard newer incidents.
    this.codes = []; // Bounded allow-listed categories only, never remote error strings.
  }
  /** @param {unknown} error Locally detected receive-validation failure. */
  report(error) {
    const code = error?.code; // Only locally classified abnormal data triggers a notice.
    if (
      ![
        "INVALID",
        "CAPACITY",
        "INTEGRITY",
        "SYNC",
        "FORBIDDEN",
        "IMAGE_FORMAT",
        "IMAGE_LIMIT",
        "IMAGE_ANIMATED",
        "IMAGE_CORRUPT",
        "SECURITY_RATE",
        "SECURITY_STORAGE",
        "SECURITY_FRAME",
      ].includes(code)
    )
      return;
    this.count = Math.min(SECURITY.maxCount, this.count + 1);
    this.revision++; // Numeric revision is local process lifetime metadata, independent of the saturated display count.
    if (!this.codes.includes(code)) this.codes.push(code);
  }
  /** @param {number} revision Last displayed summary, never acknowledge unseen newer events. */
  acknowledge(revision) {
    requireCondition(
      Number.isSafeInteger(revision) && revision >= 0 && revision <= this.revision,
      "INVALID",
    );
    this.acknowledged = Math.max(this.acknowledged, revision);
  }
  state() {
    return {
      revision: this.revision,
      count: this.count,
      pending: this.revision > this.acknowledged,
    };
  }
}
