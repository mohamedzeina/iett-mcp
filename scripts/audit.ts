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
import { distanceMeters, isInIstanbul } from "../src/geo.js";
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

// 5. Routes: pick two stops along a random line direction, so a direct bus is known to exist.
// Every option must board before it alights, in that direction, within the walk of each end,
// and the known line (or something no worse) must be found.
const network = await iett.getNetwork();
const byLine = new Map(network.map((r) => [r.line, r]));
let routeChecks = 0;
let tripsChecked = 0;
for (let i = 0; i < 30; i++) {
  const line = network[Math.floor(random() * network.length)]!;
  const dir = line.directions[Math.floor(random() * line.directions.length)]!;
  const located = dir.stops.filter((s) => s.lat != null && s.lon != null);
  if (located.length < 4) continue;
  const ai = Math.floor(random() * (located.length - 2));
  const bi = ai + 1 + Math.floor(random() * (located.length - ai - 1));
  const [a, b] = [located[ai]!, located[bi]!];
  const walk = 400;
  const { data } = await callFull("find_route", { from: `${a.lat},${a.lon}`, to: `${b.lat},${b.lon}`, walk_m: walk, live: 0, limit: 10 });
  tripsChecked++;
  const apart = distanceMeters(a.lat!, a.lon!, b.lat!, b.lon!);
  if (data.distanceM != null) {
    // "Within walking distance" is right only if the two points really are that close.
    if (apart > walk + 1) fail(`find_route: said walk for ${a.name} -> ${b.name}, but they are ${Math.round(apart)} m apart`);
    continue;
  }
  if (!data.total) fail(`find_route: nothing found between ${a.name} and ${b.name}, though ${line.line} connects them`);
  for (const o of data.results ?? []) {
    routeChecks++;
    const d = byLine.get(o.line)?.directions.find((x) => x.direction === o.direction);
    if (!d) { fail(`find_route: ${o.line}/${o.direction} not in network`); continue; }
    if (d.stops[o.board.stopNumber - 1]?.code !== o.board.code || d.stops[o.alight.stopNumber - 1]?.code !== o.alight.code)
      fail(`find_route ${o.line}: stop numbers don't match the route`);
    if (o.alight.stopNumber <= o.board.stopNumber) fail(`find_route ${o.line}: gets off before boarding`);
    if (o.board.walkM > walk || o.alight.walkM > walk) fail(`find_route ${o.line}: walk over ${walk} m`);
    if (o.board.lat != null && o.board.lon != null) {
      const dBoard = Math.round(distanceMeters(a.lat!, a.lon!, o.board.lat, o.board.lon));
      if (Math.abs(dBoard - o.board.walkM) > 2) fail(`find_route ${o.line}: board walk ${o.board.walkM} m but stop is ${dBoard} m away`);
    }
  }
  await pause();
}
console.log(`Checked ${routeChecks} route options across ${tripsChecked} trips along real lines`);

for (const [kind, items] of notes) console.log(`note: ${kind} (${items.length}): ${items.slice(0, 10).join(", ")}`);
await mcp.close();
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nAudit passed.");
