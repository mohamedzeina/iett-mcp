import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toTimetable, type Departure, type RawDeparture } from "../src/iett/client.js";
import { formatMinutes, headwayAround, holidayOn, holidayWarning, HOLIDAYS_KNOWN_UNTIL, istanbulClock, nextDepartures, nextDeparturesWithCancellations, serviceDay, summarizeDay, type IstanbulClock } from "../src/schedule.js";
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


describe("headwayAround", () => {
  /** Weekday departures in direction G at the given "HH:MM" times, in listing order. */
  const weekday = (...times: string[]): Departure[] => times.map((time) => ({ direction: "G", dayType: "weekday", time }));
  const every = (from: number, to: number, gap: number, dayType: Departure["dayType"] = "weekday"): Departure[] => {
    const out: Departure[] = [];
    for (let m = from; m <= to; m += gap) out.push({ direction: "G", dayType, time: formatMinutes(m) });
    return out;
  };
  const mon = (hhmm: string) => at("weekday", "sunday", hhmm);

  it("gives the gap of a regular service", () => {
    expect(headwayAround(every(5 * 60, 23 * 60, 12), "G", mon("15:55"))).toBe(12);
  });

  it("follows the hour: a rush-hour frequency in the rush, a thinner one later", () => {
    const deps = [...every(7 * 60, 9 * 60, 6), ...every(9 * 60 + 20, 22 * 60, 20)];
    expect(headwayAround(deps, "G", mon("07:45"))).toBe(6);
    expect(headwayAround(deps, "G", mon("15:00"))).toBe(20);
  });

  it("takes the median gap, so one odd gap doesn't skew it", () => {
    expect(headwayAround(weekday("10:00", "10:10", "10:20", "10:30", "11:00"), "G", mon("10:30"))).toBe(10);
  });

  it("returns null with fewer than two buses within the hour either side", () => {
    expect(headwayAround(weekday("08:00", "20:00"), "G", mon("14:00"))).toBeNull();
    expect(headwayAround(weekday("14:10"), "G", mon("14:00"))).toBeNull();
    expect(headwayAround([], "G", mon("14:00"))).toBeNull();
  });

  it("only counts the direction and day asked for", () => {
    const deps = [...every(6 * 60, 22 * 60, 10, "sunday"), ...every(6 * 60, 22 * 60, 30)];
    expect(headwayAround(deps, "G", mon("12:00"))).toBe(30);
    expect(headwayAround(deps, "D", mon("12:00"))).toBeNull();
    expect(headwayAround(deps, "G", at("sunday", "saturday", "12:00"))).toBe(10);
  });

  it("after midnight, uses the previous day's late buses", () => {
    // Monday's service runs past midnight; at 00:25 on Tuesday those buses are the ones running.
    const deps = weekday("06:00", "23:00", "23:20", "23:40", "00:00", "00:20", "00:40");
    expect(headwayAround(deps, "G", at("weekday", "weekday", "00:25"))).toBe(20);
  });

  it("can look ahead, for a bus caught later on", () => {
    const deps = [...every(6 * 60, 16 * 60, 30), ...every(16 * 60 + 5, 20 * 60, 5)];
    const clock = mon("15:00");
    expect(headwayAround(deps, "G", clock)).toBe(30);
    expect(headwayAround(deps, "G", clock, clock.minutes + 90)).toBe(5);
  });

  it("matches the spacing of any regular timetable, anywhere inside it", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 60 }), fc.integer({ min: 0, max: 720 }), (gap, offset) => {
        const deps = every(5 * 60, 23 * 60, gap);
        // At least an hour inside the service, so the window holds only regular gaps.
        const t = 6 * 60 + offset;
        expect(headwayAround(deps, "G", mon(formatMinutes(t)))).toBe(gap <= 60 ? gap : null);
      }),
    );
  });
});

describe("holidays", () => {
  /** A moment in Istanbul local time. */
  const ist = (iso: string) => Date.parse(`${iso}+03:00`);

  it("knows the fixed-date holidays every year", () => {
    for (const year of [2026, 2031]) {
      expect(holidayOn(ist(`${year}-10-29T12:00:00`))).toEqual({ name: "Republic Day", halfDay: false, bayramDay: null });
      expect(holidayOn(ist(`${year}-04-23T08:00:00`))?.name).toBe("National Sovereignty and Children's Day");
      expect(holidayOn(ist(`${year}-10-28T12:00:00`))).toMatchObject({ halfDay: true });
    }
    expect(holidayOn(ist("2026-12-14T12:00:00"))).toBeNull();
  });

  it("knows each bayram's eve and days, from Diyanet's calendar", () => {
    expect(holidayOn(ist("2027-03-08T12:00:00"))).toEqual({ name: "Ramazan Bayramı eve (arife)", halfDay: true, bayramDay: null });
    expect([9, 10, 11, 12].map((d) => holidayOn(ist(`2027-03-${String(d).padStart(2, "0")}T12:00:00`))?.bayramDay ?? null)).toEqual([1, 2, 3, null]);
    expect([15, 16, 19, 20].map((d) => holidayOn(ist(`2027-05-${d}T12:00:00`)))).toMatchObject([
      { halfDay: true }, { name: "Kurban Bayramı", bayramDay: 1 }, { name: "Kurban Bayramı", bayramDay: 4 }, null,
    ]);
    expect(holidayOn(ist("2026-05-27T09:00:00"))).toMatchObject({ name: "Kurban Bayramı", bayramDay: 1 });
    expect(HOLIDAYS_KNOWN_UNTIL).toBeGreaterThanOrEqual(2027);
  });

  it("a bayram day that is also a fixed holiday counts as the bayram (19 May 2027)", () => {
    expect(holidayOn(ist("2027-05-19T12:00:00"))).toMatchObject({ name: "Kurban Bayramı", bayramDay: 4 });
  });

  it("goes by the date in Istanbul, not UTC", () => {
    expect(holidayOn(Date.parse("2026-12-31T21:30:00Z"))?.name).toBe("New Year's Day"); // 00:30 in Istanbul
    expect(holidayOn(Date.parse("2026-12-31T20:30:00Z"))).toBeNull(); // 23:30 in Istanbul
  });

  it("warns with İETT's usual plan for each kind of day", () => {
    expect(holidayWarning(ist("2027-03-09T10:00:00"))).toMatch(/Ramazan Bayramı \(day 1\).*usually runs the Sunday timetable.*day: "sunday"/);
    expect(holidayWarning(ist("2027-03-10T10:00:00"))).toMatch(/day 2\).*usually runs the Saturday timetable.*day: "saturday"/);
    expect(holidayWarning(ist("2026-10-29T10:00:00"))).toMatch(/Republic Day, a public holiday.*the Sunday or Saturday timetable/); // a Thursday
    expect(holidayWarning(ist("2027-03-08T10:00:00"))).toMatch(/half-day holiday from the afternoon/);
  });

  it("doesn't warn on a normal day, or on a Sunday, when the Sunday timetable runs anyway", () => {
    expect(holidayWarning(ist("2026-12-14T10:00:00"))).toBeNull();
    expect(holidayWarning(ist("2027-05-16T10:00:00"))).toBeNull(); // Kurban Bayramı day 1, a Sunday
    expect(holidayWarning(ist("2027-05-15T10:00:00"))).not.toBeNull(); // its eve, a Saturday
  });
});
