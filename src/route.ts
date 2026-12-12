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
/** Pace for a line with no trip time in İETT's data: ~25 km/h, about the median line's round-trip speed. */
export const DEFAULT_MIN_PER_KM = 2.4;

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

// ─── One change of bus ──────────────────────────────────────────────────────

/**
 * Added to a route's ranking per change of bus, for the wait for the second bus
 * and the hassle. İETT lines typically run every 10-20 minutes. Not shown as time.
 */
export const TRANSFER_PENALTY_MIN = 8;
/** A leg must ride at least this many stops or this far; anything shorter is a walk, not a bus. */
export const MIN_LEG_STOPS = 2;
export const MIN_LEG_KM = 0.6;
/** Best entries kept per stop, each on a different line, for varied alternatives. */
const KEEP_PER_STOP = 4;
/** Options with the same stops whose scores are this close are merged into "line A or B". */
const MERGE_WITHIN_MIN = 3;

export interface Leg {
  line: string;
  /** Other lines that ride the same stops about as fast ("125 or 500A"). */
  orLines: string[];
  direction: string;
  toward: string;
  board: LineStop & { stopNumber: number };
  alight: LineStop & { stopNumber: number };
  stops: number;
  rideMinutes: number;
}

export interface TransferOption {
  legs: [Leg, Leg];
  /** Walk from the start to the first bus, and from the last bus to the destination. */
  walkStartM: number;
  walkEndM: number;
  /** Walk between the two buses; see sameStop for whether they share a stop. */
  transferWalkM: number;
  /** Both buses use the same stop (rather than one a short walk away). */
  sameStop: boolean;
  rideMinutes: number;
  walkMinutes: number;
  /** Ranking estimate in minutes: walking, riding and TRANSFER_PENALTY_MIN. Waits aren't included. */
  score: number;
}

/** A way to reach (or leave from) one stop, remembered while scanning a line direction. */
interface Reach {
  cost: number;
  line: LineStops;
  dir: LineStops["directions"][number];
  /** The direction's clock: minutes from its first stop to each stop. */
  t: number[];
  /** Index where this leg boards (first leg) or gets off (second leg). */
  endIndex: number;
  /** Index of the stop this entry is for. */
  index: number;
  /** Walk at the outer end: start for a first leg, destination for a second leg. */
  outerWalkM: number;
}

/** Keep the best few entries per stop, on different lines, so a change never has to reuse its first line. */
function keepBest(map: Map<number, Reach[]>, code: number, r: Reach) {
  const list = map.get(code);
  if (!list) return void map.set(code, [r]);
  const same = list.findIndex((x) => x.line.line === r.line.line);
  if (same >= 0) {
    if (r.cost < list[same]!.cost) list[same] = r;
  } else list.push(r);
  list.sort((a, b) => a.cost - b.cost);
  if (list.length > KEEP_PER_STOP) list.length = KEEP_PER_STOP;
}

/** Whether riding from index a to index b (a < b) is long enough to count as a bus leg. */
const longEnough = (km: number[], a: number, b: number) => b - a >= MIN_LEG_STOPS || km[b]! - km[a]! >= MIN_LEG_KM;

/**
 * Routes with exactly one change of bus. The first leg rides from a stop near
 * the start to some stop s; the second leaves from s, or from a stop within
 * walking distance of s (`nearby`), and rides to a stop near the end, on a
 * different line. Each leg rides at least MIN_LEG_STOPS stops or MIN_LEG_KM.
 *
 * One forward pass per line direction finds, for every stop, the cheapest first
 * leg ending there; one backward pass finds the cheapest second leg starting
 * there. Both keep the best few lines per stop. Then each stop is joined with
 * its nearby stops. The cheapest option overall is exact: if its first leg
 * weren't kept at s, a kept one on another line would be no worse. Options
 * riding identical stops are merged into one ("A or B"), best first.
 */
