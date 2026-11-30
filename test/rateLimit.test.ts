import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/rateLimit.js";

describe("RateLimiter", () => {
  it("allows requests up to the limit, then refuses", () => {
    const limiter = new RateLimiter(2, 1000, () => 0);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    expect(limiter.remaining).toBe(0);
  });

  it("frees budget as old requests leave the window", () => {
    let now = 0;
    const limiter = new RateLimiter(2, 1000, () => now);
    limiter.tryAcquire(); // t=0
    now = 400;
    limiter.tryAcquire(); // t=400
    expect(limiter.retryAfterMs()).toBe(600);

    now = 1000; // first request has left the window
    expect(limiter.remaining).toBe(1);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
  });

  it("does not count refused requests", () => {
    let now = 0;
    const limiter = new RateLimiter(1, 1000, () => now);
    limiter.tryAcquire();
    for (let i = 0; i < 5; i++) limiter.tryAcquire();
    now = 1001;
    expect(limiter.tryAcquire()).toBe(true);
  });

  it("reports a full window, not NaN, when the limit is zero", () => {
    const limiter = new RateLimiter(0, 1000, () => 0);
    expect(limiter.tryAcquire()).toBe(false);
    expect(limiter.retryAfterMs()).toBe(1000);
  });
});
