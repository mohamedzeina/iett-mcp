import type { CacheStore } from "../diskCache.js";
import { RateLimiter } from "../rateLimit.js";
import { callSoapDataSet, callSoapJson, IettError, RateLimitError, type DataSetRow, type SoapOptions } from "./soap.js";

const ROUTE_SERVICE = "UlasimAnaVeri/HatDurakGuzergah.asmx";
const STOP_DETAIL_SERVICE = "ibb/ibb.asmx";
const FLEET_SERVICE = "FiloDurum/SeferGerceklesme.asmx";
const TIMETABLE_SERVICE = "UlasimAnaVeri/PlanlananSeferSaati.asmx";
const ANNOUNCEMENT_SERVICE = "UlasimDinamikVeri/Duyurular.asmx";
/**
 * Every line's stops in one DurakDetay_GYY call (~82k rows, ~14 s). Give it
 * more time than smaller calls, without a retry, so a hung İETT still fails
 * inside the ~60 s many MCP clients allow.
 */
const NETWORK_TIMEOUT_MS = 45_000;
/** Announcements change during the day; a few minutes old is fine. */
const ANNOUNCEMENT_CACHE_TTL_MS = 5 * 60 * 1000;
const LIVE_CACHE_TTL_MS = 30 * 1000;
/** İETT documents a limit of 100 requests/hour for the fleet service; keep a margin. */
const LIVE_REQUESTS_PER_HOUR = 90;
const DEFAULT_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // stops and lines change rarely

/** Raw stop record as returned by İETT's GetDurak_json. */
export interface RawStop {
  SDURAKKODU: number;
  SDURAKADI: string;
  KOORDINAT: string | null; // "POINT (lon lat)"
  ILCEADI: string | null;
  SYON: string | null;
  AKILLI: string | null;
  FIZIKI: string | null;
  DURAK_TIPI: string | null;
  ENGELLIKULLANIM: string | null;
}

/** Raw line record as returned by İETT's GetHat_json. */
export interface RawLine {
  SHATKODU: string;
  SHATADI: string;
  TARIFE: string | null;
  HAT_UZUNLUGU: number | null;
  SEFER_SURESI: number | null;
}

export interface Stop {
  code: number;
  name: string;
  district: string | null;
  /** The direction buses at this stop are heading (İETT's "yön"). */
  direction: string | null;
  lat: number | null;
  lon: number | null;
  wheelchairAccessible: boolean | null;
  smartDisplay: boolean | null;
}

export interface Line {
  code: string;
  name: string;
  fare: string | null;
  lengthKm: number | null;
  tripMinutes: number | null;
}

/** A trimmed string, or null for anything else (İETT sometimes sends null or other types). */
function text(v: unknown): string | null {
  return typeof v === "string" ? v.trim() || null : null;
}

const isRecord = (r: unknown): r is Record<string, unknown> => typeof r === "object" && r !== null;

/**
 * Validate that İETT sent a list, then keep only the records `isValid`
 * accepts. One malformed row shouldn't hide the other 15,000 stops.
 */
export function mapRecords<R, T>(raw: unknown, isValid: (r: Record<string, unknown>) => boolean, map: (r: R) => T): T[] {
  if (!Array.isArray(raw)) throw new IettError("İETT returned data in an unexpected format.");
  return raw.filter((r) => isRecord(r) && isValid(r)).map((r) => map(r as R));
}

export const isValidStop = (r: Record<string, unknown>) =>
  typeof r.SDURAKKODU === "number" && Number.isFinite(r.SDURAKKODU) && text(r.SDURAKADI) != null;
export const isValidLine = (r: Record<string, unknown>) => text(r.SHATKODU) != null && text(r.SHATADI) != null;
export const isValidLiveBus = (r: Record<string, unknown>) => text(r.kapino) != null && text(r.hatkodu) != null;

