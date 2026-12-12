/** Tools about one line: its details, its stops, and where its buses are now. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Line, type Stop } from "../iett/client.js";
import { arrivalsAtStop, placeBuses, withEta } from "../live.js";
import { directionsToward, findLines } from "../search.js";
import * as schemas from "../schemas.js";
import { MAX_TEXT, type ToolContext, describeRoute, formatAge, formatBus, formatDirection, formatLine, info, lookupLine, ok, rideClock, routeFor, safely, stopsAwayText, towardNote, unknownLine } from "./common.js";

export function registerLineTools(server: McpServer, ctx: ToolContext): void {
  const { client, now } = ctx;

  server.registerTool(
    "get_line_info",
    {
      title: "Get İETT bus line info",
      description:
        "Look up an Istanbul İETT bus line by its code (e.g. '500T', '25G') or find lines by places in their route name " +
        "(e.g. 'Sarıyer Taksim'). Returns the route endpoints, length, typical trip time and fare type. " +
        "Note: route names only list a line's two ends, not every stop along the way.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code like '500T', or place names from the route"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum lines when searching by name"),
      },
      outputSchema: schemas.lineInfoOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, limit }) =>
      safely(async () => {
        const all = await client.getAllLines();
        const { exact, total, results } = findLines(all, line, limit);
        // A running line missing from İETT's line list (e.g. 10B) still has a route. Look for one only when
        // the input looks like a code or nothing else matched, so a name search doesn't cost an İETT request.
        if (!exact && (total === 0 || /\d/.test(line))) {
          const unlisted = await lookupLine(client, all, line);
          if (unlisted) {
            const l: Line = { code: unlisted.code, name: unlisted.name, fare: null, lengthKm: null, tripMinutes: null };
            const note = "İETT's line list doesn't include this line, so its length, trip time and fare are unknown; the name is from its route.";
            return ok(`Line ${l.code}:\n${formatLine(l)}\n(${note})`, { exact: true, total: 1, results: [l], note });
          }
        }
        if (total === 0) {
          return info(`No İETT line matches "${line}". Check the code (e.g. '500T') or try a place name from the route.`, {
            total,
            results,
          });
        }
        const header = exact ? `Line ${results[0]!.code}:` : `Found ${total} line(s) matching "${line}":`;
        const more = total > results.length ? `\n(${total - results.length} more; narrow the query.)` : "";
        return ok(`${header}\n${results.map(formatLine).join("\n")}${more}`, { exact, total, results });
      }),
  );

  server.registerTool(
    "get_line_stops",
    {
      title: "Get the stops along an İETT bus line",
      description:
        "List the stops of an Istanbul İETT bus line in travel order, for each direction. " +
        "Use it to check whether a line serves a stop, or how many stops lie between two places. " +
        "Accepts line codes loosely ('78s' finds '78Ş'). Pass 'toward' to get only the direction heading to a place.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '25G' or '500T'"),
        toward: z
          .string()
          .trim()
          .min(2).max(MAX_TEXT)
          .optional()
          .describe("Only return the direction whose final stop matches this, e.g. 'Taksim'"),
      },
      outputSchema: schemas.lineStopsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, toward }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        const { directions } = await routeFor(client, match.code);
        if (directions.length === 0) {
          return info(`İETT has no stop data for line ${match.code} (${match.name}) right now.`, {
            line: match.code,
            directions,
          });
        }

        let shown = directions;
        let note = "";
        if (toward) {
          const found = directionsToward(directions, toward);
          if (found.matches.length) shown = found.matches;
          note = towardNote(toward, found);
        }

        const text = `Line ${match.code} (${match.name})${note ? `\n(${note})` : ""}\n\n${shown.map(formatDirection).join("\n\n")}`;
        return ok(text, { line: match.code, name: match.name, directions: shown, ...(note && { note }) });
      }),
  );

  server.registerTool(
    "get_live_buses",
    {
      title: "Get live İETT bus positions",
      description:
        "Show where an Istanbul İETT line's buses are right now, placed on the route by their nearest stop. " +
        "Pass 'stop_code' (from search_stops) to get only the buses still heading to that stop and how many stops away " +
        "each one is, which answers 'is my bus close?'. Positions come from İETT's fleet tracking and can lag; " +
        "some lines have no tracked buses. İETT limits this data to about 100 requests per hour, so avoid polling.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '500T' or '15F'"),
        stop_code: z.number().int().positive().optional().describe("Stop code from search_stops, e.g. 113352"),
      },
      outputSchema: schemas.liveBusesOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, stop_code }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        const [buses, route] = await Promise.all([client.getLiveBuses(match.code), routeFor(client, match.code)]);
        const title = `Line ${match.code} (${match.name})`;
        if (buses.length === 0) {
          return info(
            `${title}: no buses are reporting their position right now. The line may not be running at this hour, ` +
              "or its buses may not be tracked.",
            { line: match.code, buses: [] },
          );
        }

        const t = now();
        if (stop_code == null) {
          const placed = placeBuses(buses, route, t);
          const groups = placed.directions.filter((g) => g.buses.length);
          const text = groups
            .map((g) => `${describeRoute(g.from, g.to)} (${g.buses.length} bus${g.buses.length === 1 ? "" : "es"}):\n` +
              g.buses.map((b) => formatBus(b, g.totalStops)).join("\n"))
            .join("\n\n");
          const extra = placed.unmatched.length
            ? `\n\nNot matched to this line's stop list (${placed.unmatched.length}):\n` +
              placed.unmatched
                .map((b) => `  - ${b.vehicle}${b.destination ? ` toward ${b.destination}` : ""}`)
                .join("\n")
            : "";
          return ok(`${title}: ${buses.length} bus(es) on the road.\n\n${text}${extra}`, {
            line: match.code,
            directions: groups,
            unmatched: placed.unmatched,
          });
        }

        const arrivals = arrivalsAtStop(buses, route, stop_code, t);
        if (arrivals.length === 0) {
          return info(
            `Line ${match.code} doesn't stop at stop ${stop_code}. Use get_line_stops to see its route, ` +
              "or search_stops to find the right stop code for this line.",
            { line: match.code, stop: stop_code, arrivals: [] },
          );
        }

        // Minutes from each bus to the stop, with the distance-based clock find_route uses.
        const minutesAlong = rideClock(route, lines, match.code);
        const timed = withEta(arrivals, route, (dir) => minutesAlong(route, dir));

        const text = timed
          .map((a) => {
            const where = a.stopNumbers.length > 1 ? `stops ${a.stopNumbers.join(" and ")}` : `stop ${a.stopNumber}`;
            const heading = a.stopNumbers.length > 1 && a.stopNumbers[0] === 1 ? `On the loop from ${a.to}` : `Toward ${a.to}`;
            const header = `${heading}, at ${a.stopName} (${where} on the route):`;
            if (a.approaching.length === 0) return `${header}\n  - No tracked bus is on its way yet; the last ones have already passed.`;
            return `${header}\n` +
              a.approaching
                .map((b) => {
                  const eta = b.stopsAway > 0 ? `, about ${Math.max(1, b.etaMinutes)} min` : "";
                  const near = b.nearestStopName && b.stopsAway > 0 ? `, near ${b.nearestStopName}` : "";
                  return `  - ${b.vehicle}: ${stopsAwayText(b.stopsAway)}${eta}${near} (${formatAge(b.ageSeconds)})`;
                })
                .join("\n");
          })
          .join("\n\n");
        const note = "Minutes are estimates from distance along the route and the line's typical trip time; traffic changes them.";
        return ok(`${title}\n\n${text}\n\n(${note})`, { line: match.code, stop: stop_code, arrivals: timed, note });
      }),
  );
}
