import { describe, expect, it } from "vitest";
import {
  dedupeAnnouncements,
  IettClient,
  parseCancelledTrip,
  parseIstanbulTime,
  toAnnouncement,
  toLine,
  toLineStops,
  toLiveBus,
  toStop,
  toTimetable,
  type RawStop,
} from "../src/iett/client.js";
import { fakeIettFetch, rawLive500T, rawStops, soapResponse } from "./helpers.js";

describe("toStop", () => {
  it("parses İETT's WKT coordinates and flags", () => {
    const s = toStop({
      SDURAKKODU: 106032,
      SDURAKADI: "İMRAHOR",
      KOORDINAT: "POINT (28.9269329999877 40.9960540005531)",
      ILCEADI: "Fatih",
      SYON: "YEDIKULE",
      AKILLI: "YOK",
      FIZIKI: "AÇIK",
      DURAK_TIPI: "İETTBAYRAK",
      ENGELLIKULLANIM: "Uygun",
    });
    expect(s).toMatchObject({ code: 106032, district: "Fatih", wheelchairAccessible: true, smartDisplay: false });
    expect(s.lat).toBeCloseTo(40.99605, 4);
    expect(s.lon).toBeCloseTo(28.92693, 4);
  });

  it("copes with missing coordinates", () => {
    const s = toStop({ ...(rawStops[0] as RawStop), KOORDINAT: null });
    expect(s.lat).toBeNull();
    expect(s.lon).toBeNull();
  });
});

describe("toLine", () => {
  it("rounds length and trip time for readability", () => {
    const l = toLine({ SHATKODU: "25G", SHATADI: "SARIYER - TAKSİM", TARIFE: "2 BİLETLİ", HAT_UZUNLUGU: 22.79974, SEFER_SURESI: 108.29 });
    expect(l).toEqual({ code: "25G", name: "SARIYER - TAKSİM", fare: "2 BİLETLİ", lengthKm: 22.8, tripMinutes: 108 });
  });
});

describe("IettClient caching", () => {
  it("downloads the stop list once and reuses it", async () => {
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch });
    const [a, b] = await Promise.all([client.getAllStops(), client.getAllStops()]);
    await client.getAllStops();
    expect(a).toBe(b);
    expect(fake.calls).toEqual(["GetDurak_json"]);
  });

  it("downloads again after the cache expires", async () => {
    let now = 0;
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, cacheTtlMs: 1000, now: () => now });
    await client.getAllLines();
    now = 1500;
    await client.getAllLines();
    expect(fake.calls).toEqual(["GetHat_json", "GetHat_json"]);
  });

  it("does not cache a failed download", async () => {
    let fail = true;
    const fake = fakeIettFetch();
    const flaky = (async (url: string | URL | Request, init?: RequestInit) =>
      fail ? new Response("down", { status: 503 }) : fake.fetch(url, init)) as typeof fetch;
    const client = new IettClient({ fetch: flaky, retries: 0 });

    await expect(client.getAllLines()).rejects.toThrow(/HTTP 503/);
    fail = false;
    await expect(client.getAllLines()).resolves.toHaveLength(4);
  });

  it("keeps serving the old stop list when a refresh fails, retrying after a minute", async () => {
    let now = 0;
    let fail = false;
    const fake = fakeIettFetch();
    const flaky = (async (url: string | URL | Request, init?: RequestInit) =>
      fail ? new Response("down", { status: 503 }) : fake.fetch(url, init)) as typeof fetch;
    const client = new IettClient({ fetch: flaky, retries: 0, cacheTtlMs: 1000, now: () => now });

    const first = await client.getAllStops();
    fail = true;
    now = 1500; // expired, and İETT is down
    await expect(client.getAllStops()).resolves.toEqual(first);
    now = 30_000; // inside the minute: no new request
    await expect(client.getAllStops()).resolves.toEqual(first);
    expect(fake.calls).toEqual(["GetDurak_json"]);

    fail = false;
    now = 62_000; // after the minute: tries again and succeeds
    await client.getAllStops();
    expect(fake.calls).toEqual(["GetDurak_json", "GetDurak_json"]);
  });
});

