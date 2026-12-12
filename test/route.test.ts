import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Geocoder } from "../src/geocode.js";
import { IettClient, toNetwork, type LineStops } from "../src/iett/client.js";
import { escapeXml } from "../src/iett/soap.js";
import { DEFAULT_HOP_KM, distanceClock, findDirectRoutes, findTransferRoutes, linesAtStop, MIN_PER_STOP, minutesPerKm, PACE_RANGE, routeKm, TRANSFER_PENALTY_MIN, transferLinks, WALK_M_PER_MIN, type EndStop, type RideClock } from "../src/route.js";
import { distanceMeters } from "../src/geo.js";
import { clusterStops, createServer } from "../src/server.js";
import { soapResponse } from "./helpers.js";

fc.configureGlobal({ numRuns: Number(process.env.FC_NUM_RUNS) || 100 });

/** A line direction from stop codes, in travel order. */
function line(code: string, dirs: Record<string, number[]>): LineStops {
  return {
    line: code,
    directions: Object.entries(dirs).map(([direction, codes]) => ({
      direction,
      from: `S${codes[0]}`,
      to: `S${codes.at(-1)}`,
      stops: codes.map((c, i) => ({ sequence: i + 1, code: c, name: `S${c}`, district: null, lat: null, lon: null })),
    })),
  };
}
const ends = (...pairs: [number, number][]): EndStop[] => pairs.map(([code, walkM]) => ({ code, walkM }));
/** A clock where each line takes its own fixed minutes per stop. */
const perStop = (pace: (line: LineStops) => number): RideClock => (l, d) => d.stops.map((_, i) => i * pace(l));

describe("findDirectRoutes", () => {
  it("only returns directions that reach the destination after the start", () => {
    const network = [line("RIGHT", { G: [1, 2, 3] }), line("WRONG", { G: [3, 2, 1] }), line("BOTH", { G: [1, 3], D: [3, 1] })];
    const routes = findDirectRoutes(network, ends([1, 0]), ends([3, 0]), 10);
    expect(routes.map((r) => `${r.line}:${r.direction}`).sort()).toEqual(["BOTH:G", "RIGHT:G"]);
  });

  it("picks the cheapest board/alight pair on a line, trading walking against stops", () => {
    // Boarding at 2 saves a stop but costs 400 m more walking (5 min) than boarding at 1 (1.5 min per stop).
    const network = [line("L", { G: [1, 2, 9, 10] })];
    const r = findDirectRoutes(network, ends([1, 0], [2, 400]), ends([9, 0], [10, 0]), 1)[0]!;
    expect([r.board.code, r.alight.code, r.stops]).toEqual([1, 9, 2]);
    expect(r.board.stopNumber).toBe(1);
    expect(r.alight.stopNumber).toBe(3);
  });

  it("never boards and gets off at the same stop", () => {
    expect(findDirectRoutes([line("L", { G: [5, 6] })], ends([5, 0]), ends([5, 0]), 5)).toEqual([]);
    const r = findDirectRoutes([line("L", { G: [5, 6] })], ends([5, 0], [6, 0]), ends([5, 0], [6, 0]), 5);
    expect(r.map((x) => [x.board.code, x.alight.code])).toEqual([[5, 6]]);
  });

  it("keeps one option per line, best first, up to the limit", () => {
    const network = [line("FAR", { G: [1, 7, 8, 9, 3] }), line("NEAR", { G: [1, 3], D: [1, 4, 3] }), line("MID", { G: [1, 7, 3] })];
    const routes = findDirectRoutes(network, ends([1, 0]), ends([3, 0]), 2);
    expect(routes.map((r) => `${r.line}:${r.stops}`)).toEqual(["NEAR:1", "MID:2"]);
  });

  it("matches a brute-force search over every board/alight pair", () => {
    const codes = fc.integer({ min: 1, max: 12 });
    const arb = fc.record({
      network: fc.array(
        fc.record({ g: fc.array(codes, { minLength: 2, maxLength: 12 }), d: fc.array(codes, { maxLength: 12 }), pace: fc.double({ min: 0.6, max: 6, noNaN: true }) }),
        { minLength: 1, maxLength: 6 },
      ),
      from: fc.uniqueArray(fc.tuple(codes, fc.integer({ min: 0, max: 800 })), { selector: ([c]) => c, maxLength: 5 }),
      to: fc.uniqueArray(fc.tuple(codes, fc.integer({ min: 0, max: 800 })), { selector: ([c]) => c, maxLength: 5 }),
    });
    fc.assert(
      fc.property(arb, ({ network, from, to }) => {
        const lines = network.map((n, i) => line(`L${i}`, n.d.length >= 2 ? { G: n.g, D: n.d } : { G: n.g }));
        const pace = new Map(lines.map((l, i) => [l.line, network[i]!.pace]));
        const fast = findDirectRoutes(lines, ends(...from), ends(...to), 100, perStop((l) => pace.get(l.line)!));
        const fw = new Map(from);
        const tw = new Map(to);
        for (const l of lines) {
          let best = Infinity;
          for (const dir of l.directions)
            for (let i = 0; i < dir.stops.length; i++)
              for (let j = i + 1; j < dir.stops.length; j++) {
                const a = fw.get(dir.stops[i]!.code);
                const b = tw.get(dir.stops[j]!.code);
                if (a != null && b != null) best = Math.min(best, a / WALK_M_PER_MIN + b / WALK_M_PER_MIN + pace.get(l.line)! * (j - i));
              }
          const got = fast.find((r) => r.line === l.line);
          if (best === Infinity) expect(got).toBeUndefined();
          else {
            expect(got).toBeDefined();
            expect(Math.abs(got!.score - best)).toBeLessThanOrEqual(0.05 + 1e-9); // score is rounded to 0.1
            expect(got!.alight.stopNumber).toBeGreaterThan(got!.board.stopNumber);
          }
        }
      }),
    );
  });
});

