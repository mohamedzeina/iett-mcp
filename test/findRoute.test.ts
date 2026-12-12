// find_route end to end, through a real MCP client, on a small made-up network:
// line A runs north along 101..105, line B runs east from 105 along 201..204.
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IettClient } from "../src/iett/client.js";
import { formatMinutes } from "../src/schedule.js";
import { createServer } from "../src/server.js";
import { rawLines, soapResponse } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00"); // a Monday

type Stop = { code: number; name: string; lat: number; lon: number };
// A zigzags a little between its ends (stops 2 and 3 are off to the east), so it's a few minutes slower than C.
const A: Stop[] = [101, 102, 103, 104, 105].map((code, i) => ({ code, name: `A${i + 1}`, lat: 41 + i * 0.01, lon: i === 1 || i === 2 ? 29.006 : 29 }));
// C runs straight from A's first stop to its fourth.
const C: Stop[] = [A[0]!, A[3]!];
const B: Stop[] = [A[4]!, ...[201, 202, 203, 204].map((code, j) => ({ code, name: `B${j + 1}`, lat: 41.04, lon: 29 + (j + 1) * 0.013 }))];

/** Every route, or with `only` the one line's, as İETT's DurakDetay_GYY answers. */
const networkXml = (only?: string) => {
  const rows = ([["A", A], ["B", B], ["C", C]] as const).filter(([line]) => !only || line === only).flatMap(([line, stops]) =>
    (stops as Stop[]).map((s, i) =>
      `<Table><HATKODU>${line}</HATKODU><YON>G</YON><SIRANO>${i + 1}</SIRANO><DURAKKODU>${s.code}</DURAKKODU><DURAKADI>${s.name}</DURAKADI>` +
      `<XKOORDINATI>${s.lon}</XKOORDINATI><YKOORDINATI>${s.lat}</YKOORDINATI><ILCEADI>Test</ILCEADI></Table>`,
    ),
  );
  return '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><DurakDetay_GYYResponse xmlns="http://tempuri.org/"><DurakDetay_GYYResult>' +
    `<NewDataSet xmlns="">${rows.join("")}</NewDataSet></DurakDetay_GYYResult></DurakDetay_GYYResponse></soap:Body></soap:Envelope>`;
};
const rawStops = [...A, ...B.slice(1)].map((s) => ({
  SDURAKKODU: s.code, SDURAKADI: s.name, KOORDINAT: `POINT (${s.lon} ${s.lat})`, ILCEADI: "Test", SYON: null, AKILLI: null, FIZIKI: null, DURAK_TIPI: null, ENGELLIKULLANIM: null,
}));

/** Weekday G departures from `from` to `to` (minutes) every `gap`. */
const every = (line: string, from: number, to: number, gap: number) => {
  const rows = [];
  for (let m = from; m <= to; m += gap) rows.push({ SHATKODU: line, HATADI: null, SGUZERAH: null, SYON: "G", SGUNTIPI: "I", DT: formatMinutes(m) });
  return rows;
};
const DEFAULT_TIMETABLES: Record<string, unknown[]> = {
  A: every("A", 5 * 60, 23 * 60, 10),
  // Hourly until 15:00, then nothing until every 4 minutes from 17:00: only someone
  // reaching the change around 16:15 or later should be told "every 4 min".
  B: [...every("B", 5 * 60, 15 * 60, 60), ...every("B", 17 * 60, 23 * 60, 4)],
};

