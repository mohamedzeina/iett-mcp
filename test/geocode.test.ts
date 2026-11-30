import { describe, expect, it } from "vitest";
import { GeocodeError, Geocoder, simplifyQuery, toPlaces, USER_AGENT } from "../src/geocode.js";

const place = { name: "Lounge 2 Halkalı", display_name: "Lounge 2 Halkalı, Atakent Mahallesi, Küçükçekmece", lat: "41.04", lon: "28.78", type: "residential" };

function recordingFetch(body: unknown = [place], status = 200) {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(url)), headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetch: fn, calls };
}

describe("toPlaces", () => {
  it("maps Nominatim records and skips ones without usable coordinates", () => {
    const places = toPlaces([place, { display_name: "No coords" }, { ...place, name: "", lat: "x" }, { ...place, name: "" }]);
    expect(places).toEqual([
      { name: "Lounge 2 Halkalı", address: place.display_name, lat: 41.04, lon: 28.78, type: "residential" },
      { name: "Lounge 2 Halkalı", address: place.display_name, lat: 41.04, lon: 28.78, type: "residential" },
    ]);
  });

  it("rejects a non-array response", () => {
    expect(() => toPlaces({ error: "x" })).toThrow(GeocodeError);
  });
});

describe("Geocoder", () => {
  it("asks Nominatim for Istanbul only, with an identifying User-Agent", async () => {
    const { fetch, calls } = recordingFetch();
    await new Geocoder({ fetch, minIntervalMs: 0 }).search("İstanbul Lounge 2", 5);
    const { url, headers } = calls[0]!;
    expect(url.origin + url.pathname).toBe("https://nominatim.openstreetmap.org/search");
    expect(url.searchParams.get("q")).toBe("İstanbul Lounge 2");
    expect(url.searchParams.get("countrycodes")).toBe("tr");
    expect(url.searchParams.get("bounded")).toBe("1");
    expect(url.searchParams.get("viewbox")).toBe("27.95,41.6,29.95,40.75");
    expect(headers["User-Agent"]).toBe(USER_AGENT);
  });

  it("caches results, ignoring case", async () => {
    const { fetch, calls } = recordingFetch();
    const g = new Geocoder({ fetch, minIntervalMs: 0 });
    await g.search("Kadıköy", 5);
    await g.search("KADIKÖY", 5);
    expect(calls).toHaveLength(1);
  });

  it("does not cache failures", async () => {
    let fail = true;
    const fn = (async () => (fail ? new Response("", { status: 400 }) : new Response("[]"))) as typeof fetch;
    const g = new Geocoder({ fetch: fn, minIntervalMs: 0 });
    await expect(g.search("taksim", 5)).rejects.toThrow(/HTTP 400/);
    fail = false;
    await expect(g.search("taksim", 5)).resolves.toEqual([]);
  });

  it("retries once after a timeout or server error, but not after a client error", async () => {
    const answers = (list: (() => Response)[]) => {
      let n = 0;
      const fn = (async () => list[n++]!()) as typeof fetch;
      return { fn, count: () => n };
    };
    const timeout = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const ok = () => new Response(JSON.stringify([place]));
    const a = answers([timeout, ok]);
    await expect(new Geocoder({ fetch: a.fn, minIntervalMs: 0 }).search("x", 1)).resolves.toHaveLength(1);
    expect(a.count()).toBe(2);
    const b = answers([() => new Response("", { status: 503 }), () => new Response("", { status: 503 })]);
    await expect(new Geocoder({ fetch: b.fn, minIntervalMs: 0 }).search("x", 1)).rejects.toThrow(/HTTP 503/);
    expect(b.count()).toBe(2);
    const c = answers([() => new Response("", { status: 429 }), ok]);
    await expect(new Geocoder({ fetch: c.fn, minIntervalMs: 0 }).search("x", 1)).rejects.toThrow(/rate limiting/);
    expect(c.count()).toBe(1);
  });

  it("spaces requests at least the minimum interval apart, even when called concurrently", async () => {
    let now = 0;
    const slept: number[] = [];
    const sentAt: number[] = [];
    const fn = (async () => {
      sentAt.push(now);
      return new Response("[]");
    }) as typeof fetch;
    const g = new Geocoder({
      fetch: fn,
      minIntervalMs: 1100,
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    await Promise.all([g.search("a", 5), g.search("b", 5), g.search("c", 5)]);
    expect(sentAt).toEqual([0, 1100, 2200]);
    expect(slept).toEqual([1100, 1100]);
  });

  it("explains rate limiting and network failures", async () => {
    await expect(new Geocoder({ fetch: recordingFetch([], 429).fetch, minIntervalMs: 0 }).search("x", 1)).rejects.toThrow(/rate limiting/);
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(new Geocoder({ fetch: down, minIntervalMs: 0 }).search("x", 1)).rejects.toThrow(/Could not reach.*fetch failed/);
  });
});

describe("simplifyQuery", () => {
  it("drops generic site words, ignoring case", () => {
    expect(simplifyQuery("İstanbul Lounge 2 Sitesi")).toBe("İstanbul Lounge 2");
    expect(simplifyQuery("Ağaoğlu My World EVLERİ")).toBe("Ağaoğlu My World");
  });

  it("returns null when there is nothing to drop or nothing would be left", () => {
    expect(simplifyQuery("Kadıköy")).toBeNull();
    expect(simplifyQuery("Sitesi")).toBeNull();
  });
});

describe("Geocoder.find", () => {
  it("retries without generic words when the exact query finds nothing", async () => {
    const queries: string[] = [];
    const fn = (async (url: string | URL | Request) => {
      const q = new URL(String(url)).searchParams.get("q")!;
      queries.push(q);
      return new Response(JSON.stringify(q.includes("Sitesi") ? [] : [place]));
    }) as typeof fetch;
    const found = await new Geocoder({ fetch: fn, minIntervalMs: 0 }).find("İstanbul Lounge 2 Sitesi", 5);
    expect(queries).toEqual(["İstanbul Lounge 2 Sitesi", "İstanbul Lounge 2"]);
    expect(found.query).toBe("İstanbul Lounge 2");
    expect(found.places).toHaveLength(1);
  });

  it("does not retry when the exact query matches", async () => {
    const { fetch, calls } = recordingFetch();
    await new Geocoder({ fetch, minIntervalMs: 0 }).find("Lounge 2 Sitesi", 5);
    expect(calls).toHaveLength(1);
  });
});
