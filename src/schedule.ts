import type { DayType, Departure } from "./iett/client.js";

const DAY = 24 * 60;
const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3 all year

export interface IstanbulClock {
  dayType: DayType;
  /** Day type of the previous calendar day, for after-midnight departures. */
  previousDayType: DayType;
  /** Minutes since midnight, Istanbul time. */
  minutes: number;
}

const dayTypeOf = (weekday: number): DayType => (weekday === 0 ? "sunday" : weekday === 6 ? "saturday" : "weekday");

/** Istanbul's local day type and time for a UTC timestamp. Public holidays are not handled. */
export function istanbulClock(nowMs: number): IstanbulClock {
  const local = new Date(nowMs + ISTANBUL_OFFSET_MS);
  const weekday = local.getUTCDay();
  return {
    dayType: dayTypeOf(weekday),
    previousDayType: dayTypeOf((weekday + 6) % 7),
    minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
  };
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function formatMinutes(m: number): string {
  const d = ((m % DAY) + DAY) % DAY;
  return `${String(Math.floor(d / 60)).padStart(2, "0")}:${String(d % 60).padStart(2, "0")}`;
}

/**
 * Order a day's departure times as one service day. Service can run past
 * midnight (05:40 … 23:45, 00:00, 00:20), and İETT lists each day's times in
 * service order. Walk that order and treat a jump back of more than 12 hours
 * as crossing midnight, so later times get +24h. Smaller jumps (route
 * variants listed out of order) are just sorted.
 *
 * A "largest gap" rule fails here: lines that only run mornings and evenings
 * have a bigger gap at midday than overnight.
 *
 * A service day wraps at most once and spans less than 24 hours: after the
 * wrap, only times earlier than the day's first departure are after midnight.
 * A daytime time listed late (e.g. a route variant appended at the end) keeps
 * its own day instead of being pushed to tomorrow.
 */
export function serviceDay(timesInIettOrder: string[]): number[] {
  let latest = -Infinity;
  let dayStart = Infinity;
  let wrapped = false;
  const out = new Set<number>();
  for (const t of timesInIettOrder.map(toMinutes)) {
    if (!wrapped && t < latest - DAY / 2) wrapped = true;
    if (!wrapped) {
      dayStart = Math.min(dayStart, t);
      latest = Math.max(latest, t);
      out.add(t);
    } else {
      out.add(t < dayStart ? t + DAY : t);
    }
  }
  return [...out].sort((a, b) => a - b);
}

const timesFor = (deps: Departure[], direction: string, dayType: DayType) =>
  deps.filter((d) => d.direction === direction && d.dayType === dayType).map((d) => d.time);

export interface UpcomingDeparture {
  time: string;
  minutesUntil: number;
}

/**
 * The next `count` departures in one direction within the next 24 hours,
 * including the after-midnight tail of the previous day's service. Today's own
 * after-midnight departures can be more than 24h away (that's tomorrow night),
 * and would duplicate the previous day's tail, so they're left out.
 */
export function nextDepartures(
  deps: Departure[],
  direction: string,
  clock: IstanbulClock,
  count: number,
): UpcomingDeparture[] {
  const today = serviceDay(timesFor(deps, direction, clock.dayType))
    .filter((t) => t >= clock.minutes)
    .map((t) => ({ t, until: t - clock.minutes }));
  const lateTail = serviceDay(timesFor(deps, direction, clock.previousDayType))
    .filter((t) => t >= DAY && t - DAY >= clock.minutes)
    .map((t) => ({ t, until: t - DAY - clock.minutes }));

  return [...lateTail, ...today]
    .filter((d) => d.until < DAY)
    .sort((a, b) => a.until - b.until)
    .slice(0, count)
    .map(({ t, until }) => ({ time: formatMinutes(t), minutesUntil: until }));
}

export interface DaySummary {
  count: number;
  first: string | null;
  last: string | null;
  /** All times in service order, grouped by hour: "06: 00 05 10". */
  byHour: string[];
}

export function summarizeDay(deps: Departure[], direction: string, dayType: DayType): DaySummary {
  const day = serviceDay(timesFor(deps, direction, dayType));
  const groups = new Map<string, string[]>();
  for (const t of day) {
    const [hh, mm] = formatMinutes(t).split(":") as [string, string];
    groups.set(hh, [...(groups.get(hh) ?? []), mm]);
  }
  return {
    count: day.length,
    first: day.length ? formatMinutes(day[0]!) : null,
    last: day.length ? formatMinutes(day[day.length - 1]!) : null,
    byHour: [...groups.entries()].map(([hh, mins]) => `${hh}: ${mins.join(" ")}`),
  };
}