function fakeIett(opts: { timetables?: Record<string, unknown[]>; timetable?: "down" | "hang"; listed?: string[]; announced?: string[] } = {}) {
  const timetables = opts.timetables ?? DEFAULT_TIMETABLES;
  const asked: string[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const op = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "").split("/").pop()!;
    const body = String(init?.body);
    asked.push(op);
    if (op === "DurakDetay_GYY") return new Response(networkXml(body.match(/<hat_kodu>(.*)<\/hat_kodu>/)?.[1] || undefined));
    if (op === "GetPlanlananSeferSaati_json") {
      if (opts.timetable === "down") return new Response("down", { status: 503 });
      if (opts.timetable === "hang") return new Promise<Response>(() => {});
      const code = body.match(/<HatKodu>(.*)<\/HatKodu>/)![1]!;
      return new Response(soapResponse(op, timetables[code] ?? []));
    }
    // Lines added to İETT's line list, without a trip time so every line keeps the same pace.
    const listedRows = (opts.listed ?? []).map((code) => ({ SHATKODU: code, SHATADI: `${code} ROUTE`, TARIFE: null, HAT_UZUNLUGU: null, SEFER_SURESI: null }));
    const announcements = (opts.announced ?? []).map((code) => ({ HATKODU: code, HAT: null, TIP: "Günlük", GUNCELLEME_SAATI: null, MESAJ: "ARAÇLARIMIZ GÜZERGAH DISINA ÇIKACAKTIR." }));
    const data = op === "GetDurak_json" ? rawStops : op === "GetHat_json" ? [...rawLines, ...listedRows] : op === "GetDuyurular_json" ? announcements : [];
    return new Response(soapResponse(op, data));
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function callTool(fetchImpl: typeof fetch, name: string, args: Record<string, unknown>, now = NOW) {
  const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }), { now: () => now });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup = () => Promise.all([client.close(), server.close()]);
  const r = await client.callTool({ name, arguments: args });
  return { text: (r.content as { text: string }[])[0]!.text, data: r.structuredContent as Record<string, any>, isError: r.isError === true };
}
const findRoute = (fetchImpl: typeof fetch, from: string, to: string, now = NOW) => callTool(fetchImpl, "find_route", { from, to, live: 0 }, now);

const at = (s: Stop) => `${s.lat},${s.lon}`;

describe("find_route on a made-up network", () => {
  it("finds the direct bus and says how often it runs", async () => {
    const { text, data } = await findRoute(fakeIett({ listed: ["A"] }).fetch, at(A[0]!), at(A[3]!));
    expect(data.results[0]).toMatchObject({ changes: 0, line: "A", board: { code: 101 }, alight: { code: 104 }, everyMinutes: 10 });
    expect(text).toContain("Runs about every 10 min at this hour.");
  });

  it("finds the one-change route, and how often each bus runs when the rider gets to it", async () => {
    const { text, data } = await findRoute(fakeIett().fetch, at(A[0]!), at(B[4]!));
    expect(data).toMatchObject({ direct: 0, withChange: 1 });
    const [first, second] = data.results[0].legs;
    expect([first.line, first.board.code, first.alight.code, second.line, second.board.code, second.alight.code]).toEqual(["A", 101, 105, "B", 105, 204]);
    expect(data.results[0].sameStop).toBe(true);
    expect(first.everyMinutes).toBe(10);
    // At 15:55 B is hourly, but the rider reaches B ~20 minutes later, when it runs every 4 minutes.
    expect(first.rideMinutes).toBeGreaterThanOrEqual(15);
    expect(second.everyMinutes).toBe(4);
    expect(text).toContain("Runs A about every 10 min, B about every 4 min, so the wait at the change can be up to ~4 min.");
  });

  it("leaves frequency out when the timetable has nothing around then", async () => {
    const late = Date.parse("2026-11-30T03:00:00+03:00");
    const { text, data } = await findRoute(fakeIett().fetch, at(A[0]!), at(A[3]!), late);
    expect(data.results[0].everyMinutes).toBeNull();
    expect(text).not.toContain("Runs about every");
  });

  it("still answers when the timetable service is down", async () => {
    const { text, data, isError } = await findRoute(fakeIett({ timetable: "down" }).fetch, at(A[0]!), at(B[4]!));
    expect(isError).toBe(false);
    expect(data.results[0].legs.map((l: any) => l.everyMinutes)).toEqual([null, null]);
    expect(text).not.toContain("about every");
  });

  it("doesn't wait more than a few seconds for a timetable that never comes", async () => {
    const started = Date.now();
    const { data } = await findRoute(fakeIett({ timetable: "hang", listed: ["A"] }).fetch, at(A[0]!), at(A[3]!));
    expect(data.results[0]).toMatchObject({ line: "A", everyMinutes: null });
    expect(Date.now() - started).toBeLessThan(6000);
  }, 10_000);

  it("asks for each line's timetable once", async () => {
    const fake = fakeIett();
    await findRoute(fake.fetch, at(A[0]!), at(B[4]!));
    expect(fake.asked.filter((op) => op === "GetPlanlananSeferSaati_json")).toHaveLength(2);
  });
});

