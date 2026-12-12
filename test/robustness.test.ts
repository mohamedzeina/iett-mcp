import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IettClient } from "../src/iett/client.js";
import { createServer } from "../src/server.js";
import { fakeIettFetch } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00");

async function connect(fetchImpl: typeof fetch) {
  const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }), { now: () => NOW });
  const client = new Client({ name: "robustness", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

const text = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  (r.content as { text: string }[]).map((c) => c.text).join("\n");

describe("concurrency", () => {
  it("shares one download per list across many simultaneous calls on a cold cache", async () => {
    const fake = fakeIettFetch();
    const client = await connect(fake.fetch);
    const calls = [
      ...Array.from({ length: 10 }, () => client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } })),
      ...Array.from({ length: 10 }, () => client.callTool({ name: "get_line_info", arguments: { line: "500T" } })),
      ...Array.from({ length: 5 }, () => client.callTool({ name: "get_line_stops", arguments: { line: "25G" } })),
      ...Array.from({ length: 5 }, () => client.callTool({ name: "find_stops_near", arguments: { latitude: 41.07, longitude: 29.01 } })),
    ];
    const results = await Promise.all(calls);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(fake.calls.filter((c) => c === "GetDurak_json")).toHaveLength(1);
    expect(fake.calls.filter((c) => c === "GetHat_json")).toHaveLength(1);
    expect(fake.calls.filter((c) => c === "DurakDetay_GYY")).toHaveLength(1);
    await client.close();
  });
});

describe("recovery", () => {
  it("works again once İETT comes back, without a restart", async () => {
    let up = false;
    const fake = fakeIettFetch();
    const flaky = (async (url: string | URL | Request, init?: RequestInit) =>
      up ? fake.fetch(url, init) : new Response("<html>502 Bad Gateway</html>", { status: 502 })) as typeof fetch;
    const client = await connect(flaky);

    const down = await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } });
    expect(down.isError).toBe(true);
    expect(text(down)).toMatch(/HTTP 502/);

    up = true;
    const back = await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } });
    expect(back.isError).toBeFalsy();
    expect(text(back)).toContain("KADIKÖY");
    await client.close();
  });

  it("turns every kind of bad İETT response into a tool error, never a crash", async () => {
    const bodies = [
      "",
      "<html><body>Bakım çalışması</body></html>",
      "<?xml version='1.0'?><soap:Envelope><soap:Body><GetDurak_jsonResponse><GetDurak_jsonResult>[{\"SDURAKKODU\":1",
      "<soap:Envelope><soap:Body><soap:Fault><faultstring>Server was unable to process request.</faultstring></soap:Fault></soap:Body></soap:Envelope>",
      "\u0000\u0001\u0002 binary garbage",
    ];
    for (const body of bodies) {
      const client = await connect((async () => new Response(body)) as typeof fetch);
      const r = await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } });
      expect(r.isError, `body: ${JSON.stringify(body.slice(0, 40))}`).toBe(true);
      expect(text(r)).toMatch(/İETT/);
      await client.close();
    }
  });
});

describe("hostile and malformed arguments", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["search_stops", {}],
    ["search_stops", { query: 42 }],
    ["search_stops", { query: "kadikoy", limit: -1 }],
    ["search_stops", { query: "kadikoy", limit: 1e9 }],
    ["search_stops", { query: "kadikoy", limit: 2.5 }],
    ["get_line_info", { line: null }],
    ["get_line_stops", { line: ["25G"] }],
    ["get_live_buses", { line: "25G", stop_code: "113352" }],
    ["get_live_buses", { line: "25G", stop_code: -5 }],
    ["get_stop_lines", { stop_code: "113352" }],
    ["get_stop_lines", {}],
    ["find_stops_near", { latitude: "41", longitude: 29 }],
    ["find_stops_near", { latitude: 91, longitude: 29 }],
    ["find_stops_near", { latitude: 41, longitude: 29, radius_m: 1e7 }],
    ["get_timetable", { line: "500T", day: "monday" }],
    ["get_timetable", { line: "500T", full: "yes" }],
    ["get_disruptions", { kind: "everything" }],
    ["get_disruptions", { limit: 0 }],
    ["get_disruptions", { line: 500 }],
    ["find_route", { from: "Taksim" }],
    ["find_route", { from: "Taksim", to: "Kadıköy", walk_m: 5000 }],
    ["find_route", { from: "Taksim", to: "Kadıköy", live: 9 }],
  ];

  it.each(cases)("%s rejects %j and keeps serving", async (name, args) => {
    const client = await connect(fakeIettFetch().fetch);
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBe(true);
    // The server is still healthy after the bad call.
    const ok = await client.callTool({ name: "get_line_info", arguments: { line: "25G" } });
    expect(ok.isError).toBeFalsy();
    await client.close();
  });

  it("rejects calls to tools that don't exist", async () => {
    const client = await connect(fakeIettFetch().fetch);
    const r = await client.callTool({ name: "delete_everything", arguments: {} }).catch((e: Error) => e);
    expect(r instanceof Error ? r.message : JSON.stringify(r)).toMatch(/delete_everything|not found/i);
    await client.close();
  });

  it("treats injection-looking text as plain text", async () => {
    const client = await connect(fakeIettFetch().fetch);
    for (const query of ["</DurakKodu><x>", "'; DROP TABLE stops; --", "${process.exit()}", "<script>alert(1)</script>"]) {
      const r = await client.callTool({ name: "search_stops", arguments: { query } });
      expect(r.isError).toBeFalsy();
    }
    const r = await client.callTool({ name: "get_line_stops", arguments: { line: "</hat_kodu><hat_kodu>25G" } });
    expect(text(r)).toMatch(/no İETT line with code/);
    await client.close();
  });
});
