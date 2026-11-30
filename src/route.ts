/**
 * Direct (no-transfer) bus options between two sets of nearby stops.
 *
 * A line qualifies when one of its directions passes a stop near the start
 * and, later in the same direction, a stop near the end. That rules out
 * buses going the wrong way, which a "both stops are on the line" check
 * would not.
 */
import type { LineStop, LineStops } from "./iett/client.js";

/** Walking speed used for ranking, in meters per minute. */
export const WALK_M_PER_MIN = 80;
/** Rough time per stop on the bus, for ranking only. */
export const MIN_PER_STOP = 1.5;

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
  /** Ranking estimate in minutes, rounded: walking both ends plus time on the bus. Not a journey time. */
  score: number;
}

type Candidate = RouteOption & { rawScore: number };

const walkMin = (m: number) => m / WALK_M_PER_MIN;

/**
 * The best boarding and alighting pair on each line direction, best options
 * first, at most one option per line.
 */
export function findDirectRoutes(network: LineStops[], from: EndStop[], to: EndStop[], limit: number): RouteOption[] {
  const fromWalk = new Map(from.map((s) => [s.code, s.walkM]));
  const toWalk = new Map(to.map((s) => [s.code, s.walkM]));
  const best = new Map<string, Candidate>();

  for (const line of network) {
    for (const dir of line.directions) {
      // One pass: cost(i, j) = walk(i) + walk(j) + MIN_PER_STOP * (j - i), with i < j.
      // Keep the cheapest boarding stop seen so far, measured as walk(i) - MIN_PER_STOP * i.
      let boardIndex = -1;
      let boardKey = Infinity;
      for (let j = 0; j < dir.stops.length; j++) {
        const stop = dir.stops[j]!;
        const alightWalk = toWalk.get(stop.code);
        if (alightWalk != null && boardIndex >= 0 && boardIndex < j) {
          const board = dir.stops[boardIndex]!;
          const boardWalk = fromWalk.get(board.code)!;
          // Recompute from the pair itself rather than from boardKey, so equal trips score identically.
          const score = walkMin(boardWalk) + walkMin(alightWalk) + MIN_PER_STOP * (j - boardIndex);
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
              score: Math.round(score * 10) / 10,
              rawScore: score,
            });
          }
        }
        // Update the boarding candidate after using it, so boarding and alighting are different stops.
        const w = fromWalk.get(stop.code);
        if (w != null) {
          const key = walkMin(w) - MIN_PER_STOP * j;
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
