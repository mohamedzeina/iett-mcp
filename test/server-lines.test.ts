// End-to-end tests, through a real MCP client, for line lookup beyond İETT's
// line list, arrival times in get_live_buses, get_stop_lines and error logging.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IettClient } from "../src/iett/client.js";
import { createServer, withProgress, type ToolExtra } from "../src/server.js";
import { GeocodeError, type Geocoder } from "../src/geocode.js";
import { DEFAULT_MIN_PER_KM, minutesPerKm, routeKm } from "../src/route.js";
import { fakeIettFetch } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00");

/** One İETT request as the fake saw it: the operation and the line code or other parameter sent. */
type Sent = { op: string; body: string };

/**
 * The fixture-backed fake İETT, plus:
 * - `aliases`: line codes answered with another line's fixtures ({ "10B": "25G" }), for every per-line service;
 * - `network`: the line code the all-routes download reports for the 25G fixture (none: empty download);
 * - `fail`: operations that answer HTTP 503.
 */
function fakeIett(opts: { aliases?: Record<string, string>; network?: string; fail?: string[] } = {}) {
  const base = fakeIettFetch();
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    let body = String(init?.body ?? "");
    const op = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "").split("/").pop()!;
    sent.push({ op, body });
    if (opts.fail?.includes(op)) return new Response("down", { status: 503 });
    for (const [from, to] of Object.entries(opts.aliases ?? {})) {
      body = body.replace(`<hat_kodu>${from}</hat_kodu>`, `<hat_kodu>${to}</hat_kodu>`).replace(`<HatKodu>${from}</HatKodu>`, `<HatKodu>${to}</HatKodu>`);
    }
    if (op === "DurakDetay_GYY" && body.includes("<hat_kodu></hat_kodu>") && opts.network) {
      const res = await base.fetch(url, { ...init, body: body.replace("<hat_kodu></hat_kodu>", "<hat_kodu>25G</hat_kodu>") });
      return new Response((await res.text()).replaceAll("<HATKODU>25G</HATKODU>", `<HATKODU>${opts.network}</HATKODU>`), { status: 200 });
    }
    return base.fetch(url, { ...init, body });
  }) as typeof globalThis.fetch;
  /** Per-line stop requests sent for `code`. */
  const stopRequests = (code: string) => sent.filter((s) => s.op === "DurakDetay_GYY" && s.body.includes(`<hat_kodu>${code}</hat_kodu>`)).length;
  const networkRequests = () => stopRequests("");
  return { fetch, sent, stopRequests, networkRequests };
}

let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});

async function connect(fetchImpl: typeof fetch, geocoder?: Geocoder) {
  const iett = new IettClient({ fetch: fetchImpl, retries: 0 });
  const server = createServer(iett, { now: () => NOW, geocoder });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup = () => Promise.all([client.close(), server.close()]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
    return { text, data: r.structuredContent as Record<string, any>, isError: r.isError === true };
  };
  return { call, iett };
}

