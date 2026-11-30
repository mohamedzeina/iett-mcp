import { callSoapDataSet, callSoapJson, type DataSetRow, type SoapOptions } from "./soap.js";

const ROUTE_SERVICE = "UlasimAnaVeri/HatDurakGuzergah.asmx";
const STOP_DETAIL_SERVICE = "ibb/ibb.asmx";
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

function parsePoint(wkt: string | null): { lat: number | null; lon: number | null } {
  const m = wkt?.match(/POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i);
  if (!m) return { lat: null, lon: null };
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

function yesNo(value: string | null, yes: string): boolean | null {
  if (!value) return null;
  return value.trim().toLocaleLowerCase("tr-TR") === yes;
}

export function toStop(raw: RawStop): Stop {
  return {
    code: raw.SDURAKKODU,
    name: raw.SDURAKADI.trim(),
    district: raw.ILCEADI?.trim() || null,
    direction: raw.SYON?.trim() || null,
    ...parsePoint(raw.KOORDINAT),
    wheelchairAccessible: yesNo(raw.ENGELLIKULLANIM, "uygun"),
    smartDisplay: raw.AKILLI ? raw.AKILLI.trim().toUpperCase() !== "YOK" : null,
  };
}

const round = (n: number | null, digits: number) =>
  n == null ? null : Math.round(n * 10 ** digits) / 10 ** digits;

export function toLine(raw: RawLine): Line {
  return {
    code: raw.SHATKODU.trim(),
    name: raw.SHATADI.trim(),
    fare: raw.TARIFE?.trim() || null,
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

interface CacheEntry<T> {
  expiresAt: number;
  value: Promise<T>;
}

export interface IettClientOptions extends SoapOptions {
  cacheTtlMs?: number;
  now?: () => number;
}

/**
 * Typed access to İETT data. The full stop (~15k) and line (~800) lists are
 * downloaded once and cached in memory, then searched locally.
 */
export class IettClient {
  private stops?: CacheEntry<Stop[]>;
  private lines?: CacheEntry<Line[]>;
  private lineStops = new Map<string, CacheEntry<LineStops>>();
  private readonly ttl: number;
  private readonly now: () => number;

  constructor(private readonly opts: IettClientOptions = {}) {
    this.ttl = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  getAllStops(): Promise<Stop[]> {
    this.stops = this.cached(this.stops, async () => {
      const raw = await callSoapJson<RawStop[]>(ROUTE_SERVICE, "GetDurak_json", { DurakKodu: "" }, this.opts);
      return raw.map(toStop);
    });
    return this.stops.value;
  }

  getAllLines(): Promise<Line[]> {
    this.lines = this.cached(this.lines, async () => {
      const raw = await callSoapJson<RawLine[]>(ROUTE_SERVICE, "GetHat_json", { HatKodu: "" }, this.opts);
      return raw.map(toLine);
    });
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

  private cached<T>(entry: CacheEntry<T> | undefined, load: () => Promise<T>): CacheEntry<T> {
    if (entry && entry.expiresAt > this.now()) return entry;
    const fresh: CacheEntry<T> = { expiresAt: this.now() + this.ttl, value: load() };
    // Don't keep a failed download around; the next call should try again.
    fresh.value.catch(() => {
      fresh.expiresAt = 0;
    });
    return fresh;
  }
}
