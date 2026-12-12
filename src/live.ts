import type { LineDirection, LineStops, LiveBus } from "./iett/client.js";

/** A live bus placed on its route. */
export interface PlacedBus extends LiveBus {
  /** 1-based position of the bus's nearest stop along its direction, if known. */
  stopNumber: number | null;
  nearestStopName: string | null;
  /** Seconds since the bus last reported its position. */
  ageSeconds: number | null;
  /** True when the last report is older than STALE_AFTER_SECONDS; the position may be out of date. */
  stale: boolean;
}

export interface DirectionBuses {
  direction: string;
  from: string;
  to: string;
  totalStops: number;
  buses: PlacedBus[];
}

/** Positions older than this are probably a bus that stopped reporting. */
export const STALE_AFTER_SECONDS = 5 * 60;

function ageSeconds(updatedAt: string | null, now: number): number | null {
  if (!updatedAt) return null;
  const t = Date.parse(updatedAt);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((now - t) / 1000));
}

function place(bus: LiveBus, dir: LineDirection | undefined, now: number): PlacedBus {
  const index = dir ? dir.stops.findIndex((s) => s.code === bus.nearestStopCode) : -1;
  const age = ageSeconds(bus.updatedAt, now);
  return {
    ...bus,
    stopNumber: index >= 0 ? index + 1 : null,
    nearestStopName: index >= 0 ? dir!.stops[index]!.name : null,
    ageSeconds: age,
    stale: age != null && age > STALE_AFTER_SECONDS,
  };
}

/**
 * The route direction a bus is on. Usually its reported direction, but some
 * loop lines report buses (and timetables) for a direction their stop list
 * doesn't have; then use the direction that contains the bus's nearest stop.
 */
export function directionFor(bus: LiveBus, route: LineStops): LineDirection | undefined {
  return (
    route.directions.find((d) => d.direction === bus.direction) ??
    route.directions.find((d) => d.stops.some((s) => s.code === bus.nearestStopCode))
  );
}

export interface PlacedBuses {
  directions: DirectionBuses[];
  /** Buses that couldn't be matched to any direction of the route. */
  unmatched: LiveBus[];
}

/** Group buses by direction and order them along the route (furthest along first). */
export function placeBuses(buses: LiveBus[], route: LineStops, now: number): PlacedBuses {
  const dirOf = new Map(buses.map((b) => [b, directionFor(b, route)]));
  return {
    directions: route.directions.map((dir) => ({
      direction: dir.direction,
      from: dir.from,
      to: dir.to,
      totalStops: dir.stops.length,
      buses: buses
        .filter((b) => dirOf.get(b) === dir)
        .map((b) => place(b, dir, now))
        .sort((a, b) => (b.stopNumber ?? -1) - (a.stopNumber ?? -1)),
    })),
    unmatched: buses.filter((b) => !dirOf.get(b)),
  };
}

export interface ApproachingBus extends PlacedBus {
  /** 0 means the bus is at (or next to) the stop. */
  stopsAway: number;
}

export interface StopArrivals {
  direction: string;
  to: string;
  stopName: string;
  /** Position of the stop on the route; the first one if it appears more than once (e.g. a loop's terminal). */
  stopNumber: number;
  /** Every position of the stop on the route, e.g. [1, 29] for a loop's terminal. */
  stopNumbers: number[];
  /** Buses that haven't passed the stop yet, nearest first. */
  approaching: ApproachingBus[];
}

/**
 * For each direction that serves `stopCode`, list the buses that have not
 * passed it yet and how many stops away they are. Empty if the line doesn't
 * serve the stop.
 *
 * A stop can appear more than once on a route: a loop line starts and ends at
 * the same terminal, and some routes pass a stop twice. Each bus counts toward
 * the next occurrence ahead of it, so a bus halfway round a loop is still
 * "coming" to the terminal.
 */
export function arrivalsAtStop(buses: LiveBus[], route: LineStops, stopCode: number, now: number): StopArrivals[] {
  return route.directions.flatMap((dir) => {
    const targets = dir.stops.flatMap((s, i) => (s.code === stopCode ? [i] : []));
    if (targets.length === 0) return [];
    const approaching = buses
      .filter((b) => directionFor(b, route) === dir)
      .map((b) => place(b, dir, now))
      .flatMap((b) => {
        if (b.stopNumber == null) return [];
        const at = b.stopNumber - 1;
        const next = targets.find((t) => t >= at);
        return next == null ? [] : [{ ...b, stopsAway: next - at }];
      })
      .sort((a, b) => a.stopsAway - b.stopsAway);
    return [
      {
        direction: dir.direction,
        to: dir.to,
        stopName: dir.stops[targets[0]!]!.name,
        stopNumber: targets[0]! + 1,
        stopNumbers: targets.map((t) => t + 1),
        approaching,
      },
    ];
  });
}

export interface TimedBus extends ApproachingBus {
  /** Estimated minutes until the bus reaches the stop, from the ride clock; 0 when it's there. */
  etaMinutes: number;
}

export interface TimedArrivals extends Omit<StopArrivals, "approaching"> {
  approaching: TimedBus[];
}

/**
 * Add an estimated time to each approaching bus: the clock's minutes from the
 * bus's stop to the occurrence of the target it's heading for.
 * `minutesAlong(dir)` gives minutes from the direction's first stop to each stop.
 */
export function withEta(arrivals: StopArrivals[], route: LineStops, minutesAlong: (dir: LineDirection) => number[]): TimedArrivals[] {
  return arrivals.map((a) => {
    const dir = route.directions.find((d) => d.direction === a.direction)!;
    const t = minutesAlong(dir);
    return {
      ...a,
      approaching: a.approaching.map((b) => {
        const at = b.stopNumber! - 1;
        return { ...b, etaMinutes: Math.max(0, Math.round(t[at + b.stopsAway]! - t[at]!)) };
      }),
    };
  });
}