describe("lines missing from İETT's line list", () => {
  const tenB = () => fakeIett({ aliases: { "10B": "25G" } });

  it("get_line_stops, get_live_buses and get_timetable all find them", async () => {
    const fake = fakeIett({ aliases: { "10B": "25G" } });
    // Timetable rows come from the 500T fixture instead, so there are departures to show.
    const fetch = (async (url: string | URL | Request, init?: RequestInit) =>
      fake.fetch(url, { ...init, body: String(init?.body).replace("<HatKodu>10B</HatKodu></GetPlanlananSeferSaati_json>", "<HatKodu>500T</HatKodu></GetPlanlananSeferSaati_json>") })) as typeof globalThis.fetch;
    const { call } = await connect(fetch);
    const stops = await call("get_line_stops", { line: "10b" });
    expect(stops.text).toContain("Line 10B (SARIYER - TAKSİM)");
    expect(stops.data.line).toBe("10B");
    const live = await call("get_live_buses", { line: "10B" });
    expect(live.isError).toBe(false);
    expect(live.text).toContain("Line 10B (SARIYER - TAKSİM): 3 bus(es) on the road.");
    const tt = await call("get_timetable", { line: "10B", day: "weekday" });
    expect(tt.isError).toBe(false);
    expect(tt.text).toMatch(/Line 10B \(SARIYER - TAKSİM\)\n\nFrom SARIYER toward TAKSİM, weekdays:\n {2}\d+ departures/);
  });

  it("get_line_info answers for one, saying what it can't know", async () => {
    const { call } = await connect(tenB().fetch);
    const { text, data } = await call("get_line_info", { line: "10B" });
    expect(text).toContain("Line 10B:\n- 10B: SARIYER - TAKSİM");
    expect(text).toContain("length, trip time and fare are unknown");
    expect(data).toMatchObject({ exact: true, total: 1, results: [{ code: "10B", lengthKm: null, tripMinutes: null, fare: null }] });
  });

  it("get_line_info doesn't ask İETT when a name search already has results", async () => {
    const fake = tenB();
    const { call } = await connect(fake.fetch);
    const { data } = await call("get_line_info", { line: "sariyer" });
    expect(data.total).toBeGreaterThan(0);
    expect(fake.sent.filter((s) => s.op === "DurakDetay_GYY")).toHaveLength(0);
  });

  it("get_line_info still lists lines a code prefixes when the code itself isn't a line", async () => {
    const fake = tenB();
    const { call } = await connect(fake.fetch);
    const { text, data } = await call("get_line_info", { line: "500" });
    expect(data.exact).toBe(false);
    expect(text).toContain("500T");
    expect(fake.stopRequests("500")).toBe(1); // a code-like input is checked once
  });

  it("uppercases codes the Turkish way before asking İETT", async () => {
    const fake = tenB();
    const { call } = await connect(fake.fetch);
    await call("get_line_stops", { line: "78ş" });
    await call("get_line_stops", { line: "hi1" });
    expect(fake.stopRequests("78Ş")).toBe(1);
    expect(fake.stopRequests("Hİ1")).toBe(1);
  });

  it("asks İETT about an unknown code once, then answers from the cache", async () => {
    const fake = tenB();
    const { call } = await connect(fake.fetch);
    for (let i = 0; i < 3; i++) {
      const { text } = await call("get_line_stops", { line: "999X" });
      expect(text).toContain('There is no İETT line with code "999X"');
    }
    expect(fake.stopRequests("999X")).toBe(1);
  });

  it("never sends input that can't be a line code to İETT", async () => {
    const fake = tenB();
    const { call } = await connect(fake.fetch);
    for (const line of ["25G; DROP", "a b", "<x>", "../etc", "10B\n", "x".repeat(13), "🚌", "%00"]) {
      const { text, isError } = await call("get_line_stops", { line });
      if (line === "10B\n") expect(text).toContain("Line 10B"); // trimmed, so it's a real code
      else expect(isError || /no İETT line/.test(text)).toBe(true);
    }
    const asked = fake.sent.filter((s) => s.op === "DurakDetay_GYY").map((s) => s.body.match(/<hat_kodu>(.*)<\/hat_kodu>/)?.[1]);
    expect(asked).toEqual(["10B"]);
  });

  it("reports İETT being down instead of calling the line unknown", async () => {
    const { call } = await connect(fakeIett({ fail: ["DurakDetay_GYY"] }).fetch);
    const { text, isError } = await call("get_line_stops", { line: "10B" });
    expect(isError).toBe(true);
    expect(text).toMatch(/HTTP 503.*try again/);
  });

  it("uses the all-routes data when it's loaded, even if the line's own request comes back empty", async () => {
    const fake = fakeIett({ network: "NET1" });
    const { call } = await connect(fake.fetch);
    // Before the all-routes data is loaded, İETT's empty answer means no such line.
    expect((await call("get_line_stops", { line: "net1" })).text).toContain('no İETT line with code "net1"');
    await call("get_stop_lines", { stop_code: 113352 }); // loads it
    const { text, data } = await call("get_line_stops", { line: "net1" });
    expect(text).toContain("Line NET1 (SARIYER - TAKSİM)");
    expect(data.directions).toHaveLength(2);
  });
});

