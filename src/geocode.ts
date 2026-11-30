/**
 * Place-name lookup through OpenStreetMap's Nominatim, so users can name a
 * residential site, street or landmark instead of sharing coordinates.
 *
 * Nominatim's usage policy (https://operations.osmfoundation.org/policies/nominatim/)
 * asks for at most 1 request per second, an identifying User-Agent, caching
 * of results, and attribution. All four are handled here.
 */
import { ISTANBUL_BOUNDS } from "./geo.js";
import { VERSION } from "./version.js";

export const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
export const OSM_ATTRIBUTION = "Place data © OpenStreetMap contributors (ODbL).";
export const MIN_INTERVAL_MS = 1100;
/** Nominatim usually answers in under a second; with one retry a slow moment costs ~16 s, not a failure. */
const DEFAULT_TIMEOUT_MS = 8_000;
/** Identifies the app, as Nominatim requires, without naming the person running it. */
export const USER_AGENT = `iett-mcp/${VERSION}`;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 500;

export class GeocodeError extends Error {
  /** Timeouts, network errors and 5xx responses: worth one more try. */
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = "GeocodeError";
  }
}

export interface Place {
  name: string;
  /** Full OSM address, e.g. "Lounge 2 Halkalı, Atakent Mahallesi, Küçükçekmece, İstanbul, ...". */
  address: string;
  lat: number;
  lon: number;
  /** OSM category, e.g. "residential", "apartments", "station". */
  type: string | null;
}

export interface GeocoderOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Minimum gap between requests; Nominatim allows 1 per second. */
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface RawPlace {
  name?: unknown;
  display_name?: unknown;
  lat?: unknown;
  lon?: unknown;
  type?: unknown;
}

export function toPlaces(raw: unknown): Place[] {
  if (!Array.isArray(raw)) throw new GeocodeError("Nominatim returned an unexpected response.");
  const places: Place[] = [];
  for (const r of raw as RawPlace[]) {
    const lat = Number(r?.lat);
    const lon = Number(r?.lon);
    const address = typeof r?.display_name === "string" ? r.display_name : "";
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !address) continue;
    const name = typeof r.name === "string" && r.name ? r.name : address.split(",")[0]!.trim();
    places.push({ name, address, lat, lon, type: typeof r.type === "string" ? r.type : null });
  }
  return places;
}

/**
 * Generic words people add to a site's name ("İstanbul Lounge 2 Sitesi") that
 * OSM names often leave out. Nominatim needs every word to match, so a query
 * with one of these can miss a place that is mapped.
 */
const GENERIC_WORDS = new Set(
  ["sitesi", "site", "evleri", "konutları", "konutlari", "rezidans", "residence", "residences", "apartmanı", "apartmani", "apt", "blokları", "bloklari"],
);

/** The query without generic site words, or null when there are none to drop (or nothing would be left). */
export function simplifyQuery(query: string): string | null {
  const words = query.trim().split(/\s+/);
  const kept = words.filter((w) => !GENERIC_WORDS.has(w.toLocaleLowerCase("tr")));
  return kept.length && kept.length < words.length ? kept.join(" ") : null;
}

export class Geocoder {
  private readonly cache = new Map<string, { expiresAt: number; value: Promise<Place[]> }>();
  /** Requests run one after another so the 1/s spacing holds under concurrent calls. */
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = -Infinity;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: GeocoderOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Search, retrying without generic words like "sitesi" when the exact query finds nothing. */
  async find(query: string, limit: number): Promise<{ query: string; places: Place[] }> {
    const places = await this.search(query, limit);
    const simpler = places.length ? null : simplifyQuery(query);
    if (!simpler) return { query, places };
    return { query: simpler, places: await this.search(simpler, limit) };
  }

  search(query: string, limit: number): Promise<Place[]> {
    const key = `${query.toLocaleLowerCase("tr")}|${limit}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.value;

    // One retry for transient failures, queued like any request so the 1/s spacing holds.
    const value = this.enqueue(() => this.request(query, limit)).catch((err) => {
      if (err instanceof GeocodeError && err.retryable) return this.enqueue(() => this.request(query, limit));
      throw err;
    });
    this.cache.set(key, { expiresAt: this.now() + CACHE_TTL_MS, value });
    value.catch(() => this.cache.delete(key)); // never cache failures
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const wait = this.lastRequestAt + (this.opts.minIntervalMs ?? MIN_INTERVAL_MS) - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastRequestAt = this.now();
      return run();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async request(query: string, limit: number): Promise<Place[]> {
    const b = ISTANBUL_BOUNDS;
    const params = new URLSearchParams({
      q: query,
      format: "jsonv2",
      limit: String(limit),
      countrycodes: "tr",
      viewbox: `${b.minLon},${b.maxLat},${b.maxLon},${b.minLat}`,
      bounded: "1",
      "accept-language": "tr,en",
    });
    const doFetch = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await doFetch(`${NOMINATIM_URL}?${params}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GeocodeError(`Could not reach OpenStreetMap's place search (${err instanceof Error ? err.message : String(err)}).`, true);
    }
    if (res.status === 429) throw new GeocodeError("OpenStreetMap's place search is rate limiting requests.");
    if (!res.ok) throw new GeocodeError(`OpenStreetMap's place search answered HTTP ${res.status}.`, res.status >= 500);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new GeocodeError("OpenStreetMap's place search returned invalid JSON.");
    }
    return toPlaces(body);
  }
}
