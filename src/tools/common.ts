/** Helpers shared by the tools: result shapes, error handling, formatting and line lookup. */
import { IettClient, type Line, type LineDirection, type LineStops, type Stop, type DayType } from "../iett/client.js";
import { IettError, RateLimitError } from "../iett/soap.js";
import { STALE_AFTER_SECONDS, type PlacedBus } from "../live.js";
import { findLines, normalizeLineCode, resolveLine, type TowardMatch } from "../search.js";
import { GeocodeError, Geocoder } from "../geocode.js";
import { DEFAULT_MIN_PER_KM, distanceClock, minutesPerKm } from "../route.js";
import { VERSION } from "../version.js";

export const SERVER_NAME = "iett";
export const SERVER_VERSION = VERSION;

/** Longer than any real stop name, district or line code; stops huge inputs from being searched. */
export const MAX_TEXT = 100;

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function ok(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

/**
 * A response that is guidance rather than data (no matches, unknown line,
 * outside Istanbul...). Some clients, Claude Code among them, show the model
 * only structuredContent, so the guidance goes there too as `message`.
 */
export function info(text: string, data: Record<string, unknown>): ToolResult {
  return ok(text, { ...data, message: text });
}

/** Turn failures into messages the model can act on, instead of crashing the call. */
export async function safely(run: () => Promise<ToolResult>): Promise<ToolResult> {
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

export function formatStop(s: Stop): string {
  const parts = [`${s.name} (stop code ${s.code})`];
  if (s.district) parts.push(`district: ${s.district}`);
  if (s.direction) parts.push(`buses toward: ${s.direction}`);
  if (s.lat != null && s.lon != null) parts.push(`location: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`);
  if (s.wheelchairAccessible != null) parts.push(`wheelchair accessible: ${s.wheelchairAccessible ? "yes" : "no"}`);
  return `- ${parts.join(" | ")}`;
}

export function formatLine(l: Line): string {
  const parts = [`${l.code}: ${l.name}`];
  if (l.lengthKm != null) parts.push(`${l.lengthKm} km`);
  if (l.tripMinutes != null) parts.push(`~${l.tripMinutes} min per trip`);
  if (l.fare) parts.push(`fare: ${l.fare}`);
  return `- ${parts.join(" | ")}`;
}

export function formatAge(seconds: number | null): string {
  if (seconds == null) return "update time unknown";
  const age = seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`;
  return seconds > STALE_AFTER_SECONDS ? `last seen ${age}, may be outdated` : `updated ${age}`;
}

export function formatBus(b: PlacedBus, totalStops: number): string {
  const where = b.nearestStopName
    ? `near ${b.nearestStopName} (stop ${b.stopNumber} of ${totalStops})`
    : "position not matched to a stop on this route";
  return `  - ${b.vehicle}: ${where}, ${formatAge(b.ageSeconds)}`;
}

export const stopsAwayText = (n: number) => (n === 0 ? "at the stop now" : n === 1 ? "1 stop away" : `${n} stops away`);

export function formatWait(minutes: number): string {
  if (minutes === 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `in ${h}h ${m}m` : `in ${h}h`;
}

export const DAY_LABELS: Record<DayType, string> = { weekday: "weekdays", saturday: "Saturdays", sunday: "Sundays" };

/** Response for a line code that doesn't exist, with close matches as hints. */
export function unknownLine(lines: Line[], input: string): ToolResult {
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
export async function lookupLine(client: IettClient, lines: Line[], input: string): Promise<{ code: string; name: string } | undefined> {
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
export async function routeFor(client: IettClient, code: string): Promise<LineStops> {
  const own = await client.getLineStops(code);
  if (own.directions.length) return own;
  return client.loadedNetwork()?.find((r) => r.line === code && r.directions.length) ?? own;
}

/** `p`, or null if it takes longer than `ms`. For extras that must never hold up an answer. */
export function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.())]);
}

/**
 * Minutes along a line's route from its own trip time, at a typical pace when
 * İETT has none (lines missing from its line list). Used by get_live_buses and
 * get_timetable; find_route uses the network-wide pace index instead.
 */
export function rideClock(route: LineStops, lines: Line[], code: string) {
  const trip = lines.find((l) => l.code === code)?.tripMinutes;
  return distanceClock(() => minutesPerKm(route, trip) ?? DEFAULT_MIN_PER_KM);
}

/** "A - B" from a route's first direction, like İETT's line names. */
export function routeName(route: LineStops): string {
  const d = route.directions[0]!;
  return d.from === d.to ? d.from : `${d.from} - ${d.to}`;
}

/** "A → B", or "Loop from A" for loop lines that start and end at the same stop. */
export function towardNote(toward: string, match: TowardMatch): string {
  if (match.via) {
    return `Toward "${toward}": the direction that reaches ${match.via.stopName} at stop ${match.via.stopNumber} of ${match.via.totalStops}.`;
  }
  return match.matches.length ? "" : `No stop on this line matches "${toward}", so both directions are shown.`;
}

export function describeRoute(from: string, to: string): string {
  return from === to ? `Loop from ${from}` : `${from} → ${to}`;
}

export function formatDirection(d: LineDirection): string {
  const stops = d.stops.map(
    (s, i) => `  ${i + 1}. ${s.name} (stop code ${s.code}${s.district ? `, ${s.district}` : ""})`,
  );
  return `${describeRoute(d.from, d.to)} (${d.stops.length} stops):\n${stops.join("\n")}`;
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

export const NETWORK_PROGRESS = "Downloading every İETT route. This happens about once a day and takes 15-20 seconds.";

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

/** What every tool needs, built once per server. */
export interface ToolContext {
  client: IettClient;
  geocoder: Geocoder;
  now: () => number;
  /** Run a tool, reporting progress while the all-routes data downloads. */
  whileDownloading: <T>(extra: ToolExtra | undefined, run: () => Promise<T>) => Promise<T>;
}