describe("toLineStops", () => {
  it("groups by direction, outbound first, sorted by sequence", () => {
    const r = toLineStops("X1", [
      { YON: "D", SIRANO: "1", DURAKKODU: "3", DURAKADI: "B", XKOORDINATI: "29.1", YKOORDINATI: "41.1" },
      { YON: "G", SIRANO: "2", DURAKKODU: "2", DURAKADI: "B  STOP ", XKOORDINATI: "", YKOORDINATI: "" },
      { YON: "G", SIRANO: "1", DURAKKODU: "1", DURAKADI: "A", ILCEADI: "Fatih" },
    ]);
    expect(r.directions.map((d) => [d.direction, d.from, d.to])).toEqual([
      ["G", "A", "B STOP"],
      ["D", "B", "B"],
    ]);
    expect(r.directions[0]!.stops[0]).toEqual({ sequence: 1, code: 1, name: "A", district: "Fatih", lat: null, lon: null });
    expect(r.directions[1]!.stops[0]).toMatchObject({ lat: 41.1, lon: 29.1 });
  });
});

describe("IettClient.getLineStops", () => {
  it("returns both directions of a real line response", async () => {
    const client = new IettClient({ fetch: fakeIettFetch().fetch });
    const { directions } = await client.getLineStops("25G");
    expect(directions.map((d) => `${d.from} -> ${d.to}`)).toEqual(["SARIYER -> TAKSİM", "TAKSİM -> SARIYER"]);
    expect(directions[1]!.stops.map((s) => s.code)).toContain(113352); // Zincirlikuyu, toward Sarıyer
  });

  it("returns no directions for an unknown line", async () => {
    const client = new IettClient({ fetch: fakeIettFetch().fetch });
    await expect(client.getLineStops("NOPE")).resolves.toEqual({ line: "NOPE", directions: [] });
  });

  it("caches each line separately", async () => {
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch });
    await client.getLineStops("25G");
    await client.getLineStops("25G");
    await client.getLineStops("NOPE");
    expect(fake.calls).toEqual(["DurakDetay_GYY", "DurakDetay_GYY"]);
  });
});

describe("toLiveBus", () => {
  it("maps a real İETT vehicle record", () => {
    expect(toLiveBus(rawLive500T[0]!)).toEqual({
      vehicle: "C-418",
      line: "500T",
      direction: "D",
      destination: "ŞİFA SONDURAK",
      lat: 41.0829313333333,
      lon: 29.0090543333333,
      nearestStopCode: 301341,
      updatedAt: "2026-11-30T15:54:52+03:00",
    });
  });

  it("reads Istanbul local time as UTC+3", () => {
    expect(new Date(parseIstanbulTime("2026-11-30 15:54:52")!).toISOString()).toBe("2026-11-30T12:54:52.000Z");
    expect(parseIstanbulTime("not a date")).toBeNull();
    expect(parseIstanbulTime(null)).toBeNull();
  });
});

describe("IettClient.getLiveBuses", () => {
  it("fetches positions and caches them for 30 seconds", async () => {
    let now = 0;
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, now: () => now });
    expect(await client.getLiveBuses("500T")).toHaveLength(2);
    now = 29_000;
    await client.getLiveBuses("500T");
    now = 31_000;
    await client.getLiveBuses("500T");
    expect(fake.calls).toEqual(["GetHatOtoKonum_json", "GetHatOtoKonum_json"]);
  });

  it("stops calling İETT once the hourly budget is used", async () => {
    let now = 0;
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, now: () => now, liveRequestsPerHour: 2, liveCacheTtlMs: 0 });
    await client.getLiveBuses("500T");
    now = 10 * 60_000;
    await client.getLiveBuses("500T");
    now = 20 * 60_000;
    await expect(client.getLiveBuses("500T")).rejects.toThrow(/available again in about 40 minute/);
    expect(fake.calls).toHaveLength(2);

    now = 60 * 60_000 + 1; // the first request has left the window
    await expect(client.getLiveBuses("500T")).resolves.toHaveLength(2);
  });

  it("does not retry live requests, since each attempt costs quota", async () => {
    let calls = 0;
    const down = (async () => {
      calls++;
      return new Response("down", { status: 503 });
    }) as typeof fetch;
    const client = new IettClient({ fetch: down, retries: 3 });
    await expect(client.getLiveBuses("500T")).rejects.toThrow(/HTTP 503/);
    expect(calls).toBe(1);
  });
});

