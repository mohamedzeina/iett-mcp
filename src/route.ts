/**
 * Direct (no-transfer) bus options between two sets of nearby stops.
 *
 * A line qualifies when one of its directions passes a stop near the start
 * and, later in the same direction, a stop near the end. That rules out
 * buses going the wrong way, which a "both stops are on the line" check
 * would not.
 */
import type { LineDirection, LineStop, LineStops } from "./iett/client.js";
import { distanceMeters } from "./geo.js";

/** Walking speed, in meters per minute. */
export const WALK_M_PER_MIN = 80;
/** Minutes per stop for the simple per-stop clock (the default when nothing better is known). */
export const MIN_PER_STOP = 1.5;
/** Assumed hop length when a stop has no coordinates, in km (typical İETT stop spacing). */
export const DEFAULT_HOP_KM = 0.45;
/** Speed is clamped to this range, in minutes per km (60 to 7.5 km/h), so odd data can't produce absurd times. */
export const PACE_RANGE = { min: 1, max: 8 } as const;

/**
 * Minutes from a direction's first stop to each of its stops, in travel order.
 * The route search only ever subtracts two of these, so any consistent clock works.
 */
export type RideClock = (line: LineStops, dir: LineDirection) => number[];

/** Every stop takes the same time. Fine for tests; misleading for express lines with far-apart stops. */
export const perStopClock =
  (minutes = MIN_PER_STOP): RideClock =>
  (_line, dir) =>
    dir.stops.map((_, i) => i * minutes);

const kmCache = new WeakMap<LineDirection, number[]>();

/** Distance along a direction from its first stop to each stop, in km, stop to stop in straight lines. */
export function routeKm(dir: LineDirection): number[] {
  let km = kmCache.get(dir);
  if (!km) {
    km = [0];
    for (let i = 1; i < dir.stops.length; i++) {
      const a = dir.stops[i - 1]!;
      const b = dir.stops[i]!;
      const hop = a.lat != null && a.lon != null && b.lat != null && b.lon != null ? distanceMeters(a.lat, a.lon, b.lat, b.lon) / 1000 : DEFAULT_HOP_KM;
      km.push(km[i - 1]! + hop);
    }
    kmCache.set(dir, km);
  }
  return km;
}

/**
 * A line's typical minutes per km, or null without a trip time. İETT's trip
 * time (SEFER_SURESI) covers a round trip: taken one way, 500T would need 4.5 h
 * from Tuzla to Levent and the median line would crawl at 12.5 km/h; as a round
 * trip the median is ~25 km/h. So divide by the length of every direction.
 * Distance, not stop count: express lines (airport, intercity) have stops tens
 * of km apart, and a per-stop pace makes those hops look like minutes.
 */
export function minutesPerKm(line: LineStops, tripMinutes: number | null | undefined): number | null {
  const km = line.directions.reduce((sum, d) => sum + routeKm(d).at(-1)!, 0);
  if (!tripMinutes || tripMinutes <= 0 || km <= 0) return null;
  return Math.min(PACE_RANGE.max, Math.max(PACE_RANGE.min, tripMinutes / km));
}

/** Ride times from distance and each line's own pace. */
export const distanceClock =
  (pace: (line: LineStops) => number): RideClock =>
  (line, dir) => {
    const p = pace(line);
    return routeKm(dir).map((km) => km * p);
  };

export interface EndStop {
  code: number;
  /** Walking distance from the start (or to the end), in meters. */
  walkM: number;
}

export interface RouteOption {
  line: string;
  direction: string;
  /** Final stop of this direction, i.e. what the bus shows as its destination. */
  toward: string;
  board: LineStop & { walkM: number; stopNumber: number };
  alight: LineStop & { walkM: number; stopNumber: number };
  stops: number;
  walkM: number;
  /** Estimated minutes on the bus. */
  rideMinutes: number;
  /** Estimated minutes walking, both ends together. */
  walkMinutes: number;
  /** Ranking estimate in minutes, rounded: walking both ends plus time on the bus. Waiting isn't included. */
  score: number;
}

type Candidate = RouteOption & { rawScore: number };

const walkMin = (m: number) => m / WALK_M_PER_MIN;

/**
 * The best boarding and alighting pair on each line direction, best options
 * first, at most one option per line.
 */
export function findDirectRoutes(
  network: LineStops[],
  from: EndStop[],
  to: EndStop[],
  limit: number,
  clock: RideClock = perStopClock(),
): RouteOption[] {
  const fromWalk = new Map(from.map((s) => [s.code, s.walkM]));
  const toWalk = new Map(to.map((s) => [s.code, s.walkM]));
  const best = new Map<string, Candidate>();

  for (const line of network) {
    for (const dir of line.directions) {
      const t = clock(line, dir);
      // One pass: cost(i, j) = walk(i) + walk(j) + t[j] - t[i], with i < j.
      // Keep the cheapest boarding stop seen so far, measured as walk(i) - t[i].
      let boardIndex = -1;
      let boardKey = Infinity;
      for (let j = 0; j < dir.stops.length; j++) {
        const stop = dir.stops[j]!;
        const alightWalk = toWalk.get(stop.code);
        if (alightWalk != null && boardIndex >= 0 && boardIndex < j) {
          const board = dir.stops[boardIndex]!;
          const boardWalk = fromWalk.get(board.code)!;
          // Recompute from the pair itself rather than from boardKey, so equal trips score identically.
          const ride = t[j]! - t[boardIndex]!;
          const score = walkMin(boardWalk) + walkMin(alightWalk) + ride;
          const current = best.get(line.line);
          if (!current || score < current.rawScore) {
            best.set(line.line, {
              line: line.line,
              direction: dir.direction,
              toward: dir.to,
              board: { ...board, walkM: boardWalk, stopNumber: boardIndex + 1 },
              alight: { ...stop, walkM: alightWalk, stopNumber: j + 1 },
              stops: j - boardIndex,
              walkM: boardWalk + alightWalk,
              rideMinutes: Math.max(1, Math.round(ride)),
              walkMinutes: Math.round(walkMin(boardWalk + alightWalk)),
              score: Math.round(score * 10) / 10,
              rawScore: score,
            });
          }
        }
        // Update the boarding candidate after using it, so boarding and alighting are different stops.
        const w = fromWalk.get(stop.code);
        if (w != null) {
          const key = walkMin(w) - t[j]!;
          if (key < boardKey) {
            boardKey = key;
            boardIndex = j;
          }
        }
      }
    }
  }

  return [...best.values()]
    .sort((a, b) => a.rawScore - b.rawScore || a.line.localeCompare(b.line))
    .slice(0, limit)
    .map(({ rawScore: _, ...option }) => option);
}