describe("get_live_buses arrival times", () => {
  /** Expected minutes from a bus's stop to the target, along a 25G direction, at `pace` minutes per km. */
  async function expectedEta(iett: IettClient, direction: string, fromStop: number, toStop: number, pace: number) {
    const dir = (await iett.getLineStops("25G")).directions.find((d) => d.direction === direction)!;
    const km = routeKm(dir);
    const i = dir.stops.findIndex((s) => s.code === fromStop);
    const j = dir.stops.findIndex((s) => s.code === toStop);
    return Math.round((km[j]! - km[i]!) * pace);
  }

  it("uses the line's own pace from its trip time", async () => {
    const { call, iett } = await connect(fakeIett().fetch);
    const { data } = await call("get_live_buses", { line: "25G", stop_code: 113352 });
    const pace = minutesPerKm(await iett.getLineStops("25G"), 108)!;
    const bus = data.arrivals[0].approaching.find((b: any) => b.vehicle === "A-101");
    expect(bus.etaMinutes).toBe(await expectedEta(iett, "D", 121212, 113352, pace));
    expect(bus.etaMinutes).toBeGreaterThan(0);
  });

  it("falls back to a typical pace for a line with no trip time", async () => {
    const { call, iett } = await connect(fakeIett({ aliases: { "10B": "25G" } }).fetch);
    const { data, text } = await call("get_live_buses", { line: "10B", stop_code: 113352 });
    const bus = data.arrivals[0].approaching.find((b: any) => b.vehicle === "A-101");
    expect(bus.etaMinutes).toBe(await expectedEta(iett, "D", 121212, 113352, DEFAULT_MIN_PER_KM));
    expect(text).toContain(`A-101: 2 stops away, about ${bus.etaMinutes} min`);
  });

  it("says nothing about minutes for a bus already at the stop", async () => {
    const { call } = await connect(fakeIett().fetch);
    const { text, data } = await call("get_live_buses", { line: "25G", stop_code: 113352 });
    expect(text).toContain("  - A-102: at the stop now (updated 10s ago)");
    expect(data.arrivals[0].approaching.find((b: any) => b.vehicle === "A-102").etaMinutes).toBe(0);
  });

  it("gives every approaching bus a time, nearest first, and leaves the list without stop_code unchanged", async () => {
    const { call } = await connect(fakeIett().fetch);
    const { data } = await call("get_live_buses", { line: "25G", stop_code: 117353 }); // TAKSİM: end of G, start of D
    for (const a of data.arrivals) {
      const etas = a.approaching.map((b: any) => b.etaMinutes);
      expect(etas.every((m: number) => Number.isInteger(m) && m >= 0)).toBe(true);
      expect([...etas].sort((x, y) => x - y)).toEqual(etas); // one direction, one clock: fewer stops is sooner
    }
    const plain = await call("get_live_buses", { line: "25G" });
    expect(JSON.stringify(plain.data)).not.toContain("etaMinutes");
    expect(plain.text).not.toContain("Minutes are estimates");
  });
});

