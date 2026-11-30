import { describe, expect, it } from "vitest";
import { toTimetable, type RawDeparture } from "../src/iett/client.js";
import { istanbulClock, nextDepartures, nextDeparturesWithCancellations, serviceDay, summarizeDay, type IstanbulClock } from "../src/schedule.js";
import { rawTimetable500T } from "./helpers.js";

const { departures } = toTimetable("500T", rawTimetable500T as RawDeparture[]);
const at = (dayType: IstanbulClock["dayType"], previousDayType: IstanbulClock["dayType"], hhmm: string): IstanbulClock => ({
  dayType,
  previousDayType,
  minutes: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)),
});

describe("istanbulClock", () => {
  it("uses Istanbul time (UTC+3) for the day type and minutes", () => {
    // Monday 30 Nov 2026, 22:30 UTC = Tuesday 01:30 in Istanbul.
    expect(istanbulClock(Date.parse("2026-11-30T22:30:00Z"))).toEqual({
      dayType: "weekday",
      previousDayType: "weekday",
      minutes: 90,
    });
  });

  it("maps Saturday and Sunday, and the day before Monday", () => {
    expect(istanbulClock(Date.parse("2026-12-05T09:00:00+03:00")).dayType).toBe("saturday");
    expect(istanbulClock(Date.parse("2026-12-06T09:00:00+03:00")).dayType).toBe("sunday");
    expect(istanbulClock(Date.parse("2026-12-07T09:00:00+03:00")).previousDayType).toBe("sunday");
  });
});

describe("serviceDay", () => {
  it("keeps after-midnight departures at the end of the service day", () => {
    expect(serviceDay(["05:40", "23:45", "00:00", "00:20"])).toEqual([340, 1425, 1440, 1460]);
  });

  it("leaves a night line that starts after midnight alone", () => {
    expect(serviceDay(["00:30", "01:20", "05:20"])).toEqual([30, 80, 320]);
  });

  it("handles lines with a long midday break", () => {
    // Morning and evening only: the midday gap is longer than the overnight one.
    expect(serviceDay(["06:30", "07:00", "17:30", "18:00", "23:50", "00:15"])).toEqual([390, 420, 1050, 1080, 1430, 1455]);
  });

  it("sorts small out-of-order entries without treating them as midnight", () => {
    expect(serviceDay(["07:00", "07:30", "07:15", "08:00"])).toEqual([420, 435, 450, 480]);
  });

  it("wraps past midnight only once", () => {
    // A daytime time listed after the after-midnight ones (e.g. an appended route
    // variant) stays on its own day instead of moving to tomorrow.
    expect(serviceDay(["05:40", "23:45", "00:00", "00:20", "07:15"])).toEqual([340, 435, 1425, 1440, 1460]);
    expect(serviceDay(["12:01", "00:00", "12:01", "00:00"])).toEqual([721, 1440]);
  });

  it("handles empty and single-departure days", () => {
    expect(serviceDay([])).toEqual([]);
    expect(serviceDay(["12:00"])).toEqual([720]);
  });
});

describe("nextDepartures", () => {
  it("returns the next departures with minutes to wait", () => {
    expect(nextDepartures(departures, "G", at("weekday", "weekday", "08:05"), 3)).toEqual([
      { time: "08:10", minutesUntil: 5 },
      { time: "08:20", minutesUntil: 15 },
      { time: "21:10", minutesUntil: 785 },
    ]);
  });

  it("continues past midnight within the same service day", () => {
    expect(nextDepartures(departures, "D", at("weekday", "weekday", "23:50"), 2)).toEqual([
      { time: "00:00", minutesUntil: 10 },
      { time: "00:20", minutesUntil: 30 },
    ]);
  });

  it("after midnight, uses the previous day's late departures first", () => {
    // 00:05 on a Saturday: Friday's (weekday) 00:20 still runs, then Saturday's first bus.
    expect(nextDepartures(departures, "D", at("saturday", "weekday", "00:05"), 2)).toEqual([
      { time: "00:20", minutesUntil: 15 },
      { time: "05:50", minutesUntil: 345 },
    ]);
  });

  it("only looks 24 hours ahead, so a bus isn't listed twice", () => {
    const deps = [
      { direction: "G", dayType: "weekday" as const, time: "12:01" },
      { direction: "G", dayType: "weekday" as const, time: "00:00" },
    ];
    // At 00:00, yesterday's 00:00 is leaving now; today's 00:00 is tomorrow night.
    expect(nextDepartures(deps, "G", at("weekday", "weekday", "00:00"), 5)).toEqual([
      { time: "00:00", minutesUntil: 0 },
      { time: "12:01", minutesUntil: 721 },
    ]);
  });

  it("returns nothing after the last departure of the night", () => {
    // G has no after-midnight service, so nothing more until tomorrow's first bus.
    expect(nextDepartures(departures, "G", at("weekday", "weekday", "23:00"), 3)).toEqual([]);
  });
});

describe("summarizeDay", () => {
  it("gives first and last departure in service order, grouped by hour", () => {
    const s = summarizeDay(departures, "D", "weekday");
    expect(s).toMatchObject({ count: 12, first: "05:40", last: "00:20" });
    expect(s.byHour).toEqual(["05: 40 50", "06: 00", "08: 00 08 16 24", "23: 15 30 45", "00: 00 20"]);
  });
});

describe("nextDeparturesWithCancellations", () => {
  const deps = ["08:00", "08:10", "08:20", "08:30", "08:40"].map((time) => ({ line: "X", direction: "G", dayType: "weekday" as const, time, route: null }));
  const clock: IstanbulClock = { dayType: "weekday", previousDayType: "weekday", minutes: 8 * 60 };

  it("marks cancelled departures and still returns the requested number that run", () => {
    const out = nextDeparturesWithCancellations(deps, "G", clock, 2, new Set(["08:00", "08:20"]));
    expect(out.map((d) => `${d.time}${d.cancelled ? "x" : ""}`)).toEqual(["08:00x", "08:10", "08:20x", "08:30"]);
  });

  it("is the same as nextDepartures when nothing is cancelled", () => {
    expect(nextDeparturesWithCancellations(deps, "G", clock, 3, new Set())).toEqual(nextDepartures(deps, "G", clock, 3));
  });

  it("stops at the end of the day even if every remaining bus is cancelled", () => {
    const all = new Set(deps.map((d) => d.time));
    expect(nextDeparturesWithCancellations(deps, "G", clock, 2, all).every((d) => d.cancelled)).toBe(true);
  });
});

