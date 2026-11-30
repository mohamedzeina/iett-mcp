/**
 * Direct (no-transfer) bus options between two sets of nearby stops.
 *
 * A line qualifies when one of its directions passes a stop near the start
 * and, later in the same direction, a stop near the end. That rules out
 * buses going the wrong way, which a "both stops are on the line" check
 * would not.
 */
import type { LineStop, LineStops } from "./iett/client.js";

/** Walking speed, in meters per minute. */
export const WALK_M_PER_MIN = 80;
/** Time per stop on the bus when a line has no trip time to go on. */
export const MIN_PER_STOP = 1.5;
/** Per-stop pace is clamped to this range, so one odd trip time can't produce absurd estimates. */
export const PACE_RANGE = { min: 0.6, max: 6 } as const;

/**
 * A line's typical minutes per stop. İETT's trip time (SEFER_SURESI) covers a
 * round trip: taken one way, 500T would need 4.5 h from Tuzla to Levent and the
 * median line would crawl at 12.5 km/h; as a round trip the median is ~25 km/h.
 * So divide by the stop-to-stop hops of every direction.
 */
export function minutesPerStop(line: LineStops, tripMinutes: number | null | undefined): number {
  const hops = line.directions.reduce((n, d) => n + Math.max(0, d.stops.length - 1), 0);
  if (!tripMinutes || tripMinutes <= 0 || hops === 0) return MIN_PER_STOP;
  return Math.min(PACE_RANGE.max, Math.max(PACE_RANGE.min, tripMinutes / hops));
}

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
  /** This line's typical minutes per stop (see minutesPerStop). */
  minutesPerStop: number;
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
  paceOf: (line: LineStops) => number = () => MIN_PER_STOP,
): RouteOption[] {
  const fromWalk = new Map(from.map((s) => [s.code, s.walkM]));
  const toWalk = new Map(to.map((s) => [s.code, s.walkM]));
  const best = new Map<string, Candidate>();

  for (const line of network) {
    const pace = paceOf(line);
    for (const dir of line.directions) {
      // One pass: cost(i, j) = walk(i) + walk(j) + pace * (j - i), with i < j.
      // Keep the cheapest boarding stop seen so far, measured as walk(i) - pace * i.
      let boardIndex = -1;
      let boardKey = Infinity;
      for (let j = 0; j < dir.stops.length; j++) {
        const stop = dir.stops[j]!;
        const alightWalk = toWalk.get(stop.code);
        if (alightWalk != null && boardIndex >= 0 && boardIndex < j) {
          const board = dir.stops[boardIndex]!;
          const boardWalk = fromWalk.get(board.code)!;
          // Recompute from the pair itself rather than from boardKey, so equal trips score identically.
          const score = walkMin(boardWalk) + walkMin(alightWalk) + pace * (j - boardIndex);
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
              minutesPerStop: Math.round(pace * 100) / 100,
              rideMinutes: Math.max(1, Math.round(pace * (j - boardIndex))),
              walkMinutes: Math.round(walkMin(boardWalk + alightWalk)),
              score: Math.round(score * 10) / 10,
              rawScore: score,
            });
          }
        }
        // Update the boarding candidate after using it, so boarding and alighting are different stops.
        const w = fromWalk.get(stop.code);
        if (w != null) {
          const key = walkMin(w) - pace * j;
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
