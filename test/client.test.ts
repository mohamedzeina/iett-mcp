import { describe, expect, it } from "vitest";
import { IettClient, toLine, toLineStops, toStop, type RawStop } from "../src/iett/client.js";
import { fakeIettFetch, rawStops } from "./helpers.js";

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
