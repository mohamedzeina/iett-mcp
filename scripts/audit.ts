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
import { HOLIDAYS_KNOWN_UNTIL } from "../src/schedule.js";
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

  // At a random stop partway along: the same buses, each later by the same sensible amount.
  const dir = route.directions[Math.floor(random() * route.directions.length)];
  if (dir && dir.stops.length > 2 && !/İETT has no timetable/.test(tt)) {
    const stop = dir.stops[1 + Math.floor(random() * (dir.stops.length - 2))]!;
    const plain = (await callFull("get_timetable", { line: line.code, day: "weekday" })).data.directions ?? [];
    const at = (await callFull("get_timetable", { line: line.code, day: "weekday", stop_code: stop.code })).data.directions ?? [];
    await pause();
    const p = plain.find((d: any) => d.direction === dir.direction);
    const a = at.find((d: any) => d.direction === dir.direction);
    if (p && !a) fail(`get_timetable ${line.code} at ${stop.code}: direction ${dir.direction} missing`);
    if (p && a) {
      const shift = a.atStop?.minutesFromStart;
      const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
      const later = (x: string, y: string) => (toMin(y) - toMin(x) + 1440) % 1440;
      if (!Number.isInteger(shift) || shift < 0 || shift > 240) fail(`get_timetable ${line.code} at ${stop.code}: ${shift} min from the first stop`);
      else if (a.count !== p.count) fail(`get_timetable ${line.code} at ${stop.code}: ${a.count} departures vs ${p.count}`);
      else if (p.count && (later(p.first, a.first) !== shift % 1440 || later(p.last, a.last) !== shift % 1440))
        fail(`get_timetable ${line.code} at ${stop.code}: first/last ${a.first}/${a.last} aren't ${p.first}/${p.last} + ${shift} min`);
      else note("timetable at a stop", `${line.code}+${shift}m`);
    }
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
    // Arrival estimates: whole minutes, zero for a bus at the stop, and nothing absurd.
    for (const bus of forDir?.approaching ?? []) {
      const eta = bus.etaMinutes;
      if (!Number.isInteger(eta) || eta < 0 || eta > 300) fail(`get_live_buses ${code}/${dir.direction}: ${bus.vehicle} has etaMinutes ${eta}`);
      if (bus.stopsAway === 0 && eta !== 0) fail(`get_live_buses ${code}: ${bus.vehicle} is at the stop but etaMinutes is ${eta}`);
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
  // Options with a change are checked in section 6; they show up here when the connecting line is unlisted.
  for (const o of (data.results ?? []).filter((r: any) => r.changes === 0)) {
    routeChecks++;
    if (o.everyMinutes != null) note("route frequency", `${o.line}:${o.everyMinutes}m`);
    if (o.unverified) note("route option on a line not in İETT's list (flagged)", o.line);
    if (o.unverified && lineSet.has(normalizeLineCode(o.line))) fail(`find_route ${o.line}: flagged, but it's in İETT's line list`);
    if (o.everyMinutes != null && (!Number.isInteger(o.everyMinutes) || o.everyMinutes < 1 || o.everyMinutes > 120))
      fail(`find_route ${o.line}: runs every ${o.everyMinutes} min`);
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

// 6. One change of bus: pick far-apart stops until some trips need a change, and check each
// option is a real trip: two different lines, each riding forward, a change within the walking
// limit, and both ends within walk_m.
const located = [...new Map(network.flatMap((r) => r.directions.flatMap((d) => d.stops)).filter((s) => s.lat != null).map((s) => [s.code, s])).values()];
let changeTrips = 0;
let changeOptions = 0;
for (let i = 0; i < 60 && changeTrips < 12; i++) {
  const [a, b] = [located[Math.floor(random() * located.length)]!, located[Math.floor(random() * located.length)]!];
  if (distanceMeters(a.lat!, a.lon!, b.lat!, b.lon!) < 3000) continue;
  const walk = 500;
  const { data } = await callFull("find_route", { from: `${a.lat},${a.lon}`, to: `${b.lat},${b.lon}`, walk_m: walk, live: 0, limit: 5 });
  if (!data.withChange) continue;
  changeTrips++;
  for (const o of data.results) {
    if (o.changes !== 1) continue;
    changeOptions++;
    const [x, y] = o.legs;
    if (x.line === y.line) fail(`find_route change: same line ${x.line} twice`);
    if (o.sameStop !== (x.alight.code === y.board.code)) fail(`find_route change ${x.line}>${y.line}: sameStop is wrong`);
    const walkOnly = distanceMeters(a.lat!, a.lon!, b.lat!, b.lon!) / 80;
    if (o.score >= walkOnly) fail(`find_route change ${x.line}>${y.line}: slower than walking`);
    for (const leg of [x, y]) {
      if (leg.everyMinutes != null && (!Number.isInteger(leg.everyMinutes) || leg.everyMinutes < 1 || leg.everyMinutes > 120))
        fail(`find_route change ${leg.line}: runs every ${leg.everyMinutes} min`);
      const d = byLine.get(leg.line)?.directions.find((q) => q.direction === leg.direction);
      if (!d || d.stops[leg.board.stopNumber - 1]?.code !== leg.board.code || d.stops[leg.alight.stopNumber - 1]?.code !== leg.alight.code)
        fail(`find_route change ${leg.line}: stops don't match the route`);
      if (leg.alight.stopNumber <= leg.board.stopNumber) fail(`find_route change ${leg.line}: rides backwards`);
    }
    const gap = Math.round(distanceMeters(x.alight.lat, x.alight.lon, y.board.lat, y.board.lon));
    if (gap > 300 || Math.abs(gap - o.transferWalkM) > 2) fail(`find_route change ${x.line}>${y.line}: change walk ${o.transferWalkM} m, stops ${gap} m apart`);
    if (o.walkStartM > walk || o.walkEndM > walk) fail(`find_route change ${x.line}>${y.line}: walk over ${walk} m`);
    if (Math.abs(distanceMeters(b.lat!, b.lon!, y.alight.lat, y.alight.lon) - o.walkEndM) > 2) fail(`find_route change: end walk doesn't match`);
  }
  await pause();
}
console.log(`Checked ${changeOptions} one-change options across ${changeTrips} trips`);

// 7. Lines that run but are missing from İETT's line list must still work in the per-line tools.
const unlistedLines = network.filter((r) => !lineSet.has(normalizeLineCode(r.line)) && r.directions.length);
note("route-only lines (not in GetHat_json)", `${unlistedLines.length}: ${unlistedLines.slice(0, 15).map((r) => r.line).join(", ")}`);
for (const r of [...unlistedLines].sort(() => random() - 0.5).slice(0, 12)) {
  const st = await callFull("get_line_stops", { line: r.line.toLocaleLowerCase("tr-TR") });
  if (st.data.line !== r.line) fail(`get_line_stops ${r.line}: resolved to ${st.data.line ?? "nothing"}: ${st.text.slice(0, 120)}`);
  const li = await callFull("get_line_info", { line: r.line });
  if (!li.text.startsWith(`Line ${r.line}:`)) fail(`get_line_info ${r.line}: ${li.text.slice(0, 120)}`);
  const tt = await callFull("get_timetable", { line: r.line });
  if (/no İETT line with code/.test(tt.text)) fail(`get_timetable ${r.line}: line not found`);
  if (/İETT has no timetable/.test(tt.text)) note("route-only line without timetable", r.line);
  await pause();
}
console.log(`Checked ${Math.min(12, unlistedLines.length)} of ${unlistedLines.length} lines missing from İETT's line list`);

// 8. get_stop_lines must list every line direction through a stop, at the right position.
let stopChecks = 0;
for (let i = 0; i < 40; i++) {
  const r = network[Math.floor(random() * network.length)]!;
  const dir = r.directions[Math.floor(random() * r.directions.length)];
  if (!dir?.stops.length) continue;
  const code = dir.stops[Math.floor(random() * dir.stops.length)]!.code;
  const { data } = await callFull("get_stop_lines", { stop_code: code });
  const listed = [...(data.lines ?? []), ...(data.ending ?? [])];
  const expected = network.flatMap((x) => x.directions.filter((d) => d.stops.some((s) => s.code === code)).map((d) => ({ line: x.line, d })));
  if (listed.length !== expected.length) fail(`get_stop_lines ${code}: ${listed.length} directions listed, ${expected.length} pass the stop`);
  for (const { line, d } of expected) {
    const first = d.stops.findIndex((s) => s.code === code);
    const entry = listed.find((e: any) => e.line === line && e.direction === d.direction);
    if (!entry) { fail(`get_stop_lines ${code}: ${line}/${d.direction} missing`); continue; }
    if (entry.stopNumber !== first + 1) fail(`get_stop_lines ${code}: ${line} at stop ${entry.stopNumber}, route says ${first + 1}`);
    const ends = first === d.stops.length - 1;
    if (ends !== (data.ending ?? []).includes(entry)) fail(`get_stop_lines ${code}: ${line}/${d.direction} ending=${!ends}, expected ${ends}`);
  }
  stopChecks++;
}
console.log(`Checked get_stop_lines at ${stopChecks} stops`);

// Bayram dates are listed year by year; remind before the table runs out.
if (new Date().getFullYear() >= HOLIDAYS_KNOWN_UNTIL) {
  note("bayram dates", `listed only through ${HOLIDAYS_KNOWN_UNTIL}: add ${HOLIDAYS_KNOWN_UNTIL + 1} from Diyanet's calendar to BAYRAMS in src/schedule.ts`);
}

for (const [kind, items] of notes) console.log(`note: ${kind} (${items.length}): ${items.slice(0, 10).join(", ")}`);
await mcp.close();
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nAudit passed.");
