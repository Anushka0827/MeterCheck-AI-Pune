/**
 * Simple in-memory sliding-window IP rate limiter for Cloud Run / single-instance APIs.
 */
export class SlidingWindowRateLimiter {
  /**
   * @param {object} [options]
   * @param {number} [options.windowMs=60000]
   * @param {number} [options.maxRequests=15]
   * @param {() => number} [options.now]
   */
  constructor({ windowMs = 60_000, maxRequests = 15, now = () => Date.now() } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.now = now;
    this.hits = new Map();
    this.callsSincePrune = 0;
  }

  /**
   * Check whether a key (e.g. client IP) is allowed and record the attempt if allowed.
   * @param {string} key
   * @returns {{ allowed: boolean, remaining: number, limit: number, retryAfterSeconds: number }}
   */
  consume(key) {
    const currentTime = this.now();
    const cutoff = currentTime - this.windowMs;
    const existing = this.hits.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      const oldest = recent[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - currentTime);
      this.hits.set(key, recent);
      return {
        allowed: false,
        remaining: 0,
        limit: this.maxRequests,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    recent.push(currentTime);
    this.hits.set(key, recent);

    this.callsSincePrune += 1;
    if (this.callsSincePrune >= 200) {
      this.prune(cutoff);
      this.callsSincePrune = 0;
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      limit: this.maxRequests,
      retryAfterSeconds: 0,
    };
  }

  /**
   * Remove stale IP buckets with no timestamps inside the active window.
   * @param {number} cutoff
   */
  prune(cutoff) {
    for (const [key, timestamps] of this.hits.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, active);
      }
    }
  }
}