export function findTransferRoutes(
  network: LineStops[],
  from: EndStop[],
  to: EndStop[],
  limit: number,
  clock: RideClock = perStopClock(),
  nearby: (code: number) => EndStop[] = (code) => [{ code, walkM: 0 }],
): TransferOption[] {
  const fromWalk = new Map(from.map((s) => [s.code, s.walkM]));
  const toWalk = new Map(to.map((s) => [s.code, s.walkM]));
  const arrive = new Map<number, Reach[]>(); // best first legs ending at a stop
  const depart = new Map<number, Reach[]>(); // best second legs starting at a stop

  for (const line of network) {
    for (const dir of line.directions) {
      const stops = dir.stops;
      const t = clock(line, dir);
      const km = routeKm(dir);
      const boardKeyAt = (i: number) => {
        const w = fromWalk.get(stops[i]!.code);
        return w == null ? Infinity : walkMin(w) - t[i]!;
      };
      const alightKeyAt = (k: number) => {
        const w = toWalk.get(stops[k]!.code);
        return w == null ? Infinity : walkMin(w) + t[k]!;
      };

      // Forward. Boards two or more stops back are always long enough, so keep their running
      // best (lagging one stop); the stop just before j counts only if that hop is long.
      let lagIndex = -1;
      let lagKey = Infinity;
      for (let j = 1; j < stops.length; j++) {
        if (j >= 2 && boardKeyAt(j - 2) < lagKey) {
          lagKey = boardKeyAt(j - 2);
          lagIndex = j - 2;
        }
        let i = lagIndex;
        let key = lagKey;
        if (longEnough(km, j - 1, j) && boardKeyAt(j - 1) < key) {
          key = boardKeyAt(j - 1);
          i = j - 1;
        }
        if (i < 0 || key === Infinity) continue;
        const outerWalkM = fromWalk.get(stops[i]!.code)!;
        keepBest(arrive, stops[j]!.code, { cost: walkMin(outerWalkM) + t[j]! - t[i]!, line, dir, t, endIndex: i, index: j, outerWalkM });
      }

      // Backward, mirrored: places to get off two or more stops ahead, plus the next one if far.
      lagIndex = -1;
      lagKey = Infinity;
      for (let i = stops.length - 2; i >= 0; i--) {
        if (i + 2 < stops.length && alightKeyAt(i + 2) < lagKey) {
          lagKey = alightKeyAt(i + 2);
          lagIndex = i + 2;
        }
        let k = lagIndex;
        let key = lagKey;
        if (longEnough(km, i, i + 1) && alightKeyAt(i + 1) < key) {
          key = alightKeyAt(i + 1);
          k = i + 1;
        }
        if (k < 0 || key === Infinity) continue;
        const outerWalkM = toWalk.get(stops[k]!.code)!;
        keepBest(depart, stops[i]!.code, { cost: walkMin(outerWalkM) + t[k]! - t[i]!, line, dir, t, endIndex: k, index: i, outerWalkM });
      }
    }
  }

  const leg = (r: Reach, boardAt: number, alightAt: number): Leg => ({
    line: r.line.line,
    orLines: [],
    direction: r.dir.direction,
    toward: r.dir.to,
    board: { ...r.dir.stops[boardAt]!, stopNumber: boardAt + 1 },
    alight: { ...r.dir.stops[alightAt]!, stopNumber: alightAt + 1 },
    stops: alightAt - boardAt,
    rideMinutes: Math.max(1, Math.round(r.t[alightAt]! - r.t[boardAt]!)),
  });

  // Best option per pair of lines.
  const best = new Map<string, { raw: number; option: TransferOption }>();
  for (const [code, firsts] of arrive) {
    for (const link of nearby(code)) {
      const seconds = depart.get(link.code);
      if (!seconds) continue;
      for (const f of firsts) {
        for (const g of seconds) {
          if (f.line.line === g.line.line) continue;
          const raw = f.cost + walkMin(link.walkM) + TRANSFER_PENALTY_MIN + g.cost;
          const key = `${f.line.line}\u0000${g.line.line}`;
          const current = best.get(key);
          if (current && current.raw <= raw) continue;
          const legs: [Leg, Leg] = [leg(f, f.endIndex, f.index), leg(g, g.index, g.endIndex)];
          best.set(key, {
            raw,
            option: {
              legs,
              walkStartM: f.outerWalkM,
              walkEndM: g.outerWalkM,
              transferWalkM: link.walkM,
              sameStop: code === link.code,
              rideMinutes: legs[0].rideMinutes + legs[1].rideMinutes,
              walkMinutes: Math.round(walkMin(f.outerWalkM + link.walkM + g.outerWalkM)),
              score: Math.round(raw * 10) / 10,
            },
          });
        }
      }
    }
  }

  // Merge options that ride the very same stops ("125 or 500A, then 129T").
  const sorted = [...best.values()].sort((a, b) => a.raw - b.raw || a.option.legs[0].line.localeCompare(b.option.legs[0].line));
  const groups = new Map<string, { raw: number; option: TransferOption }>();
  const out: TransferOption[] = [];
  for (const { raw, option } of sorted) {
    const [x, y] = option.legs;
    const key = [x.board.code, x.alight.code, y.board.code, y.alight.code].join("/");
    const head = groups.get(key);
    if (head && raw - head.raw <= MERGE_WITHIN_MIN) {
      const [hx, hy] = head.option.legs;
      if (x.line !== hx.line && !hx.orLines.includes(x.line)) hx.orLines.push(x.line);
      if (y.line !== hy.line && !hy.orLines.includes(y.line)) hy.orLines.push(y.line);
      continue;
    }
    if (!head) groups.set(key, { raw, option });
    out.push(option);
  }
  return out.slice(0, limit);
}

