import type { LineDirection, LineStops, LiveBus } from "./iett/client.js";

/** A live bus placed on its route. */
export interface PlacedBus extends LiveBus {
  /** 1-based position of the bus's nearest stop along its direction, if known. */
  stopNumber: number | null;
  nearestStopName: string | null;
  /** Seconds since the bus last reported its position. */
  ageSeconds: number | null;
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
  return {
    ...bus,
    stopNumber: index >= 0 ? index + 1 : null,
    nearestStopName: index >= 0 ? dir!.stops[index]!.name : null,
    ageSeconds: ageSeconds(bus.updatedAt, now),
  };
}

/** Group buses by direction and order them along the route (furthest along first). */
export function placeBuses(buses: LiveBus[], route: LineStops, now: number): DirectionBuses[] {
  return route.directions.map((dir) => ({
    direction: dir.direction,
    from: dir.from,
    to: dir.to,
    totalStops: dir.stops.length,
    buses: buses
      .filter((b) => b.direction === dir.direction)
      .map((b) => place(b, dir, now))
      .sort((a, b) => (b.stopNumber ?? -1) - (a.stopNumber ?? -1)),
  }));
}

export interface ApproachingBus extends PlacedBus {
  /** 0 means the bus is at (or next to) the stop. */
  stopsAway: number;
}

export interface StopArrivals {
  direction: string;
  to: string;
  stopName: string;
  stopNumber: number;
  /** Buses that haven't passed the stop yet, nearest first. */
  approaching: ApproachingBus[];
}

/**
 * For each direction that serves `stopCode`, list the buses that have not
 * passed it yet and how many stops away they are. Empty if the line doesn't
 * serve the stop.
 */
export function arrivalsAtStop(buses: LiveBus[], route: LineStops, stopCode: number, now: number): StopArrivals[] {
  return route.directions.flatMap((dir) => {
    const target = dir.stops.findIndex((s) => s.code === stopCode);
    if (target === -1) return [];
    const approaching = buses
      .filter((b) => b.direction === dir.direction)
      .map((b) => place(b, dir, now))
      .filter((b): b is PlacedBus & { stopNumber: number } => b.stopNumber != null && b.stopNumber - 1 <= target)
      .map((b) => ({ ...b, stopsAway: target - (b.stopNumber - 1) }))
      .sort((a, b) => a.stopsAway - b.stopsAway);
    return [{ direction: dir.direction, to: dir.to, stopName: dir.stops[target]!.name, stopNumber: target + 1, approaching }];
  });
}