describe("ride clock", () => {
  const at = (code: number, lat: number | null, lon: number | null) => ({ sequence: code, code, name: `S${code}`, district: null, lat, lon });
  const dir = (stops: ReturnType<typeof at>[]) => ({ direction: "G", from: "a", to: "b", stops });

  it("measures distance along the route, with a default hop where coordinates are missing", () => {
    const d = dir([at(1, 41, 29), at(2, 41.01, 29), at(3, null, null), at(4, 41.02, 29)]);
    const km = routeKm(d);
    expect(km[0]).toBe(0);
    expect(km[1]).toBeCloseTo(distanceMeters(41, 29, 41.01, 29) / 1000, 6);
    expect(km[2]! - km[1]!).toBeCloseTo(DEFAULT_HOP_KM, 9);
    expect(km[3]! - km[2]!).toBeCloseTo(DEFAULT_HOP_KM, 9);
  });

  it("spreads İETT's round-trip time over the length of every direction, clamped", () => {
    // Two 10 km directions: 60 min round trip = 3 min/km.
    const l = { line: "L", directions: [dir([at(1, 41, 29), at(2, 41 + 10 / 111.2, 29)]), { ...dir([at(2, 41 + 10 / 111.2, 29), at(1, 41, 29)]), direction: "D" }] };
    expect(minutesPerKm(l, 60)).toBeCloseTo(3, 1);
    expect(minutesPerKm(l, null)).toBeNull();
    expect(minutesPerKm(l, 10_000)).toBe(PACE_RANGE.max);
    expect(minutesPerKm(l, 1)).toBe(PACE_RANGE.min);
  });

  it("makes a far-apart express hop cost its distance, not one stop", () => {
    // Two stops 40 km apart vs a local line with 10 stops over 4 km, both at 2.5 min/km.
    const express = { line: "EXPRESS", directions: [dir([at(1, 41, 29), at(9, 41 + 40 / 111.2, 29)])] };
    const local = { line: "LOCAL", directions: [dir(Array.from({ length: 10 }, (_, i) => at(i === 0 ? 1 : 100 + i, 41 + (i * 4) / 9 / 111.2, 29)))] };
    const clock = distanceClock(() => 2.5);
    expect(clock(express, express.directions[0]!).at(-1)).toBeCloseTo(100, 0);
    expect(clock(local, local.directions[0]!).at(-1)).toBeCloseTo(10, 0);
  });
});

describe("findDirectRoutes with real paces", () => {
  it("ranks a faster line above a slower one with the same stops", () => {
    const network = [line("SLOW", { G: [1, 2, 3, 4] }), line("FAST", { G: [1, 5, 6, 4] })];
    const routes = findDirectRoutes(network, ends([1, 0]), ends([4, 0]), 5, perStop((l) => (l.line === "FAST" ? 1 : 4)));
    expect(routes.map((r) => [r.line, r.rideMinutes])).toEqual([["FAST", 3], ["SLOW", 12]]);
  });

  it("can prefer a longer walk to a faster line", () => {
    // Walking 400 m (5 min) to an express beats a slow line from the door.
    const network = [line("LOCAL", { G: [1, 2, 3, 4, 9] }), line("EXPRESS", { G: [5, 9] })];
    const routes = findDirectRoutes(network, ends([1, 0], [5, 400]), ends([9, 0]), 1, perStop((l) => (l.line === "EXPRESS" ? 2 : 3)));
    expect(routes[0]!.line).toBe("EXPRESS");
  });
});

