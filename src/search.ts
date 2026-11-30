import type { Line, Stop } from "./iett/client.js";
import { distanceMeters } from "./geo.js";
import { normalize, tokens } from "./text.js";

/**
 * Score how well `text` matches the query tokens.
 * 0 = no match (some token missing), higher is better.
 */
function score(text: string, queryTokens: string[], fullQuery: string): number {
  return scoreNormalized(normalize(text), queryTokens, fullQuery);
}

function scoreNormalized(n: string, queryTokens: string[], fullQuery: string): number {
  if (!queryTokens.every((t) => n.includes(t))) return 0;
  if (n === fullQuery) return 100;
  if (n.startsWith(fullQuery)) return 50;
  const words = n.split(" ");
  // Reward tokens that start a word ("taksim" in "taksim meydani") over mid-word hits.
  return 10 + queryTokens.filter((t) => words.some((w) => w.startsWith(t))).length;
}

/**
 * Normalized names and districts per stop list. The cached list is the same
 * array for 12 hours, so normalizing 15k names once instead of on every
 * search makes queries ~30x faster (20 ms -> 0.6 ms).
 */
const stopKeys = new WeakMap<Stop[], { name: string; district: string }[]>();

function keysFor(stops: Stop[]) {
  let keys = stopKeys.get(stops);
  if (!keys) {
    keys = stops.map((s) => ({ name: normalize(s.name), district: s.district ? normalize(s.district) : "" }));
    stopKeys.set(stops, keys);
  }
  return keys;
}

export interface StopSearchOptions {
  district?: string;
  limit: number;
}

export function searchStops(stops: Stop[], query: string, opts: StopSearchOptions) {
  const qTokens = tokens(query);
  // A query of only symbols or emoji has no tokens; without this it would match every stop.
  if (qTokens.length === 0) return { total: 0, results: [] };
  const full = qTokens.join(" ");
  const district = opts.district ? normalize(opts.district) : null;

  const keys = keysFor(stops);
  const matches = stops
    .map((stop, i) => ({
      stop,
      score: district && !keys[i]!.district.includes(district) ? 0 : scoreNormalized(keys[i]!.name, qTokens, full),
    }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.stop.name.localeCompare(b.stop.name, "tr"));

  return {
    total: matches.length,
    results: matches.slice(0, opts.limit).map((m) => m.stop),
  };
}

/** Compare line codes loosely: "78s" matches "78Ş", "e10" matches "E-10". */
export function normalizeLineCode(code: string): string {
  return normalize(code).replace(/ /g, "");
}

/** Find the line whose code matches `input`, ignoring case, Turkish letters and hyphens. */
export function resolveLine(lines: Line[], input: string): Line | undefined {
  const code = normalizeLineCode(input);
  return code ? lines.find((l) => normalizeLineCode(l.code) === code) : undefined;
}

export function findLines(lines: Line[], query: string, limit: number) {
  const exact = resolveLine(lines, query);
  if (exact) return { exact: true, total: 1, results: [exact] };
  const code = normalizeLineCode(query);

  const qTokens = tokens(query);
  if (qTokens.length === 0) return { exact: false, total: 0, results: [] };
  const full = qTokens.join(" ");
  const matches = lines
    .map((line) => ({
      line,
      // Codes like "500" should also surface "500T", "500L"...
      score: Math.max(score(line.name, qTokens, full), code && normalizeLineCode(line.code).startsWith(code) ? 60 : 0),
    }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.line.code.localeCompare(b.line.code, "tr", { numeric: true }));

  return { exact: false, total: matches.length, results: matches.slice(0, limit).map((m) => m.line) };
}

export interface NearbyStop extends Stop {
  distanceM: number;
}

/** Stops within `radiusM` meters of a point, nearest first. */
export function nearbyStops(stops: Stop[], lat: number, lon: number, opts: { radiusM: number; limit: number }) {
  const matches: NearbyStop[] = [];
  for (const stop of stops) {
    if (stop.lat == null || stop.lon == null) continue;
    const d = distanceMeters(lat, lon, stop.lat, stop.lon);
    if (d <= opts.radiusM) matches.push({ ...stop, distanceM: Math.round(d) });
  }
  matches.sort((a, b) => a.distanceM - b.distanceM);
  return { total: matches.length, results: matches.slice(0, opts.limit) };
}

/**
 * The two ends of a line from its name. Most names are "A - B", but İETT
 * also uses "A-B" (155 of 781 lines) and "A - B - C" via points; take the
 * first and last part. Spaced dashes win, since a place name can contain a
 * bare hyphen.
 */
export function routeEnds(name: string): { from: string; to: string } | null {
  const spaced = name.split(/\s+-\s+/);
  const parts = (spaced.length > 1 ? spaced : name.split("-")).map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? { from: parts[0]!, to: parts[parts.length - 1]! } : null;
}
