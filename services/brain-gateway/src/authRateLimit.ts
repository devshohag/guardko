/**
 * Auth-failure rate limiting for the Brain Gateway API (Phase 1.3).
 *
 * Fixed-window, in-memory, per client IP: after `maxFailures`
 * (default 30) failed auth attempts inside `windowMs` (default
 * 60s), further /v1/* requests from that IP get HTTP 429 until the
 * window expires -- including ones with the correct credential, so
 * online guessing is actually stopped and the limiter cannot be
 * used as a brute-force oracle (correct guess distinguishable from
 * wrong ones past the budget). The shared-NAT/proxy lockout this
 * can cause is mitigated by keying limiters on the real client IP
 * behind a proxy (GUARDKO_TRUST_PROXY=1, only when the proxy
 * overwrites X-Forwarded-For) plus edge rate limiting. A
 * successful auth (while not limited) clears the IP's failure
 * count. /health is never rate-limited (liveness only).
 *
 * Tracked IPs are capped (oldest evicted) so spoofed-source floods
 * cannot grow memory unboundedly. This is a single-process guard;
 * a multi-instance deployment needs the same limit at its edge/proxy.
 */

export interface AuthRateLimitOptions {
  /** Failed auth attempts allowed per window per IP (default 30). */
  readonly maxFailures?: number;
  /** Fixed window length in ms (default 60_000). */
  readonly windowMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

export const DEFAULT_AUTH_MAX_FAILURES = 30;
export const DEFAULT_AUTH_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 10_000;

interface FailureWindow {
  count: number;
  resetAtMs: number;
}

export class AuthFailureRateLimiter {
  readonly #maxFailures: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #failures = new Map<string, FailureWindow>();

  constructor(options: AuthRateLimitOptions = {}) {
    this.#maxFailures = options.maxFailures ?? DEFAULT_AUTH_MAX_FAILURES;
    this.#windowMs = options.windowMs ?? DEFAULT_AUTH_WINDOW_MS;
    this.#now = options.now ?? Date.now;
    if (!Number.isInteger(this.#maxFailures) || this.#maxFailures < 1) {
      throw new Error("auth rate limit maxFailures must be a positive integer");
    }
    if (!Number.isFinite(this.#windowMs) || this.#windowMs < 1) {
      throw new Error("auth rate limit windowMs must be positive");
    }
  }

  /** True when this IP has exhausted its failed-auth budget. */
  isLimited(ip: string): boolean {
    const entry = this.#failures.get(ip);
    if (!entry) return false;
    if (this.#now() >= entry.resetAtMs) {
      this.#failures.delete(ip);
      return false;
    }
    return entry.count >= this.#maxFailures;
  }

  recordFailure(ip: string): void {
    const now = this.#now();
    const entry = this.#failures.get(ip);
    if (entry && now < entry.resetAtMs) {
      entry.count += 1;
      return;
    }
    if (!entry && this.#failures.size >= MAX_TRACKED_IPS) this.#evict(now);
    this.#failures.set(ip, { count: 1, resetAtMs: now + this.#windowMs });
  }

  /** Successful auth clears the failure budget for this IP. */
  clear(ip: string): void {
    this.#failures.delete(ip);
  }

  #evict(now: number): void {
    for (const [ip, entry] of this.#failures) {
      if (now >= entry.resetAtMs) this.#failures.delete(ip);
    }
    // Still full of live windows: evict oldest-inserted to stay bounded.
    while (this.#failures.size >= MAX_TRACKED_IPS) {
      const oldest = this.#failures.keys().next().value;
      if (oldest === undefined) break;
      this.#failures.delete(oldest);
    }
  }
}
