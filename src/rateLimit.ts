/**
 * Sliding-window request budget. İETT's live fleet service allows about
 * 100 requests per hour, so we stay under that ourselves instead of
 * getting cut off upstream.
 */
export class RateLimiter {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(): void {
    const cutoff = this.now() - this.windowMs;
    while (this.timestamps.length && this.timestamps[0]! <= cutoff) this.timestamps.shift();
  }

  /** Record a request if the budget allows it. Returns false when exhausted. */
  tryAcquire(): boolean {
    this.prune();
    if (this.timestamps.length >= this.limit) return false;
    this.timestamps.push(this.now());
    return true;
  }

  /** Milliseconds until the next request would be allowed (0 if allowed now). */
  retryAfterMs(): number {
    this.prune();
    if (this.timestamps.length < this.limit) return 0;
    // With a zero limit nothing is ever recorded; report a full window rather than NaN.
    const oldest = this.timestamps[0];
    return oldest === undefined ? this.windowMs : oldest + this.windowMs - this.now();
  }

  get remaining(): number {
    this.prune();
    return this.limit - this.timestamps.length;
  }
}
