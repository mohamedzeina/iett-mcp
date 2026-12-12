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
  /** Set when İETT has announced this departure won't run today. */
  cancelled?: true;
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

/**
 * Like nextDepartures, but marks departures in `cancelled` ("HH:MM") and keeps
 * going until `count` departures that do run are listed, so a cancellation
 * never hides the next real bus.
 */
export function nextDeparturesWithCancellations(
  deps: Departure[],
  direction: string,
  clock: IstanbulClock,
  count: number,
  cancelled: ReadonlySet<string>,
): UpcomingDeparture[] {
  if (cancelled.size === 0) return nextDepartures(deps, direction, clock, count);
  const out: UpcomingDeparture[] = [];
  let running = 0;
  for (const d of nextDepartures(deps, direction, clock, count + cancelled.size)) {
    if (running === count) break;
    if (cancelled.has(d.time)) out.push({ ...d, cancelled: true });
    else {
      out.push(d);
      running++;
    }
  }
  return out;
}

export interface DaySummary {
  count: number;
  first: string | null;
  last: string | null;
  /** All times in service order, grouped by hour: "06: 00 05 10". */
  byHour: string[];
}

/** `cancelled` ("HH:MM") times get a "×" after their minutes in `byHour`, e.g. "18: 00 10× 20". */
export function summarizeDay(
  deps: Departure[],
  direction: string,
  dayType: DayType,
  cancelled: ReadonlySet<string> = new Set(),
): DaySummary {
  const day = serviceDay(timesFor(deps, direction, dayType));
  const groups = new Map<string, string[]>();
  for (const t of day) {
    const time = formatMinutes(t);
    const [hh, mm] = time.split(":") as [string, string];
    groups.set(hh, [...(groups.get(hh) ?? []), cancelled.has(time) ? `${mm}×` : mm]);
  }
  return {
    count: day.length,
    first: day.length ? formatMinutes(day[0]!) : null,
    last: day.length ? formatMinutes(day[day.length - 1]!) : null,
    byHour: [...groups.entries()].map(([hh, mins]) => `${hh}: ${mins.join(" ")}`),
  };
}

/**
 * Departures moved `minutes` later, e.g. to estimate when buses reach a stop
 * partway along the route. Listing order is kept, so serviceDay still finds
 * midnight: a 23:50 departure moved 20 minutes becomes 00:10, a jump back that
 * reads as crossing midnight, just like an after-midnight departure.
 */
export function shiftDepartures(deps: Departure[], minutes: number): Departure[] {
  return deps.map((d) => ({ ...d, time: formatMinutes(toMinutes(d.time) + minutes) }));
}

/** A set of "HH:MM" times moved `minutes` later. */
export const shiftTimes = (times: ReadonlySet<string>, minutes: number): Set<string> =>
  new Set([...times].map((t) => formatMinutes(toMinutes(t) + minutes)));

/**
 * Typical minutes between buses in one direction around `minutes` (Istanbul
 * time, at the first stop): the median gap between departures within
 * `windowMin` either side. Uses the service day that is running then: today's,
 * or after midnight the tail of the previous day's. Null with fewer than two
 * departures in the window, where a frequency would mean little.
 */
export function headwayAround(
  deps: Departure[],
  direction: string,
  clock: IstanbulClock,
  minutes = clock.minutes,
  windowMin = 60,
): number | null {
  const candidates: [DayType, number][] = [
    [clock.dayType, minutes],
    [clock.previousDayType, minutes + DAY],
  ];
  for (const [dayType, at] of candidates) {
    const near = serviceDay(timesFor(deps, direction, dayType)).filter((t) => Math.abs(t - at) <= windowMin);
    if (near.length < 2) continue;
    const gaps = near.slice(1).map((t, i) => t - near[i]!).sort((a, b) => a - b);
    const mid = gaps.length / 2;
    return Math.round(gaps.length % 2 ? gaps[Math.floor(mid)]! : (gaps[mid - 1]! + gaps[mid]!) / 2);
  }
  return null;
}

// ─── Public holidays ────────────────────────────────────────────────────────

export interface Holiday {
  name: string;
  /** Only the afternoon is a holiday (an arife, or 28 October). */
  halfDay: boolean;
  /** For a bayram: which day of it (1 = first), else null. */
  bayramDay: number | null;
}

/** Turkey's fixed-date public holidays, by "MM-DD". */
const FIXED_HOLIDAYS: Record<string, string> = {
  "01-01": "New Year's Day",
  "04-23": "National Sovereignty and Children's Day",
  "05-01": "Labour and Solidarity Day",
  "05-19": "Commemoration of Atatürk, Youth and Sports Day",
  "07-15": "Democracy and National Unity Day",
  "08-30": "Victory Day",
  "10-29": "Republic Day",
};

/**
 * Religious holidays follow the lunar calendar, so their dates come from
 * Diyanet's calendar year by year. Add each new year here; past the last year
 * listed, only fixed-date holidays are known. [arife, first day, number of days]
 */
const BAYRAMS: [name: string, arife: string, days: number][] = [
  ["Ramazan Bayramı", "2026-03-19", 3],
  ["Kurban Bayramı", "2026-05-26", 4],
  ["Ramazan Bayramı", "2027-03-08", 3],
  ["Kurban Bayramı", "2027-05-15", 4],
];
/** The last year BAYRAMS covers. */
export const HOLIDAYS_KNOWN_UNTIL = 2027;

const addDays = (isoDate: string, n: number) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The public holiday on the Istanbul date of `nowMs`, if any. A bayram wins over a fixed holiday on the same day. */
export function holidayOn(nowMs: number): Holiday | null {
  const date = new Date(nowMs + ISTANBUL_OFFSET_MS).toISOString().slice(0, 10);
  for (const [name, arife, days] of BAYRAMS) {
    if (date === arife) return { name: `${name} eve (arife)`, halfDay: true, bayramDay: null };
    for (let d = 1; d <= days; d++) if (date === addDays(arife, d)) return { name, halfDay: false, bayramDay: d };
  }
  const mmdd = date.slice(5);
  if (FIXED_HOLIDAYS[mmdd]) return { name: FIXED_HOLIDAYS[mmdd]!, halfDay: false, bayramDay: null };
  if (mmdd === "10-28") return { name: "Republic Day eve", halfDay: true, bayramDay: null };
  return null;
}

/**
 * A warning for timetables on a holiday, or null when there's nothing to warn
 * about. İETT doesn't run its normal timetable on public holidays, and picks
 * which one for each holiday (usually Sunday's on the first day of a bayram,
 * Saturday's on the rest), so this says so rather than guessing.
 */
export function holidayWarning(nowMs: number): string | null {
  const h = holidayOn(nowMs);
  if (!h || istanbulClock(nowMs).dayType === "sunday") return null; // Sunday's timetable runs anyway
  if (h.halfDay) {
    return `Today is ${h.name}, a half-day holiday from the afternoon; İETT may run fewer buses later in the day than this timetable shows.`;
  }
  const which = h.bayramDay === 1 ? "the Sunday" : h.bayramDay ? "the Saturday" : "the Sunday or Saturday";
  const day = h.bayramDay ? ` (day ${h.bayramDay})` : "";
  return (
    `Today is ${h.name}${day}, a public holiday. İETT doesn't run its regular timetable on holidays: it usually runs ${which} ` +
    `timetable and announces the plan beforehand. The times here are the regular ones; for a better guess, look at day: ` +
    `"${h.bayramDay && h.bayramDay > 1 ? "saturday" : "sunday"}".`
  );
}
