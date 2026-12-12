/**
 * Output schemas: the shape of each tool's structuredContent, so clients know
 * what they get back. The server and clients validate every answer against
 * them, and a mismatch turns the answer into an error, so:
 *
 * - every answer a tool gives must fit, including guidance answers (nothing
 *   found, unknown line...), which add `message` and usually leave data out;
 *   fields only some answers have are optional;
 * - objects are loose (extra fields allowed), so adding a field never breaks
 *   a client that read an older schema.
 */
import { z } from "zod";

const n = z.number();
const s = z.string();
const nullable = <T extends z.ZodType>(t: T) => t.nullable();
/** Present on guidance answers: the same text the model sees. */
const message = s.optional();

const stop = z.looseObject({
  code: n,
  name: s,
  district: nullable(s),
  direction: nullable(s),
  lat: nullable(n),
  lon: nullable(n),
  wheelchairAccessible: nullable(z.boolean()),
});
const line = z.looseObject({ code: s, name: s, fare: nullable(s), lengthKm: nullable(n), tripMinutes: nullable(n) });
const lineStop = z.looseObject({ code: n, name: s, lat: nullable(n), lon: nullable(n) });
const direction = z.looseObject({ direction: s, from: s, to: s, stops: z.array(lineStop) });
const bus = z.looseObject({
  vehicle: s,
  stopNumber: nullable(n),
  nearestStopName: nullable(s),
  ageSeconds: nullable(n),
  stale: z.boolean(),
});
const disruptions = z.looseObject({ notices: z.array(s), cancelledTrips: n });
const nextBus = nullable(z.looseObject({ vehicle: s, stopsAway: n, etaMinutes: n }));
const routeStop = z.looseObject({ code: n, name: s, stopNumber: n });

export const searchStopsOutput = z.looseObject({ total: n, results: z.array(stop), message });

export const findStopsNearOutput = z.looseObject({
  total: n,
  results: z.array(stop.extend({ distanceM: n })),
  message,
});

export const findPlaceOutput = z.looseObject({
  query: s.optional(),
  total: n,
  results: z.array(z.looseObject({ name: s, address: s, lat: n, lon: n, type: nullable(s) })),
  attribution: s.optional(),
  message,
});

export const lineInfoOutput = z.looseObject({ exact: z.boolean().optional(), total: n, results: z.array(line), note: s.optional(), message });

/** Shared by the per-line tools: an unknown code answers { line, found: false, message }. */
const lineTool = { line: s, found: z.literal(false).optional(), message };

export const lineStopsOutput = z.looseObject({ ...lineTool, name: s.optional(), directions: z.array(direction).optional(), note: s.optional() });

export const liveBusesOutput = z.looseObject({
  ...lineTool,
  /** Without stop_code: buses by direction, furthest along first. */
  directions: z.array(z.looseObject({ direction: s, from: s, to: s, totalStops: n, buses: z.array(bus) })).optional(),
  unmatched: z.array(z.looseObject({ vehicle: s })).optional(),
  /** With stop_code: buses still heading to the stop, nearest first. */
  stop: n.optional(),
  arrivals: z
    .array(
      z.looseObject({
        direction: s,
        to: s,
        stopName: s,
        stopNumbers: z.array(n),
        approaching: z.array(bus.extend({ stopsAway: n, etaMinutes: n })),
      }),
    )
    .optional(),
  buses: z.array(bus).optional(),
  note: s.optional(),
});

const stopLine = z.looseObject({ line: s, name: nullable(s), direction: s, toward: s, stopNumber: n, totalStops: n });
export const stopLinesOutput = z.looseObject({
  stop: n,
  name: nullable(s).optional(),
  total: n,
  lines: z.array(stopLine),
  ending: z.array(stopLine),
  message,
});

const tripEnd = z.looseObject({ label: s, how: s });
const directOption = z.looseObject({
  changes: z.literal(0),
  line: s,
  name: nullable(s),
  direction: s,
  toward: s,
  board: routeStop.extend({ walkM: n }),
  alight: routeStop.extend({ walkM: n }),
  stops: n,
  rideMinutes: n,
  walkMinutes: n,
  score: n,
  everyMinutes: nullable(n),
  /** Not in İETT's line list and not announced today: may not be running. */
  unverified: z.boolean(),
  nextBus,
  liveNote: nullable(s),
  disruptions,
});
const leg = z.looseObject({
  line: s,
  orLines: z.array(s),
  name: nullable(s),
  direction: s,
  toward: s,
  board: routeStop,
  alight: routeStop,
  stops: n,
  rideMinutes: n,
  everyMinutes: nullable(n),
  unverified: z.boolean(),
  nextBus,
  liveNote: nullable(s),
  disruptions,
});
const changeOption = z.looseObject({
  changes: z.literal(1),
  legs: z.tuple([leg, leg]),
  walkStartM: n,
  walkEndM: n,
  transferWalkM: n,
  sameStop: z.boolean(),
  rideMinutes: n,
  walkMinutes: n,
  score: n,
});
export const findRouteOutput = z.looseObject({
  /** What each end was understood as; missing when an end couldn't be resolved. */
  from: tripEnd.optional(),
  to: tripEnd.optional(),
  total: n,
  direct: n.optional(),
  withChange: n.optional(),
  /** Set when the two places are within walking distance (or walking is as fast). */
  distanceM: nullable(n).optional(),
  results: z.array(z.union([directOption, changeOption])),
  note: s.optional(),
  message,
});

export const disruptionsOutput = z.looseObject({
  line: nullable(s),
  found: z.literal(false).optional(),
  total: n.optional(),
  notices: n.optional(),
  cancelledTrips: n.optional(),
  otherAnnouncements: n.optional(),
  results: z
    .array(
      z.looseObject({
        line: s,
        lineName: nullable(s),
        kind: z.enum(["trip", "notice"]),
        recordedAt: nullable(s),
        message: s,
        cancelled: nullable(z.looseObject({ from: s, time: s })),
      }),
    )
    .optional(),
  message,
});

export const timetableOutput = z.looseObject({
  ...lineTool,
  stop: n.optional(),
  directions: z
    .array(
      z.looseObject({
        direction: s,
        from: s,
        to: s,
        dayType: z.enum(["weekday", "saturday", "sunday"]),
        atStop: z.looseObject({ code: n, name: s, stopNumber: n, totalStops: n, minutesFromStart: n }).optional(),
        count: n,
        first: nullable(s),
        last: nullable(s),
        byHour: z.array(s),
        cancelled: z.array(s),
        upcoming: z.array(z.looseObject({ time: s, minutesUntil: n, cancelled: z.literal(true).optional() })),
        everyMinutes: nullable(n).optional(),
      }),
    )
    .optional(),
  note: s.optional(),
  holiday: s.optional(),
});
