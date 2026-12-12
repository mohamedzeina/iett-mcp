/** find_route: direct buses and one-change routes between two places. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Line, type LineStops, type Stop } from "../iett/client.js";
import { RateLimitError } from "../iett/soap.js";
import { arrivalsAtStop } from "../live.js";
import { headwayAround, holidayWarning, istanbulClock } from "../schedule.js";
import { nearbyStops, normalizeLineCode } from "../search.js";
import { distanceMeters, isInIstanbul } from "../geo.js";
import type { Geocoder } from "../geocode.js";
import { normalize } from "../text.js";
import { distanceClock, findDirectRoutes, findTransferRoutes, minutesPerKm, PACE_RANGE, transferLinks, TRANSFER_PENALTY_MIN, TRANSFER_WALK_M, WALK_M_PER_MIN, type RouteOption, type TransferOption } from "../route.js";
import * as schemas from "../schemas.js";
import { MAX_TEXT, type ToolContext, formatAge, info, ok, safely, stopsAwayText, withinMs } from "./common.js";

/** A one-change route is shown next to direct buses only if it beats the best one by this much. */
const FASTER_BY_MIN = 10;
const FASTER_RATIO = 0.75;
/**
 * Added to the ranking of an option using a line missing from İETT's line list.
 * None of those (321 in Dec 2026) has a timetable, and a sample had no buses out
 * when listed lines did, so many may not run; a few do (İETT posts detours for
 * them). They're kept, flagged, and shown only when nothing listed is close.
 */
export const UNLISTED_PENALTY_MIN = 15;
const UNVERIFIED = (line: string) =>
  `Note: ${line} isn't in İETT's line list and has no timetable, so it may not be running. Check get_live_buses or get_disruptions for it before relying on it.`;
/** Extra candidates to fetch, so demoted options can be replaced by listed ones. */
const SPARE = 10;

const paceIndexes = new WeakMap<object, (line: LineStops) => number>();

/**
 * Each line's minutes per km from İETT's trip time, keyed by normalized code.
 * Lines without one (often those missing from GetHat_json, like airport and
 * express lines) use the median of the lines that have one. Cached per network.
 */
export function paceIndex(network: LineStops[], lines: Line[]): (line: LineStops) => number {
  const cached = paceIndexes.get(network);
  if (cached) return cached;
  const trip = new Map(lines.map((l) => [normalizeLineCode(l.code), l.tripMinutes]));
  const pace = new Map<string, number>();
  for (const r of network) {
    const p = minutesPerKm(r, trip.get(normalizeLineCode(r.line)));
    if (p != null) pace.set(normalizeLineCode(r.line), p);
  }
  const known = [...pace.values()].sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)]! : (PACE_RANGE.min + PACE_RANGE.max) / 2;
  const fn = (r: LineStops) => pace.get(normalizeLineCode(r.line)) ?? fallback;
  paceIndexes.set(network, fn);
  return fn;
}

/**
 * Group stops so that each is within `linkM` of another in its group
 * (single-link), biggest group first. Stops without coordinates form their own group.
 */
export function clusterStops<T extends Stop>(stops: T[], linkM: number): T[][] {
  const groups: T[][] = [];
  const left = [...stops];
  while (left.length) {
    const group = [left.pop()!];
    for (let i = 0; i < group.length; i++) {
      const a = group[i]!;
      for (let j = left.length - 1; j >= 0; j--) {
        const b = left[j]!;
        if (a.lat != null && a.lon != null && b.lat != null && b.lon != null && distanceMeters(a.lat, a.lon, b.lat, b.lon) <= linkM) {
          group.push(b);
          left.splice(j, 1);
        }
      }
    }
    groups.push(group);
  }
  return groups.sort((a, b) => b.length - a.length);
}

/** One end of a trip, resolved to the stops a rider could use there. */
interface TripEnd {
  /** What the input was understood as, shown so the model can check it. */
  label: string;
  how: "stop code" | "coordinates" | "stop name" | "place search";
  stops: (Stop & { distanceM: number })[];
  /** Where the end is, when known; used to notice a trip short enough to walk. */
  point: { lat: number; lon: number } | null;
}