describe("get_stop_lines", () => {
  it("lists one entry per direction through the stop, and names the stop", async () => {
    const { call } = await connect(fakeIett({ network: "25G" }).fetch);
    const { text, data } = await call("get_stop_lines", { stop_code: 121212 });
    expect(data).toMatchObject({ stop: 121212, name: "TRT İSTANBUL RADYOSU", total: 1 });
    expect(data.lines[0]).toMatchObject({ line: "25G", name: "SARIYER - TAKSİM", direction: "D", toward: "SARIYER", stopNumber: 3, totalStops: 6 });
    expect(text.startsWith("TRT İSTANBUL RADYOSU (stop 121212): 1 line(s) depart from here.")).toBe(true);
  });

  it("names lines missing from İETT's line list by code alone", async () => {
    const { call } = await connect(fakeIett({ network: "10B" }).fetch);
    const { text, data } = await call("get_stop_lines", { stop_code: 113352 });
    expect(data.lines[0]).toMatchObject({ line: "10B", name: null });
    expect(text).toContain("- 10B, toward SARIYER | stop 5 of 6");
  });

  it("says when a known stop has no lines, and when a code isn't a stop", async () => {
    const { call } = await connect(fakeIett({ network: "25G" }).fetch);
    const known = await call("get_stop_lines", { stop_code: 403031 }); // KADIKÖY, in the stop list but not on 25G
    expect(known.text).toContain("No İETT line serves KADIKÖY (stop 403031) right now.");
    expect(known.data).toMatchObject({ total: 0, lines: [], ending: [] });
    const unknown = await call("get_stop_lines", { stop_code: 999999 });
    expect(unknown.text).toContain("There is no İETT stop with code 999999.");
  });

  it("shares one all-routes download between concurrent calls", async () => {
    const fake = fakeIett({ network: "25G" });
    const { call } = await connect(fake.fetch);
    const results = await Promise.all([113352, 121212, 117353, 403031, 999999].map((stop_code) => call("get_stop_lines", { stop_code })));
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(fake.networkRequests()).toBe(1);
  });

  it("reports a failed download as an İETT error, and tries again on the next call", async () => {
    let down = true;
    const fake = fakeIett({ network: "25G" });
    const fetch = (async (url: string | URL | Request, init?: RequestInit) =>
      down && String(init?.body).includes("<hat_kodu></hat_kodu>") ? new Response("down", { status: 503 }) : fake.fetch(url, init)) as typeof globalThis.fetch;
    const { call } = await connect(fetch);
    const failed = await call("get_stop_lines", { stop_code: 113352 });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/HTTP 503.*try again/);
    down = false;
    expect((await call("get_stop_lines", { stop_code: 113352 })).data.total).toBe(1);
  });

  it("rejects stop codes that aren't positive whole numbers", async () => {
    const { call } = await connect(fakeIett({ network: "25G" }).fetch);
    for (const stop_code of [0, -1, 1.5, "113352", null]) {
      expect((await call("get_stop_lines", { stop_code })).isError).toBe(true);
    }
  });
});