describe("toTimetable", () => {
  const row = { SHATKODU: "X1", HATADI: "A - B", SGUZERAH: "X1_G_D0", SYON: "G", SGUNTIPI: "I", DT: "08:00" };

  it("maps day types and keeps İETT's times", () => {
    const t = toTimetable("X1", [row, { ...row, SGUNTIPI: "C" }, { ...row, SGUNTIPI: "P", SYON: "D", DT: "00:20" }]);
    expect(t.departures).toEqual([
      { direction: "G", dayType: "weekday", time: "08:00" },
      { direction: "G", dayType: "saturday", time: "08:00" },
      { direction: "D", dayType: "sunday", time: "00:20" },
    ]);
  });

  it("drops duplicates from route variants and malformed rows", () => {
    const t = toTimetable("X1", [
      row,
      { ...row, SGUZERAH: "X1_G_D6074" },
      { ...row, DT: "25:00" },
      { ...row, DT: null },
      { ...row, SGUNTIPI: "?" },
    ]);
    expect(t.departures).toHaveLength(1);
  });
});

describe("IettClient.getTimetable", () => {
  it("fetches and caches a line's timetable", async () => {
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch });
    const t = await client.getTimetable("500T");
    await client.getTimetable("500T");
    expect(t.departures.filter((d) => d.direction === "G" && d.dayType === "weekday").map((d) => d.time)).toEqual([
      "04:10", "04:15", "04:20", "08:00", "08:10", "08:20", "21:10", "21:30", "21:50", "22:10", "22:30",
    ]);
    expect(fake.calls).toEqual(["GetPlanlananSeferSaati_json"]);
  });
});

describe("malformed İETT data", () => {
  const respond = (op: string, data: unknown) =>
    (async () => new Response(soapResponse(op, data))) as typeof fetch;

  it("skips malformed stops instead of failing the whole list", async () => {
    const data = [
      { SDURAKKODU: 1, SDURAKADI: null },
      { SDURAKKODU: "2", SDURAKADI: "CODE IS A STRING" },
      null,
      42,
      { SDURAKKODU: 3, SDURAKADI: "GOOD", KOORDINAT: 12345, ILCEADI: 7, ENGELLIKULLANIM: true },
    ];
    const stops = await new IettClient({ fetch: respond("GetDurak_json", data) }).getAllStops();
    expect(stops).toEqual([
      { code: 3, name: "GOOD", district: null, direction: null, lat: null, lon: null, wheelchairAccessible: null, smartDisplay: null },
    ]);
  });

  it("skips malformed lines and live buses", async () => {
    const lines = await new IettClient({
      fetch: respond("GetHat_json", [{ SHATKODU: "", SHATADI: "X" }, { SHATKODU: "1A", SHATADI: "A - B", HAT_UZUNLUGU: "12" }]),
    }).getAllLines();
    expect(lines).toEqual([{ code: "1A", name: "A - B", fare: null, lengthKm: null, tripMinutes: null }]);

    const buses = await new IettClient({
      fetch: respond("GetHatOtoKonum_json", [{ kapino: null, hatkodu: "1A" }, { kapino: "B-1", hatkodu: "1A", enlem: 41 }]),
    }).getLiveBuses("1A");
    expect(buses.map((b) => [b.vehicle, b.lat])).toEqual([["B-1", null]]);
  });

  it("doesn't cache an empty stop or line list", async () => {
    let empty = true;
    const fake = fakeIettFetch();
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const op = String((init?.headers as Record<string, string>).SOAPAction).replace(/"/g, "").split("/").pop()!;
      return empty ? new Response(soapResponse(op, [])) : fake.fetch(url, init);
    }) as typeof fetch;
    const client = new IettClient({ fetch: fetchImpl, retries: 0 });
    await expect(client.getAllStops()).rejects.toThrow("İETT returned no stops");
    await expect(client.getAllLines()).rejects.toThrow("İETT returned no bus lines");
    empty = false;
    await expect(client.getAllStops()).resolves.not.toHaveLength(0);
  });

  it("reports a clear error when İETT sends something other than a list", async () => {
    for (const data of [{ error: "x" }, "text", null]) {
      const client = new IettClient({ fetch: respond("GetDurak_json", data) });
      await expect(client.getAllStops()).rejects.toThrow("İETT returned data in an unexpected format.");
    }
    await expect(
      new IettClient({ fetch: respond("GetPlanlananSeferSaati_json", { rows: [] }) }).getTimetable("1A"),
    ).rejects.toThrow("unexpected format");
  });
});

