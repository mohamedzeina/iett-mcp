// Property-based tests: rules that must hold for any input, checked against
// thousands of generated cases (fast-check shrinks failures to a minimal example).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dedupeAnnouncements, parseCancelledTrip, toAnnouncement, type Announcement, type Departure, type Stop } from "../src/iett/client.js";
import { buildEnvelope, decodeXml, parseDataSetRows, parseSoapJson } from "../src/iett/soap.js";
import { distanceMeters } from "../src/geo.js";
import { RateLimiter } from "../src/rateLimit.js";
import { formatMinutes, nextDepartures, serviceDay, shiftDepartures, type IstanbulClock } from "../src/schedule.js";
import { findLines, nearbyStops, normalizeLineCode, routeEnds, searchStops } from "../src/search.js";
import { normalize } from "../src/text.js";
import { soapResponse } from "./helpers.js";

// 100 cases per property by default; run deeper with e.g. FC_NUM_RUNS=5000 npm test.
fc.configureGlobal({ numRuns: Number(process.env.FC_NUM_RUNS) || 100 });

const anyText = fc.string({ unit: "grapheme", maxLength: 60 });
const turkishish = fc.string({
  unit: fc.constantFrom(..."abcçdefgğhıijklmnoöprsştuüvyzABCÇDEFGĞHIİJKLMNOÖPRSŞTUÜVYZ0123456789 -./'"),
  maxLength: 30,
});
const hhmm = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 })).map(
  ([h, m]) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
);
const dayType = fc.constantFrom("weekday" as const, "saturday" as const, "sunday" as const);

describe("text normalization", () => {
  it("is idempotent and only produces lowercase ASCII words", () => {
    fc.assert(
      fc.property(anyText, (s) => {
        const n = normalize(s);
        expect(normalize(n)).toBe(n);
        expect(n).toMatch(/^([a-z0-9]+( [a-z0-9]+)*)?$/);
      }),
    );
  });

  it("ignores case and Turkish letters", () => {
    fc.assert(
      fc.property(turkishish, (s) => {
        expect(normalize(s.toLocaleUpperCase("tr-TR"))).toBe(normalize(s.toLocaleLowerCase("tr-TR")));
      }),
    );
  });
});

describe("search", () => {
  const stopArb = fc.record({
    code: fc.integer({ min: 1, max: 999_999 }),
    name: turkishish,
    district: fc.option(turkishish, { nil: null }),
    direction: fc.constant(null),
    lat: fc.option(fc.double({ min: 40.8, max: 41.5, noNaN: true }), { nil: null }),
    lon: fc.option(fc.double({ min: 28, max: 29.9, noNaN: true }), { nil: null }),
    wheelchairAccessible: fc.constant(null),
    smartDisplay: fc.constant(null),
  }) as fc.Arbitrary<Stop>;

  it("only returns stops whose name contains every query word, within the limit", () => {
    fc.assert(
      fc.property(fc.array(stopArb, { maxLength: 40 }), turkishish, fc.integer({ min: 1, max: 10 }), (stops, q, limit) => {
        const { total, results } = searchStops(stops, q, { limit });
        expect(results.length).toBeLessThanOrEqual(limit);
        expect(total).toBeGreaterThanOrEqual(results.length);
        const words = normalize(q).split(" ").filter(Boolean);
        for (const s of results) for (const w of words) expect(normalize(s.name)).toContain(w);
      }),
    );
  });

  it("never throws on arbitrary queries", () => {
    fc.assert(
      fc.property(fc.array(stopArb, { maxLength: 10 }), anyText, (stops, q) => {
        searchStops(stops, q, { limit: 5, district: q });
        findLines([{ code: "500T", name: "A - B", fare: null, lengthKm: null, tripMinutes: null }], q, 5);
        normalizeLineCode(q);
        routeEnds(q);
      }),
    );
  });

  it("returns nearby stops sorted by distance and inside the radius", () => {
    fc.assert(
      fc.property(
        fc.array(stopArb, { maxLength: 40 }),
        fc.double({ min: 40.8, max: 41.5, noNaN: true }),
        fc.double({ min: 28, max: 29.9, noNaN: true }),
        fc.integer({ min: 50, max: 20_000 }),
        (stops, lat, lon, radiusM) => {
          const { results } = nearbyStops(stops, lat, lon, { radiusM, limit: 50 });
          for (let i = 0; i < results.length; i++) {
            expect(results[i]!.distanceM).toBeLessThanOrEqual(radiusM + 1);
            if (i) expect(results[i]!.distanceM).toBeGreaterThanOrEqual(results[i - 1]!.distanceM);
          }
        },
      ),
    );
  });
});