describe("unexpected errors", () => {
  const throwing = (err: Error) => ({ find: async () => { throw err; } }) as unknown as Geocoder;

  it("are logged to stderr with their stack, and explained to the model", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bug = new TypeError("cannot read properties of undefined");
    const { call } = await connect(fakeIett().fetch, throwing(bug));
    const { text, isError } = await call("find_place", { query: "Taksim" });
    expect(isError).toBe(true);
    expect(text).toBe("Unexpected error: cannot read properties of undefined");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![1]).toBe(bug); // the error itself, so the stack is printed
  });

  it("but expected failures (İETT or OpenStreetMap down) are not logged", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { call } = await connect(fakeIett({ fail: ["GetDurak_json"] }).fetch, throwing(new GeocodeError("OSM is down.", true)));
    expect((await call("find_place", { query: "Taksim" })).text).toMatch(/OSM is down\. Try again shortly/);
    expect((await call("search_stops", { query: "Taksim" })).text).toMatch(/HTTP 503/);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("progress during the all-routes download", () => {
  /** The fake İETT with the all-routes download taking `delayMs`. */
  function slowNetwork(delayMs: number) {
    const fake = fakeIett({ network: "25G" });
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes("<hat_kodu></hat_kodu>")) await new Promise((r) => setTimeout(r, delayMs));
      return fake.fetch(url, init);
    }) as typeof globalThis.fetch;
    return { ...fake, fetch };
  }

  async function connectWithProgress(fetchImpl: typeof fetch, progressEveryMs: number) {
    const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }), { now: () => NOW, progressEveryMs });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    cleanup = () => Promise.all([client.close(), server.close()]);
    return client;
  }

  type Progress = { progress: number; message?: string };

  it("reports progress while downloading, counting up, then stops", async () => {
    const client = await connectWithProgress(slowNetwork(200).fetch, 30);
    const seen: Progress[] = [];
    const r = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } }, undefined, { onprogress: (p) => seen.push(p) });
    expect(r.isError).toBeFalsy();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.map((p) => p.progress)).toEqual(seen.map((_, i) => i + 1));
    expect(seen[0]!.message).toMatch(/Downloading every İETT route/);
    const count = seen.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(seen.length).toBe(count); // nothing after the result
  });

  it("keeps a client with a short timeout waiting, if it resets the timeout on progress", async () => {
    const client = await connectWithProgress(slowNetwork(400).fetch, 30);
    const r = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } }, undefined, {
      timeout: 150,
      resetTimeoutOnProgress: true,
      onprogress: () => {},
    });
    expect((r.structuredContent as { total: number }).total).toBe(1);
    // Without progress the same client gives up.
    const fresh = await connectWithProgress(slowNetwork(400).fetch, 10_000);
    await expect(fresh.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } }, undefined, { timeout: 150, resetTimeoutOnProgress: true, onprogress: () => {} }))
      .rejects.toThrow(/timed out/i);
  });

  it("sends nothing once the routes are loaded, even on a slow call, or when the client didn't ask", async () => {
    // Announcements take 200 ms, so find_route is slow for another reason than the routes.
    const slow = slowNetwork(150);
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String((init?.headers as Record<string, string>)["SOAPAction"]).includes("GetDuyurular_json")) await new Promise((r) => setTimeout(r, 200));
      return slow.fetch(url, init);
    }) as typeof globalThis.fetch;
    const client = await connectWithProgress(fetch, 30);
    const seen: Progress[] = [];
    await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } }); // no onprogress: no token
    await client.callTool({ name: "find_route", arguments: { from: "41.0369,28.9850", to: "41.0790,29.0120" } }, undefined, { onprogress: (p) => seen.push(p) });
    expect(seen).toEqual([]);
  });

  it("stops reporting when the download fails, and find_route reports too", async () => {
    const fake = fakeIett({ network: "25G" });
    const failing = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes("<hat_kodu></hat_kodu>")) {
        await new Promise((r) => setTimeout(r, 150));
        return new Response("down", { status: 503 });
      }
      return fake.fetch(url, init);
    }) as typeof globalThis.fetch;
    const client = await connectWithProgress(failing, 30);
    const seen: Progress[] = [];
    const r = await client.callTool({ name: "find_route", arguments: { from: "41.0369,28.9850", to: "41.0790,29.0120" } }, undefined, { onprogress: (p) => seen.push(p) });
    expect(r.isError).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    const count = seen.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.length).toBe(count);
  });
});

