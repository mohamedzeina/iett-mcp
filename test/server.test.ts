import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IettClient } from "../src/iett/client.js";
import { createServer } from "../src/server.js";
import { fakeIettFetch, rawLines, soapResponse } from "./helpers.js";
import { Geocoder } from "../src/geocode.js";

/** Connect a real MCP client to the server over an in-memory transport. */
const NOW = Date.parse("2026-11-30T15:55:00+03:00");

async function connect(fetchImpl: typeof fetch, geocoder?: Geocoder) {
  const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }), { now: () => NOW, geocoder });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("MCP server", () => {
  it("lists the tools as read-only", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["find_place", "find_route", "find_stops_near", "get_disruptions", "get_line_info", "get_line_stops", "get_live_buses", "get_stop_lines", "get_timetable", "search_stops"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("declares an output schema for every tool, open to new fields", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.outputSchema, t.name).toMatchObject({ type: "object" });
      // A closed schema would break clients the day a field is added.
      expect((t.outputSchema as { additionalProperties?: unknown }).additionalProperties, t.name).not.toBe(false);
    }
  });

  it("search_stops returns readable text and structured results", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("KADIKÖY (stop code 403031)");
    expect((result.structuredContent as { total: number }).total).toBeGreaterThan(0);
  });

  it("explains when nothing matches", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "atlantis" } });
    expect(textOf(result)).toMatch(/No İETT stops match "atlantis"/);
  });

  it("reports İETT outages as a tool error the model can explain", async () => {
    const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
    const { client, close } = await connect(down);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "taksim" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 503.*try again/);
  });

  it("search_stops explains queries with nothing to search for", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "🚌🚌" } });
    expect(textOf(result)).toContain("has no letters or digits");
  });

  it("rejects oversized text input", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    for (const [name, args] of [
      ["search_stops", { query: "a".repeat(10_000) }],
      ["get_line_info", { line: "5".repeat(101) }],
      ["get_timetable", { line: "500T", toward: "x".repeat(500) }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
  });

  it("rejects invalid input", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "k" } });
    expect(result.isError).toBe(true);
  });

  it("get_line_info looks up a line by code", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_info", arguments: { line: "25G" } });
    expect(textOf(result)).toContain("25G: SARIYER - TAKSİM | 22.8 km | ~108 min per trip");
  });

  it("get_line_info searches route names", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_info", arguments: { line: "tuzla levent" } });
    expect(textOf(result)).toContain("500T: TUZLA ŞİFA MAHALLESİ - 4. LEVENT METRO");
    expect((result.structuredContent as { exact: boolean }).exact).toBe(false);
  });

  it("get_line_stops lists stops in order for both directions", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "25g" } });
    const text = textOf(result);
    expect(text).toContain("Line 25G (SARIYER - TAKSİM)");
    expect(text).toContain("SARIYER → TAKSİM (6 stops):\n  1. SARIYER (stop code");
    expect(text).toContain("TAKSİM → SARIYER (6 stops):");
  });

  it("get_line_stops narrows to one direction with toward", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "25G", toward: "sariyer" } });
    const data = result.structuredContent as { directions: { to: string }[] };
    expect(data.directions.map((d) => d.to)).toEqual(["SARIYER"]);
    expect(textOf(result)).toContain("ZİNCİRLİKUYU (stop code 113352");
  });

  it("get_line_stops shows both directions when toward matches neither", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "25G", toward: "Kadıköy" } });
    expect(textOf(result)).toContain('No stop on this line matches "Kadıköy", so both directions are shown.');
    expect((result.structuredContent as { directions: unknown[] }).directions).toHaveLength(2);
  });

  it("finds lines missing from İETT's line list by asking for their stops", async () => {
    // 10B runs but isn't in GetHat_json; İETT still answers DurakDetay_GYY for it (served here from the 25G fixture).
    const base = fakeIettFetch();
    const fetch10B = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes("<hat_kodu>10B</hat_kodu>")) {
        return base.fetch(url, { ...init, body: String(init!.body).replace("10B", "25G") });
      }
      return base.fetch(url, init);
    }) as typeof fetch;
    const { client, close } = await connect(fetch10B);
    cleanup = close;
    const stops = await client.callTool({ name: "get_line_stops", arguments: { line: "10b" } });
    expect(textOf(stops)).toContain("Line 10B (SARIYER - TAKSİM)");
    const live = await client.callTool({ name: "get_live_buses", arguments: { line: "10B" } });
    expect(live.isError).toBeFalsy();
    expect(textOf(live)).toContain("Line 10B");
  });

  describe("get_stop_lines", () => {
    /** The fake İETT, with the all-routes download answered from the 25G fixture. */
    const withNetwork = () => {
      const base = fakeIettFetch();
      return (async (url: string | URL | Request, init?: RequestInit) =>
        base.fetch(url, { ...init, body: String(init?.body).replace("<hat_kodu></hat_kodu>", "<hat_kodu>25G</hat_kodu>") })) as typeof fetch;
    };

    it("lists the lines leaving a stop, with their direction", async () => {
      const { client, close } = await connect(withNetwork());
      cleanup = close;
      const result = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } });
      expect(textOf(result)).toContain("1 line(s) depart from here.");
      expect(textOf(result)).toContain("- 25G (SARIYER - TAKSİM), toward SARIYER | stop 5 of 6");
      expect(result.structuredContent).toMatchObject({ stop: 113352, total: 1, ending: [] });
    });

    it("separates lines that end at the stop", async () => {
      const { client, close } = await connect(withNetwork());
      cleanup = close;
      const result = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 117353 } });
      const data = result.structuredContent as { lines: { toward: string }[]; ending: { line: string }[] };
      expect(data.lines.map((l) => l.toward)).toEqual(["SARIYER"]);
      expect(data.ending.map((l) => l.line)).toEqual(["25G"]);
      expect(textOf(result)).toContain("Ending here (no onward ride):\n- 25G");
    });

    it("explains an unknown stop code", async () => {
      const { client, close } = await connect(withNetwork());
      cleanup = close;
      const result = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 999999 } });
      expect(textOf(result)).toContain("There is no İETT stop with code 999999.");
    });
  });

  it("get_line_stops suggests similar lines for an unknown code", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "500" } });
    expect(textOf(result)).toMatch(/no İETT line with code "500"\. Similar lines: 500T/);
  });

  it("get_line_stops explains when İETT has no stop data", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "500T" } });
    expect(textOf(result)).toContain("İETT has no stop data for line 500T");
  });

  it("get_live_buses shows buses on the route per direction", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const text = textOf(await client.callTool({ name: "get_live_buses", arguments: { line: "25g" } }));
    expect(text).toContain("Line 25G (SARIYER - TAKSİM): 3 bus(es) on the road.");
    expect(text).toContain("SARIYER → TAKSİM (1 bus):\n  - A-103: near YUSUF ZİYA STADI (stop 2 of 6), updated 20s ago");
    expect(text).toContain("TAKSİM → SARIYER (2 buses):\n  - A-102: near ZİNCİRLİKUYU (stop 5 of 6), updated 10s ago");
  });

  it("get_live_buses counts stops to a given stop", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_live_buses", arguments: { line: "25G", stop_code: 113352 } });
    const text = textOf(result);
    expect(text).toContain("Toward SARIYER, at ZİNCİRLİKUYU (stop 5 on the route):");
    expect(text).toContain("  - A-102: at the stop now (updated 10s ago)");
    // The fixture keeps only a few stops, so two of them span several km.
    expect(text).toContain("  - A-101: 2 stops away, about 12 min, near TRT İSTANBUL RADYOSU (updated 30s ago)");
    expect(text).toContain("Minutes are estimates");
    const data = result.structuredContent as { arrivals: { approaching: { vehicle: string; etaMinutes: number }[] }[] };
    expect(data.arrivals[0]!.approaching.map((b) => [b.vehicle, b.etaMinutes])).toEqual([["A-102", 0], ["A-101", 12]]);
  });

  it("get_live_buses says so when the line doesn't serve the stop", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_live_buses", arguments: { line: "25G", stop_code: 403031 } });
    expect(textOf(result)).toContain("Line 25G doesn't stop at stop 403031");
  });

  it("get_live_buses explains when no buses are tracked", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_live_buses", arguments: { line: "11C" } });
    expect(textOf(result)).toMatch(/no buses are reporting their position right now/);
  });

  it("find_stops_near lists the nearest stops with distance and walk time", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({
      name: "find_stops_near",
      arguments: { latitude: 41.0697, longitude: 29.0146, radius_m: 300 },
    });
    const text = textOf(result);
    expect(text).toMatch(/^2 stop\(s\) within 300 m, nearest first:/);
    expect(text).toMatch(/ZİNCİRLİKUYU \(stop code 113351\).*\| \d+ m \(~1 min walk\)/);
    expect((result.structuredContent as { results: { code: number }[] }).results[0]!.code).toBe(113351);
  });

  it("find_stops_near catches coordinates outside Istanbul", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "find_stops_near", arguments: { latitude: 29.0146, longitude: 41.0697 } });
    expect(textOf(result)).toMatch(/outside Istanbul.*aren't swapped/);
  });

  it("find_stops_near suggests a larger radius when nothing is close", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "find_stops_near", arguments: { latitude: 41.3, longitude: 28.3, radius_m: 100 } });
    expect(textOf(result)).toContain("No İETT stops within 100 m");
  });

  it("get_timetable shows today's next departures in Istanbul time", async () => {
    // NOW is Monday 15:55 in Istanbul. 500T has no stop fixture, so directions are labelled from the line name.
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const text = textOf(await client.callTool({ name: "get_timetable", arguments: { line: "500T", toward: "levent" } }));
    expect(text).toContain("From TUZLA ŞİFA MAHALLESİ toward 4. LEVENT METRO, weekdays:");
    expect(text).toContain("  11 departures, first 04:10, last 22:30.");
    // The fixture announces the 21:30 from TUZLA ŞİFA MAHALLESİ as cancelled.
    expect(text).toContain("  Cancelled today: 21:30 (İETT announcement).");
    expect(text).toContain("  Next: 21:10 (in 5h 15m), 21:30 (cancelled), 21:50 (in 5h 55m), 22:10 (in 6h 15m), 22:30 (in 6h 35m)");
    expect(text).not.toContain("toward TUZLA");
    // Only one direction is shown, so the note must not claim both are.
    expect(text).toContain('Toward "levent": matched by the line name');
    expect(text).not.toContain("both directions are shown");
  });

  it("get_live_buses reports a used-up quota without blaming an outage", async () => {
    const server = createServer(new IettClient({ fetch: fakeIettFetch().fetch, retries: 0, liveRequestsPerHour: 0 }), { now: () => NOW });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup = () => Promise.all([client.close(), server.close()]);
    const result = await client.callTool({ name: "get_live_buses", arguments: { line: "500T" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/available again in about \d+ minute/);
    expect(textOf(result)).not.toMatch(/temporarily down/);
  });

  it("get_timetable lists a whole day by hour, across midnight", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({
      name: "get_timetable",
      arguments: { line: "500T", day: "sunday", toward: "tuzla", full: true },
    });
    const text = textOf(result);
    expect(text).toContain("From 4. LEVENT METRO toward TUZLA ŞİFA MAHALLESİ, Sundays:");
    expect(text).toContain("first 05:50, last 00:30.");
    expect(text).toMatch(/    08: 00 10 20\n    23: 30 45\n    00: 00 15 30/);
    expect(text).not.toContain("Next:");
  });

  describe("get_timetable cancellations", () => {
    /** The fake İETT, with these announcements instead of the fixture's. */
    const withAnnouncements = (rows: unknown[] | "down") => {
      const base = fakeIettFetch().fetch;
      return (async (url: string | URL | Request, init?: RequestInit) => {
        const op = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "").split("/").pop();
        if (op === "GetDuyurular_json") return rows === "down" ? new Response("down", { status: 503 }) : new Response(soapResponse(op, rows));
        return base(url, init);
      }) as typeof fetch;
    };
    const trip = (from: string, time: string) => ({
      HATKODU: "500T",
      HAT: "TUZLA SIFA MAHALLESI - 4. LEVENT METRO",
      TIP: "Sefer",
      GUNCELLEME_SAATI: "Kayit Saati: 04:05",
      MESAJ: `${from} dan Saat ${time} de hareket etmesi planlanan seferimiz cesitli nedenlerle yapilamayacaktir.`,
    });
    const call = async (fetchImpl: typeof fetch, args: Record<string, unknown>) => {
      const { client, close } = await connect(fetchImpl);
      cleanup = close;
      const r = await client.callTool({ name: "get_timetable", arguments: { line: "500T", ...args } });
      return { text: textOf(r), data: r.structuredContent as { directions: { direction: string; cancelled: string[]; upcoming: { time: string; cancelled?: true }[] }[] } };
    };

    it("still lists the requested number of buses that run", async () => {
      const { data } = await call(withAnnouncements([trip("TUZLA SIFA MAHALLESI", "21:10"), trip("TUZLA SIFA MAHALLESI", "21:50")]), { toward: "levent", count: 2 });
      const g = data.directions[0]!;
      expect(g.cancelled).toEqual(["21:10", "21:50"]);
      expect(g.upcoming.map((u) => `${u.time}${u.cancelled ? "x" : ""}`)).toEqual(["21:10x", "21:30", "21:50x", "22:10"]);
    });

    it("matches the direction by its starting stop, so the other direction is untouched", async () => {
      const { data } = await call(withAnnouncements([trip("TUZLA SIFA MAHALLESI", "08:00")]), {});
      const byDir = Object.fromEntries(data.directions.map((d) => [d.direction, d.cancelled]));
      expect(byDir).toEqual({ G: ["08:00"], D: [] }); // both directions run an 08:00
    });

    it("notes cancellations on trips that start mid-route instead of dropping them", async () => {
      const { text, data } = await call(withAnnouncements([trip("B.SONDURAK", "21:30"), trip("TUZLA SIFA MAHALLESI", "12:34")]), {});
      expect(data.directions.every((d) => d.cancelled.length === 0)).toBe(true);
      expect(text).toContain("Also cancelled today, on trips that start partway along the route and aren't in this timetable: 21:30 from B.SONDURAK, 12:34 from TUZLA SIFA MAHALLESI.");
    });

    it("marks cancelled times in the full listing", async () => {
      const { text } = await call(withAnnouncements([trip("TUZLA SIFA MAHALLESI", "21:30")]), { toward: "levent", full: true });
      expect(text).toMatch(/    21: 10 30× 50/);
      expect(text).toContain("× marks a cancelled departure.");
    });

    it("only applies to today", async () => {
      const { text, data } = await call(withAnnouncements([trip("TUZLA SIFA MAHALLESI", "21:30")]), { day: "weekday", toward: "levent", full: true });
      expect(data.directions[0]!.cancelled).toEqual([]);
      expect(text).not.toMatch(/cancel|×/i);
    });

    it("shows the timetable when announcements are unavailable", async () => {
      const { text, data } = await call(withAnnouncements("down"), { toward: "levent" });
      expect(text).toContain("  Next: 21:10 (in 5h 15m), 21:30 (in 5h 35m)");
      expect(data.directions[0]!.cancelled).toEqual([]);
    });
  });

  it("get_timetable explains when İETT has no timetable", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_timetable", arguments: { line: "11C" } });
    expect(textOf(result)).toContain("İETT has no timetable for Line 11C");
  });

  it("get_timetable lists the outbound direction first", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const text = textOf(await client.callTool({ name: "get_timetable", arguments: { line: "500T" } }));
    expect(text.indexOf("toward 4. LEVENT METRO")).toBeLessThan(text.indexOf("toward TUZLA"));
  });

  // Some clients (Claude Code among them) show the model only structuredContent,
  // so guidance in the text must also be in the structured data.
  it.each([
    ["search_stops", { query: "atlantis" }],
    ["search_stops", { query: "🚌🚌" }],
    ["find_stops_near", { latitude: 29.01, longitude: 41.07 }],
    ["find_stops_near", { latitude: 41.3, longitude: 28.3, radius_m: 100 }],
    ["get_line_info", { line: "zzz" }],
    ["get_line_stops", { line: "500" }],
    ["get_line_stops", { line: "500T" }],
    ["get_live_buses", { line: "11C" }],
    ["get_live_buses", { line: "25G", stop_code: 403031 }],
    ["get_timetable", { line: "11C" }],
  ])("%s %j puts its guidance in structuredContent.message", async (name, args) => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name, arguments: args });
    expect((result.structuredContent as { message?: string }).message).toBe(textOf(result));
  });

  it("puts notes and caveats in structuredContent", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const stops = await client.callTool({ name: "get_line_stops", arguments: { line: "25G", toward: "Kadıköy" } });
    expect((stops.structuredContent as { note: string }).note).toBe('No stop on this line matches "Kadıköy", so both directions are shown.');
    const tt = await client.callTool({ name: "get_timetable", arguments: { line: "500T" } });
    expect((tt.structuredContent as { note: string }).note).toBe("Times are departures from the first stop.");
  });

  it("flags stale live positions in structuredContent", async () => {
    const late = createServer(new IettClient({ fetch: fakeIettFetch().fetch, retries: 0 }), { now: () => NOW + 10 * 60_000 });
    const client = new Client({ name: "t", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([late.connect(b), client.connect(a)]);
    cleanup = () => Promise.all([client.close(), late.close()]);
    const result = await client.callTool({ name: "get_live_buses", arguments: { line: "25G" } });
    const buses = (result.structuredContent as { directions: { buses: { stale: boolean }[] }[] }).directions.flatMap((d) => d.buses);
    expect(buses.length).toBeGreaterThan(0);
    expect(buses.every((b) => b.stale)).toBe(true);
    expect(textOf(result)).toContain("may be outdated");
  });

  it("toward matches a place along the route when no direction ends there", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    // Elmadağ is only on the Taksim → Sarıyer direction in the fixture.
    const result = await client.callTool({ name: "get_line_stops", arguments: { line: "25G", toward: "elmadag" } });
    const data = result.structuredContent as { directions: { to: string }[]; note: string };
    expect(data.directions.map((d) => d.to)).toEqual(["SARIYER"]);
    expect(data.note).toBe('Toward "elmadag": the direction that reaches ELMADAĞ at stop 2 of 6.');
  });

  describe("find_place", () => {
    const lounge = [
      { name: "Lounge 2 Halkalı", display_name: "Lounge 2 Halkalı, Atakent Mahallesi, Küçükçekmece, İstanbul, Türkiye", lat: "41.0400033", lon: "28.7807480", type: "residential" },
      { name: "Istanbul Lounge 1", display_name: "Istanbul Lounge 1, Atakent Mahallesi, Küçükçekmece, İstanbul, Türkiye", lat: "41.0400151", lon: "28.7650610", type: "residential" },
    ];
    const geocoderReturning = (body: unknown, status = 200) =>
      new Geocoder({ fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch, minIntervalMs: 0 });

    it("returns coordinates, best first, with attribution", async () => {
      const { client, close } = await connect(fakeIettFetch().fetch, geocoderReturning(lounge));
      cleanup = close;
      const result = await client.callTool({ name: "find_place", arguments: { query: "İstanbul Lounge 2" } });
      expect(result.isError).toBeFalsy();
      const text = textOf(result);
      expect(text).toContain("Lounge 2 Halkalı (residential)");
      expect(text).toContain("location: 41.04000, 28.78075");
      expect(text).toMatch(/1316 m from the first result/);
      expect(text).toContain("OpenStreetMap contributors");
      expect((result.structuredContent as { total: number }).total).toBe(2);
    });

    it("suggests what to try when nothing matches", async () => {
      const { client, close } = await connect(fakeIettFetch().fetch, geocoderReturning([]));
      cleanup = close;
      const result = await client.callTool({ name: "find_place", arguments: { query: "atlantis" } });
      expect((result.structuredContent as { message: string }).message).toMatch(/no place in Istanbul matching "atlantis".*coordinates/);
    });

    it("reports a geocoder outage as a tool error", async () => {
      const { client, close } = await connect(fakeIettFetch().fetch, geocoderReturning({}, 503));
      cleanup = close;
      const result = await client.callTool({ name: "find_place", arguments: { query: "taksim" } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/HTTP 503.*coordinates/);
    });
  });

  describe("get_disruptions", () => {
    const call = async (args: Record<string, unknown>) => {
      const { client, close } = await connect(fakeIettFetch().fetch);
      cleanup = close;
      const result = await client.callTool({ name: "get_disruptions", arguments: args });
      return { result, text: textOf(result), data: result.structuredContent as Record<string, any> };
    };

    it("summarizes everything, notices first", async () => {
      const { text, data } = await call({});
      expect(text).toContain("4 notice(s) and 5 cancelled trip(s) across 9 line(s)");
      expect(data.results[0].kind).toBe("notice");
      expect(data.results.at(-1).kind).toBe("trip");
    });

    it("filters by a known line and spells out the cancelled departure", async () => {
      const { text, data } = await call({ line: "500t" });
      expect(data.line).toBe("500T");
      expect(text).toContain("Cancelled: the 21:30 departure from TUZLA SIFA MAHALLESI");
    });

    it("finds lines missing from İETT's line list through the announcements", async () => {
      const { result, data } = await call({ line: "10b" });
      expect(result.isError).toBeFalsy();
      expect(data).toMatchObject({ line: "10B", total: 1 }); // the repeated notice is merged
      expect(data.results[0].recordedAt).toBe("16:07");
    });

    it("filters by a place named in the notice, ignoring accents", async () => {
      const { data } = await call({ query: "recep peker" });
      expect(data.results.map((a: { line: string }) => a.line)).toEqual(["10B"]);
    });

    it("filters by kind", async () => {
      const { data } = await call({ kind: "trip", limit: 2 });
      expect(data.total).toBe(5);
      expect(data.results).toHaveLength(2);
      expect(data.results.every((a: { kind: string }) => a.kind === "trip")).toBe(true);
    });

    it("says service is normal only when no filter could have hidden anything", async () => {
      const { data } = await call({ line: "25G" });
      expect(data.total).toBe(0);
      expect(data.message).toMatch(/İETT reports no current disruptions for line 25G/);
    });

    it("mentions announcements a filter left out instead of claiming service is normal", async () => {
      const { data } = await call({ line: "10B", kind: "trip" });
      expect(data.total).toBe(0);
      expect(data.message).not.toMatch(/no current disruptions|as scheduled/);
      expect(data.message).toMatch(/1 other announcement\(s\) for line 10B don't match/);
    });

    it("rejects a query with nothing to search for instead of matching everything", async () => {
      const { data } = await call({ query: "!!" });
      expect(data.total).toBe(0);
      expect(data.message).toMatch(/no letters or digits/);
    });

    it("names the query and kind in the summary when a line is also given", async () => {
      const { text } = await call({ line: "500T", query: "tuzla", kind: "trip" });
      expect(text).toContain('Announcements for line 500T (TUZLA ŞİFA MAHALLESİ - 4. LEVENT METRO) matching "tuzla", cancelled trips only: 0 notice(s) and 1');
    });

    it("lists notices first, then by line and departure time", async () => {
      const { data } = await call({ limit: 100 });
      const keys = data.results.map((a: { kind: string; line: string }) => `${a.kind}:${a.line}`);
      expect(keys).toEqual(["notice:10B", "notice:11ÜS", "notice:132", "notice:133F", "trip:10", "trip:11", "trip:11A", "trip:11Y", "trip:500T"]);
    });

    it("matches announcements whose line code is spelled without Turkish letters (92S for 92Ş)", async () => {
      const base = fakeIettFetch().fetch;
      const withLine = (async (url: string | URL | Request, init?: RequestInit) => {
        const op = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "").split("/").pop();
        if (op === "GetHat_json") return new Response(soapResponse(op, [...rawLines, { SHATKODU: "92Ş", SHATADI: "ŞİRİNEVLER - KÜÇÜKKÖY" }]));
        if (op === "GetDuyurular_json")
          return new Response(soapResponse(op, [{ HATKODU: "92S", HAT: "SIRINEVLER - KÜÇÜKKÖY", TIP: "Günlük", GUNCELLEME_SAATI: "Kayit Saati: 10:00", MESAJ: "YOL KAPALIDIR." }]));
        return base(url, init);
      }) as typeof fetch;
      const { client, close } = await connect(withLine);
      cleanup = close;
      for (const line of ["92Ş", "92S", "92s"]) {
        const r = await client.callTool({ name: "get_disruptions", arguments: { line } });
        expect((r.structuredContent as { line: string; total: number })).toMatchObject({ line: "92Ş", total: 1 });
      }
    });

    it("rejects a line that exists nowhere", async () => {
      const { text } = await call({ line: "ZZZ9" });
      expect(text).toMatch(/no İETT line with code "ZZZ9"/);
    });
  });
});
