import { describe, expect, it } from "vitest";
import { IettClient, toLiveBus } from "../src/iett/client.js";
import { arrivalsAtStop, placeBuses } from "../src/live.js";
import { fakeIettFetch, rawLive25G } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00");
const buses = rawLive25G.map(toLiveBus);
const route = await new IettClient({ fetch: fakeIettFetch().fetch }).getLineStops("25G");

describe("placeBuses", () => {
  it("groups buses by direction and places them on the route", () => {
    const [outbound, inbound] = placeBuses(buses, route, NOW);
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
    const inbound = placeBuses(buses, route, NOW)[1]!;
    expect(inbound.buses.map((b) => b.ageSeconds)).toEqual([10, 30]);
  });

  it("keeps buses whose nearest stop isn't on the route, without a position", () => {
    const lost = toLiveBus({ ...rawLive25G[0]!, yakinDurakKodu: "999999" });
    const inbound = placeBuses([lost], route, NOW)[1]!;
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