describe("withProgress", () => {
  /** A fake tool context recording every notification, including ones a real client would drop. */
  const recorder = (token: string | number | null = "t1") => {
    const sent: { progress: number; message?: string }[] = [];
    const extra: ToolExtra = { _meta: token === null ? {} : { progressToken: token }, sendNotification: async (n) => void sent.push(n.params) };
    return { extra, sent };
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("ticks while active, and never after the work ends", async () => {
    const { extra, sent } = recorder();
    expect(await withProgress(extra, 10, "busy", () => true, async () => (await wait(75), "done"))).toBe("done");
    const count = sent.length;
    expect(count).toBeGreaterThanOrEqual(4);
    expect(sent.map((p) => p.progress)).toEqual(sent.map((_, i) => i + 1));
    await wait(60);
    expect(sent.length).toBe(count);
  });

  it("stops after the work fails, and passes the failure on", async () => {
    const { extra, sent } = recorder();
    await expect(withProgress(extra, 10, "busy", () => true, async () => { await wait(40); throw new Error("İETT down"); })).rejects.toThrow("İETT down");
    const count = sent.length;
    await wait(60);
    expect(sent.length).toBe(count);
  });

  it("sends nothing while inactive, and resumes counting when active again", async () => {
    const { extra, sent } = recorder();
    let active = false;
    setTimeout(() => (active = true), 50);
    await withProgress(extra, 10, "busy", () => active, () => wait(100));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThanOrEqual(6); // only the second half
    expect(sent[0]!.progress).toBe(1);
  });

  it("sends nothing without a progress token, or for work quicker than one tick", async () => {
    const none = recorder(null);
    await withProgress(none.extra, 5, "busy", () => true, () => wait(40));
    expect(none.sent).toEqual([]);
    const quick = recorder("t");
    await withProgress(quick.extra, 50, "busy", () => true, () => wait(5));
    expect(quick.sent).toEqual([]);
    const zero = recorder(0); // 0 is a valid token
    await withProgress(zero.extra, 5, "busy", () => true, () => wait(40));
    expect(zero.sent.length).toBeGreaterThan(0);
  });

  it("isn't stopped by a client that can't take notifications", async () => {
    const extra: ToolExtra = { _meta: { progressToken: 1 }, sendNotification: () => Promise.reject(new Error("closed")) };
    await expect(withProgress(extra, 5, "busy", () => true, async () => (await wait(30), 42))).resolves.toBe(42);
  });
});

describe("get_timetable at a stop along the way", () => {
  // A made-up 500T route: six stops 0.009° of latitude (~1 km) apart, starting at the stop
  // the fixture's 21:30 cancellation leaves from. D runs the other way with its own codes.
  const names = ["TUZLA ŞİFA MAHALLESİ", "İKİ", "ÜÇ", "DÖRT", "BEŞ", "4. LEVENT METRO"];
  const row = (dir: string, seq: number, code: number, name: string, lat: number) =>
    `<Table><HATKODU>500T</HATKODU><YON>${dir}</YON><SIRANO>${seq}</SIRANO><DURAKKODU>${code}</DURAKKODU><DURAKADI>${name}</DURAKADI>` +
    `<XKOORDINATI>29.3</XKOORDINATI><YKOORDINATI>${lat}</YKOORDINATI><ILCEADI>Tuzla</ILCEADI></Table>`;
  const rows = [
    ...names.map((n, i) => row("G", i + 1, 9001 + i, n, 40.8 + i * 0.009)),
    ...[...names].reverse().map((n, i) => row("D", i + 1, 9106 - i, n, 40.8 + (5 - i) * 0.009)),
  ];
  const xml500T =
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><DurakDetay_GYYResponse xmlns="http://tempuri.org/"><DurakDetay_GYYResult>' +
    `<NewDataSet xmlns="">${rows.join("")}</NewDataSet></DurakDetay_GYYResult></DurakDetay_GYYResponse></soap:Body></soap:Envelope>`;
  const with500T = () => {
    const base = fakeIett();
    return (async (url: string | URL | Request, init?: RequestInit) =>
      String(init?.body).includes("<hat_kodu>500T</hat_kodu>") ? new Response(xml500T) : base.fetch(url, init)) as typeof globalThis.fetch;
  };
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const fmt = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  type Dir = { direction: string; first: string; last: string; count: number; byHour: string[]; cancelled: string[]; upcoming: { time: string; minutesUntil: number; cancelled?: true }[]; atStop?: { minutesFromStart: number; stopNumber: number } };

  async function setup() {
    const { call, iett } = await connect(with500T());
    const route = await iett.getLineStops("500T");
    const trip = (await iett.getAllLines()).find((l) => l.code === "500T")!.tripMinutes;
    const pace = minutesPerKm(route, trip)!;
    /** Expected minutes from the first stop to `code` on direction `dir`. */
    const offset = (dir: string, code: number) => {
      const d = route.directions.find((x) => x.direction === dir)!;
      return Math.round(routeKm(d)[d.stops.findIndex((s) => s.code === code)]! * pace);
    };
    const dirs = async (args: Record<string, unknown>) => (await call("get_timetable", { line: "500T", ...args })).data.directions as Dir[];
    return { call, offset, dirs };
  }

  it("moves every departure by the ride to the stop, and keeps only directions that pass it", async () => {
    const { offset, dirs } = await setup();
    const shift = offset("G", 9003);
    expect(shift).toBeGreaterThan(5);
    const [plain] = (await dirs({ day: "weekday", full: true })).filter((d) => d.direction === "G");
    const at = await dirs({ day: "weekday", full: true, stop_code: 9003 });
    expect(at.map((d) => d.direction)).toEqual(["G"]);
    expect(at[0]!.atStop).toMatchObject({ stopNumber: 3, minutesFromStart: shift });
    expect(at[0]!.count).toBe(plain!.count);
    expect(at[0]!.first).toBe(fmt(toMin(plain!.first) + shift));
    expect(at[0]!.last).toBe(fmt(toMin(plain!.last) + shift));
    const times = (d: Dir) => d.byHour.flatMap((h) => h.split(": ")[1]!.split(" ").map((m) => `${h.slice(0, 2)}:${m}`));
    expect(times(at[0]!)).toEqual(times(plain!).map((t) => fmt(toMin(t) + shift)));
  });

  it("carries a late evening across midnight", async () => {
    const { offset, dirs } = await setup();
    const shift = offset("D", 9102); // near the end of D, whose weekday service ends 00:00, 00:20
    const [at] = await dirs({ day: "weekday", stop_code: 9102 });
    expect(at!.direction).toBe("D");
    expect(at!.first).toBe(fmt(toMin("05:40") + shift));
    expect(at!.last).toBe(fmt(toMin("00:20") + shift)); // the last bus, after midnight, not the first
    expect(at!.count).toBe(12);
  });

  it("moves today's cancellations too, and the next buses listed still run", async () => {
    const { call, offset } = await setup();
    const shift = offset("G", 9003);
    const { text, data } = await call("get_timetable", { line: "500T", stop_code: 9003, count: 3 });
    const [g] = data.directions as Dir[];
    const cancelled = fmt(toMin("21:30") + shift);
    expect(g!.cancelled).toEqual([cancelled]);
    // NOW is 15:55 on a Monday: next are 21:10, 21:30 (cancelled), 21:50 and 22:10, each moved.
    expect(g!.upcoming.map((u) => [u.time, u.cancelled ?? false])).toEqual([
      [fmt(toMin("21:10") + shift), false],
      [cancelled, true],
      [fmt(toMin("21:50") + shift), false],
      [fmt(toMin("22:10") + shift), false],
    ]);
    expect(g!.upcoming[0]!.minutesUntil).toBe(toMin("21:10") + shift - toMin("15:55"));
    expect(text).toContain(`at ÜÇ (stop 3 of 6, about ${shift} min after leaving), weekdays:`);
    expect(text).toContain("Times at stop 9003 are estimates");
  });

  it("at the first stop, times are the timetable's own", async () => {
    const { call, dirs } = await setup();
    const [plain] = (await dirs({ day: "weekday" })).filter((d) => d.direction === "G");
    const [at] = await dirs({ day: "weekday", stop_code: 9001 });
    expect([at!.first, at!.last, at!.atStop!.minutesFromStart]).toEqual([plain!.first, plain!.last, 0]);
    expect((await call("get_timetable", { line: "500T", stop_code: 9001 })).text).toContain("at TUZLA ŞİFA MAHALLESİ (the first stop)");
  });

  it("explains a stop the line doesn't serve, or doesn't serve in the direction asked for", async () => {
    const { call } = await setup();
    const off = await call("get_timetable", { line: "500T", stop_code: 113352 });
    expect(off.text).toContain("Line 500T doesn't stop at stop 113352.");
    expect(off.text).toContain("get_stop_lines");
    expect(off.data.directions).toEqual([]);
    const wrongWay = await call("get_timetable", { line: "500T", stop_code: 9003, toward: "TUZLA" }); // 9003 is only on G, toward LEVENT
    expect(wrongWay.text).toContain('doesn\'t stop at stop 9003 heading toward "TUZLA"');
  });

  it("rejects stop codes that aren't positive whole numbers", async () => {
    const { call } = await setup();
    for (const stop_code of [0, -3, 2.5, "9003"]) expect((await call("get_timetable", { line: "500T", stop_code })).isError).toBe(true);
  });
});