describe("SOAP encoding", () => {
  it("round-trips any JSON value through a SOAP envelope", () => {
    fc.assert(
      fc.property(fc.array(fc.jsonValue(), { minLength: 1, maxLength: 5 }), (value) => {
        expect(parseSoapJson("GetHat_json", soapResponse("GetHat_json", value))).toEqual(JSON.parse(JSON.stringify(value)));
      }),
    );
  });

  it("escapes any parameter so it reads back exactly and can't add XML elements", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        const xml = buildEnvelope("GetHat_json", { HatKodu: value });
        const inner = xml.split("<HatKodu>")[1]!.split("</HatKodu>")[0]!;
        expect(inner).not.toMatch(/[<>]/);
        expect(decodeXml(inner)).toBe(value);
      }),
    );
  });

  it("round-trips DataSet rows", () => {
    const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    fc.assert(
      fc.property(
        fc.array(fc.dictionary(fc.constantFrom("HATKODU", "YON", "DURAKADI", "SIRANO"), anyText), { maxLength: 5 }),
        (rows) => {
          const tables = rows
            .map((r) => `<Table>${Object.entries(r).map(([k, v]) => `<${k}>${escape(v)}</${k}>`).join("")}</Table>`)
            .join("");
          const xml = `<DurakDetay_GYYResult><NewDataSet xmlns="">${tables}</NewDataSet></DurakDetay_GYYResult>`;
          const parsed = parseDataSetRows(xml);
          expect(parsed).toEqual(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.trim()]))));
        },
      ),
    );
  });
});

describe("schedules", () => {
  it("shifting a service day to a later stop moves every time, across midnight too", () => {
    // A service day in İETT's listing order: a start time, then gaps, spanning under 20 h.
    const day = fc.tuple(fc.integer({ min: 0, max: 1439 }), fc.array(fc.integer({ min: 0, max: 90 }), { minLength: 1, maxLength: 40 }))
      .filter(([, gaps]) => gaps.reduce((a, b) => a + b, 0) <= 1200);
    fc.assert(
      fc.property(day, fc.integer({ min: 0, max: 180 }), dayType, ([start, gaps], shift, dt) => {
        let t = start;
        const minutes = [start, ...gaps.map((g) => (t += g))];
        const deps: Departure[] = minutes.map((m) => ({ direction: "G", dayType: dt, time: formatMinutes(m) }));
        const before = serviceDay(deps.map((d) => d.time));
        const after = serviceDay(shiftDepartures(deps, shift).map((d) => d.time));
        expect(after).toHaveLength(before.length);
        // Same gaps between buses, and the same first bus moved by `shift` (mod a day).
        expect(after.map((m) => m - after[0]!)).toEqual(before.map((m) => m - before[0]!));
        expect((((after[0]! - before[0]! - shift) % 1440) + 1440) % 1440).toBe(0);
        expect(after.at(-1)! - after[0]!).toBeLessThan(1440);
      }),
    );
  });


  it("orders any day's times as a strictly increasing service day under 48h", () => {
    fc.assert(
      fc.property(fc.array(hhmm, { maxLength: 60 }), (times) => {
        const day = serviceDay(times);
        expect(day.length).toBeLessThanOrEqual(times.length);
        for (let i = 0; i < day.length; i++) {
          expect(day[i]).toBeGreaterThanOrEqual(0);
          expect(day[i]).toBeLessThan(48 * 60);
          if (i) expect(day[i]).toBeGreaterThan(day[i - 1]!);
        }
      }),
    );
  });

  it("returns upcoming departures in order, never in the past, at most a day away", () => {
    const departure = fc.record({ direction: fc.constantFrom("G", "D"), dayType, time: hhmm }) as fc.Arbitrary<Departure>;
    const clock = fc.record({ dayType, previousDayType: dayType, minutes: fc.integer({ min: 0, max: 1439 }) }) as fc.Arbitrary<IstanbulClock>;
    fc.assert(
      fc.property(fc.array(departure, { maxLength: 80 }), clock, fc.integer({ min: 1, max: 20 }), (deps, now, count) => {
        const next = nextDepartures(deps, "G", now, count);
        expect(next.length).toBeLessThanOrEqual(count);
        for (let i = 0; i < next.length; i++) {
          expect(next[i]!.time).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
          expect(next[i]!.minutesUntil).toBeGreaterThanOrEqual(0);
          expect(next[i]!.minutesUntil).toBeLessThan(24 * 60);
          if (i) expect(next[i]!.minutesUntil).toBeGreaterThanOrEqual(next[i - 1]!.minutesUntil);
        }
      }),
    );
  });
});

describe("rate limiter", () => {
  it("never allows more than the limit within any window", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 10, max: 1000 }),
        fc.array(fc.integer({ min: 0, max: 300 }), { maxLength: 200 }),
        (limit, windowMs, gaps) => {
          let now = 0;
          const limiter = new RateLimiter(limit, windowMs, () => now);
          const granted: number[] = [];
          for (const gap of gaps) {
            now += gap;
            if (limiter.tryAcquire()) granted.push(now);
          }
          for (const t of granted) {
            expect(granted.filter((g) => g > t - windowMs && g <= t).length).toBeLessThanOrEqual(limit);
          }
        },
      ),
    );
  });
});