function parsePoint(wkt: unknown): { lat: number | null; lon: number | null } {
  const m = text(wkt)?.match(/POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i);
  if (!m) return { lat: null, lon: null };
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

function yesNo(value: unknown, yes: string): boolean | null {
  const v = text(value);
  return v == null ? null : v.toLocaleLowerCase("tr-TR") === yes;
}

export function toStop(raw: RawStop): Stop {
  return {
    code: raw.SDURAKKODU,
    name: text(raw.SDURAKADI) ?? "",
    district: text(raw.ILCEADI),
    direction: text(raw.SYON),
    ...parsePoint(raw.KOORDINAT),
    wheelchairAccessible: yesNo(raw.ENGELLIKULLANIM, "uygun"),
    smartDisplay: text(raw.AKILLI) == null ? null : text(raw.AKILLI)!.toUpperCase() !== "YOK",
  };
}

const round = (n: unknown, digits: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : null;

export function toLine(raw: RawLine): Line {
  return {
    code: text(raw.SHATKODU) ?? "",
    name: text(raw.SHATADI) ?? "",
    fare: text(raw.TARIFE),
    lengthKm: round(raw.HAT_UZUNLUGU, 1),
    tripMinutes: round(raw.SEFER_SURESI, 0),
  };
}

/** One stop on a line's route, in travel order. */
export interface LineStop {
  sequence: number;
  code: number;
  name: string;
  district: string | null;
  lat: number | null;
  lon: number | null;
}

export interface LineDirection {
  /** İETT's direction code: "G" (gidiş, outbound) or "D" (dönüş, return). */
  direction: string;
  from: string;
  to: string;
  stops: LineStop[];
}

export interface LineStops {
  line: string;
  directions: LineDirection[];
}

const toNumber = (v: string | undefined) => (v && Number.isFinite(Number(v)) ? Number(v) : null);

/** Split an all-lines DurakDetay_GYY response into each line's ordered stops. */
export function toNetwork(rows: DataSetRow[]): LineStops[] {
  const byLine = new Map<string, DataSetRow[]>();
  for (const r of rows) {
    const code = r.HATKODU?.trim();
    const stop = toNumber(r.DURAKKODU);
    if (!code || !stop) continue;
    let list = byLine.get(code);
    if (!list) byLine.set(code, (list = []));
    list.push(r);
  }
  return [...byLine.entries()].map(([code, list]) => toLineStops(code, list));
}

/** Group DurakDetay_GYY rows by direction (outbound first) and sort by sequence. */
export function toLineStops(line: string, rows: DataSetRow[]): LineStops {
  const byDirection = new Map<string, LineStop[]>();
  for (const r of rows) {
    const dir = r.YON?.trim() || "?";
    const stop: LineStop = {
      sequence: toNumber(r.SIRANO) ?? 0,
      code: toNumber(r.DURAKKODU) ?? 0,
      name: (r.DURAKADI ?? "").replace(/\s+/g, " ").trim(),
      district: r.ILCEADI?.trim() || null,
      lon: toNumber(r.XKOORDINATI),
      lat: toNumber(r.YKOORDINATI),
    };
    byDirection.set(dir, [...(byDirection.get(dir) ?? []), stop]);
  }

  const order = (d: string) => (d === "G" ? 0 : d === "D" ? 1 : 2);
  const directions = [...byDirection.entries()]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([direction, stops]) => {
      stops.sort((a, b) => a.sequence - b.sequence);
      return { direction, from: stops[0]!.name, to: stops[stops.length - 1]!.name, stops };
    });
  return { line, directions };
}

/** Raw vehicle record as returned by İETT's GetHatOtoKonum_json. */
export interface RawLiveBus {
  kapino: string;
  boylam: string | null;
  enlem: string | null;
  hatkodu: string;
  guzergahkodu: string | null;
  hatad: string | null;
  yon: string | null;
  son_konum_zamani: string | null;
  yakinDurakKodu: string | null;
}

export interface LiveBus {
  /** Fleet door number painted on the bus, e.g. "C-418". */
  vehicle: string;
  line: string;
  /** "G" or "D", matching the directions of getLineStops. */
  direction: string | null;
  /** Destination shown on the bus. */
  destination: string | null;
  lat: number | null;
  lon: number | null;
  nearestStopCode: number | null;
  /** ISO timestamp of the last position report. */
  updatedAt: string | null;
}

/** İETT reports Istanbul local time (UTC+3, no DST) without an offset. */
export function parseIstanbulTime(value: string | null): string | null {
  const m = value?.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  return m ? `${m[1]}T${m[2]}+03:00` : null;
}

export function toLiveBus(raw: RawLiveBus): LiveBus {
  return {
    vehicle: text(raw.kapino) ?? "",
    line: text(raw.hatkodu) ?? "",
    direction: text(raw.guzergahkodu)?.match(/_([GD])_/)?.[1] ?? null,
    destination: text(raw.yon),
    lat: toNumber(text(raw.enlem) ?? undefined),
    lon: toNumber(text(raw.boylam) ?? undefined),
    nearestStopCode: toNumber(text(raw.yakinDurakKodu) ?? undefined),
    updatedAt: parseIstanbulTime(text(raw.son_konum_zamani)),
  };
}

/** Raw scheduled departure as returned by GetPlanlananSeferSaati_json. */
export interface RawDeparture {
  SHATKODU: string;
  HATADI: string | null;
  /** Route code; İETT spells the field this way (the docs say SGUZERGAH). */
  SGUZERAH: string | null;
  SYON: string | null;
  SGUNTIPI: string | null;
  DT: string | null;
}

export type DayType = "weekday" | "saturday" | "sunday";

export interface Departure {
  /** "G" or "D", matching getLineStops. */
  direction: string;
  dayType: DayType;
  /** Departure from the direction's first stop, "HH:MM" in Istanbul time. */
  time: string;
}

export interface Timetable {
  line: string;
  departures: Departure[];
}

const DAY_TYPES: Record<string, DayType> = { I: "weekday", C: "saturday", P: "sunday" };

/** Map, validate and de-duplicate İETT's departures (route variants can repeat a time). */
export function toTimetable(line: string, rows: unknown): Timetable {
  if (!Array.isArray(rows)) throw new IettError("İETT returned data in an unexpected format.");
  const seen = new Set<string>();
  const departures: Departure[] = [];
  for (const r of rows as RawDeparture[]) {
    if (!isRecord(r)) continue;
    const direction = text(r.SYON);
    const dayType = DAY_TYPES[text(r.SGUNTIPI) ?? ""];
    const time = text(r.DT);
    if (!direction || !dayType || !time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) continue;
    const key = `${direction}|${dayType}|${time}`;
    if (seen.has(key)) continue;
    seen.add(key);
    departures.push({ direction, dayType, time });
  }
  return { line, departures };
}

/** Raw announcement as returned by GetDuyurular_json. */
export interface RawAnnouncement {
  HATKODU: string;
  HAT: string | null;
  /** "Sefer" (one trip won't run) or "Günlük" (a notice for the day, e.g. a detour). */
  TIP: string | null;
  /** e.g. "Kayit Saati: 16:07". */
  GUNCELLEME_SAATI: string | null;
  MESAJ: string;
}

export type AnnouncementKind = "trip" | "notice";

export interface Announcement {
  line: string;
  lineName: string | null;
  /** "trip": a single scheduled departure is cancelled; "notice": a detour, closure or other notice. */
  kind: AnnouncementKind;
  /** Istanbul time the notice was recorded, "HH:MM", when İETT gives one. */
  recordedAt: string | null;
  message: string;
  /** For trip cancellations in İETT's standard wording: where and when the cancelled trip was to leave. */
  cancelled: { from: string; time: string } | null;
}

/** "BOSTANCI PERONLAR dan Saat 17:50 de hareket etmesi planlanan seferimiz ... yapilamayacaktir." */
const CANCELLED_TRIP = /^(.+?)\s*'?\s*(?:dan|den|tan|ten)\s+saat\s+(\d{1,2})[:.](\d{2})\s*'?\s*(?:da|de|ta|te)\s+hareket/i;

export function parseCancelledTrip(message: string): { from: string; time: string } | null {
  const m = message.match(CANCELLED_TRIP);
  return m ? { from: m[1]!.trim(), time: `${m[2]!.padStart(2, "0")}:${m[3]}` } : null;
}

export const isValidAnnouncement = (r: Record<string, unknown>) => text(r.HATKODU) != null && text(r.MESAJ) != null;

export function toAnnouncement(raw: RawAnnouncement): Announcement {
  const time = text(raw.GUNCELLEME_SAATI)?.match(/\b(\d{1,2}):(\d{2})\b/);
  // İETT pads some messages with double spaces.
  const message = (text(raw.MESAJ) ?? "").replace(/\s+/g, " ").trim();
  const kind: AnnouncementKind = text(raw.TIP)?.toLocaleLowerCase("tr-TR") === "sefer" ? "trip" : "notice";
  return {
    line: text(raw.HATKODU) ?? "",
    lineName: text(raw.HAT),
    // Anything that isn't a trip cancellation is treated as a general notice.
    kind,
    recordedAt: time ? `${time[1]!.padStart(2, "0")}:${time[2]}` : null,
    message,
    cancelled: kind === "trip" ? parseCancelledTrip(message) : null,
  };
}

/**
 * İETT re-records some notices during the day, so the same line, kind and
 * message can appear more than once. Keep one, with the latest record time.
 * Record times have no date; a repeat straddling midnight keeps "23:59" over
 * "00:01", which only changes the time shown.
 */
export function dedupeAnnouncements(list: Announcement[]): Announcement[] {
  const byKey = new Map<string, Announcement>();
  for (const a of list) {
    const key = `${a.line}\u0000${a.kind}\u0000${a.message}`;
    const seen = byKey.get(key);
    if (!seen || (a.recordedAt ?? "") > (seen.recordedAt ?? "")) byKey.set(key, a);
  }
  return [...byKey.values()];
}

/** After a failed refresh, how long to serve the previous result before trying İETT again. */
const STALE_RETRY_MS = 60_000;

interface CacheEntry<T> {
  expiresAt: number;
  value: Promise<T>;
  /** Set once the load succeeds, so a failed refresh can fall back to it. */
  loaded?: T;
}

export interface IettClientOptions extends SoapOptions {
  cacheTtlMs?: number;
  liveCacheTtlMs?: number;
  announcementCacheTtlMs?: number;
  liveRequestsPerHour?: number;
  now?: () => number;
  /** Keeps stops, lines and every route on disk between runs; none by default. */
  store?: CacheStore;
}

/**
 * Typed access to İETT data. The full stop (~15k) and line (~800) lists are
 * downloaded once and cached in memory, then searched locally.
 */
export class IettClient {
  private stops?: CacheEntry<Stop[]>;
  private lines?: CacheEntry<Line[]>;
  private lineStops = new Map<string, CacheEntry<LineStops>>();
  private liveBuses = new Map<string, CacheEntry<LiveBus[]>>();
  private timetables = new Map<string, CacheEntry<Timetable>>();
  private announcements?: CacheEntry<Announcement[]>;
  private network?: CacheEntry<LineStops[]>;
  private readonly ttl: number;
  private readonly now: () => number;
  private readonly liveLimiter: RateLimiter;

  constructor(private readonly opts: IettClientOptions = {}) {
    this.ttl = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = opts.now ?? Date.now;
    this.liveLimiter = new RateLimiter(opts.liveRequestsPerHour ?? LIVE_REQUESTS_PER_HOUR, 60 * 60 * 1000, this.now);
  }

  getAllStops(): Promise<Stop[]> {
    this.stops = this.cached(this.stops, async () => {
      const raw = await callSoapJson<RawStop[]>(ROUTE_SERVICE, "GetDurak_json", { DurakKodu: "" }, this.opts);
      const stops = mapRecords(raw, isValidStop, toStop);
      // İETT always has thousands of stops; an empty list means trouble, and caching it would hide every stop for 12h.
      if (stops.length === 0) throw new IettError("İETT returned no stops; its service may be having problems.", true);
      return stops;
    }, this.ttl, true, "stops");
    return this.stops.value;
  }

  getAllLines(): Promise<Line[]> {
    this.lines = this.cached(this.lines, async () => {
      const raw = await callSoapJson<RawLine[]>(ROUTE_SERVICE, "GetHat_json", { HatKodu: "" }, this.opts);
      const lines = mapRecords(raw, isValidLine, toLine);
      if (lines.length === 0) throw new IettError("İETT returned no bus lines; its service may be having problems.", true);
      return lines;
    }, this.ttl, true, "lines");
    return this.lines.value;
  }

  /**
   * Ordered stops for a line, per direction. `code` must be İETT's exact line
   * code (e.g. "25G", "78Ş"); unknown codes return no directions.
   */
  getLineStops(code: string): Promise<LineStops> {
    const entry = this.cached(this.lineStops.get(code), async () => {
      const rows = await callSoapDataSet(STOP_DETAIL_SERVICE, "DurakDetay_GYY", { hat_kodu: code }, this.opts);
      return toLineStops(code, rows);
    });
    this.lineStops.set(code, entry);
    return entry.value;
  }

  /** Scheduled departures for a line. `code` must be İETT's exact line code. */
  getTimetable(code: string): Promise<Timetable> {
    const entry = this.cached(this.timetables.get(code), async () => {
      const rows = await callSoapJson<RawDeparture[]>(TIMETABLE_SERVICE, "GetPlanlananSeferSaati_json", { HatKodu: code }, this.opts);
      return toTimetable(code, rows);
    });
    this.timetables.set(code, entry);
    return entry.value;
  }

  /**
   * Every line's ordered stops, for finding lines between two places. One
   * large download, cached like the stop list (12 h, old copy kept if a
   * refresh fails). Includes lines missing from GetHat_json.
   */
  getNetwork(): Promise<LineStops[]> {
    this.network = this.cached(
      this.network,
      async () => {
        const rows = await callSoapDataSet(STOP_DETAIL_SERVICE, "DurakDetay_GYY", { hat_kodu: "" }, {
          ...this.opts,
          timeoutMs: Math.max(this.opts.timeoutMs ?? 0, NETWORK_TIMEOUT_MS),
          retries: 0,
        });
        const network = toNetwork(rows);
        if (network.length === 0) throw new IettError("İETT returned no routes; its service may be having problems.", true);
        return network;
      },
      this.ttl,
      true,
      "network",
    );
    return this.network.value;
  }

  /** The all-routes download if it has already loaded, without starting one. */
  loadedNetwork(): LineStops[] | undefined {
    return this.network?.loaded;
  }

  /** Every current İETT announcement (trip cancellations, detours, closures). Cached for 5 minutes. */
  getAnnouncements(): Promise<Announcement[]> {
    this.announcements = this.cached(
      this.announcements,
      async () => {
        const raw = await callSoapJson<RawAnnouncement[]>(ANNOUNCEMENT_SERVICE, "GetDuyurular_json", {}, this.opts);
        return dedupeAnnouncements(mapRecords(raw, isValidAnnouncement, toAnnouncement));
      },
      this.opts.announcementCacheTtlMs ?? ANNOUNCEMENT_CACHE_TTL_MS,
    );
    return this.announcements.value;
  }

  /**
   * Current positions of a line's buses. `code` must be İETT's exact line code.
   * Cached for 30 seconds per line and rate limited to stay inside İETT's
   * hourly quota for this service.
   */
  getLiveBuses(code: string): Promise<LiveBus[]> {
    const ttl = this.opts.liveCacheTtlMs ?? LIVE_CACHE_TTL_MS;
    const entry = this.cached(
      this.liveBuses.get(code),
      async () => {
        if (!this.liveLimiter.tryAcquire()) {
          const minutes = Math.max(1, Math.ceil(this.liveLimiter.retryAfterMs() / 60_000));
          throw new RateLimitError(
            `İETT limits live bus data to about 100 requests per hour and this server has used its share. ` +
              `Live positions will be available again in about ${minutes} minute(s).`,
          );
        }
        // No retries: each attempt costs part of the hourly quota.
        const raw = await callSoapJson<RawLiveBus[]>(FLEET_SERVICE, "GetHatOtoKonum_json", { HatKodu: code }, {
          ...this.opts,
          retries: 0,
        });
        return mapRecords(raw, isValidLiveBus, toLiveBus);
      },
      ttl,
    );
    this.liveBuses.set(code, entry);
    return entry.value;
  }

  /**
   * Reuse `entry` while it is fresh, otherwise load again. With `keepStale`,
   * a failed reload falls back to the previous result: a 12-hour-old stop
   * list beats failing every tool while İETT is down.
   *
   * With `diskKey` and a store, a copy on disk younger than `ttl` is used
   * instead of downloading (and expires when it would have), a fresh download
   * is saved there, and an older copy still serves as the fallback.
   */
  private cached<T>(
    entry: CacheEntry<T> | undefined,
    load: () => Promise<T>,
    ttl = this.ttl,
    keepStale = false,
    diskKey?: string,
  ): CacheEntry<T> {
    if (entry && entry.expiresAt > this.now()) return entry;
    const store = diskKey ? this.opts.store : undefined;
    const fresh: CacheEntry<T> = { expiresAt: this.now() + ttl, value: Promise.resolve() as Promise<T> };
    const fromDisk = store ? store.read<T>(diskKey!).catch(() => undefined) : Promise.resolve(undefined);
    fresh.value = fromDisk.then((hit) => {
      const now = this.now();
      // A copy saved "in the future" means a wrong clock somewhere; don't trust its age.
      if (hit && hit.savedAt <= now && hit.savedAt + ttl > now) {
        fresh.expiresAt = hit.savedAt + ttl;
        fresh.loaded = hit.value;
        return hit.value;
      }
      const previous = keepStale ? (entry?.loaded ?? hit?.value) : undefined;
      return load().then(
        (value) => {
          fresh.loaded = value;
          if (store) this.save(store, diskKey!, value, now);
          return value;
        },
        (err) => {
          // Don't keep a failure around; the next call should try again.
          fresh.expiresAt = 0;
          if (previous === undefined) throw err;
          // Serve the old result, and give İETT a minute before trying again.
          fresh.expiresAt = this.now() + STALE_RETRY_MS;
          fresh.loaded = previous;
          return previous;
        },
      );
    });
    return fresh;
  }

  private diskWarned = false;

  /** Save in the background; a full disk or read-only home must never fail a tool call. */
  private save<T>(store: CacheStore, key: string, value: T, savedAt: number): void {
    store.write(key, value, savedAt).catch((err) => {
      if (this.diskWarned) return;
      this.diskWarned = true;
      console.error(`iett-mcp: couldn't save İETT data to the disk cache (${err instanceof Error ? err.message : String(err)}); continuing without it.`);
    });
  }
}
