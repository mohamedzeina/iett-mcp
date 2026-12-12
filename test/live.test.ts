import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { IettClient, toLiveBus } from "../src/iett/client.js";
import { arrivalsAtStop, placeBuses, withEta } from "../src/live.js";
import type { LineStops, LiveBus } from "../src/iett/client.js";
import { fakeIettFetch, rawLive25G } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00");
const buses = rawLive25G.map(toLiveBus);
const route = await new IettClient({ fetch: fakeIettFetch().fetch }).getLineStops("25G");

describe("placeBuses", () => {
  it("groups buses by direction and places them on the route", () => {
    const { directions: [outbound, inbound], unmatched } = placeBuses(buses, route, NOW);
    expect(unmatched).toEqual([]);
    expect(outbound).toMatchObject({ from: "SARIYER", to: "TAKSİM", totalStops: 6 });
    expect(outbound!.buses.map((b) => [b.vehicle, b.stopNumber, b.nearestStopName])).toEqual([
      ["A-103", 2, "YUSUF ZİYA STADI"],
    ]);
    // Furthest along the route first.
    expect(inbound!.buses.map((b) => [b.vehicle, b.stopNumber])).toEqual([
      ["A-102", 5],
      ["A-101", 3],
    ]);
  });

  it("computes how old each position report is", () => {
    const inbound = placeBuses(buses, route, NOW).directions[1]!;
    expect(inbound.buses.map((b) => b.ageSeconds)).toEqual([10, 30]);
  });

  it("keeps buses whose nearest stop isn't on the route, without a position", () => {
    const lost = toLiveBus({ ...rawLive25G[0]!, yakinDurakKodu: "999999" });
    const inbound = placeBuses([lost], route, NOW).directions[1]!;
    expect(inbound.buses[0]).toMatchObject({ vehicle: "A-101", stopNumber: null, nearestStopName: null });
  });
});

describe("arrivalsAtStop", () => {
  it("lists buses that haven't passed the stop, nearest first", () => {
    // Zincirlikuyu (113352) is stop 5 toward Sarıyer in the fixture.
    const [arrivals] = arrivalsAtStop(buses, route, 113352, NOW);
    expect(arrivals).toMatchObject({ to: "SARIYER", stopName: "ZİNCİRLİKUYU", stopNumber: 5 });
    expect(arrivals!.approaching.map((b) => [b.vehicle, b.stopsAway])).toEqual([
      ["A-102", 0],
      ["A-101", 2],
    ]);
  });

  it("leaves out buses that already passed the stop", () => {
    // Elmadağ (117331) is stop 2 toward Sarıyer; both inbound buses are past it.
    const [arrivals] = arrivalsAtStop(buses, route, 117331, NOW);
    expect(arrivals!.approaching).toEqual([]);
  });

  it("returns nothing for a stop the line doesn't serve", () => {
    expect(arrivalsAtStop(buses, route, 403031, NOW)).toEqual([]);
  });
});

describe("arrivalsAtStop on a loop line", () => {
  // Like FB1: one direction that starts and ends at the same terminal (A).
  const loop: LineStops = {
    line: "L1",
    directions: [
      {
        direction: "G",
        from: "A",
        to: "A",
        stops: ["A", "B", "C", "D", "A"].map((name, i) => ({
          sequence: i + 1,
          code: name === "A" ? 100 : 100 + i,
          name,
          district: null,
          lat: null,
          lon: null,
        })),
      },
    ],
  };
  const bus = (vehicle: string, stop: number): LiveBus => ({
    vehicle,
    line: "L1",
    direction: "G",
    destination: "A",
    lat: null,
    lon: null,
    nearestStopCode: stop,
    updatedAt: null,
  });

  it("counts buses still going round toward the terminal", () => {
    const [arrivals] = arrivalsAtStop([bus("at-B", 101), bus("at-D", 103), bus("at-A", 100)], loop, 100, NOW);
    expect(arrivals!.stopNumbers).toEqual([1, 5]);
    expect(arrivals!.approaching.map((b) => [b.vehicle, b.stopsAway])).toEqual([
      ["at-A", 0],
      ["at-D", 1],
      ["at-B", 3],
    ]);
  });

  it("still handles a stop in the middle of the loop", () => {
    const [arrivals] = arrivalsAtStop([bus("at-B", 101), bus("at-D", 103)], loop, 102, NOW);
    expect(arrivals!.approaching.map((b) => [b.vehicle, b.stopsAway])).toEqual([["at-B", 1]]);
  });

  it("places a bus whose reported direction the route doesn't have, by its nearest stop", () => {
    // Like UK: İETT reports some buses as "D", but the stop list only has "G".
    const odd = { ...bus("odd-D", 102), direction: "D" };
    const { directions, unmatched } = placeBuses([odd], loop, NOW);
    expect(directions[0]!.buses.map((b) => [b.vehicle, b.stopNumber])).toEqual([["odd-D", 3]]);
    expect(unmatched).toEqual([]);
    expect(arrivalsAtStop([odd], loop, 100, NOW)[0]!.approaching.map((b) => b.stopsAway)).toEqual([2]);
  });

  it("reports buses it can't match at all instead of dropping them", () => {
    const lost = { ...bus("lost", 999), direction: null };
    expect(placeBuses([lost], loop, NOW).unmatched.map((b) => b.vehicle)).toEqual(["lost"]);
  });
});

