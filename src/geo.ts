const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in meters between two lat/lon points (haversine). */
export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

/**
 * Bounding box around every İETT stop (lat 40.784–41.478, lon 27.999–29.907
 * in Nov 2026) plus a few km of margin. Used to catch swapped or wrong
 * coordinates, so it must never exclude a real stop: some Tuzla stops sit
 * south of lat 40.8.
 */
export const ISTANBUL_BOUNDS = { minLat: 40.75, maxLat: 41.6, minLon: 27.95, maxLon: 29.95 } as const;

export function isInIstanbul(lat: number, lon: number): boolean {
  const b = ISTANBUL_BOUNDS;
  return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
}