describe("announcements", () => {
  it("maps a real trip cancellation, tidying spaces and reading the cancelled departure", () => {
    const a = toAnnouncement({
      HATKODU: "10",
      HAT: "Ü.EGT.ARS.HASTANESI - ATASEHIR / BOSTANCI",
      TIP: "Sefer",
      GUNCELLEME_SAATI: "Kayit Saati: 04:02",
      MESAJ: "BOSTANCI PERONLAR dan Saat 17:50 de hareket etmesi planlanan seferimiz  çesitli nedenlerle yapilamayacaktir.",
    });
    expect(a).toMatchObject({ line: "10", kind: "trip", recordedAt: "04:02", cancelled: { from: "BOSTANCI PERONLAR", time: "17:50" } });
    expect(a.message).not.toContain("  ");
  });

  it("treats Günlük and unknown types as notices, without a cancelled departure", () => {
    const base = { HATKODU: "10B", HAT: null, GUNCELLEME_SAATI: null, MESAJ: "RECEP PEKER CADDESI KAPALIDIR." };
    expect(toAnnouncement({ ...base, TIP: "Günlük" })).toMatchObject({ kind: "notice", recordedAt: null, cancelled: null });
    expect(toAnnouncement({ ...base, TIP: null }).kind).toBe("notice");
  });

  it("reads cancellations with other Turkish suffixes and time separators", () => {
    expect(parseCancelledTrip("KADIKÖY'den Saat 7.05'te hareket etmesi planlanan seferimiz yapilamayacaktir.")).toEqual({ from: "KADIKÖY", time: "07:05" });
    expect(parseCancelledTrip("Seferimiz iptal edilmistir.")).toBeNull();
  });

  it("keeps one copy of a repeated notice, the latest recorded", () => {
    const a = { line: "10B", lineName: null, kind: "notice" as const, message: "X", cancelled: null };
    const out = dedupeAnnouncements([{ ...a, recordedAt: "09:12" }, { ...a, recordedAt: "16:07" }, { ...a, line: "16", recordedAt: "01:00" }]);
    expect(out).toHaveLength(2);
    expect(out.find((x) => x.line === "10B")!.recordedAt).toBe("16:07");
  });

  it("fetches announcements once per 5 minutes", async () => {
    let now = 0;
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, now: () => now });
    expect(await client.getAnnouncements()).toHaveLength(9); // 10 rows, one repeat merged
    now = 4 * 60_000;
    await client.getAnnouncements();
    now = 6 * 60_000;
    await client.getAnnouncements();
    expect(fake.calls).toEqual(["GetDuyurular_json", "GetDuyurular_json"]);
  });

  it("skips malformed announcements and rejects a non-list response", async () => {
    const respond = (data: unknown) =>
      new IettClient({ fetch: (async () => new Response(soapResponse("GetDuyurular_json", data))) as typeof fetch, retries: 0 });
    const rows = [
      { HATKODU: "10", TIP: "Sefer", MESAJ: "A dan Saat 10:00 de hareket etmesi planlanan seferimiz yapilamayacaktir." },
      { HATKODU: null, MESAJ: "no line" },
      { HATKODU: "11", MESAJ: "   " },
      "not a record",
      { HATKODU: 12, MESAJ: 34 },
    ];
    const list = await respond(rows).getAnnouncements();
    expect(list.map((a) => a.line)).toEqual(["10"]);
    await expect(respond({ error: true }).getAnnouncements()).rejects.toThrow(/unexpected format/);
  });

  it("retries announcements after a failed download instead of caching the failure", async () => {
    let fail = true;
    const fake = fakeIettFetch();
    const flaky = (async (url: string | URL | Request, init?: RequestInit) =>
      fail ? new Response("down", { status: 503 }) : fake.fetch(url, init)) as typeof fetch;
    const client = new IettClient({ fetch: flaky, retries: 0 });
    await expect(client.getAnnouncements()).rejects.toThrow(/HTTP 503/);
    fail = false;
    await expect(client.getAnnouncements()).resolves.toHaveLength(9);
  });
});