describe("position age", () => {
  it("never goes negative when İETT's clock runs ahead of ours", () => {
    const ahead = { ...buses[0]!, updatedAt: "2026-11-30T15:56:00+03:00" }; // a minute after NOW
    const [placed] = placeBuses([ahead], route, NOW).directions.flatMap((d) => d.buses);
    expect(placed!.ageSeconds).toBe(0);
    expect(placed!.stale).toBe(false);
  });
});

describe("withEta", () => {
  /** One direction G over the given stop codes, without coordinates. */
  const routeOf = (codes: number[]): LineStops => ({
    line: "L",
    directions: [{
      direction: "G",
      from: `S${codes[0]}`,
      to: `S${codes.at(-1)}`,
      stops: codes.map((code, i) => ({ sequence: i + 1, code, name: `S${code}`, district: null, lat: null, lon: null })),
    }],
  });
  const busAt = (vehicle: string, stop: number): LiveBus => ({
    vehicle, line: "L", direction: "G", destination: null, lat: null, lon: null, nearestStopCode: stop, updatedAt: null,
  });

  it("measures each bus's time to the stop along the route", () => {
    const r = routeOf([1, 2, 3, 4, 5]);
    // Uneven clock: the hop from stop 3 to 4 is slow.
    const t = [0, 2, 4, 14, 16];
    const [a] = withEta(arrivalsAtStop([busAt("x", 1), busAt("y", 3), busAt("z", 5)], r, 5, NOW), r, () => t);
    expect(a!.approaching.map((b) => [b.vehicle, b.stopsAway, b.etaMinutes])).toEqual([["z", 0, 0], ["y", 2, 12], ["x", 4, 16]]);
  });

  it("times a bus on a loop to the next time it reaches the terminal, not the first", () => {
    const r = routeOf([100, 101, 102, 103, 100]);
    const [a] = withEta(arrivalsAtStop([busAt("at-C", 102), busAt("at-A", 100)], r, 100, NOW), r, () => [0, 3, 6, 9, 12]);
    expect(a!.approaching.map((b) => [b.vehicle, b.etaMinutes])).toEqual([["at-A", 0], ["at-C", 6]]);
  });

  it("rounds to whole minutes and never goes below zero", () => {
    const r = routeOf([1, 2, 3]);
    const [a] = withEta(arrivalsAtStop([busAt("x", 1)], r, 3, NOW), r, () => [0, 0.2, 0.4]);
    expect(a!.approaching[0]!.etaMinutes).toBe(0);
    // A clock that runs backwards (bad data) still can't give a negative time.
    const [b] = withEta(arrivalsAtStop([busAt("x", 1)], r, 3, NOW), r, () => [5, 3, 1]);
    expect(b!.approaching[0]!.etaMinutes).toBe(0);
  });

  it("keeps the arrivals' other fields and leaves directions with no buses empty", () => {
    const r = routeOf([1, 2, 3]);
    const arrivals = arrivalsAtStop([], r, 2, NOW);
    expect(withEta(arrivals, r, () => [0, 1, 2])).toEqual(arrivals);
  });

  it("matches a brute-force time for any route, buses and clock", () => {
    const codes = fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 2, maxLength: 15 });
    fc.assert(
      fc.property(codes, fc.array(fc.integer({ min: 1, max: 8 }), { maxLength: 10 }), fc.integer({ min: 1, max: 8 }),
        fc.array(fc.double({ min: 0, max: 10, noNaN: true }), { minLength: 15, maxLength: 15 }),
        (stops, busStops, target, hops) => {
          const r = routeOf(stops);
          // A non-decreasing clock from random hop times.
          const t = stops.map((_, i) => hops.slice(0, i).reduce((x, y) => x + y, 0));
          const timed = withEta(arrivalsAtStop(busStops.map((c, i) => busAt(`b${i}`, c)), r, target, NOW), r, () => t);
          if (!stops.includes(target)) {
            expect(timed).toEqual([]);
            return;
          }
          for (const b of timed[0]!.approaching) {
            const at = stops.indexOf(b.nearestStopCode!); // a bus is placed at its stop's first appearance
            const next = stops.findIndex((c, i) => i >= at && c === target);
            expect(b.stopsAway).toBe(next - at);
            expect(b.etaMinutes).toBe(Math.max(0, Math.round(t[next]! - t[at]!)));
            if (b.stopsAway === 0) expect(b.etaMinutes).toBe(0);
          }
        }),
    );
  });
});
