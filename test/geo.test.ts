import { describe, expect, it } from "vitest";
import { distanceMeters, isInIstanbul } from "../src/geo.js";

describe("distanceMeters", () => {
  it("is zero for the same point", () => {
    expect(distanceMeters(41.0, 29.0, 41.0, 29.0)).toBe(0);
  });

  it("matches a known distance: Taksim Square to Kadıköy pier is about 6 km in a straight line", () => {
    const d = distanceMeters(41.0369, 28.985, 40.9917, 29.0237);
    expect(d).toBeGreaterThan(5_500);
    expect(d).toBeLessThan(6_200);
  });

  it("is symmetric", () => {
    expect(distanceMeters(41.04, 28.98, 41.07, 29.01)).toBeCloseTo(distanceMeters(41.07, 29.01, 41.04, 28.98), 6);
  });
});

describe("isInIstanbul", () => {
  it("accepts points in the city on both sides of the Bosphorus", () => {
    expect(isInIstanbul(41.0369, 28.985)).toBe(true); // Taksim
    expect(isInIstanbul(40.9917, 29.0237)).toBe(true); // Kadıköy
  });

  it("accepts İETT's southernmost stops in Tuzla", () => {
    expect(isInIstanbul(40.7882589740097, 29.3811899592196)).toBe(true); // stop 212071, Aydınlar Caddesi
    expect(isInIstanbul(40.7835630348077, 29.4)).toBe(true);
  });

  it("rejects other cities and swapped coordinates", () => {
    expect(isInIstanbul(39.9334, 32.8597)).toBe(false); // Ankara
    expect(isInIstanbul(28.985, 41.0369)).toBe(false); // lat/lon swapped
  });
});
