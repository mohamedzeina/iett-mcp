/** get_disruptions: İETT's announcements of cancelled trips, detours and closures. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Line } from "../iett/client.js";
import { normalizeLineCode, resolveLine } from "../search.js";
import { normalize, tokens } from "../text.js";
import * as schemas from "../schemas.js";
import { MAX_TEXT, type ToolContext, info, ok, safely, unknownLine } from "./common.js";

export function registerDisruptions(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  server.registerTool(
    "get_disruptions",
    {
      title: "Get İETT disruptions and announcements",
      description:
        "Current İETT announcements: cancelled trips (a scheduled departure that won't run) and notices such as " +
        "detours, road closures and stop changes. Filter by line, by a place or street mentioned in the notice " +
        "(e.g. 'Kadıköy', 'Recep Peker'), or by kind. Use it when a user asks whether their bus is running normally, " +
        "or before relying on get_timetable. Announcements cover today; İETT gives no end time for them.",
      inputSchema: {
        line: z.string().trim().min(1).max(MAX_TEXT).optional().describe("Line code, e.g. '500T' or '10B'"),
        query: z.string().trim().min(2).max(MAX_TEXT).optional().describe("Place, street or stop named in the notice, e.g. 'Bostancı'"),
        kind: z.enum(["all", "notice", "trip"]).default("all").describe("'notice' for detours and closures, 'trip' for cancelled departures"),
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum announcements to return"),
      },
      outputSchema: schemas.disruptionsOutput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, query, kind, limit }) =>
      safely(async () => {
        const words = query ? tokens(query) : [];
        if (query && words.length === 0) {
          return info(`"${query}" has no letters or digits to search for. Use a place or street name, e.g. "Kadıköy".`, {
            line: null,
            total: 0,
            results: [],
          });
        }
        let code: string | undefined;
        let title = "İETT announcements";
        const all = await client.getAnnouncements();
        if (line) {
          const lines = await client.getAllLines();
          const match = resolveLine(lines, line);
          // İETT's line list misses a few running lines (e.g. 10B) that do have announcements.
          const fromAnnouncements = match ? undefined : all.find((a) => normalizeLineCode(a.line) === normalizeLineCode(line));
          if (!match && !fromAnnouncements) return unknownLine(lines, line);
          code = match?.code ?? fromAnnouncements!.line;
          const name = match?.name ?? fromAnnouncements!.lineName;
          title = `Announcements for line ${code}${name ? ` (${name})` : ""}`;
        }
        // The two services spell some codes differently (line list "92Ş", announcements "92S").
        const lineKey = code ? normalizeLineCode(code) : undefined;
        const onLine = lineKey ? all.filter((a) => normalizeLineCode(a.line) === lineKey) : all;
        const matching = onLine.filter(
          (a) =>
            (kind === "all" || a.kind === kind) &&
            words.every((w) => normalize(`${a.message} ${a.lineName ?? ""}`).includes(w)),
        );
        // Detours and closures affect every trip, so list them before single cancelled trips;
        // then by line and time, so a limit cuts off a predictable part of the list.
        const order = (a: (typeof all)[number]) => `${a.kind === "notice" ? 0 : 1}\u0000${a.line}\u0000${a.cancelled?.time ?? a.recordedAt ?? ""}`;
        matching.sort((a, b) => order(a).localeCompare(order(b), "tr"));
        const results = matching.slice(0, limit);
        const kindLabel = kind === "trip" ? "cancelled trips only" : kind === "notice" ? "notices only" : "";
        const filters = [query && `"${query}"`, kindLabel].filter(Boolean).join(", ");
        const scope = filters ? ` matching ${filters}` : "";

        if (matching.length === 0) {
          // Only an unfiltered answer says anything about whether service is normal.
          const hidden = onLine.length;
          const where = code ? ` for line ${code}` : "";
          const text = filters
            ? `No current İETT announcements${where}${scope}.` +
              (hidden ? ` ${hidden} other announcement(s)${where} don't match; call without query or kind to see them.` : "")
            : `İETT reports no current disruptions${where}: no cancelled trips, detours or closures.`;
          return info(text, { line: code ?? null, total: 0, otherAnnouncements: hidden, results: [] });
        }

        const notices = matching.filter((a) => a.kind === "notice").length;
        const trips = matching.length - notices;
        const lineCount = new Set(matching.map((a) => a.line)).size;
        const summary =
          `${title}${scope}: ${notices} notice(s) and ${trips} cancelled trip(s)` + (code ? "" : ` across ${lineCount} line(s)`) + ".";
        const fmt = (a: (typeof results)[number]) => {
          const when = a.recordedAt ? ` (recorded ${a.recordedAt})` : "";
          const head = a.kind === "trip"
            ? a.cancelled
              ? `Cancelled: the ${a.cancelled.time} departure from ${a.cancelled.from}`
              : "Cancelled trip"
            : "Notice";
          return `- ${a.line}${a.lineName ? ` ${a.lineName}` : ""} | ${head}${when}: ${a.message}`;
        };
        const more = matching.length > results.length ? `\n(${matching.length - results.length} more; filter by line, query or kind, or raise limit.)` : "";
        return ok(`${summary}\n${results.map(fmt).join("\n")}${more}`, {
          line: code ?? null,
          total: matching.length,
          notices,
          cancelledTrips: trips,
          results,
        });
      }),
  );
}