type ResolveResult = { end: TripEnd } | { error: string };

const COORDS = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

async function resolveTripEnd(
  input: string,
  radiusM: number,
  stops: Stop[],
  geocoder: Geocoder,
): Promise<ResolveResult> {
  // Every stop in range: a larger walk_m must widen the search (1500 m in the centre holds hundreds).
  const near = (lat: number, lon: number) => nearbyStops(stops, lat, lon, { radiusM, limit: Number.MAX_SAFE_INTEGER }).results;

  // A number that isn't a stop code falls through to the other readings (it may be a place name).
  const byCode = /^\d{4,7}$/.test(input) ? stops.find((s) => s.code === Number(input)) : undefined;
  if (byCode) {
    const label = `${byCode.name} (stop ${byCode.code}) and stops within ${radiusM} m`;
    if (byCode.lat == null || byCode.lon == null) return { end: { label, how: "stop code", stops: [{ ...byCode, distanceM: 0 }], point: null } };
    return { end: { label, how: "stop code", stops: near(byCode.lat, byCode.lon), point: { lat: byCode.lat, lon: byCode.lon } } };
  }

  const coords = input.match(COORDS);
  if (coords) {
    const [lat, lon] = [Number(coords[1]), Number(coords[2])];
    if (!isInIstanbul(lat, lon)) {
      return { error: `(${lat}, ${lon}) is outside Istanbul. Check the coordinates, and that latitude comes first.` };
    }
    return { end: { label: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, how: "coordinates", stops: near(lat, lon), point: { lat, lon } } };
  }

  // Hubs are usually named like their stops ("Halkalı Marmaray", "Kadıköy"): use those stops as they are.
  const key = normalize(input);
  const sameName = stops.filter((s) => normalize(s.name) === key);
  // Some names repeat far apart (14 stops are named KADIKÖY, out to Şile): use the biggest
  // group of nearby ones, the place people usually mean, and say the others exist.
  const groups = clusterStops(sameName, 1500);
  const named = groups[0] ?? [];
  const elsewhere = sameName.length - named.length;
  if (named.length) {
    // Plus stops within walking distance of them: a line may use a differently named stop next door.
    const best = new Map<number, Stop & { distanceM: number }>();
    for (const n of named) {
      best.set(n.code, { ...n, distanceM: 0 });
      if (n.lat == null || n.lon == null) continue;
      for (const s of near(n.lat, n.lon)) {
        const seen = best.get(s.code);
        if (!seen || s.distanceM < seen.distanceM) best.set(s.code, s);
      }
    }
    const list = [...best.values()].sort((a, b) => a.distanceM - b.distanceM);
    const district = named.find((n) => n.district)?.district;
    const label =
      `stops named ${named[0]!.name}${district ? ` (${district})` : ""}` +
      (elsewhere ? `; ${elsewhere} more stop(s) elsewhere share this name, so name a district or street if this isn't the right one` : "");
    const anchor = named.find((n) => n.lat != null && n.lon != null);
    return { end: { label, how: "stop name", stops: list, point: anchor ? { lat: anchor.lat!, lon: anchor.lon! } : null } };
  }

  const { places } = await geocoder.find(input, 1);
  const place = places[0];
  if (!place) {
    const asCode = /^\d{4,7}$/.test(input) ? `There is no İETT stop with code ${input}, and no` : "Couldn't find";
    return { error: `${asCode} "${input}" as an İETT stop name or an Istanbul place. Try a nearby street, the neighbourhood, or coordinates.` };
  }
  const where = place.address.split(",").slice(0, 3).join(",").trim();
  return { end: { label: where, how: "place search", stops: near(place.lat, place.lon), point: { lat: place.lat, lon: place.lon } } };
}

