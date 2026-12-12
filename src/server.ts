import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { IettClient, type Line, type LineDirection, type LineStops, type Stop } from "./iett/client.js";
import { IettError, RateLimitError } from "./iett/soap.js";
import { arrivalsAtStop, placeBuses, withEta, STALE_AFTER_SECONDS, type PlacedBus } from "./live.js";
import { headwayAround, holidayWarning, istanbulClock, nextDeparturesWithCancellations, shiftDepartures, shiftTimes, summarizeDay } from "./schedule.js";
import type { DayType } from "./iett/client.js";
import { directionsToward, findLines, nearbyStops, normalizeLineCode, resolveLine, routeEnds, searchStops, type TowardMatch } from "./search.js";
import { distanceMeters, isInIstanbul } from "./geo.js";
import { GeocodeError, Geocoder, OSM_ATTRIBUTION } from "./geocode.js";
import { normalize, tokens } from "./text.js";
import { DEFAULT_MIN_PER_KM, distanceClock, findDirectRoutes, linesAtStop, findTransferRoutes, minutesPerKm, PACE_RANGE, transferLinks, TRANSFER_PENALTY_MIN, TRANSFER_WALK_M, WALK_M_PER_MIN, type RouteOption, type StopLine, type TransferOption } from "./route.js";

/** A one-change route is shown next to direct buses only if it beats the best one by this much. */
const FASTER_BY_MIN = 10;
const FASTER_RATIO = 0.75;
import { VERSION } from "./version.js";
import * as schemas from "./schemas.js";

export const SERVER_NAME = "iett";
export const SERVER_VERSION = VERSION;

/** Longer than any real stop name, district or line code; stops huge inputs from being searched. */
const MAX_TEXT = 100;

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

/**
 * A response that is guidance rather than data (no matches, unknown line,
 * outside Istanbul...). Some clients, Claude Code among them, show the model
 * only structuredContent, so the guidance goes there too as `message`.
 */
function info(text: string, data: Record<string, unknown>): ToolResult {
  return ok(text, { ...data, message: text });
}

