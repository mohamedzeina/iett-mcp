// Live audit: run every tool against a random sample of real İETT lines and
// check the answers are sane. Slower and broader than `npm run smoke`.
//
//   npm run audit -- [--lines 40] [--live 5] [--seed 42]
//
// Requests are sequential with a short pause to stay polite to İETT. Each
// live line costs 1 of the ~100 live requests İETT allows per hour.
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isInIstanbul } from "../src/geo.js";
import { IettClient } from "../src/iett/client.js";
import { normalizeLineCode } from "../src/search.js";
import { createServer } from "../src/server.js";

const { values } = parseArgs({
  options: {
    lines: { type: "string", default: "40" },
    live: { type: "string", default: "5" },
    seed: { type: "string", default: "42" },
  },
});

const iett = new IettClient();
const server = createServer(iett);
const mcp = new Client({ name: "audit", version: "1.0.0" });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(b), mcp.connect(a)]);

const failures: string[] = [];
const notes = new Map<string, string[]>();
const fail = (msg: string) => failures.push(msg);
const note = (kind: string, item: string) => notes.set(kind, [...(notes.get(kind) ?? []), item]);
const pause = () => new Promise((r) => setTimeout(r, 150));

async function callFull(name: string, args: Record<string, unknown>) {
  const r = await mcp.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
  if (r.isError) fail(`${name} ${JSON.stringify(args)} -> ${text.slice(0, 200)}`);
  return { text, data: (r.structuredContent ?? {}) as Record<string, any> };
}

const call = async (name: string, args: Record<string, unknown>) => (await callFull(name, args)).text;

// 1. Whole-dataset checks.
const [stops, lines] = await Promise.all([iett.getAllStops(), iett.getAllLines()]);
console.log(`Dataset: ${stops.length} stops, ${lines.length} lines`);
if (new Set(stops.map((s) => s.code)).size !== stops.length) fail("duplicate stop codes");
const outside = stops.filter((s) => s.lat != null && s.lon != null && !isInIstanbul(s.lat, s.lon));
if (outside.length) fail(`${outside.length} stops outside ISTANBUL_BOUNDS, e.g. ${outside[0]!.code}`);
const codes = new Map<string, string>();
for (const l of lines) {
  const key = normalizeLineCode(l.code);
  if (codes.has(key)) fail(`line codes ${codes.get(key)} and ${l.code} match the same input`);
  codes.set(key, l.code);
}

// 2. Per-line tool sweep.
let seed = Number(values.seed);
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const sample = [...lines].sort(() => random() - 0.5).slice(0, Number(values.lines));
for (const line of sample) {
  const info = await call("get_line_info", { line: line.code });
  if (!info.includes(`Line ${line.code}:`)) fail(`get_line_info ${line.code}: exact match not found`);

  const route = await iett.getLineStops(line.code);
  const stopsText = await call("get_line_stops", { line: line.code });
  await pause();
  if (route.directions.length === 0) note("no stop list", line.code);
  for (const d of route.directions) {
    if (d.from === d.to) note("loop line", line.code);
    if (!stopsText.includes(`(${d.stops.length} stops)`)) fail(`get_line_stops ${line.code}/${d.direction}: stop count missing`);
  }

  const tt = await call("get_timetable", { line: line.code, full: true });
  await pause();
  if (/İETT has no timetable/.test(tt)) note("no timetable", line.code);
  for (const m of tt.matchAll(/(\d+) departures, first (\d\d:\d\d), last (\d\d:\d\d)/g)) {
    if (Number(m[1]) <= 0) fail(`get_timetable ${line.code}: zero departures listed`);
  }
}
console.log(`Swept ${sample.length} lines through get_line_info, get_line_stops and get_timetable`);

// 3. Live sweep: busy lines first so there are buses to check.
const liveLines = ["500T", "15F", "34AS", "UK", "E-10", "HT11", "11ÜS", "76D"]
  .filter((c) => lines.some((l) => l.code === c))
  .slice(0, Number(values.live));
for (const code of liveLines) {
  const all = await callFull("get_live_buses", { line: code });
  if (all.data.unmatched?.length) note("unmatched live buses", `${code} (${all.data.unmatched.length})`);
  const route = await iett.getLineStops(code);
  for (const dir of route.directions) {
    const onDir = (all.data.directions ?? []).find((g: any) => g.direction === dir.direction);
    const placed = (onDir?.buses ?? []).filter((b: any) => b.stopNumber != null).length;
    if (placed === 0) continue;
    // Every bus on a direction is still heading to its final stop, so asking about
    // the terminal must list all of them. This is the case loop lines get wrong.
    const terminal = dir.stops[dir.stops.length - 1]!.code;
    const arrivals = await callFull("get_live_buses", { line: code, stop_code: terminal });
    const forDir = (arrivals.data.arrivals ?? []).find((x: any) => x.direction === dir.direction);
    const approaching = forDir?.approaching?.length ?? 0;
    if (approaching !== placed) {
      fail(`get_live_buses ${code}/${dir.direction}: ${placed} buses on the route but ${approaching} heading to terminal ${terminal}`);
    }
  }
  await pause();
}
console.log(`Checked live buses on ${liveLines.join(", ")}`);

// 4. Announcements: every trip cancellation should be read, and every line filter should find its own.
const { data: ann } = await callFull("get_disruptions", { limit: 100 });
const announcements = await iett.getAnnouncements();
const unread = announcements.filter((a) => a.kind === "trip" && !a.cancelled);
if (unread.length) fail(`get_disruptions: ${unread.length} cancelled trip(s) not parsed, e.g. "${unread[0]!.message}"`);
const annLines = [...new Set(announcements.map((a) => a.line))];
const lineSet = new Set(lines.map((l) => normalizeLineCode(l.code)));
const unlisted = annLines.filter((c) => !lineSet.has(normalizeLineCode(c)));
if (unlisted.length) note("announced line missing from İETT's line list", unlisted.join(", "));
for (const code of annLines) {
  const { data } = await callFull("get_disruptions", { line: code });
  if (normalizeLineCode(data.line ?? "") !== normalizeLineCode(code) || !data.total)
    fail(`get_disruptions line=${code}: found ${data.total ?? 0} for ${data.line}`);
}
console.log(`Checked ${ann.total} announcements on ${annLines.length} lines`);

for (const [kind, items] of notes) console.log(`note: ${kind} (${items.length}): ${items.slice(0, 10).join(", ")}`);
await mcp.close();
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nAudit passed.");