describe("geo", () => {
  const lat = fc.double({ min: -89, max: 89, noNaN: true });
  const lon = fc.double({ min: -179, max: 179, noNaN: true });

  it("is a proper distance: non-negative, symmetric, triangle inequality", () => {
    fc.assert(
      fc.property(lat, lon, lat, lon, lat, lon, (a1, o1, a2, o2, a3, o3) => {
        const ab = distanceMeters(a1, o1, a2, o2);
        expect(ab).toBeGreaterThanOrEqual(0);
        expect(ab).toBeCloseTo(distanceMeters(a2, o2, a1, o1), 3);
        expect(ab).toBeLessThanOrEqual(distanceMeters(a1, o1, a3, o3) + distanceMeters(a3, o3, a2, o2) + 1e-3);
        expect(ab).toBeLessThanOrEqual(Math.PI * 6_371_000 + 1);
      }),
    );
  });
});

describe("announcements", () => {
  const stopName = fc
    .string({ unit: fc.constantFrom(..."ABCÇDEFGĞHIİJKLMNOÖPRSŞTUÜVYZ0123456789 ./-"), minLength: 1, maxLength: 40 })
    .filter((s) => /[A-ZÇĞİÖŞÜ0-9]/.test(s.trim()));
  const suffixes = fc.tuple(fc.constantFrom("dan", "den", "tan", "ten"), fc.constantFrom("da", "de", "ta", "te"));
  const time = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }), fc.constantFrom(":", "."));

  it("reads the stop and time back from any cancellation in İETT's wording", () => {
    fc.assert(
      fc.property(stopName, suffixes, time, fc.boolean(), (name, [from, at], [h, m, sep], apostrophe) => {
        const q = apostrophe ? "'" : " ";
        const msg = `${name}${q}${from} Saat ${h}${sep}${String(m).padStart(2, "0")}${q}${at} hareket etmesi planlanan seferimiz yapilamayacaktir.`;
        const parsed = parseCancelledTrip(msg);
        expect(parsed).not.toBeNull();
        expect(parsed!.time).toBe(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
        expect(parsed!.from).toBe(name.trim());
      }),
    );
  });

  it("never throws, and stays fast, on arbitrary or adversarial messages", () => {
    const adversarial = fc.oneof(
      anyText,
      fc.integer({ min: 1, max: 5000 }).map((n) => "A ".repeat(n) + "dan Saat"),
      fc.integer({ min: 1, max: 5000 }).map((n) => "dan Saat 1".repeat(n)),
    );
    fc.assert(
      fc.property(adversarial, (msg) => {
        // Best of three: a GC pause or a busy CI runner can stall one call,
        // but slow (backtracking) parsing is slow every time.
        let fastest = Infinity;
        let parsed: ReturnType<typeof parseCancelledTrip> = null;
        for (let i = 0; i < 3; i++) {
          const start = performance.now();
          parsed = parseCancelledTrip(msg);
          fastest = Math.min(fastest, performance.now() - start);
        }
        expect(fastest).toBeLessThan(50);
        if (parsed) expect(parsed.time).toMatch(/^\d\d:\d\d$/);
      }),
    );
  });

  it("maps any record with a line and message, without throwing", () => {
    const field = fc.oneof(fc.constant(null), fc.constant(undefined), fc.integer(), anyText);
    fc.assert(
      fc.property(turkishish.filter((s) => s.trim() !== ""), anyText.filter((s) => s.trim() !== ""), field, field, field, (code, msg, hat, tip, saat) => {
        const a = toAnnouncement({ HATKODU: code, MESAJ: msg, HAT: hat, TIP: tip, GUNCELLEME_SAATI: saat } as never);
        expect(["trip", "notice"]).toContain(a.kind);
        expect(a.message).not.toMatch(/\s{2}/);
        if (a.recordedAt) expect(a.recordedAt).toMatch(/^\d\d:\d\d$/);
        if (a.kind === "notice") expect(a.cancelled).toBeNull();
      }),
    );
  });

  it("dedupe keeps exactly one record per line, kind and message, the latest recorded", () => {
    const ann = fc.record({
      line: fc.constantFrom("10", "10B", "500T"),
      lineName: fc.constant(null),
      kind: fc.constantFrom("trip" as const, "notice" as const),
      recordedAt: fc.option(hhmm, { nil: null }),
      message: fc.constantFrom("A", "B", "C"),
      cancelled: fc.constant(null),
    });
    fc.assert(
      fc.property(fc.array(ann, { maxLength: 40 }), (list: Announcement[]) => {
        const out = dedupeAnnouncements(list);
        const key = (a: Announcement) => `${a.line}|${a.kind}|${a.message}`;
        expect(new Set(out.map(key)).size).toBe(out.length);
        expect(new Set(out.map(key))).toEqual(new Set(list.map(key)));
        for (const kept of out) {
          const latest = list.filter((a) => key(a) === key(kept)).map((a) => a.recordedAt ?? "").sort().at(-1);
          expect(kept.recordedAt ?? "").toBe(latest);
        }
      }),
    );
  });
});