/** Turn failures into messages the model can act on, instead of crashing the call. */
async function safely(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    // Expected failures (İETT or OSM down, quota used up) are explained to the model; anything else is a bug worth a stack trace.
    if (!(err instanceof IettError || err instanceof GeocodeError)) console.error("iett-mcp: unexpected error in a tool call:", err);
    const message =
      err instanceof RateLimitError
        ? err.message
        : err instanceof IettError
        ? `${err.message} The İETT service may be temporarily down; try again in a minute.`
        : err instanceof GeocodeError
          ? `${err.message} Try again shortly, or ask the user to share their location as coordinates.`
          : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function formatStop(s: Stop): string {
  const parts = [`${s.name} (stop code ${s.code})`];
  if (s.district) parts.push(`district: ${s.district}`);
  if (s.direction) parts.push(`buses toward: ${s.direction}`);
  if (s.lat != null && s.lon != null) parts.push(`location: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`);
  if (s.wheelchairAccessible != null) parts.push(`wheelchair accessible: ${s.wheelchairAccessible ? "yes" : "no"}`);
  return `- ${parts.join(" | ")}`;
}

function formatLine(l: Line): string {
  const parts = [`${l.code}: ${l.name}`];
  if (l.lengthKm != null) parts.push(`${l.lengthKm} km`);
  if (l.tripMinutes != null) parts.push(`~${l.tripMinutes} min per trip`);
  if (l.fare) parts.push(`fare: ${l.fare}`);
  return `- ${parts.join(" | ")}`;
}

function formatAge(seconds: number | null): string {
  if (seconds == null) return "update time unknown";
  const age = seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`;
  return seconds > STALE_AFTER_SECONDS ? `last seen ${age}, may be outdated` : `updated ${age}`;
}

function formatBus(b: PlacedBus, totalStops: number): string {
  const where = b.nearestStopName
    ? `near ${b.nearestStopName} (stop ${b.stopNumber} of ${totalStops})`
    : "position not matched to a stop on this route";
  return `  - ${b.vehicle}: ${where}, ${formatAge(b.ageSeconds)}`;
}

const stopsAwayText = (n: number) => (n === 0 ? "at the stop now" : n === 1 ? "1 stop away" : `${n} stops away`);

function formatWait(minutes: number): string {
  if (minutes === 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `in ${h}h ${m}m` : `in ${h}h`;
}

const DAY_LABELS: Record<DayType, string> = { weekday: "weekdays", saturday: "Saturdays", sunday: "Sundays" };

/** Response for a line code that doesn't exist, with close matches as hints. */
function unknownLine(lines: Line[], input: string): ToolResult {
  const similar = findLines(lines, input, 5).results;
  const hint = similar.length ? ` Similar lines: ${similar.map((l) => l.code).join(", ")}.` : "";
  return info(`There is no İETT line with code "${input}".${hint} Use get_line_info to search by route name.`, {
    line: input,
    found: false,
  });
}

/**
 * The line a code names. İETT's line list (GetHat_json) misses some running
 * lines (10B, some airport and express lines) that find_route can suggest from
 * the all-routes data, so fall back to that if it's loaded, then to asking
 * İETT for the code's stops. Returns the exact code to use with İETT.
 */
async function lookupLine(client: IettClient, lines: Line[], input: string): Promise<{ code: string; name: string } | undefined> {
  const listed = resolveLine(lines, input);
  if (listed) return listed;
  const key = normalizeLineCode(input);
  if (!key) return undefined;
  const fromNetwork = client.loadedNetwork()?.find((r) => normalizeLineCode(r.line) === key);
  if (fromNetwork?.directions.length) return { code: fromNetwork.line, name: routeName(fromNetwork) };
  // Codes are uppercase ("10B", "78Ş"); try the input as typed too, in case of an odd code.
  const trimmed = input.trim();
  for (const code of new Set([trimmed.toLocaleUpperCase("tr-TR"), trimmed])) {
    if (!/^[\p{L}\p{N}-]{1,12}$/u.test(code)) continue;
    const route = await client.getLineStops(code);
    if (route.directions.length) return { code, name: routeName(route) };
  }
  return undefined;
}

/**
 * A line's stops, from its own request, or from the all-routes data if that
 * request comes back empty and the all-routes data is loaded and has the line.
 */
async function routeFor(client: IettClient, code: string): Promise<LineStops> {
  const own = await client.getLineStops(code);
  if (own.directions.length) return own;
  return client.loadedNetwork()?.find((r) => r.line === code && r.directions.length) ?? own;
}

/** `p`, or null if it takes longer than `ms`. For extras that must never hold up an answer. */
function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.())]);
}

/**
 * Minutes along a line's route from its own trip time, at a typical pace when
 * İETT has none (lines missing from its line list). Used by get_live_buses and
 * get_timetable; find_route uses the network-wide pace index instead.
 */
function rideClock(route: LineStops, lines: Line[], code: string) {
  const trip = lines.find((l) => l.code === code)?.tripMinutes;
  return distanceClock(() => minutesPerKm(route, trip) ?? DEFAULT_MIN_PER_KM);
}

/** "A - B" from a route's first direction, like İETT's line names. */
function routeName(route: LineStops): string {
  const d = route.directions[0]!;
  return d.from === d.to ? d.from : `${d.from} - ${d.to}`;
}

/** "A → B", or "Loop from A" for loop lines that start and end at the same stop. */
function towardNote(toward: string, match: TowardMatch): string {
  if (match.via) {
    return `Toward "${toward}": the direction that reaches ${match.via.stopName} at stop ${match.via.stopNumber} of ${match.via.totalStops}.`;
  }
  return match.matches.length ? "" : `No stop on this line matches "${toward}", so both directions are shown.`;
}

function describeRoute(from: string, to: string): string {
  return from === to ? `Loop from ${from}` : `${from} → ${to}`;
}

function formatDirection(d: LineDirection): string {
  const stops = d.stops.map(
    (s, i) => `  ${i + 1}. ${s.name} (stop code ${s.code}${s.district ? `, ${s.district}` : ""})`,
  );
  return `${describeRoute(d.from, d.to)} (${d.stops.length} stops):\n${stops.join("\n")}`;
}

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

export interface ServerOptions {
  /** Clock used for position ages; injectable for tests. */
  now?: () => number;
  /** Place-name lookup for find_place; injectable for tests. */
  geocoder?: Geocoder;
  /** How often to report progress during the all-routes download; injectable for tests. */
  progressEveryMs?: number;
}

/** What the SDK passes a tool handler that matters here. */
export interface ToolExtra {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; message?: string } }) => Promise<void>;
}

const NETWORK_PROGRESS = "Downloading every İETT route. This happens about once a day and takes 15-20 seconds.";

/**
 * Run a tool, and while `active()` holds, tell the client every `everyMs` that
 * it's still working, if the client asked for progress. Some clients reset their
 * timeout on progress, which keeps the slow first route download from timing out.
 * Nothing is sent for work that finishes within `everyMs`, or after it ends.
 */
export async function withProgress<T>(extra: ToolExtra | undefined, everyMs: number, message: string, active: () => boolean, run: () => Promise<T>): Promise<T> {
  const token = extra?._meta?.progressToken;
  if (token === undefined) return run();
  let progress = 0;
  const timer = setInterval(() => {
    if (!active()) return;
    extra!.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++progress, message } }).catch(() => undefined);
  }, everyMs);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export function createServer(client: IettClient = new IettClient(), options: ServerOptions = {}): McpServer {
  const now = options.now ?? Date.now;
  const geocoder = options.geocoder ?? new Geocoder();
  const progressEveryMs = options.progressEveryMs ?? 2000;
  /** Report progress while the all-routes data isn't loaded yet. */
  const whileDownloading = <T>(extra: ToolExtra | undefined, run: () => Promise<T>) =>
    withProgress(extra, progressEveryMs, NETWORK_PROGRESS, () => !client.loadedNetwork(), run);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "search_stops",
    {
      title: "Search İETT bus stops",
      description:
        "Search Istanbul İETT bus stops by name, optionally within a district. " +
        "Matching ignores Turkish accents and case, so 'kadikoy' finds 'KADIKÖY'. " +
        "Many places have several stops (one per direction); each result says which way its buses go. " +
        "Every word of the query must appear in the stop's official name, and names are inconsistent: " +
        "'BOSTANCI İSKELE' includes 'iskele' (pier), but Kadıköy's pier stops are just 'KADIKÖY'. So search the " +
        "place name alone first and add words only to narrow down. For a landmark, site or address, find_place " +
        "then find_stops_near is often better. Returns stop codes, which other tools accept.",
      inputSchema: {
        query: z.string().trim().min(2).max(MAX_TEXT).describe("Stop name or part of it, e.g. 'Zincirlikuyu' or 'Kadıköy'"),
        district: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Limit to a district (ilçe), e.g. 'Beşiktaş'"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum results to return"),
      },
      outputSchema: schemas.searchStopsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, district, limit }) =>
      safely(async () => {
        if (!/[\p{L}\p{N}]/u.test(query)) {
          return info(`"${query}" has no letters or digits to search for. Use part of a stop name, e.g. "Kadıköy".`, {
            total: 0,
            results: [],
          });
        }
        const { total, results } = searchStops(await client.getAllStops(), query, { district, limit });
        if (total === 0) {
          const where = district ? ` in district "${district}"` : "";
          return info(
            `No İETT stops match "${query}"${where}. Try a shorter or different spelling, or drop the district filter.`,
            { total, results },
          );
        }
        const more = total > results.length ? `\n(${total - results.length} more matches; narrow the query or raise limit.)` : "";
        return ok(`Found ${total} stop(s) matching "${query}":\n${results.map(formatStop).join("\n")}${more}`, {
          total,
          results,
        });
      }),
  );

  server.registerTool(
    "find_stops_near",
    {
      title: "Find İETT bus stops near a location",
      description:
        "Find Istanbul İETT bus stops near a latitude/longitude, nearest first, with walking-distance estimates. " +
        "Use it when the user gives a place instead of a stop name: use coordinates the user shares, ones you know " +
        "for well-known landmarks, or ones from find_place. Results include stop codes for get_live_buses.",
      inputSchema: {
        latitude: z.number().min(-90).max(90).describe("Latitude, e.g. 41.0369 for Taksim Square"),
        longitude: z.number().min(-180).max(180).describe("Longitude, e.g. 28.9850 for Taksim Square"),
        radius_m: z.number().int().min(50).max(2000).default(400).describe("Search radius in meters"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum stops to return"),
      },
      outputSchema: schemas.findStopsNearOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ latitude, longitude, radius_m, limit }) =>
      safely(async () => {
        if (!isInIstanbul(latitude, longitude)) {
          return info(
            `(${latitude}, ${longitude}) is outside Istanbul. İETT only serves Istanbul; check the coordinates, ` +
              "and that latitude and longitude aren't swapped (Istanbul is around latitude 41, longitude 29).",
            { total: 0, results: [] },
          );
        }
        const { total, results } = nearbyStops(await client.getAllStops(), latitude, longitude, {
          radiusM: radius_m,
          limit,
        });
        if (total === 0) {
          return info(`No İETT stops within ${radius_m} m. Try a larger radius (up to 2000 m).`, { total, results });
        }
        // Straight-line distance underestimates real routes a little.
        const lines = results.map((s) => `${formatStop(s)} | ${s.distanceM} m (~${Math.max(1, Math.round(s.distanceM / WALK_M_PER_MIN))} min walk)`);
        const more = total > results.length ? `\n(${total - results.length} more within ${radius_m} m.)` : "";
        return ok(`${total} stop(s) within ${radius_m} m, nearest first:\n${lines.join("\n")}${more}`, { total, results });
      }),
  );

  server.registerTool(
    "find_place",
    {
      title: "Find a place in Istanbul",
      description:
        "Look up an Istanbul place by name or address (a residential site, street, neighbourhood, mall, school, " +
        "landmark) and get its coordinates, using OpenStreetMap. Use it when the user names where they are and " +
        "search_stops finds no stop by that name, then pass the coordinates to find_stops_near. Results come " +
        "best match first; check the address (neighbourhood, district) fits what the user said. Small sites may " +
        "be missing or named differently; if so, try the neighbourhood or a nearby street, or ask for coordinates.",
      inputSchema: {
        query: z.string().trim().min(2).max(MAX_TEXT).describe("Place name or address, e.g. 'İstanbul Lounge 2' or 'Bağdat Caddesi'"),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum places to return"),
      },
      outputSchema: schemas.findPlaceOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, limit }) =>
      safely(async () => {
        const { query: used, places } = await geocoder.find(query, limit);
        if (places.length === 0) {
          return info(
            `OpenStreetMap has no place in Istanbul matching "${query}". Try a shorter name, the neighbourhood ` +
              "or a nearby street, or ask the user to share their location as coordinates.",
            { total: 0, results: [] },
          );
        }
        const lines = places.map((p, i) => {
          const away = i > 0 ? ` | ${distanceMeters(places[0]!.lat, places[0]!.lon, p.lat, p.lon).toFixed(0)} m from the first result` : "";
          return `- ${p.name}${p.type ? ` (${p.type})` : ""} | ${p.address} | location: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}${away}`;
        });
        const text =
          `${places.length} place(s) matching "${used}"${used !== query ? ` (nothing matched "${query}" exactly)` : ""}, best first:\n${lines.join("\n")}\n` +
          `(Pass the coordinates to find_stops_near. ${OSM_ATTRIBUTION})`;
        return ok(text, { query: used, total: places.length, results: places, attribution: OSM_ATTRIBUTION });
      }),
  );

  server.registerTool(
    "get_line_info",
    {
      title: "Get İETT bus line info",
      description:
        "Look up an Istanbul İETT bus line by its code (e.g. '500T', '25G') or find lines by places in their route name " +
        "(e.g. 'Sarıyer Taksim'). Returns the route endpoints, length, typical trip time and fare type. " +
        "Note: route names only list a line's two ends, not every stop along the way.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code like '500T', or place names from the route"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum lines when searching by name"),
      },
      outputSchema: schemas.lineInfoOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, limit }) =>
      safely(async () => {
        const all = await client.getAllLines();
        const { exact, total, results } = findLines(all, line, limit);
        // A running line missing from İETT's line list (e.g. 10B) still has a route. Look for one only when
        // the input looks like a code or nothing else matched, so a name search doesn't cost an İETT request.
        if (!exact && (total === 0 || /\d/.test(line))) {
          const unlisted = await lookupLine(client, all, line);
          if (unlisted) {
            const l: Line = { code: unlisted.code, name: unlisted.name, fare: null, lengthKm: null, tripMinutes: null };
            const note = "İETT's line list doesn't include this line, so its length, trip time and fare are unknown; the name is from its route.";
            return ok(`Line ${l.code}:\n${formatLine(l)}\n(${note})`, { exact: true, total: 1, results: [l], note });
          }
        }
        if (total === 0) {
          return info(`No İETT line matches "${line}". Check the code (e.g. '500T') or try a place name from the route.`, {
            total,
            results,
          });
        }
        const header = exact ? `Line ${results[0]!.code}:` : `Found ${total} line(s) matching "${line}":`;
        const more = total > results.length ? `\n(${total - results.length} more; narrow the query.)` : "";
        return ok(`${header}\n${results.map(formatLine).join("\n")}${more}`, { exact, total, results });
      }),
  );

  server.registerTool(
    "get_line_stops",
    {
      title: "Get the stops along an İETT bus line",
      description:
        "List the stops of an Istanbul İETT bus line in travel order, for each direction. " +
        "Use it to check whether a line serves a stop, or how many stops lie between two places. " +
        "Accepts line codes loosely ('78s' finds '78Ş'). Pass 'toward' to get only the direction heading to a place.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '25G' or '500T'"),
        toward: z
          .string()
          .trim()
          .min(2).max(MAX_TEXT)
          .optional()
          .describe("Only return the direction whose final stop matches this, e.g. 'Taksim'"),
      },
      outputSchema: schemas.lineStopsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, toward }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        const { directions } = await routeFor(client, match.code);
        if (directions.length === 0) {
          return info(`İETT has no stop data for line ${match.code} (${match.name}) right now.`, {
            line: match.code,
            directions,
          });
        }

        let shown = directions;
        let note = "";
        if (toward) {
          const found = directionsToward(directions, toward);
          if (found.matches.length) shown = found.matches;
          note = towardNote(toward, found);
        }

        const text = `Line ${match.code} (${match.name})${note ? `\n(${note})` : ""}\n\n${shown.map(formatDirection).join("\n\n")}`;
        return ok(text, { line: match.code, name: match.name, directions: shown, ...(note && { note }) });
      }),
  );

  server.registerTool(
    "get_live_buses",
    {
      title: "Get live İETT bus positions",
      description:
        "Show where an Istanbul İETT line's buses are right now, placed on the route by their nearest stop. " +
        "Pass 'stop_code' (from search_stops) to get only the buses still heading to that stop and how many stops away " +
        "each one is, which answers 'is my bus close?'. Positions come from İETT's fleet tracking and can lag; " +
        "some lines have no tracked buses. İETT limits this data to about 100 requests per hour, so avoid polling.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '500T' or '15F'"),
        stop_code: z.number().int().positive().optional().describe("Stop code from search_stops, e.g. 113352"),
      },
      outputSchema: schemas.liveBusesOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, stop_code }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        const [buses, route] = await Promise.all([client.getLiveBuses(match.code), routeFor(client, match.code)]);
        const title = `Line ${match.code} (${match.name})`;
        if (buses.length === 0) {
          return info(
            `${title}: no buses are reporting their position right now. The line may not be running at this hour, ` +
              "or its buses may not be tracked.",
            { line: match.code, buses: [] },
          );
        }

        const t = now();
        if (stop_code == null) {
          const placed = placeBuses(buses, route, t);
          const groups = placed.directions.filter((g) => g.buses.length);
          const text = groups
            .map((g) => `${describeRoute(g.from, g.to)} (${g.buses.length} bus${g.buses.length === 1 ? "" : "es"}):\n` +
              g.buses.map((b) => formatBus(b, g.totalStops)).join("\n"))
            .join("\n\n");
          const extra = placed.unmatched.length
            ? `\n\nNot matched to this line's stop list (${placed.unmatched.length}):\n` +
              placed.unmatched
                .map((b) => `  - ${b.vehicle}${b.destination ? ` toward ${b.destination}` : ""}`)
                .join("\n")
            : "";
          return ok(`${title}: ${buses.length} bus(es) on the road.\n\n${text}${extra}`, {
            line: match.code,
            directions: groups,
            unmatched: placed.unmatched,
          });
        }

        const arrivals = arrivalsAtStop(buses, route, stop_code, t);
        if (arrivals.length === 0) {
          return info(
            `Line ${match.code} doesn't stop at stop ${stop_code}. Use get_line_stops to see its route, ` +
              "or search_stops to find the right stop code for this line.",
            { line: match.code, stop: stop_code, arrivals: [] },
          );
        }

        // Minutes from each bus to the stop, with the distance-based clock find_route uses.
        const minutesAlong = rideClock(route, lines, match.code);
        const timed = withEta(arrivals, route, (dir) => minutesAlong(route, dir));

        const text = timed
          .map((a) => {
            const where = a.stopNumbers.length > 1 ? `stops ${a.stopNumbers.join(" and ")}` : `stop ${a.stopNumber}`;
            const heading = a.stopNumbers.length > 1 && a.stopNumbers[0] === 1 ? `On the loop from ${a.to}` : `Toward ${a.to}`;
            const header = `${heading}, at ${a.stopName} (${where} on the route):`;
            if (a.approaching.length === 0) return `${header}\n  - No tracked bus is on its way yet; the last ones have already passed.`;
            return `${header}\n` +
              a.approaching
                .map((b) => {
                  const eta = b.stopsAway > 0 ? `, about ${Math.max(1, b.etaMinutes)} min` : "";
                  const near = b.nearestStopName && b.stopsAway > 0 ? `, near ${b.nearestStopName}` : "";
                  return `  - ${b.vehicle}: ${stopsAwayText(b.stopsAway)}${eta}${near} (${formatAge(b.ageSeconds)})`;
                })
                .join("\n");
          })
          .join("\n\n");
        const note = "Minutes are estimates from distance along the route and the line's typical trip time; traffic changes them.";
        return ok(`${title}\n\n${text}\n\n(${note})`, { line: match.code, stop: stop_code, arrivals: timed, note });
      }),
  );

  server.registerTool(
    "get_stop_lines",
    {
      title: "List the İETT lines that serve a stop",
      description:
        "List every İETT bus line that stops at a given stop, with the direction each one is heading and where " +
        "the stop falls on its route. Answers 'which buses stop here?'. Lines that end at this stop are listed " +
        "separately, since you can't ride them onward from here. Take the stop code from search_stops or " +
        "find_stops_near, then use get_live_buses with the same stop_code to see how close each line's next bus " +
        "is. The first call downloads every route and can take about 20 seconds.",
      inputSchema: {
        stop_code: z.number().int().positive().describe("Stop code from search_stops, e.g. 113352"),
      },
      outputSchema: schemas.stopLinesOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ stop_code }, extra) =>
      safely(() => whileDownloading(extra, async () => {
        const [network, stops, lines] = await Promise.all([client.getNetwork(), client.getAllStops(), client.getAllLines()]);
        const names = new Map(lines.map((l) => [normalizeLineCode(l.code), l.name]));
        const named = (s: StopLine) => ({ ...s, name: names.get(normalizeLineCode(s.line)) ?? null });
        const found = linesAtStop(network, stop_code);
        const departing = found.departing.map(named);
        const ending = found.ending.map(named);
        const stop = stops.find((s) => s.code === stop_code);
        const stopName = stop?.name ?? network.flatMap((r) => r.directions).flatMap((d) => d.stops).find((s) => s.code === stop_code)?.name;
        if (!departing.length && !ending.length) {
          const what = stopName ? `No İETT line serves ${stopName} (stop ${stop_code}) right now.` : `There is no İETT stop with code ${stop_code}.`;
          return info(`${what} Use search_stops or find_stops_near to find a stop code.`, { stop: stop_code, total: 0, lines: [], ending: [] });
        }

        const fmt = (s: (typeof departing)[number]) => `- ${s.line}${s.name ? ` (${s.name})` : ""}, toward ${s.toward} | stop ${s.stopNumber} of ${s.totalStops}`;
        const lineCount = new Set(departing.map((s) => s.line)).size;
        const where = `${stopName ?? "Stop"} (stop ${stop_code}${stop?.direction ? `, buses toward ${stop.direction}` : ""})`;
        const parts = [`${where}: ${lineCount} line(s) depart from here.`];
        if (departing.length) parts.push(departing.map(fmt).join("\n"));
        if (ending.length) parts.push(`Ending here (no onward ride):\n${ending.map((s) => `- ${s.line}${s.name ? ` (${s.name})` : ""}`).join("\n")}`);
        return ok(parts.join("\n\n"), { stop: stop_code, name: stopName ?? null, total: departing.length, lines: departing, ending });
      })),
  );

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
        const options = findDirectRoutes(network, toEnd(start.end.stops), toEnd(end.end.stops), limit, clock);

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

        // Nothing slower than just walking the whole way.
        const walkAll = apart != null ? apart / WALK_M_PER_MIN : Infinity;
        const direct = options.filter((o) => o.score < walkAll);
        // One change of bus: offered when there's no direct bus, or when it's clearly faster than the best one.
        const allChanges = findTransferRoutes(network, toEnd(start.end.stops), toEnd(end.end.stops), limit, clock, transferLinks(network))
          .filter((t) => t.score < walkAll);
        const bestDirect = direct[0]?.score ?? Infinity;
        const changes = direct.length
          ? allChanges.filter((t) => t.score + FASTER_BY_MIN <= bestDirect && t.score <= bestDirect * FASTER_RATIO).slice(0, 2)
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
          .sort((a, b) => (a.kind === "direct" ? a.o.score : a.t.score) - (b.kind === "direct" ? b.o.score : b.t.score))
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
              return { changes: 0 as const, ...o, name: nameOf(o.line), everyMinutes: everyFor(o.line, o.direction), ...lv, disruptions: disruptionsFor(o.line) };
            }
            const [a, b] = item.t.legs;
            const lv = i < live ? await liveFor(a.line, a.direction, a.board) : { nextBus: null, liveNote: null };
            // The second bus is caught after walking to the first and riding it.
            const reachChange = Math.round(item.t.walkStartM / WALK_M_PER_MIN + a.rideMinutes);
            return {
              changes: 1 as const,
              ...item.t,
              legs: [
                { ...a, name: nameOf(a.line), everyMinutes: everyFor(a.line, a.direction), disruptions: disruptionsFor(a.line), ...lv },
                // Live data only for the first bus: the second one's arrival depends on the first.
                { ...b, name: nameOf(b.line), everyMinutes: everyFor(b.line, b.direction, reachChange), disruptions: disruptionsFor(b.line), nextBus: null, liveNote: null },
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

  server.registerTool(
    "get_disruptions",
    {
      title: "Get İETT disruptions and announcements",
      description:
        "Current İETT announcements: cancelled trips (a scheduled departure that won't run) and notices such as " +
        "detours, road closures and stop changes. Filter by line, by a place or street mentioned in the notice " +
        "(e.g. 'Kadıköy', 'Recep Peker'), or by kind. Use it when a user asks whether their bus is running normally, " +
        "or before relying on get_timetable. Announcements cover today; İETT gives no end time for them.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).optional().describe("Line code, e.g. '500T' or '10B'"),
        query: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Place, street or stop named in the notice, e.g. 'Bostancı'"),
        kind: z.enum(["all", "notice", "trip"]).default("all").describe("'notice' for detours and closures, 'trip' for cancelled departures"),
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum announcements to return"),
      },
      outputSchema: schemas.disruptionsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, query, kind, limit }) =>
      safely(async () => {
        const words = query ? tokens(query) : [];
        if (query && words.length === 0) {
          return info(`"${query}" has no letters or digits to search for. Use a place or street name, e.g. "Kadıköy".`, {
            line: null,
            total: 0,
            results: [],
          });
        }
        let code: string | undefined;
        let title = "İETT announcements";
        const all = await client.getAnnouncements();
        if (line) {
          const lines = await client.getAllLines();
          const match = resolveLine(lines, line);
          // İETT's line list misses a few running lines (e.g. 10B) that do have announcements.
          const fromAnnouncements = match ? undefined : all.find((a) => normalizeLineCode(a.line) === normalizeLineCode(line));
          if (!match && !fromAnnouncements) return unknownLine(lines, line);
          code = match?.code ?? fromAnnouncements!.line;
          const name = match?.name ?? fromAnnouncements!.lineName;
          title = `Announcements for line ${code}${name ? ` (${name})` : ""}`;
        }
        // The two services spell some codes differently (line list "92Ş", announcements "92S").
        const lineKey = code ? normalizeLineCode(code) : undefined;
        const onLine = lineKey ? all.filter((a) => normalizeLineCode(a.line) === lineKey) : all;
        const matching = onLine.filter(
          (a) =>
            (kind === "all" || a.kind === kind) &&
            words.every((w) => normalize(`${a.message} ${a.lineName ?? ""}`).includes(w)),
        );
        // Detours and closures affect every trip, so list them before single cancelled trips;
        // then by line and time, so a limit cuts off a predictable part of the list.
        const order = (a: (typeof all)[number]) => `${a.kind === "notice" ? 0 : 1}\u0000${a.line}\u0000${a.cancelled?.time ?? a.recordedAt ?? ""}`;
        matching.sort((a, b) => order(a).localeCompare(order(b), "tr"));
        const results = matching.slice(0, limit);
        const kindLabel = kind === "trip" ? "cancelled trips only" : kind === "notice" ? "notices only" : "";
        const filters = [query && `"${query}"`, kindLabel].filter(Boolean).join(", ");
        const scope = filters ? ` matching ${filters}` : "";

        if (matching.length === 0) {
          // Only an unfiltered answer says anything about whether service is normal.
          const hidden = onLine.length;
          const where = code ? ` for line ${code}` : "";
          const text = filters
            ? `No current İETT announcements${where}${scope}.` +
              (hidden ? ` ${hidden} other announcement(s)${where} don't match; call without query or kind to see them.` : "")
            : `İETT reports no current disruptions${where}: no cancelled trips, detours or closures.`;
          return info(text, { line: code ?? null, total: 0, otherAnnouncements: hidden, results: [] });
        }

        const notices = matching.filter((a) => a.kind === "notice").length;
        const trips = matching.length - notices;
        const lineCount = new Set(matching.map((a) => a.line)).size;
        const summary =
          `${title}${scope}: ${notices} notice(s) and ${trips} cancelled trip(s)` + (code ? "" : ` across ${lineCount} line(s)`) + ".";
        const fmt = (a: (typeof results)[number]) => {
          const when = a.recordedAt ? ` (recorded ${a.recordedAt})` : "";
          const head = a.kind === "trip"
            ? a.cancelled
              ? `Cancelled: the ${a.cancelled.time} departure from ${a.cancelled.from}`
              : "Cancelled trip"
            : "Notice";
          return `- ${a.line}${a.lineName ? ` ${a.lineName}` : ""} | ${head}${when}: ${a.message}`;
        };
        const more = matching.length > results.length ? `\n(${matching.length - results.length} more; filter by line, query or kind, or raise limit.)` : "";
        return ok(`${summary}\n${results.map(fmt).join("\n")}${more}`, {
          line: code ?? null,
          total: matching.length,
          notices,
          cancelledTrips: trips,
          results,
        });
      }),
  );

  server.registerTool(
    "get_timetable",
    {
      title: "Get an İETT line's timetable",
      description:
        "Scheduled departures of an Istanbul İETT line from the first stop of each direction. By default shows " +
        "today's next departures (Istanbul time) plus the first and last bus; pass 'day' for another day type and " +
        "'full' for every departure. Today's departures that İETT has announced as cancelled are marked, so the " +
        "next listed bus is one that runs. Times are at the starting stop, not at stops along the way: to see " +
        "whether a bus is close to a stop, use get_live_buses. Public holidays may run a different schedule.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '500T'"),
        day: z.enum(["today", "weekday", "saturday", "sunday"]).default("today").describe("Which schedule to show"),
        toward: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Only the direction heading to this place, e.g. 'Levent'"),
        full: z.boolean().default(false).describe("List every departure, grouped by hour"),
        count: z.number().int().min(1).max(20).default(5).describe("How many upcoming departures to show for today"),
        stop_code: z.number().int().positive().optional().describe("Estimate times at this stop instead of the first stop, e.g. 113352"),
      },
      outputSchema: schemas.timetableOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, day, toward, full, count, stop_code }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        // Today's cancellations are extra: never fail or hold up the timetable for them.
        const announcementsP =
          day === "today"
            ? withinMs(client.getAnnouncements().catch(() => null), 5000)
            : Promise.resolve(null);
        const [{ departures }, route, announcements] = await Promise.all([
          client.getTimetable(match.code),
          routeFor(client, match.code),
          announcementsP,
        ]);
        const title = `Line ${match.code} (${match.name})`;
        if (departures.length === 0) {
          return info(`İETT has no timetable for ${title}.`, { line: match.code, directions: [] });
        }

        // Label directions by their end stops, falling back to the line name ("A - B": G is A→B).
        const ends = routeEnds(match.name) ?? { from: match.name, to: match.name };
        const label = (dir: string) => {
          const d = route.directions.find((r) => r.direction === dir);
          if (d) return { from: d.from, to: d.to };
          return dir === "D" ? { from: ends.to, to: ends.from } : ends;
        };

        // Outbound (G) first, like get_line_stops.
        let dirs = [...new Set(departures.map((d) => d.direction))].sort((a, b) => (a === "G" ? -1 : b === "G" ? 1 : a.localeCompare(b)));
        let note = "";
        let narrowed = false; // toward picked some directions
        if (toward) {
          const found = directionsToward(route.directions, toward);
          let filtered = dirs.filter((d) => found.matches.some((m) => m.direction === d));
          if (filtered.length) {
            note = towardNote(toward, found);
          } else {
            // Directions without a stop list can still match by the line name.
            filtered = dirs.filter((d) => normalize(label(d).to).includes(normalize(toward)));
            note = filtered.length
              ? `Toward "${toward}": matched by the line name, since İETT has no stop list for this direction.`
              : towardNote(toward, { matches: [], via: null });
          }
          if (filtered.length) {
            dirs = filtered;
            narrowed = true;
          }
        }

        // With a stop: how long after leaving the first stop each direction's buses get there.
        type AtStop = { code: number; name: string; stopNumber: number; totalStops: number; minutesFromStart: number };
        const atStop = new Map<string, AtStop>();
        if (stop_code != null) {
          const minutesAlong = rideClock(route, lines, match.code);
          for (const dir of dirs) {
            const d = route.directions.find((r) => r.direction === dir);
            const index = d ? d.stops.findIndex((s) => s.code === stop_code) : -1;
            if (index < 0) continue;
            const t = minutesAlong(route, d!);
            atStop.set(dir, { code: stop_code, name: d!.stops[index]!.name, stopNumber: index + 1, totalStops: d!.stops.length, minutesFromStart: Math.round(t[index]! - t[0]!) });
          }
          if (!atStop.size) {
            const which = narrowed ? ` heading toward "${toward}"` : "";
            return info(
              `Line ${match.code} doesn't stop at stop ${stop_code}${which}. Use get_line_stops to see its route, or get_stop_lines to see which lines do stop there.`,
              { line: match.code, stop: stop_code, directions: [] },
            );
          }
          dirs = dirs.filter((d) => atStop.has(d));
        }

        // Cancelled trips name the stop they were to leave from. Match it to the direction that starts
        // there; trips starting mid-route (a garage, a short-turn) aren't in this timetable and get a note.
        const lineKey = normalizeLineCode(match.code);
        const cancellations = (announcements ?? []).filter((a) => a.kind === "trip" && a.cancelled && normalizeLineCode(a.line) === lineKey);
        const allDirs = [...new Set(departures.map((d) => d.direction))];
        const firstStop = (dir: string) => normalize(route.directions.find((r) => r.direction === dir)?.stops[0]?.name ?? label(dir).from);
        const cancelledByDir = new Map<string, Set<string>>(allDirs.map((d) => [d, new Set<string>()]));
        const unplaced: string[] = [];
        for (const a of cancellations) {
          const { from, time } = a.cancelled!;
          const dir = allDirs.find((d) => firstStop(d) === normalize(from));
          const scheduled = dir && departures.some((d) => d.direction === dir && d.time === time);
          if (dir && scheduled) cancelledByDir.get(dir)!.add(time);
          else unplaced.push(`${time} from ${from}`);
        }

        const clock = istanbulClock(now());
        const dayType: DayType = day === "today" ? clock.dayType : day;
        const sections = dirs.map((dir) => {
          const { from, to } = label(dir);
          const stop = atStop.get(dir);
          // At a stop along the way, every time moves by the ride there, cancellations included.
          const shift = stop?.minutesFromStart ?? 0;
          const deps = shift ? shiftDepartures(departures, shift) : departures;
          const cancelled = day === "today" ? shiftTimes(cancelledByDir.get(dir)!, shift) : new Set<string>();
          const summary = summarizeDay(deps, dir, dayType, cancelled);
          const upcoming = day === "today" ? nextDeparturesWithCancellations(deps, dir, clock, count, cancelled) : [];
          const heading = from === to ? `Loop from ${from}` : `From ${from} toward ${to}`;
          const where = !stop
            ? ""
            : stop.stopNumber === 1
              ? `, at ${stop.name} (the first stop)`
              : `, at ${stop.name} (stop ${stop.stopNumber} of ${stop.totalStops}, about ${stop.minutesFromStart} min after leaving)`;
          const lines = [`${heading}${where}, ${DAY_LABELS[dayType]}:`];
          if (summary.count === 0) lines.push("  No departures scheduled.");
          else lines.push(`  ${summary.count} departures, first ${summary.first}, last ${summary.last}.`);
          if (cancelled.size) {
            lines.push(`  Cancelled today: ${[...cancelled].sort().join(", ")} (İETT announcement).`);
          }
          const everyMinutes = day === "today" ? headwayAround(deps, dir, clock) : null;
          if (day === "today" && summary.count > 0) {
            lines.push(
              upcoming.length
                ? `  Next: ${upcoming.map((u) => `${u.time} (${u.cancelled ? "cancelled" : formatWait(u.minutesUntil)})`).join(", ")}`
                : "  No more departures today.",
            );
            if (everyMinutes != null) lines.push(`  Around now, a bus about every ${everyMinutes} min.`);
          }
          if (full) lines.push(...summary.byHour.map((h) => `    ${h}`));
          return {
            text: lines.join("\n"),
            data: { direction: dir, from, to, dayType, ...(stop && { atStop: stop }), ...summary, cancelled: [...cancelled].sort(), upcoming, ...(day === "today" && { everyMinutes }) },
          };
        });

        const caveat = atStop.size
          ? `Times at stop ${stop_code} are estimates: the scheduled departure from the first stop plus an estimated ride from distance and the line's typical trip time. Traffic changes them.`
          : "Times are departures from the first stop.";
        const extra = day === "today" && unplaced.length
          ? `Also cancelled today, on trips that start partway along the route and aren't in this timetable: ${unplaced.join(", ")}.`
          : "";
        const marks = full && sections.some((x) => x.data.cancelled.length) ? "× marks a cancelled departure." : "";
        const holiday = day === "today" ? holidayWarning(now()) : null;
        const tail = [holiday, extra, marks, caveat].filter(Boolean).join(" ");
        const text = `${title}${note ? `\n(${note})` : ""}\n\n${sections.map((x) => x.text).join("\n\n")}\n\n(${tail})`;
        const notes = [...(note ? [note] : []), tail];
        return ok(text, { line: match.code, directions: sections.map((x) => x.data), note: notes.join(" "), ...(holiday && { holiday }) });
      }),
  );

  return server;
}
