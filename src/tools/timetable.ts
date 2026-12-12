/** get_timetable: a line's scheduled departures, at its first stop or estimated at any stop. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { headwayAround, holidayWarning, istanbulClock, nextDeparturesWithCancellations, shiftDepartures, shiftTimes, summarizeDay } from "../schedule.js";
import { directionsToward, normalizeLineCode, routeEnds } from "../search.js";
import { normalize } from "../text.js";
import type { Line, DayType } from "../iett/client.js";
import * as schemas from "../schemas.js";
import { DAY_LABELS, MAX_TEXT, type ToolContext, formatWait, info, lookupLine, ok, rideClock, routeFor, safely, towardNote, unknownLine, withinMs } from "./common.js";

export function registerTimetable(server: McpServer, ctx: ToolContext): void {
  const { client, now } = ctx;

  server.registerTool(
    "get_timetable",
    {
      title: "Get an İETT line's timetable",
      description:
        "Scheduled departures of an Istanbul İETT line from the first stop of each direction. By default shows " +
        "today's next departures (Istanbul time) plus the first and last bus; pass 'day' for another day type and " +
        "'full' for every departure. Today's departures that İETT has announced as cancelled are marked, so the " +
        "next listed bus is one that runs. Times are at the starting stop, not at stops along the way: to see " +
        "whether a bus is close to a stop, use get_live_buses. Public holidays may run a different schedule.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).describe("Line code, e.g. '500T'"),
        day: z.enum(["today", "weekday", "saturday", "sunday"]).default("today").describe("Which schedule to show"),
        toward: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Only the direction heading to this place, e.g. 'Levent'"),
        full: z.boolean().default(false).describe("List every departure, grouped by hour"),
        count: z.number().int().min(1).max(20).default(5).describe("How many upcoming departures to show for today"),
        stop_code: z.number().int().positive().optional().describe("Estimate times at this stop instead of the first stop, e.g. 113352"),
      },
      outputSchema: schemas.timetableOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, day, toward, full, count, stop_code }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = await lookupLine(client, lines, line);
        if (!match) return unknownLine(lines, line);

        // Today's cancellations are extra: never fail or hold up the timetable for them.
        const announcementsP =
          day === "today"
            ? withinMs(client.getAnnouncements().catch(() => null), 5000)
            : Promise.resolve(null);
        const [{ departures }, route, announcements] = await Promise.all([
          client.getTimetable(match.code),
          routeFor(client, match.code),
          announcementsP,
        ]);
        const title = `Line ${match.code} (${match.name})`;
        if (departures.length === 0) {
          return info(`İETT has no timetable for ${title}.`, { line: match.code, directions: [] });
        }

        // Label directions by their end stops, falling back to the line name ("A - B": G is A→B).
        const ends = routeEnds(match.name) ?? { from: match.name, to: match.name };
        const label = (dir: string) => {
          const d = route.directions.find((r) => r.direction === dir);
          if (d) return { from: d.from, to: d.to };
          return dir === "D" ? { from: ends.to, to: ends.from } : ends;
        };

        // Outbound (G) first, like get_line_stops.
        let dirs = [...new Set(departures.map((d) => d.direction))].sort((a, b) => (a === "G" ? -1 : b === "G" ? 1 : a.localeCompare(b)));
        let note = "";
        let narrowed = false; // toward picked some directions
        if (toward) {
          const found = directionsToward(route.directions, toward);
          let filtered = dirs.filter((d) => found.matches.some((m) => m.direction === d));
          if (filtered.length) {
            note = towardNote(toward, found);
          } else {
            // Directions without a stop list can still match by the line name.
            filtered = dirs.filter((d) => normalize(label(d).to).includes(normalize(toward)));
            note = filtered.length
              ? `Toward "${toward}": matched by the line name, since İETT has no stop list for this direction.`
              : towardNote(toward, { matches: [], via: null });
          }
          if (filtered.length) {
            dirs = filtered;
            narrowed = true;
          }
        }

        // With a stop: how long after leaving the first stop each direction's buses get there.
        type AtStop = { code: number; name: string; stopNumber: number; totalStops: number; minutesFromStart: number };
        const atStop = new Map<string, AtStop>();
        if (stop_code != null) {
          const minutesAlong = rideClock(route, lines, match.code);
          for (const dir of dirs) {
            const d = route.directions.find((r) => r.direction === dir);
            const index = d ? d.stops.findIndex((s) => s.code === stop_code) : -1;
            if (index < 0) continue;
            const t = minutesAlong(route, d!);
            atStop.set(dir, { code: stop_code, name: d!.stops[index]!.name, stopNumber: index + 1, totalStops: d!.stops.length, minutesFromStart: Math.round(t[index]! - t[0]!) });
          }
          if (!atStop.size) {
            const which = narrowed ? ` heading toward "${toward}"` : "";
            return info(
              `Line ${match.code} doesn't stop at stop ${stop_code}${which}. Use get_line_stops to see its route, or get_stop_lines to see which lines do stop there.`,
              { line: match.code, stop: stop_code, directions: [] },
            );
          }
          dirs = dirs.filter((d) => atStop.has(d));
        }

        // Cancelled trips name the stop they were to leave from. Match it to the direction that starts
        // there; trips starting mid-route (a garage, a short-turn) aren't in this timetable and get a note.
        const lineKey = normalizeLineCode(match.code);
        const cancellations = (announcements ?? []).filter((a) => a.kind === "trip" && a.cancelled && normalizeLineCode(a.line) === lineKey);
        const allDirs = [...new Set(departures.map((d) => d.direction))];
        const firstStop = (dir: string) => normalize(route.directions.find((r) => r.direction === dir)?.stops[0]?.name ?? label(dir).from);
        const cancelledByDir = new Map<string, Set<string>>(allDirs.map((d) => [d, new Set<string>()]));
        const unplaced: string[] = [];
        for (const a of cancellations) {
          const { from, time } = a.cancelled!;
          const dir = allDirs.find((d) => firstStop(d) === normalize(from));
          const scheduled = dir && departures.some((d) => d.direction === dir && d.time === time);
          if (dir && scheduled) cancelledByDir.get(dir)!.add(time);
          else unplaced.push(`${time} from ${from}`);
        }

        const clock = istanbulClock(now());
        const dayType: DayType = day === "today" ? clock.dayType : day;
        const sections = dirs.map((dir) => {
          const { from, to } = label(dir);
          const stop = atStop.get(dir);
          // At a stop along the way, every time moves by the ride there, cancellations included.
          const shift = stop?.minutesFromStart ?? 0;
          const deps = shift ? shiftDepartures(departures, shift) : departures;
          const cancelled = day === "today" ? shiftTimes(cancelledByDir.get(dir)!, shift) : new Set<string>();
          const summary = summarizeDay(deps, dir, dayType, cancelled);
          const upcoming = day === "today" ? nextDeparturesWithCancellations(deps, dir, clock, count, cancelled) : [];
          const heading = from === to ? `Loop from ${from}` : `From ${from} toward ${to}`;
          const where = !stop
            ? ""
            : stop.stopNumber === 1
              ? `, at ${stop.name} (the first stop)`
              : `, at ${stop.name} (stop ${stop.stopNumber} of ${stop.totalStops}, about ${stop.minutesFromStart} min after leaving)`;
          const lines = [`${heading}${where}, ${DAY_LABELS[dayType]}:`];
          if (summary.count === 0) lines.push("  No departures scheduled.");
          else lines.push(`  ${summary.count} departures, first ${summary.first}, last ${summary.last}.`);
          if (cancelled.size) {
            lines.push(`  Cancelled today: ${[...cancelled].sort().join(", ")} (İETT announcement).`);
          }
          const everyMinutes = day === "today" ? headwayAround(deps, dir, clock) : null;
          if (day === "today" && summary.count > 0) {
            lines.push(
              upcoming.length
                ? `  Next: ${upcoming.map((u) => `${u.time} (${u.cancelled ? "cancelled" : formatWait(u.minutesUntil)})`).join(", ")}`
                : "  No more departures today.",
            );
            if (everyMinutes != null) lines.push(`  Around now, a bus about every ${everyMinutes} min.`);
          }
          if (full) lines.push(...summary.byHour.map((h) => `    ${h}`));
          return {
            text: lines.join("\n"),
            data: { direction: dir, from, to, dayType, ...(stop && { atStop: stop }), ...summary, cancelled: [...cancelled].sort(), upcoming, ...(day === "today" && { everyMinutes }) },
          };
        });

        const caveat = atStop.size
          ? `Times at stop ${stop_code} are estimates: the scheduled departure from the first stop plus an estimated ride from distance and the line's typical trip time. Traffic changes them.`
          : "Times are departures from the first stop.";
        const extra = day === "today" && unplaced.length
          ? `Also cancelled today, on trips that start partway along the route and aren't in this timetable: ${unplaced.join(", ")}.`
          : "";
        const marks = full && sections.some((x) => x.data.cancelled.length) ? "× marks a cancelled departure." : "";
        const holiday = day === "today" ? holidayWarning(now()) : null;
        const tail = [holiday, extra, marks, caveat].filter(Boolean).join(" ");
        const text = `${title}${note ? `\n(${note})` : ""}\n\n${sections.map((x) => x.text).join("\n\n")}\n\n(${tail})`;
        const notes = [...(note ? [note] : []), tail];
        return ok(text, { line: match.code, directions: sections.map((x) => x.data), note: notes.join(" "), ...(holiday && { holiday }) });
      }),
  );
}
