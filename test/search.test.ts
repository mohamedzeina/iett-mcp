import { describe, expect, it } from "vitest";
import { toLine, toStop, type RawLine, type RawStop } from "../src/iett/client.js";
import { directionsToward, findLines, nearbyStops, resolveLine, routeEnds, searchStops } from "../src/search.js";
import type { LineDirection } from "../src/iett/client.js";
import { rawLines, rawStops } from "./helpers.js";

const stops = (rawStops as RawStop[]).map(toStop);
const lines = (rawLines as RawLine[]).map(toLine);

describe("searchStops", () => {
  it("matches without Turkish characters", () => {
    const { results } = searchStops(stops, "zincirlikuyu", { limit: 10 });
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(results.every((s) => s.name.startsWith("ZİNCİRLİKUYU"))).toBe(true);
  });

  it("ranks the exact name first", () => {
    const { results } = searchStops(stops, "Kadıköy", { limit: 10 });
    expect(results[0]!.name).toBe("KADIKÖY");
  });

  it("requires every word to match", () => {
    const { results } = searchStops(stops, "kadikoy belediye", { limit: 10 });
    expect(results.map((s) => s.code)).toEqual([225022]);
  });

  it("filters by district, tolerating spelling differences", () => {
    const { results } = searchStops(stops, "imrahor", { district: "Arnavutköy", limit: 10 });
    expect(results.length).toBe(2);
    expect(results.every((s) => s.district === "Arnavutköy")).toBe(true);
  });

  it("matches nothing for queries without letters or digits", () => {
    for (const q of ["%%", "🚌🚌", " - ", "..."]) expect(searchStops(stops, q, { limit: 10 }).total).toBe(0);
  });

  it("respects the limit but reports the total", () => {
    const { total, results } = searchStops(stops, "zincirlikuyu", { limit: 1 });
    expect(results).toHaveLength(1);
    expect(total).toBeGreaterThan(1);
  });
});

describe("findLines", () => {
  it("finds a line by exact code, case-insensitively", () => {
    const r = findLines(lines, "500t", 10);
    expect(r.exact).toBe(true);
    expect(r.results[0]!.name).toBe("TUZLA ŞİFA MAHALLESİ - 4. LEVENT METRO");
  });

  it("finds lines by place names in the route", () => {
    const r = findLines(lines, "sariyer taksim", 10);
    expect(r.exact).toBe(false);
    expect(r.results.map((l) => l.code)).toEqual(["25G"]);
  });

  it("matches no lines for queries without letters or digits", () => {
    expect(findLines(lines, "??", 10).total).toBe(0);
  });

  it("finds variants by code prefix", () => {
    const r = findLines(lines, "500", 10);
    expect(r.results.map((l) => l.code)).toContain("500T");
  });
});

describe("resolveLine", () => {
  const coded = [
    { code: "78Ş", name: "A - B", fare: null, lengthKm: null, tripMinutes: null },
    { code: "E-10", name: "C - D", fare: null, lengthKm: null, tripMinutes: null },
  ];

  it("matches codes typed without Turkish letters or hyphens", () => {
    expect(resolveLine(coded, "78s")?.code).toBe("78Ş");
    expect(resolveLine(coded, "78Ş")?.code).toBe("78Ş");
    expect(resolveLine(coded, "e10")?.code).toBe("E-10");
    expect(resolveLine(coded, "E 10")?.code).toBe("E-10");
  });

  it("returns undefined for unknown codes", () => {
    expect(resolveLine(coded, "999X")).toBeUndefined();
    expect(resolveLine(coded, " ")).toBeUndefined();
  });
});

describe("nearbyStops", () => {
  // Right next to the Zincirlikuyu stop toward Beşiktaş (113351).
  const lat = 41.0697;
  const lon = 29.0146;

  it("returns stops within the radius, nearest first, with distances", () => {
    const { results } = nearbyStops(stops, lat, lon, { radiusM: 300, limit: 10 });
    expect(results.map((s) => s.code)).toEqual([113351, 117211]);
    expect(results[0]!.distanceM).toBeLessThan(20);
    expect(results[1]!.distanceM).toBeGreaterThan(200);
  });

  it("grows with the radius and respects the limit", () => {
    // All four Zincirlikuyu stops in the fixture are within 700 m.
    const wide = nearbyStops(stops, lat, lon, { radiusM: 700, limit: 10 });
    expect(wide.results.map((s) => s.code)).toEqual([113351, 117211, 115411, 115412]);
    const limited = nearbyStops(stops, lat, lon, { radiusM: 700, limit: 2 });
    expect(limited.results).toHaveLength(2);
    expect(limited.total).toBe(4);
  });

  it("skips stops without coordinates", () => {
    const blind = stops.map((s) => ({ ...s, lat: null, lon: null }));
    expect(nearbyStops(blind, lat, lon, { radiusM: 5000, limit: 10 }).total).toBe(0);
  });
});

describe("routeEnds", () => {
  it("reads the ends from İETT's line name formats", () => {
    expect(routeEnds("SARIYER - TAKSİM")).toEqual({ from: "SARIYER", to: "TAKSİM" });
    expect(routeEnds("ARNAVUTKÖY-CEBECI")).toEqual({ from: "ARNAVUTKÖY", to: "CEBECI" });
    expect(routeEnds("OLİMPİYATKÖY METRO - GÜVERCİNTEPE - TEKSTİLKENT EVLERİ")).toEqual({
      from: "OLİMPİYATKÖY METRO",
      to: "TEKSTİLKENT EVLERİ",
    });
  });

  it("prefers spaced dashes, so hyphenated place names stay whole", () => {
    expect(routeEnds("ZİNCİRLİKUYU-ÜNİVERSİTE - TAKSİM")).toEqual({ from: "ZİNCİRLİKUYU-ÜNİVERSİTE", to: "TAKSİM" });
  });

  it("returns null when there's only one place", () => {
    expect(routeEnds("KADIKÖY")).toBeNull();
    expect(routeEnds(" - ")).toBeNull();
  });
});

describe("directionsToward", () => {
  const dir = (direction: string, names: string[]): LineDirection => ({
    direction,
    from: names[0]!,
    to: names[names.length - 1]!,
    stops: names.map((name, i) => ({ sequence: i + 1, code: i + 1, name, district: null, lat: null, lon: null })),
  });
  // Shaped like 15F: the Beykoz end is a garage, and both directions pass Beykoz.
  const outbound = dir("G", ["ŞAHİNKAYA GARAJI", "BEYKOZ KORUSU", "BEYKOZ BELEDİYESİ", "ÜSKÜDAR", "ALTUNİZADE", "KADIKÖY"]);
  const inbound = dir("D", ["KADIKÖY", "ALTUNİZADE", "ÜSKÜDAR", "BEYKOZ BELEDİYESİ", "BEYKOZ KORUSU", "ŞAHİNKAYA GARAJI"]);

  it("prefers a direction whose final stop matches", () => {
    expect(directionsToward([outbound, inbound], "Kadıköy")).toEqual({ matches: [outbound], via: null });
  });

  it("otherwise picks the direction where the place comes latest", () => {
    expect(directionsToward([outbound, inbound], "Beykoz")).toEqual({
      matches: [inbound],
      via: { stopName: "BEYKOZ KORUSU", stopNumber: 5, totalStops: 6 },
    });
  });

  it("matches nothing for places not on the line", () => {
    expect(directionsToward([outbound, inbound], "Taksim")).toEqual({ matches: [], via: null });
    expect(directionsToward([outbound, inbound], "!!")).toEqual({ matches: [], via: null });
  });
});