describe("get_timetable frequency", () => {
  it("says how often buses run around now, today only", async () => {
    const today = await callTool(fakeIett().fetch, "get_timetable", { line: "A" });
    expect(today.data.directions[0].everyMinutes).toBe(10);
    expect(today.text).toContain("Around now, a bus about every 10 min.");
    const weekday = await callTool(fakeIett().fetch, "get_timetable", { line: "A", day: "weekday" });
    expect(weekday.data.directions[0]).not.toHaveProperty("everyMinutes");
    expect(weekday.text).not.toContain("Around now");
  });

  it("says nothing when buses are too rare around now", async () => {
    const { data, text } = await callTool(fakeIett().fetch, "get_timetable", { line: "B" }); // hourly until 15:00, none until 17:00
    expect(data.directions[0].everyMinutes).toBeNull();
    expect(text).not.toContain("Around now");
  });
});

describe("holiday warnings", () => {
  const holiday = Date.parse("2026-10-29T15:55:00+03:00"); // Republic Day, a Thursday

  it("get_timetable warns that today's regular timetable may not be running", async () => {
    const { text, data } = await callTool(fakeIett().fetch, "get_timetable", { line: "A" }, holiday);
    expect(text).toContain("Today is Republic Day, a public holiday.");
    expect(data.holiday).toMatch(/Republic Day/);
    const normal = await callTool(fakeIett().fetch, "get_timetable", { line: "A" });
    expect(normal.text).not.toContain("public holiday");
    expect(normal.data).not.toHaveProperty("holiday");
    const otherDay = await callTool(fakeIett().fetch, "get_timetable", { line: "A", day: "weekday" }, holiday);
    expect(otherDay.text).not.toContain("public holiday"); // asked for a day type, not today
  });

  it("find_route warns when it shows frequencies from the regular timetable", async () => {
    const { data } = await findRoute(fakeIett({ listed: ["A"] }).fetch, at(A[0]!), at(A[3]!), holiday);
    expect(data.results[0].everyMinutes).toBe(10);
    expect(data.note).toContain("How often buses run: Today is Republic Day");
    const noFrequency = await findRoute(fakeIett({ timetable: "down" }).fetch, at(A[0]!), at(A[3]!), holiday);
    expect(noFrequency.data.note).not.toContain("Republic Day");
  });
});

describe("lines missing from İETT's line list", () => {
  const route = (fake: ReturnType<typeof fakeIett>) => findRoute(fake.fetch, at(A[0]!), at(A[3]!));

  it("flag an option on such a line as possibly not running", async () => {
    const { text, data } = await route(fakeIett());
    const a = data.results.find((r: any) => r.line === "A");
    expect(a.unverified).toBe(true);
    expect(text).toContain("Note: A isn't in İETT's line list and has no timetable, so it may not be running.");
  });

  it("rank below a listed line unless clearly faster", async () => {
    // C is a few minutes faster than A, but only A is listed: A comes first.
    const { data, text } = await route(fakeIett({ listed: ["A"] }));
    expect(data.results.map((r: any) => [r.line, r.unverified])).toEqual([["A", false], ["C", true]]);
    expect(data.results[1].score).toBeLessThan(data.results[0].score);
    expect(text).not.toContain("Note: A isn't");
    // With both unlisted, or C listed, the faster C is first.
    expect((await route(fakeIett())).data.results.map((r: any) => r.line)).toEqual(["C", "A"]);
    expect((await route(fakeIett({ listed: ["C"] }))).data.results.map((r: any) => r.line)).toEqual(["C", "A"]);
  });

  it("aren't flagged when İETT has an announcement for them today, since they run", async () => {
    const { data, text } = await route(fakeIett({ announced: ["A"] }));
    expect(data.results.find((r: any) => r.line === "A").unverified).toBe(false);
    expect(text).not.toContain("Note: A isn't");
  });

  it("flag each unlisted leg of a change", async () => {
    const { data, text } = await findRoute(fakeIett({ listed: ["A"] }).fetch, at(A[0]!), at(B[4]!));
    const [first, second] = data.results[0].legs;
    expect([first.unverified, second.unverified]).toEqual([false, true]);
    expect(text).toContain("Note: B isn't in İETT's line list");
  });

  it("are still offered when nothing listed goes there", async () => {
    const { data } = await route(fakeIett());
    expect(data.results.length).toBeGreaterThan(0);
    expect(data.results.every((r: any) => r.unverified)).toBe(true);
  });
});