describe("findTransferRoutes", () => {
  it("changes at a shared stop to a second line", () => {
    const network = [line("A", { G: [1, 2, 3] }), line("B", { G: [3, 4, 5] })];
    const [r] = findTransferRoutes(network, ends([1, 0]), ends([5, 0]), 5);
    expect(r!.legs.map((l) => `${l.line}:${l.board.code}>${l.alight.code}`)).toEqual(["A:1>3", "B:3>5"]);
    expect(r!.transferWalkM).toBe(0);
    expect(r!.score).toBeCloseTo(4 * MIN_PER_STOP + TRANSFER_PENALTY_MIN, 5);
    expect(r!.sameStop).toBe(true);
  });

  it("changes to a stop a short walk away, like across the road", () => {
    const network = [line("A", { G: [1, 2, 3] }), line("B", { G: [13, 14, 5] })];
    const nearby = (c: number) => (c === 3 ? ends([3, 0], [13, 120]) : c === 13 ? ends([13, 0], [3, 120]) : ends([c, 0]));
    const [r] = findTransferRoutes(network, ends([1, 0]), ends([5, 0]), 5, undefined, nearby);
    expect(r!.legs.map((l) => `${l.line}:${l.board.code}>${l.alight.code}`)).toEqual(["A:1>3", "B:13>5"]);
    expect(r!.transferWalkM).toBe(120);
  });

  it("never changes to the same line, and respects each line's direction", () => {
    expect(findTransferRoutes([line("A", { G: [1, 3], D: [3, 5] })], ends([1, 0]), ends([5, 0]), 5)).toEqual([]);
    expect(findTransferRoutes([line("A", { G: [1, 3] }), line("B", { G: [5, 3] })], ends([1, 0]), ends([5, 0]), 5)).toEqual([]);
  });

  it("finds the cheapest pair, one option per pair of lines", () => {
    const network = [line("A", { G: [1, 2, 3, 4, 9] }), line("B", { G: [1, 8, 9] }), line("C", { G: [9, 7, 5] }), line("D", { G: [4, 6, 7, 5] })];
    const routes = findTransferRoutes(network, ends([1, 0]), ends([5, 0]), 10);
    expect(routes[0]!.legs.map((l) => l.line)).toEqual(["B", "C"]);
    const pairs = routes.map((r) => r.legs.map((l) => l.line).join(">"));
    expect(new Set(pairs).size).toBe(pairs.length);
    // A also rides 1 -> 9 for C, only 3 minutes slower than B: merged as "B (or A), then C".
    expect(routes[0]!.legs[0].orLines).toEqual(["A"]);
    expect(pairs).toContain("A>D");
  });

  it("never rides a bus for a hop that's shorter than a walk", () => {
    // B would ride 3 -> 4 (1 stop, 0.45 km without coordinates): too short to be worth a bus.
    expect(findTransferRoutes([line("A", { G: [1, 2, 3] }), line("B", { G: [3, 4] })], ends([1, 0]), ends([4, 0]), 5)).toEqual([]);
    // A single far hop does count: 3 -> 4 is about 1 km.
    const at = (code: number, lat: number) => ({ sequence: code, code, name: `S${code}`, district: null, lat, lon: 29 });
    const far = { line: "B", directions: [{ direction: "G", from: "S3", to: "S4", stops: [at(3, 41), at(4, 41.009)] }] };
    const routes = findTransferRoutes([line("A", { G: [1, 2, 3] }), far], ends([1, 0]), ends([4, 0]), 5);
    expect(routes.map((r) => r.legs.map((l) => `${l.line}:${l.stops}`).join(">"))).toEqual(["A:2>B:1"]);
  });

  it("merges lines that ride the same stops into one option", () => {
    const network = [line("125", { G: [1, 2, 3] }), line("500A", { G: [1, 2, 3] }), line("129T", { G: [3, 4, 5] })];
    const routes = findTransferRoutes(network, ends([1, 0]), ends([5, 0]), 5);
    expect(routes).toHaveLength(1);
    expect(routes[0]!.legs[0]).toMatchObject({ line: "125", orLines: ["500A"] });
  });

  it("matches a brute-force search, and every option is a valid trip", () => {
    const codes = fc.integer({ min: 1, max: 10 });
    const arb = fc.record({
      network: fc.array(
        fc.record({ g: fc.array(codes, { minLength: 2, maxLength: 8 }), d: fc.array(codes, { maxLength: 8 }), pace: fc.double({ min: 0.6, max: 6, noNaN: true }) }),
        { minLength: 2, maxLength: 5 },
      ),
      from: fc.uniqueArray(fc.tuple(codes, fc.integer({ min: 0, max: 600 })), { selector: ([c]) => c, minLength: 1, maxLength: 3 }),
      to: fc.uniqueArray(fc.tuple(codes, fc.integer({ min: 0, max: 600 })), { selector: ([c]) => c, minLength: 1, maxLength: 3 }),
      links: fc.uniqueArray(fc.tuple(codes, codes, fc.integer({ min: 1, max: 300 })), { selector: ([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`, maxLength: 6 }),
    });
    fc.assert(
      fc.property(arb, ({ network, from, to, links }) => {
        const lines = network.map((n, i) => line(`L${i}`, n.d.length >= 2 ? { G: n.g, D: n.d } : { G: n.g }));
        const pace = new Map(lines.map((l, i) => [l.line, network[i]!.pace]));
        const walk = new Map<string, number>();
        for (const [a, b, m] of links) if (a !== b) { walk.set(`${a}-${b}`, m); walk.set(`${b}-${a}`, m); }
        const nearby = (c: number) => [{ code: c, walkM: 0 }, ...[...walk].filter(([k]) => k.startsWith(`${c}-`)).map(([k, m]) => ({ code: Number(k.split("-")[1]), walkM: m }))];
        const fw = new Map(from);
        const tw = new Map(to);
        const w = (m: number) => m / WALK_M_PER_MIN;

        let best = Infinity;
        for (const l1 of lines)
          for (const l2 of lines) {
            if (l1 === l2) continue;
            for (const d1 of l1.directions)
              for (const d2 of l2.directions)
                for (let i = 0; i < d1.stops.length; i++) {
                  const a = fw.get(d1.stops[i]!.code);
                  if (a == null) continue;
                  for (let j = i + 2; j < d1.stops.length; j++)
                    for (const link of nearby(d1.stops[j]!.code))
                      for (let k = 0; k < d2.stops.length; k++) {
                        if (d2.stops[k]!.code !== link.code) continue;
                        for (let m = k + 2; m < d2.stops.length; m++) {
                          const b = tw.get(d2.stops[m]!.code);
                          if (b == null) continue;
                          best = Math.min(best, w(a) + pace.get(l1.line)! * (j - i) + w(link.walkM) + TRANSFER_PENALTY_MIN + pace.get(l2.line)! * (m - k) + w(b));
                        }
                      }
                }
          }

        const fast = findTransferRoutes(lines, ends(...from), ends(...to), 100, perStop((l) => pace.get(l.line)!), nearby);
        if (best === Infinity) {
          expect(fast).toEqual([]);
          return;
        }
        expect(fast.length).toBeGreaterThan(0);
        expect(Math.abs(fast[0]!.score - best)).toBeLessThanOrEqual(0.05 + 1e-9);
        for (const r of fast) {
          const [x, y] = r.legs;
          expect(x.line).not.toBe(y.line);
          // Without coordinates each stop is 0.45 km, so a leg needs at least 2 stops.
          expect(x.stops).toBeGreaterThanOrEqual(2);
          expect(y.stops).toBeGreaterThanOrEqual(2);
          expect(x.orLines).not.toContain(x.line);
          expect(y.orLines).not.toContain(y.line);
          expect(fw.get(x.board.code)).toBe(r.walkStartM);
          expect(tw.get(y.alight.code)).toBe(r.walkEndM);
          expect(nearby(x.alight.code)).toContainEqual({ code: y.board.code, walkM: r.transferWalkM });
          const cost = w(r.walkStartM) + pace.get(x.line)! * x.stops + w(r.transferWalkM) + TRANSFER_PENALTY_MIN + pace.get(y.line)! * y.stops + w(r.walkEndM);
          expect(Math.abs(r.score - cost)).toBeLessThanOrEqual(0.05 + 1e-9);
          expect(r.score).toBeGreaterThanOrEqual(fast[0]!.score);
        }
      }),
    );
  });
});

describe("transferLinks", () => {
  const at = (code: number, lat: number, lon: number) => ({ sequence: 1, code, name: `S${code}`, district: null, lat, lon });
  const net = (stops: ReturnType<typeof at>[]) => [{ line: "X", directions: [{ direction: "G", from: "a", to: "b", stops }] }];

  it("links stops within 300 m, including east-west neighbours across a grid cell", () => {
    // 1 and 2 are ~290 m apart east-west at 41°N (more than one 0.003° step of longitude); 3 is ~600 m away.
    const links = transferLinks(net([at(1, 41.0, 28.9999), at(2, 41.0, 29.00335), at(3, 41.0, 29.0071)]));
    expect(links(1).map((l) => l.code).sort()).toEqual([1, 2]);
    expect(links(1).find((l) => l.code === 2)!.walkM).toBeGreaterThan(280);
    expect(links(3).map((l) => l.code)).toEqual([3]);
  });

  it("returns just the stop itself for an unknown code", () => {
    expect(transferLinks(net([at(1, 41, 29)]))(999)).toEqual([{ code: 999, walkM: 0 }]);
  });
});

describe("clusterStops", () => {
  const stop = (code: number, lat: number, lon: number) => ({ code, name: "X", district: null, direction: null, lat, lon, wheelchairAccessible: null, smartDisplay: null });
  it("groups same-name stops by distance, biggest group first", () => {
    // Three stops in one place (~100 m apart) and one 75 km away, like KADIKÖY and its namesake in Şile.
    const groups = clusterStops([stop(1, 40.99, 29.03), stop(2, 40.991, 29.03), stop(3, 40.992, 29.031), stop(4, 41.17, 29.6)], 1500);
    expect(groups.map((g) => g.map((s) => s.code).sort())).toEqual([[1, 2, 3], [4]]);
  });
  it("chains stops that are each close to the next", () => {
    const groups = clusterStops([stop(1, 41, 29), stop(2, 41.01, 29), stop(3, 41.02, 29)], 1200); // ~1.1 km steps
    expect(groups).toHaveLength(1);
  });
});

describe("toNetwork", () => {
  it("splits an all-lines response by line and skips rows without a line or stop", () => {
    const rows = [
      { HATKODU: "A", YON: "G", SIRANO: "2", DURAKKODU: "11", DURAKADI: "Y" },
      { HATKODU: "A", YON: "G", SIRANO: "1", DURAKKODU: "10", DURAKADI: "X" },
      { HATKODU: "B", YON: "D", SIRANO: "1", DURAKKODU: "20", DURAKADI: "Z" },
      { HATKODU: "", YON: "G", SIRANO: "1", DURAKKODU: "30", DURAKADI: "?" },
      { HATKODU: "C", YON: "G", SIRANO: "1", DURAKKODU: "", DURAKADI: "?" },
    ];
    const net = toNetwork(rows);
    expect(net.map((l) => l.line)).toEqual(["A", "B"]);
    expect(net[0]!.directions[0]!.stops.map((s) => s.code)).toEqual([10, 11]);
  });
});

// A small made-up city for the tool: two neighbourhoods 1.1 km apart, each with a stop on both sides of the road.
// Stop codes are 1000xx:
//   L1 G: 09 YANYOL -> 01 ALFA -> 05 ORTA -> 03 BETA     L1 D: 04 BETA -> 05 ORTA -> 02 ALFA
//   L2 G: 03 BETA -> 01 ALFA (only the wrong way)      FAR: 06 BETA (25 km away, same name)
const CITY_STOPS = [
  [100009, "YANYOL", 41.0, 28.99],
  [100001, "ALFA", 41.0, 29.0],
  [100002, "ALFA", 41.0002, 29.0002],
  [100005, "ORTA", 41.005, 29.0],
  [100003, "BETA", 41.01, 29.0],
  [100004, "BETA", 41.0102, 29.0002],
  [100006, "BETA", 41.2, 29.1],
] as const;
const CITY_ROUTES: [string, string, number[]][] = [
  ["L1", "G", [100009, 100001, 100005, 100003]],
  ["L1", "D", [100004, 100005, 100002]],
  ["L2", "G", [100003, 100001]],
];

interface CityOptions {
  liveFails?: boolean;
  /** Extra stops (no lines) packed around ALFA, to test that the search isn't capped. */
  filler?: number;
  /** Extra routes, e.g. a loop. */
  routes?: [string, string, number[]][];
  /** Where the live L-line bus is (nearest stop code), and which line it's on. */
  bus?: { line: string; stop: number };
  /** Never answer the all-routes download. */
  hangNetwork?: boolean;
  /** Extra stops (code, name, lat, lon), e.g. far away for a detour. */
  extraStops?: (readonly [number, string, number, number])[];
}

function cityFetch(opts: CityOptions = {}) {
  const calls: string[] = [];
  // Packed within ~60 m of (40.9985, 29.0), which is ~170 m south of ALFA.
  const filler = Array.from({ length: opts.filler ?? 0 }, (_, i) => [200000 + i, `DOLGU ${i}`, 40.9985 + (i % 10) * 0.00005, 29.0 + Math.floor(i / 10) * 0.00005] as const);
  const allStops = [...CITY_STOPS, ...filler, ...(opts.extraStops ?? [])];
  const allRoutes = [...CITY_ROUTES, ...(opts.routes ?? [])];
  const at = (code: number) => allStops.find((s) => s[0] === code)!;
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const op = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "").split("/").pop()!;
    calls.push(op);
    if (op === "GetDurak_json") {
      return new Response(
        soapResponse(op, allStops.map(([code, name, lat, lon]) => ({ SDURAKKODU: code, SDURAKADI: name, KOORDINAT: `POINT (${lon} ${lat})`, ILCEADI: "Test" }))),
      );
    }
    // L1's two directions are 3.06 km together; a 15-minute round trip is 4.9 min/km.
    if (op === "GetHat_json") return new Response(soapResponse(op, [{ SHATKODU: "L1", SHATADI: "YANYOL - BETA", SEFER_SURESI: 15 }]));
    if (op === "GetDuyurular_json") {
      return new Response(soapResponse(op, [{ HATKODU: "L1", HAT: "YANYOL - BETA", TIP: "Günlük", GUNCELLEME_SAATI: "Kayit Saati: 08:00", MESAJ: "ORTA DURAGI KAPALIDIR." }]));
    }
    if (op === "GetHatOtoKonum_json") {
      if (opts.liveFails) return new Response("down", { status: 503 });
      const where = opts.bus ?? { line: "L1", stop: 100009 };
      const mine = String(init?.body).includes(`<HatKodu>${where.line}<`);
      const bus = { kapino: "T-1", boylam: "28.99", enlem: "41.0", hatkodu: where.line, guzergahkodu: `${where.line}_G_D0`, hatad: "TEST", yon: "G", son_konum_zamani: "2026-11-30 15:54:30", yakinDurakKodu: String(where.stop) };
      return new Response(soapResponse(op, mine ? [bus] : []));
    }
    if (op === "DurakDetay_GYY") {
      if (opts.hangNetwork) return new Promise<Response>(() => {});
      const tables = allRoutes.flatMap(([code, dir, codes]) =>
        codes.map((c, i) => {
          const [, name, lat, lon] = at(c);
          return `<Table><HATKODU>${code}</HATKODU><YON>${dir}</YON><SIRANO>${i + 1}</SIRANO><DURAKKODU>${c}</DURAKKODU><DURAKADI>${escapeXml(name)}</DURAKADI><XKOORDINATI>${lon}</XKOORDINATI><YKOORDINATI>${lat}</YKOORDINATI></Table>`;
        }),
      ).join("");
      return new Response(
        '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><DurakDetay_GYYResponse xmlns="http://tempuri.org/">' +
          `<DurakDetay_GYYResult><NewDataSet xmlns="">${tables}</NewDataSet></DurakDetay_GYYResult></DurakDetay_GYYResponse></soap:Body></soap:Envelope>`,
      );
    }
    return new Response(soapResponse(op, []));
  }) as typeof fetch;
  return { fetch: fn, calls };
}

/** Geocoder that knows one made-up site, next to stop 1. */
const cityGeocoder = () =>
  new Geocoder({
    minIntervalMs: 0,
    fetch: (async (url: string | URL | Request) => {
      const q = new URL(String(url)).searchParams.get("q") ?? "";
      const hit = /lounge/i.test(q) ? [{ name: "Lounge 2", display_name: "Lounge 2, Atakent Mahallesi, Küçükçekmece, İstanbul", lat: "41.0001", lon: "29.0001", type: "residential" }] : [];
      return new Response(JSON.stringify(hit));
    }) as typeof fetch,
  });

const NOW = Date.parse("2026-11-30T15:55:00+03:00");
let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function route(args: Record<string, unknown>, fetchImpl = cityFetch().fetch) {
  const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }), { now: () => NOW, geocoder: cityGeocoder() });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup = () => Promise.all([client.close(), server.close()]);
  const r = await client.callTool({ name: "find_route", arguments: args });
  return { r, text: (r.content as { text: string }[]).map((c) => c.text).join("\n"), data: r.structuredContent as Record<string, any> };
}

describe("find_route", () => {
  it("finds the line going the right way, with board and alight stops, live bus and notices", async () => {
    const { r, text, data } = await route({ from: "ALFA", to: "BETA" });
    expect(r.isError).toBeFalsy();
    expect(data.results.map((o: { line: string }) => o.line)).toEqual(["L1"]); // L2 only runs BETA -> ALFA
    const o = data.results[0];
    expect([o.direction, o.board.code, o.alight.code, o.stops]).toEqual(["G", 100001, 100003, 2]);
    expect(o.nextBus).toMatchObject({ vehicle: "T-1", stopsAway: 1 });
    // ALFA -> BETA is 1.11 km (about 5 min); the bus at YANYOL is 0.84 km before ALFA (about 4 min).
    expect(text).toContain("Board at ALFA (stop 100001, 0 m walk), ride 2 stop(s) (about 5 min), get off at BETA (stop 100003, 0 m walk).");
    expect(text).toContain("About 5 min walking and riding, plus the wait.");
    expect(text).toContain("Next bus: T-1, 1 stop away, about 4 min");
    expect(o).toMatchObject({ rideMinutes: 5, walkMinutes: 0 });
    expect(text).toContain("Notice: ORTA DURAGI KAPALIDIR.");
  });

  it("uses the other side of the road for the return trip", async () => {
    const { data } = await route({ from: "BETA", to: "ALFA", live: 0 });
    const o = data.results.find((x: { line: string }) => x.line === "L1");
    expect([o.direction, o.board.code, o.alight.code]).toEqual(["D", 100004, 100002]);
  });

  it("ignores a same-name stop far away and says it exists", async () => {
    const { data } = await route({ from: "ALFA", to: "BETA", live: 0 });
    expect(data.to.label).toMatch(/1 more stop\(s\) elsewhere share this name/);
    expect(data.results.every((o: { alight: { code: number } }) => o.alight.code !== 100006)).toBe(true);
  });

  it("accepts a place name, coordinates and a stop code", async () => {
    for (const from of ["istanbul lounge 2 sitesi", "41.0001, 29.0001", "100001"]) {
      const { data } = await route({ from, to: "100003", live: 0 });
      expect(data.results[0]).toMatchObject({ line: "L1", board: { code: 100001 }, alight: { code: 100003 } });
    }
    const { data } = await route({ from: "istanbul lounge 2", to: "BETA", live: 0 });
    expect(data.from).toEqual({ label: "Lounge 2, Atakent Mahallesi, Küçükçekmece", how: "place search" });
  });

  it("explains unknown places, stop codes and coordinates outside Istanbul", async () => {
    expect((await route({ from: "Atlantis", to: "BETA" })).data.message).toMatch(/^Start: Couldn't find "Atlantis"/);
    expect((await route({ from: "ALFA", to: "999999" })).data.message).toMatch(/^Destination: There is no İETT stop with code 999999/);
    expect((await route({ from: "29.0, 41.0", to: "BETA" })).data.message).toMatch(/outside Istanbul.*latitude comes first/);
  });

  it("says when no direct bus exists instead of inventing one", async () => {
    const { data } = await route({ from: "YANYOL", to: "41.2,29.1", live: 0, walk_m: 100 });
    expect(data.total).toBe(0);
    expect(data.message).toMatch(/no İETT bus route within 100 m of each end, even with one change of bus/);
  });

  it("still answers when live data fails, saying so", async () => {
    const { r, text } = await route({ from: "ALFA", to: "BETA" }, cityFetch({ liveFails: true }).fetch);
    expect(r.isError).toBeFalsy();
    expect(text).toContain("Live: live data unavailable.");
  });

  it("asks İETT for live data only for the requested number of options", async () => {
    const fake = cityFetch();
    await route({ from: "ALFA", to: "BETA", live: 0 }, fake.fetch);
    expect(fake.calls).not.toContain("GetHatOtoKonum_json");
  });

  it("searches every stop in range, not just the nearest few", async () => {
    // 100 line-less stops sit closer to the start than ALFA (~170 m away). A cap on the
    // number of stops searched would drop ALFA and find nothing.
    const { data } = await route({ from: "40.9985,29.0", to: "BETA", live: 0, walk_m: 1000 }, cityFetch({ filler: 100 }).fetch);
    expect(data.results.map((o: { line: string }) => o.line)).toContain("L1");
  });

  it("falls back to a place search when a number isn't a stop code", async () => {
    const { data } = await route({ from: "1453", to: "BETA" });
    expect(data.message).toMatch(/^Start: There is no İETT stop with code 1453, and no "1453" as an İETT stop name or an Istanbul place/);
  });

  it("says when the two places are within walking distance", async () => {
    const { data } = await route({ from: "ALFA", to: "41.0003,29.0003" });
    expect(data.total).toBe(0);
    expect(data.message).toMatch(/about \d+ m apart, within walking distance/);
  });

  it("measures the next bus to the boarding point on a line that passes the stop twice", async () => {
    // LOOP: ALFA, ORTA, YANYOL, ALFA, BETA. The best trip boards at the second ALFA (1 stop to BETA).
    // The bus is at ORTA, past the first ALFA: it is 2 stops from the second one, not 0 or 3.
    const fetchImpl = cityFetch({ routes: [["LOOP", "G", [100001, 100005, 100009, 100001, 100003]]], bus: { line: "LOOP", stop: 100005 } }).fetch;
    const { data } = await route({ from: "100001", to: "100003", live: 5, walk_m: 100 }, fetchImpl);
    const loop = data.results.find((o: { line: string }) => o.line === "LOOP");
    expect(loop.board.stopNumber).toBe(4);
    expect(loop.nextBus).toMatchObject({ vehicle: "T-1", stopsAway: 2 });
  });

  it("rejects bad input without waiting for the route download", async () => {
    const { data } = await route({ from: "Atlantis", to: "BETA" }, cityFetch({ hangNetwork: true }).fetch);
    expect(data.message).toMatch(/^Start: Couldn't find "Atlantis"/);
  });

  it("offers one change of bus when no line goes directly", async () => {
    // To FAR BETA (100006): L8 leaves from BETA (100003) itself, L9 from the stop across the road (100004).
    const fetchImpl = cityFetch({ routes: [["L8", "G", [100003, 100006]], ["L9", "G", [100004, 100006]]] }).fetch;
    const { r, text, data } = await route({ from: "100001", to: "41.2,29.1", walk_m: 100 }, fetchImpl);
    expect(r.isError).toBeFalsy();
    expect(data).toMatchObject({ direct: 0, withChange: 2 });
    expect(data.results.every((o: { changes: number }) => o.changes === 1)).toBe(true);
    const pairs = data.results.map((o: { legs: { line: string }[] }) => o.legs.map((l) => l.line).join(">"));
    expect(pairs).toEqual(["L1>L8", "L1>L9"]); // same-stop change beats crossing the road
    const [first, second] = data.results;
    expect(first.transferWalkM).toBe(0);
    expect(second.transferWalkM).toBeGreaterThan(0);
    expect(first.legs[0]).toMatchObject({ board: { code: 100001 }, alight: { code: 100003 }, nextBus: { vehicle: "T-1", stopsAway: 1 } });
    expect(text).toContain("no direct bus; 2 option(s) with one change.");
    expect(text).toContain("Change at BETA (stop 100003) to L8 toward BETA; ride 1 stop(s)");
    expect(text).toMatch(/Change: walk \d+ m \(~1 min\) from BETA to BETA \(stop 100004\) for L9/);
    expect(text).toMatch(/About \d+ min walking and riding, plus two waits\./);
    // The ~23 km hop to FAR BETA is priced by distance at L1's pace (the only known one), not as "1 stop".
    expect(first.legs[1].rideMinutes).toBeGreaterThan(90);
    expect(text).toContain("L1: Notice: ORTA DURAGI KAPALIDIR.");
  });

  it("prefers a direct bus and doesn't plan changes when one exists", async () => {
    const fetchImpl = cityFetch({ routes: [["L8", "G", [100003, 100006]]] }).fetch;
    const { data } = await route({ from: "ALFA", to: "BETA", live: 0 }, fetchImpl);
    expect(data).toMatchObject({ direct: 1, withChange: 0 });
    expect(data.results[0]).toMatchObject({ changes: 0, line: "L1" });
  });

  // A stop ~45 km away, for lines that make huge detours.
  const DETOUR = [100099, "UZAK", 41.35, 28.7] as const;

  it("shows a much faster one-change route next to a slow direct bus", async () => {
    // SLOW goes ALFA -> KUZEY -> FAR BETA (~42 km, ~200 min): slower than changing, faster than
    // walking the ~25 km. L1 + L8 via BETA is ~24 km.
    const fetchImpl = cityFetch({
      extraStops: [[100098, "KUZEY", 41.25, 28.95]],
      routes: [["SLOW", "G", [100001, 100098, 100006]], ["L8", "G", [100003, 100006]], ["L9", "G", [100004, 100006]]],
    }).fetch;
    const { text, data } = await route({ from: "100001", to: "41.2,29.1", walk_m: 100, live: 0 }, fetchImpl);
    expect(data).toMatchObject({ direct: 1, withChange: 2 });
    expect(data.results.map((o: { changes: number }) => o.changes)).toEqual([1, 1, 0]); // changes first: they're faster
    expect(data.results[2]).toMatchObject({ line: "SLOW" });
    expect(text).toContain("3 option(s): 1 direct, and 2 with one change that are clearly faster.");
  });

  it("keeps the direct bus alone when a change isn't clearly faster", async () => {
    // FAST goes straight ALFA -> FAR BETA: no change can beat it by 10 minutes.
    const fetchImpl = cityFetch({ routes: [["FAST", "G", [100001, 100006]], ["L8", "G", [100003, 100006]]] }).fetch;
    const { data } = await route({ from: "100001", to: "41.2,29.1", walk_m: 100, live: 0 }, fetchImpl);
    expect(data).toMatchObject({ direct: 1, withChange: 0 });
  });

  it("says to walk when every bus is slower than walking", async () => {
    // From ALFA's far side to YANYOL (~840 m) the only bus detours ~90 km via UZAK.
    const fetchImpl = cityFetch({ extraStops: [DETOUR], routes: [["LOOPY", "G", [100002, 100099, 100009]]] }).fetch;
    const { data } = await route({ from: "100002", to: "41.0,28.99", walk_m: 100, live: 0 }, fetchImpl);
    expect(data.total).toBe(0);
    expect(data.message).toMatch(/walking \(~\d+ min\) is about as fast as any bus here/);
  });
});


describe("linesAtStop", () => {
  it("lists every direction through the stop, with its position", () => {
    const network = [line("25G", { G: [1, 2, 3], D: [3, 2, 1] }), line("29", { G: [7, 2, 8, 9] })];
    const { departing, ending } = linesAtStop(network, 2);
    expect(departing.map((s) => [s.line, s.direction, s.toward, s.stopNumber, s.totalStops])).toEqual([
      ["25G", "D", "S1", 2, 3],
      ["25G", "G", "S3", 2, 3],
      ["29", "G", "S9", 2, 4],
    ]);
    expect(ending).toEqual([]);
  });

  it("puts directions that end at the stop apart from those leaving it", () => {
    const { departing, ending } = linesAtStop([line("A", { G: [1, 2, 3], D: [3, 2, 1] })], 3);
    expect(departing.map((s) => `${s.line}:${s.direction}`)).toEqual(["A:D"]);
    expect(ending.map((s) => `${s.line}:${s.direction}:${s.stopNumber}`)).toEqual(["A:G:3"]);
  });

  it("counts a loop's terminal as a departure, and a stop passed twice at its first appearance", () => {
    const loop = line("LOOP", { G: [5, 6, 7, 5] });
    const back = line("BACK", { G: [1, 5, 2, 5] }); // passes 5 mid-route, then ends there
    const { departing, ending } = linesAtStop([loop, back], 5);
    expect(departing.map((s) => [s.line, s.stopNumber])).toEqual([["BACK", 2], ["LOOP", 1]]);
    expect(ending).toEqual([]);
  });

  it("treats a one-stop direction as ending there", () => {
    const { departing, ending } = linesAtStop([line("ONE", { G: [4] })], 4);
    expect([departing.length, ending.length]).toEqual([0, 1]);
  });

  it("sorts lines the way people read codes (2 before 10, 10 before 10B)", () => {
    const network = ["10B", "2", "E-10", "10", "500T", "15F"].map((c) => line(c, { G: [1, 2] }));
    expect(linesAtStop(network, 1).departing.map((s) => s.line)).toEqual(["2", "10", "10B", "15F", "500T", "E-10"]);
  });

  it("returns nothing for a stop no line passes", () => {
    expect(linesAtStop([line("A", { G: [1, 2] })], 3)).toEqual({ departing: [], ending: [] });
  });

  it("matches a brute-force check on any network", () => {
    const dirs = fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 8 });
    const network = fc.uniqueArray(fc.string({ unit: fc.constantFrom(..."0123456789ABŞ"), minLength: 1, maxLength: 4 }), { maxLength: 6 }).chain((codes) =>
      fc.tuple(...codes.map((c) => fc.tuple(dirs, fc.option(dirs, { nil: undefined })).map(([g, d]) => line(c, d ? { G: g, D: d } : { G: g })))),
    );
    fc.assert(
      fc.property(network, fc.integer({ min: 1, max: 6 }), (net, code) => {
        const { departing, ending } = linesAtStop(net, code);
        const listed = [...departing, ...ending].map((s) => `${s.line}/${s.direction}`).sort();
        const expected = net.flatMap((r) => r.directions.filter((d) => d.stops.some((s) => s.code === code)).map((d) => `${r.line}/${d.direction}`)).sort();
        expect(listed).toEqual(expected); // every direction through the stop, exactly once
        for (const s of [...departing, ...ending]) {
          const d = net.find((r) => r.line === s.line)!.directions.find((x) => x.direction === s.direction)!;
          const codes = d.stops.map((x) => x.code);
          expect(s.stopNumber).toBe(codes.indexOf(code) + 1);
          expect(s.totalStops).toBe(codes.length);
          expect(s.toward).toBe(d.to);
          // You can ride on from it iff it appears before the last stop.
          expect(departing.includes(s)).toBe(codes.indexOf(code) < codes.length - 1);
        }
      }),
    );
  });
});
