/** Tools about stops: search by name, near a point, places via OpenStreetMap, and the lines at a stop. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Stop } from "../iett/client.js";
import { nearbyStops, normalizeLineCode, searchStops } from "../search.js";
import { distanceMeters, isInIstanbul } from "../geo.js";
import { OSM_ATTRIBUTION } from "../geocode.js";
import { linesAtStop, WALK_M_PER_MIN, type StopLine } from "../route.js";
import * as schemas from "../schemas.js";
import { MAX_TEXT, type ToolContext, formatStop, info, ok, safely } from "./common.js";

export function registerStopTools(server: McpServer, ctx: ToolContext): void {
  const { client, geocoder, now, whileDownloading } = ctx;

  server.registerTool(
    "search_stops",
    {
      title: "Search İETT bus stops",
      description:
        "Search Istanbul İETT bus stops by name, optionally within a district. " +
        "Matching ignores Turkish accents and case, so 'kadikoy' finds 'KADIKÖY'. " +
        "Many places have several stops (one per direction); each result says which way its buses go. " +
        "Every word of the query must appear in the stop's official name, and names are inconsistent: " +
        "'BOSTANCI İSKELE' includes 'iskele' (pier), but Kadıköy's pier stops are just 'KADIKÖY'. So search the " +
        "place name alone first and add words only to narrow down. For a landmark, site or address, find_place " +
        "then find_stops_near is often better. Returns stop codes, which other tools accept.",
      inputSchema: {
        query: z.string().trim().min(2).max(MAX_TEXT).describe("Stop name or part of it, e.g. 'Zincirlikuyu' or 'Kadıköy'"),
        district: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Limit to a district (ilçe), e.g. 'Beşiktaş'"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum results to return"),
      },
      outputSchema: schemas.searchStopsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, district, limit }) =>
      safely(async () => {
        if (!/[\p{L}\p{N}]/u.test(query)) {
          return info(`"${query}" has no letters or digits to search for. Use part of a stop name, e.g. "Kadıköy".`, {
            total: 0,
            results: [],
          });
        }
        const { total, results } = searchStops(await client.getAllStops(), query, { district, limit });
        if (total === 0) {
          const where = district ? ` in district "${district}"` : "";
          return info(
            `No İETT stops match "${query}"${where}. Try a shorter or different spelling, or drop the district filter.`,
            { total, results },
          );
        }
        const more = total > results.length ? `\n(${total - results.length} more matches; narrow the query or raise limit.)` : "";
        return ok(`Found ${total} stop(s) matching "${query}":\n${results.map(formatStop).join("\n")}${more}`, {
          total,
          results,
        });
      }),
  );

  server.registerTool(
    "find_stops_near",
    {
      title: "Find İETT bus stops near a location",
      description:
        "Find Istanbul İETT bus stops near a latitude/longitude, nearest first, with walking-distance estimates. " +
        "Use it when the user gives a place instead of a stop name: use coordinates the user shares, ones you know " +
        "for well-known landmarks, or ones from find_place. Results include stop codes for get_live_buses.",
      inputSchema: {
        latitude: z.number().min(-90).max(90).describe("Latitude, e.g. 41.0369 for Taksim Square"),
        longitude: z.number().min(-180).max(180).describe("Longitude, e.g. 28.9850 for Taksim Square"),
        radius_m: z.number().int().min(50).max(2000).default(400).describe("Search radius in meters"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum stops to return"),
      },
      outputSchema: schemas.findStopsNearOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ latitude, longitude, radius_m, limit }) =>
      safely(async () => {
        if (!isInIstanbul(latitude, longitude)) {
          return info(
            `(${latitude}, ${longitude}) is outside Istanbul. İETT only serves Istanbul; check the coordinates, ` +
              "and that latitude and longitude aren't swapped (Istanbul is around latitude 41, longitude 29).",
            { total: 0, results: [] },
          );
        }
        const { total, results } = nearbyStops(await client.getAllStops(), latitude, longitude, {
          radiusM: radius_m,
          limit,
        });
        if (total === 0) {
          return info(`No İETT stops within ${radius_m} m. Try a larger radius (up to 2000 m).`, { total, results });
        }
        // Straight-line distance underestimates real routes a little.
        const lines = results.map((s) => `${formatStop(s)} | ${s.distanceM} m (~${Math.max(1, Math.round(s.distanceM / WALK_M_PER_MIN))} min walk)`);
        const more = total > results.length ? `\n(${total - results.length} more within ${radius_m} m.)` : "";
        return ok(`${total} stop(s) within ${radius_m} m, nearest first:\n${lines.join("\n")}${more}`, { total, results });
      }),
  );

  server.registerTool(
    "find_place",
    {
      title: "Find a place in Istanbul",
      description:
        "Look up an Istanbul place by name or address (a residential site, street, neighbourhood, mall, school, " +
        "landmark) and get its coordinates, using OpenStreetMap. Use it when the user names where they are and " +
        "search_stops finds no stop by that name, then pass the coordinates to find_stops_near. Results come " +
        "best match first; check the address (neighbourhood, district) fits what the user said. Small sites may " +
        "be missing or named differently; if so, try the neighbourhood or a nearby street, or ask for coordinates.",
      inputSchema: {
        query: z.string().trim().min(2).max(MAX_TEXT).describe("Place name or address, e.g. 'İstanbul Lounge 2' or 'Bağdat Caddesi'"),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum places to return"),
      },
      outputSchema: schemas.findPlaceOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, limit }) =>
      safely(async () => {
        const { query: used, places } = await geocoder.find(query, limit);
        if (places.length === 0) {
          return info(
            `OpenStreetMap has no place in Istanbul matching "${query}". Try a shorter name, the neighbourhood ` +
              "or a nearby street, or ask the user to share their location as coordinates.",
            { total: 0, results: [] },
          );
        }
        const lines = places.map((p, i) => {
          const away = i > 0 ? ` | ${distanceMeters(places[0]!.lat, places[0]!.lon, p.lat, p.lon).toFixed(0)} m from the first result` : "";
          return `- ${p.name}${p.type ? ` (${p.type})` : ""} | ${p.address} | location: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}${away}`;
        });
        const text =
          `${places.length} place(s) matching "${used}"${used !== query ? ` (nothing matched "${query}" exactly)` : ""}, best first:\n${lines.join("\n")}\n` +
          `(Pass the coordinates to find_stops_near. ${OSM_ATTRIBUTION})`;
        return ok(text, { query: used, total: places.length, results: places, attribution: OSM_ATTRIBUTION });
      }),
  );

  server.registerTool(
    "get_stop_lines",
    {
      title: "List the İETT lines that serve a stop",
      description:
        "List every İETT bus line that stops at a given stop, with the direction each one is heading and where " +
        "the stop falls on its route. Answers 'which buses stop here?'. Lines that end at this stop are listed " +
        "separately, since you can't ride them onward from here. Take the stop code from search_stops or " +
        "find_stops_near, then use get_live_buses with the same stop_code to see how close each line's next bus " +
        "is. The first call downloads every route and can take about 20 seconds.",
      inputSchema: {
        stop_code: z.number().int().positive().describe("Stop code from search_stops, e.g. 113352"),
      },
      outputSchema: schemas.stopLinesOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ stop_code }, extra) =>
      safely(() => whileDownloading(extra, async () => {
        const [network, stops, lines] = await Promise.all([client.getNetwork(), client.getAllStops(), client.getAllLines()]);
        const names = new Map(lines.map((l) => [normalizeLineCode(l.code), l.name]));
        const named = (s: StopLine) => ({ ...s, name: names.get(normalizeLineCode(s.line)) ?? null });
        const found = linesAtStop(network, stop_code);
        const departing = found.departing.map(named);
        const ending = found.ending.map(named);
        const stop = stops.find((s) => s.code === stop_code);
        const stopName = stop?.name ?? network.flatMap((r) => r.directions).flatMap((d) => d.stops).find((s) => s.code === stop_code)?.name;
        if (!departing.length && !ending.length) {
          const what = stopName ? `No İETT line serves ${stopName} (stop ${stop_code}) right now.` : `There is no İETT stop with code ${stop_code}.`;
          return info(`${what} Use search_stops or find_stops_near to find a stop code.`, { stop: stop_code, total: 0, lines: [], ending: [] });
        }

        const fmt = (s: (typeof departing)[number]) => `- ${s.line}${s.name ? ` (${s.name})` : ""}, toward ${s.toward} | stop ${s.stopNumber} of ${s.totalStops}`;
        const lineCount = new Set(departing.map((s) => s.line)).size;
        const where = `${stopName ?? "Stop"} (stop ${stop_code}${stop?.direction ? `, buses toward ${stop.direction}` : ""})`;
        const parts = [`${where}: ${lineCount} line(s) depart from here.`];
        if (departing.length) parts.push(departing.map(fmt).join("\n"));
        if (ending.length) parts.push(`Ending here (no onward ride):\n${ending.map((s) => `- ${s.line}${s.name ? ` (${s.name})` : ""}`).join("\n")}`);
        return ok(parts.join("\n\n"), { stop: stop_code, name: stopName ?? null, total: departing.length, lines: departing, ending });
      })),
  );
}