/** Furthest walk between two buses when changing, in meters (e.g. crossing the road). */
export const TRANSFER_WALK_M = 300;

const linkIndexes = new WeakMap<LineStops[], Map<number, EndStop[]>>();

/**
 * For each stop in the network, the stops within `TRANSFER_WALK_M` of it (itself
 * included at 0 m), from a grid of cells a little over 300 m wide. Built once per network.
 */
export function transferLinks(network: LineStops[]): (code: number) => EndStop[] {
  let links = linkIndexes.get(network);
  if (!links) {
    const points = new Map<number, { lat: number; lon: number }>();
    for (const r of network)
      for (const d of r.directions)
        for (const s of d.stops) if (s.lat != null && s.lon != null && !points.has(s.code)) points.set(s.code, { lat: s.lat, lon: s.lon });
    // Cells at least TRANSFER_WALK_M wide both ways, so every stop in range is in the 3×3 block
    // around a stop. A degree of longitude shrinks with latitude (to ~84 km at Istanbul's 41°).
    const CELL_LAT = 0.003; // ~333 m
    const CELL_LON = 0.004; // ~336 m at 41°N, still ≥ 300 m up to ~42°N
    const cellOf = (p: { lat: number; lon: number }) => [Math.floor(p.lat / CELL_LAT), Math.floor(p.lon / CELL_LON)] as const;
    const grid = new Map<string, number[]>();
    for (const [code, p] of points) {
      const [a, b] = cellOf(p);
      const key = `${a},${b}`;
      (grid.get(key) ?? grid.set(key, []).get(key)!).push(code);
    }
    links = new Map();
    for (const [code, p] of points) {
      const [a, b] = cellOf(p);
      const near: EndStop[] = [{ code, walkM: 0 }];
      for (let da = -1; da <= 1; da++)
        for (let db = -1; db <= 1; db++)
          for (const other of grid.get(`${a + da},${b + db}`) ?? []) {
            if (other === code) continue;
            const q = points.get(other)!;
            const m = distanceMeters(p.lat, p.lon, q.lat, q.lon);
            if (m <= TRANSFER_WALK_M) near.push({ code: other, walkM: Math.round(m) });
          }
      links.set(code, near);
    }
    linkIndexes.set(network, links);
  }
  const index = links;
  return (code) => index.get(code) ?? [{ code, walkM: 0 }];
}

/** A line direction that passes a stop. */
export interface StopLine {
  line: string;
  direction: string;
  /** Final stop of the direction. */
  toward: string;
  /** 1-based position of the stop's first appearance on the direction. */
  stopNumber: number;
  totalStops: number;
}

/**
 * Every line direction passing `stopCode`, split into those you can ride
 * onward from the stop and those that end there. A stop that appears more than
 * once (a loop's terminal, a route doubling back) counts at its first
 * appearance, so a loop starting and ending there still departs.
 */
export function linesAtStop(network: LineStops[], stopCode: number): { departing: StopLine[]; ending: StopLine[] } {
  const departing: StopLine[] = [];
  const ending: StopLine[] = [];
  for (const route of network) {
    for (const dir of route.directions) {
      const index = dir.stops.findIndex((s) => s.code === stopCode);
      if (index < 0) continue;
      const entry = { line: route.line, direction: dir.direction, toward: dir.to, stopNumber: index + 1, totalStops: dir.stops.length };
      (index === dir.stops.length - 1 ? ending : departing).push(entry);
    }
  }
  const order = (a: StopLine, b: StopLine) => a.line.localeCompare(b.line, "tr", { numeric: true }) || a.direction.localeCompare(b.direction);
  return { departing: departing.sort(order), ending: ending.sort(order) };
}