export function registerFindRoute(server: McpServer, ctx: ToolContext): void {
  const { client, geocoder, now, whileDownloading } = ctx;

  server.registerTool(
    "find_route",
    {
      title: "Find direct İETT buses between two places",
      description:
        "Find İETT bus lines that go directly (no change of bus) from one place to another, with where to board, " +
        "where to get off, the walk at each end, and how far the nearest live bus is. 'from' and 'to' each accept " +
        "a place name or address (looked up like find_place), an İETT stop name ('Halkalı Marmaray'), a stop code, " +
        "or 'latitude,longitude'. Only buses heading the right way are returned. Check the resolved places in the " +
        "answer match what the user meant. The first call downloads every route and can take about 20 seconds. " +
        "When no line goes directly, or one change of bus is clearly faster than any direct line, it returns routes " +
        "with one change (same stop or a short walk apart); each result says whether it is direct. It never plans " +
        "two changes, and leaves out anything slower than walking.",
      inputSchema: {
        from: z.string().trim().min(2).max(MAX_TEXT).describe("Start: place, stop name, stop code or 'lat,lon'"),
        to: z.string().trim().min(2).max(MAX_TEXT).describe("Destination: place, stop name, stop code or 'lat,lon'"),
        walk_m: z.number().int().min(100).max(1500).default(500).describe("How far the user will walk at each end, in meters"),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum options to return"),
        live: z.number().int().min(0).max(5).default(3).describe("How many of the top options get live bus positions (each uses live-data quota)"),
      },
      outputSchema: schemas.findRouteOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ from, to, walk_m, limit, live }, extra) =>
      safely(() => whileDownloading(extra, async () => {
        // The route download is the slow part on a cold start (~14 s): start it now and resolve
        // both ends meanwhile, so bad input fails fast and place searches overlap the download.
        const networkP = client.getNetwork();
        networkP.catch(() => undefined); // awaited below; avoid an unhandled rejection if we return early
        // Disruptions are extra: don't fail or hold up the route for them.
        const announcementsP = withinMs(client.getAnnouncements().catch(() => null), 5000);
        const [stops, lines] = await Promise.all([client.getAllStops(), client.getAllLines()]);
        // One after the other: place searches share a 1 request/second limit anyway.
        const start = await resolveTripEnd(from, walk_m, stops, geocoder);
        if ("error" in start) return info(`Start: ${start.error}`, { total: 0, results: [] });
        const end = await resolveTripEnd(to, walk_m, stops, geocoder);
        if ("error" in end) return info(`Destination: ${end.error}`, { total: 0, results: [] });
        const ends = { from: { label: start.end.label, how: start.end.how }, to: { label: end.end.label, how: end.end.how } };
        const header = `From ${start.end.label} to ${end.end.label}`;

        const [p, q] = [start.end.point, end.end.point];
        const apart = p && q ? Math.round(distanceMeters(p.lat, p.lon, q.lat, q.lon)) : null;
        if (apart != null && apart <= walk_m) {
          return info(
            `${header}: the two places are about ${apart} m apart, within walking distance (~${Math.max(1, Math.round(apart / WALK_M_PER_MIN))} min). ` +
              "A bus isn't needed; if the user still wants one, try a smaller walk_m.",
            { ...ends, total: 0, distanceM: apart, results: [] },
          );
        }
        const [network, announcements] = await Promise.all([networkP, announcementsP]);

        if (!start.end.stops.length || !end.end.stops.length) {
          const which = !start.end.stops.length ? "start" : "destination";
          return info(`${header}: no İETT stops within ${walk_m} m of the ${which}. Try a larger walk_m (up to 1500).`, {
            ...ends,
            total: 0,
            results: [],
          });
        }

        const toEnd = (list: TripEnd["stops"]) => list.map((s) => ({ code: s.code, walkM: s.distanceM }));
        const clock = distanceClock(paceIndex(network, lines));
        const options = findDirectRoutes(network, toEnd(start.end.stops), toEnd(end.end.stops), limit + SPARE, clock);

        const names = new Map(lines.map((l) => [normalizeLineCode(l.code), l.name]));
        const routes = new Map(network.map((r) => [r.line, r]));
        const nameOf = (code: string) => names.get(normalizeLineCode(code)) ?? null;
        const disruptionsFor = (code: string) => {
          const key = normalizeLineCode(code);
          const notes = (announcements ?? []).filter((a) => normalizeLineCode(a.line) === key);
          return { notices: notes.filter((a) => a.kind === "notice").map((a) => a.message), cancelledTrips: notes.filter((a) => a.kind === "trip").length };
        };
        type NextBus = { vehicle: string; stopsAway: number; etaMinutes: number; ageSeconds: number | null; stale: boolean };
        /** Nearest live bus still heading to a boarding point (a stop number on one direction). */
        const liveFor = async (
          code: string,
          direction: string,
          board: { code: number; stopNumber: number },
        ): Promise<{ nextBus: NextBus | null; liveNote: string | null }> => {
          try {
            const buses = await client.getLiveBuses(code);
            const arrival = arrivalsAtStop(buses, routes.get(code)!, board.code, now()).find((a) => a.direction === direction);
            // Measure to this boarding point: on a line passing the stop twice, a bus already
            // past it would otherwise count toward the later pass.
            const bus = (arrival?.approaching ?? [])
              .filter((b) => b.stopNumber != null && b.stopNumber <= board.stopNumber)
              .map((b) => ({ ...b, stopsAway: board.stopNumber - b.stopNumber! }))
              .sort((a, b) => a.stopsAway - b.stopsAway)[0];
            if (!bus) return { nextBus: null, liveNote: "no tracked bus heading to this stop right now" };
            // Along the route, with the same clock as the ride.
            const route = routes.get(code)!;
            const t = clock(route, route.directions.find((d) => d.direction === direction)!);
            const etaMinutes = Math.round(t[board.stopNumber - 1]! - t[board.stopNumber - 1 - bus.stopsAway]!);
            return { nextBus: { vehicle: bus.vehicle, stopsAway: bus.stopsAway, etaMinutes, ageSeconds: bus.ageSeconds, stale: bus.stale }, liveNote: null };
          } catch (err) {
            return { nextBus: null, liveNote: err instanceof RateLimitError ? "live data quota used up" : "live data unavailable" };
          }
        };
        const walkText = (m: number) => (m === 0 ? "0 m walk" : `${m} m walk, ~${Math.max(1, Math.round(m / WALK_M_PER_MIN))} min`);
        const nextBusText = (b: NextBus) =>
          `${b.vehicle}, ${stopsAwayText(b.stopsAway)}${b.stopsAway === 0 ? "" : `, about ${Math.max(1, b.etaMinutes)} min`} (${formatAge(b.ageSeconds)})`;
        const disruptionLines = (code: string, d: ReturnType<typeof disruptionsFor>, prefix = "") => [
          ...d.notices.map((n) => `   ${prefix}Notice: ${n}`),
          ...(d.cancelledTrips ? [`   ${prefix}${d.cancelledTrips} cancelled trip(s) on ${code} today; see get_disruptions.`] : []),
        ];
        const estimate = "Minutes are estimates from each line's typical trip time in İETT's data; traffic changes them.";

        // A line is unverified when İETT's line list lacks it and nothing announced today shows it running.
        const listed = new Set(lines.map((l) => normalizeLineCode(l.code)));
        const announced = new Set((announcements ?? []).map((a) => normalizeLineCode(a.line)));
        const unverified = (code: string) => !listed.has(normalizeLineCode(code)) && !announced.has(normalizeLineCode(code));
        const rankDirect = (o: RouteOption) => o.score + (unverified(o.line) ? UNLISTED_PENALTY_MIN : 0);
        const rankChange = (t: TransferOption) => t.score + (t.legs.some((l) => unverified(l.line)) ? UNLISTED_PENALTY_MIN : 0);

        // Nothing slower than just walking the whole way.
        const walkAll = apart != null ? apart / WALK_M_PER_MIN : Infinity;
        const direct = options.filter((o) => o.score < walkAll).sort((a, b) => rankDirect(a) - rankDirect(b));
        // One change of bus: offered when there's no direct bus, or when it's clearly faster than the best one.
        const allChanges = findTransferRoutes(network, toEnd(start.end.stops), toEnd(end.end.stops), limit + SPARE, clock, transferLinks(network))
          .filter((t) => t.score < walkAll)
          .sort((a, b) => rankChange(a) - rankChange(b));
        const bestDirect = direct.length ? rankDirect(direct[0]!) : Infinity;
        const changes = direct.length
          ? allChanges.filter((t) => rankChange(t) + FASTER_BY_MIN <= bestDirect && rankChange(t) <= bestDirect * FASTER_RATIO).slice(0, 2)
          : allChanges;

        if (!direct.length && !changes.length) {
          if (options.length || allChanges.length) {
            return info(
              `${header}: the places are about ${apart} m apart; walking (~${Math.round(walkAll)} min) is about as fast as any bus here.`,
              { ...ends, total: 0, distanceM: apart, results: [] },
            );
          }
          return info(
            `${header}: no İETT bus route within ${walk_m} m of each end, even with one change of bus. ` +
              "Try a larger walk_m, or check find_stops_near at each end; the trip may need metro, Marmaray or a ferry.",
            { ...ends, total: 0, results: [] },
          );
        }

        type Item = { kind: "direct"; o: RouteOption } | { kind: "change"; t: TransferOption };
        const items: Item[] = [
          ...direct.map((o) => ({ kind: "direct" as const, o })),
          ...changes.map((t) => ({ kind: "change" as const, t })),
        ]
          .sort((a, b) => (a.kind === "direct" ? rankDirect(a.o) : rankChange(a.t)) - (b.kind === "direct" ? rankDirect(b.o) : rankChange(b.t)))
          .slice(0, limit);

        // How often each bus runs, from its timetable. Extra like disruptions: never fail or hold up the route for it.
        const codes = [...new Set(items.flatMap((it) => (it.kind === "direct" ? [it.o.line] : it.t.legs.map((l) => l.line))))];
        const timetables = new Map(
          await Promise.all(
            codes.map(async (code) => [code, await withinMs(client.getTimetable(code).catch(() => null), 4000)] as const),
          ),
        );
        const clockNow = istanbulClock(now());
        /** Minutes between buses on a line direction, `later` minutes from now. */
        const everyFor = (code: string, direction: string, later = 0) => {
          const tt = timetables.get(code);
          return tt ? headwayAround(tt.departures, direction, clockNow, clockNow.minutes + later) : null;
        };

        const results = await Promise.all(
          items.map(async (item, i) => {
            if (item.kind === "direct") {
              const o = item.o;
              const lv = i < live ? await liveFor(o.line, o.direction, o.board) : { nextBus: null, liveNote: null };
              return { changes: 0 as const, ...o, name: nameOf(o.line), unverified: unverified(o.line), everyMinutes: everyFor(o.line, o.direction), ...lv, disruptions: disruptionsFor(o.line) };
            }
            const [a, b] = item.t.legs;
            const lv = i < live ? await liveFor(a.line, a.direction, a.board) : { nextBus: null, liveNote: null };
            // The second bus is caught after walking to the first and riding it.
            const reachChange = Math.round(item.t.walkStartM / WALK_M_PER_MIN + a.rideMinutes);
            return {
              changes: 1 as const,
              ...item.t,
              legs: [
                { ...a, name: nameOf(a.line), unverified: unverified(a.line), everyMinutes: everyFor(a.line, a.direction), disruptions: disruptionsFor(a.line), ...lv },
                // Live data only for the first bus: the second one's arrival depends on the first.
                { ...b, name: nameOf(b.line), unverified: unverified(b.line), everyMinutes: everyFor(b.line, b.direction, reachChange), disruptions: disruptionsFor(b.line), nextBus: null, liveNote: null },
              ],
            };
          }),
        );

        const fmtStop = (s: RouteOption["board"]) => `${s.name} (stop ${s.code}, ${walkText(s.walkM)})`;
        const lineName = (l: { line: string; orLines?: string[]; name: string | null }) =>
          `${l.line}${l.orLines?.length ? ` (or ${l.orLines.join(", ")})` : ""}${l.name ? ` [${l.name}]` : ""}`;
        const body = results.map((r, i) => {
          if (r.changes === 0) {
            const parts = [
              `${i + 1}. ${r.line}${r.name ? ` (${r.name})` : ""}, the bus toward ${r.toward}`,
              `   Board at ${fmtStop(r.board)}, ride ${r.stops} stop(s) (about ${r.rideMinutes} min), get off at ${fmtStop(r.alight)}.`,
              `   About ${r.walkMinutes + r.rideMinutes} min walking and riding, plus the wait.`,
            ];
            if (r.nextBus) parts.push(`   Next bus: ${nextBusText(r.nextBus)}.`);
            else if (r.liveNote) parts.push(`   Live: ${r.liveNote}.`);
            if (r.everyMinutes != null) parts.push(`   Runs about every ${r.everyMinutes} min at this hour.`);
            if (r.unverified) parts.push(`   ${UNVERIFIED(r.line)}`);
            parts.push(...disruptionLines(r.line, r.disruptions));
            return parts.join("\n");
          }
          const [a, b] = r.legs;
          const change = r.sameStop
            ? `Change at ${a.alight.name} (stop ${a.alight.code}) to`
            : `Change: walk ${r.transferWalkM} m (~${Math.max(1, Math.round(r.transferWalkM / WALK_M_PER_MIN))} min) from ${a.alight.name} to ${b.board.name} (stop ${b.board.code}) for`;
          const parts = [
            `${i + 1}. ${a.line}, then ${b.line} (one change)`,
            `   Board ${lineName(a)} toward ${a.toward} at ${a.board.name} (stop ${a.board.code}, ${walkText(r.walkStartM)}); ride ${a.stops} stop(s) (about ${a.rideMinutes} min) to ${a.alight.name}.`,
            `   ${change} ${lineName(b)} toward ${b.toward}; ride ${b.stops} stop(s) (about ${b.rideMinutes} min) to ${b.alight.name} (stop ${b.alight.code}, ${walkText(r.walkEndM)}).`,
            `   About ${r.walkMinutes + r.rideMinutes} min walking and riding, plus two waits.`,
          ];
          if (a.nextBus) parts.push(`   Next ${a.line}: ${nextBusText(a.nextBus)}.`);
          else if (a.liveNote) parts.push(`   Live (${a.line}): ${a.liveNote}.`);
          const every = [a, b].filter((l) => l.everyMinutes != null).map((l) => `${l.line} about every ${l.everyMinutes} min`);
          if (every.length) parts.push(`   Runs ${every.join(", ")}${b.everyMinutes != null ? `, so the wait at the change can be up to ~${b.everyMinutes} min` : ""}.`);
          for (const l of [a, b]) if (l.unverified) parts.push(`   ${UNVERIFIED(l.line)}`);
          parts.push(...disruptionLines(a.line, a.disruptions, `${a.line}: `), ...disruptionLines(b.line, b.disruptions, `${b.line}: `));
          return parts.join("\n");
        });

        const nDirect = results.filter((r) => r.changes === 0).length;
        const nChange = results.length - nDirect;
        const summary = !nDirect
          ? `no direct bus; ${nChange} option(s) with one change`
          : nChange
            ? `${results.length} option(s): ${nDirect} direct, and ${nChange} with one change that ${nChange === 1 ? "is" : "are"} clearly faster`
            : `${nDirect} direct option(s)`;
        const changeNote = nChange
          ? ` Changes are at the same stop or within ${TRANSFER_WALK_M} m; each counts as ${TRANSFER_PENALTY_MIN} minutes in the ranking.`
          : "";
        // Frequencies come from the regular timetable, which may not be running on a holiday.
        const shownEvery = results.some((r) => (r.changes === 0 ? r.everyMinutes != null : r.legs.some((l) => l.everyMinutes != null)));
        const holiday = shownEvery ? holidayWarning(now()) : null;
        const note = `Best first by estimated walking plus riding time.${changeNote} ${estimate}${holiday ? ` How often buses run: ${holiday}` : ""}`;
        return ok(`${header}: ${summary}.\n\n${body.join("\n\n")}\n\n(${note})`, {
          ...ends,
          total: results.length,
          direct: nDirect,
          withChange: nChange,
          results,
          note,
        });
      })),
  );
}
