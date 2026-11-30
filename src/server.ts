import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { IettClient, type Line, type LineDirection, type Stop } from "./iett/client.js";
import { IettError } from "./iett/soap.js";
import { findLines, resolveLine, searchStops } from "./search.js";
import { normalize } from "./text.js";

export const SERVER_NAME = "iett";
export const SERVER_VERSION = "0.1.0";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

/** Turn failures into messages the model can act on, instead of crashing the call. */
async function safely(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    const message =
      err instanceof IettError
        ? `${err.message} The İETT service may be temporarily down; try again in a minute.`
        : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function formatStop(s: Stop): string {
  const parts = [`${s.name} (stop code ${s.code})`];
  if (s.district) parts.push(`district: ${s.district}`);
  if (s.direction) parts.push(`buses toward: ${s.direction}`);
  if (s.lat != null && s.lon != null) parts.push(`location: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`);
  if (s.wheelchairAccessible != null) parts.push(`wheelchair accessible: ${s.wheelchairAccessible ? "yes" : "no"}`);
  return `- ${parts.join(" | ")}`;
}

function formatLine(l: Line): string {
  const parts = [`${l.code}: ${l.name}`];
  if (l.lengthKm != null) parts.push(`${l.lengthKm} km`);
  if (l.tripMinutes != null) parts.push(`~${l.tripMinutes} min per trip`);
  if (l.fare) parts.push(`fare: ${l.fare}`);
  return `- ${parts.join(" | ")}`;
}

/** Response for a line code that doesn't exist, with close matches as hints. */
function unknownLine(lines: Line[], input: string): ToolResult {
  const similar = findLines(lines, input, 5).results;
  const hint = similar.length ? ` Similar lines: ${similar.map((l) => l.code).join(", ")}.` : "";
  return ok(`There is no İETT line with code "${input}".${hint} Use get_line_info to search by route name.`, {
    line: input,
    found: false,
  });
}

function formatDirection(d: LineDirection): string {
  const stops = d.stops.map(
    (s, i) => `  ${i + 1}. ${s.name} (stop code ${s.code}${s.district ? `, ${s.district}` : ""})`,
  );
  return `${d.from} → ${d.to} (${d.stops.length} stops):\n${stops.join("\n")}`;
}

export function createServer(client: IettClient = new IettClient()): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "search_stops",
    {
      title: "Search İETT bus stops",
      description:
        "Search Istanbul İETT bus stops by name, optionally within a district. " +
        "Matching ignores Turkish accents and case, so 'kadikoy' finds 'KADIKÖY'. " +
        "Many places have several stops (one per direction); each result says which way its buses go. " +
        "Returns stop codes, which other tools accept.",
      inputSchema: {
        query: z.string().trim().min(2).describe("Stop name or part of it, e.g. 'Zincirlikuyu' or 'Kadıköy iskele'"),
        district: z.string().trim().min(2).optional().describe("Limit to a district (ilçe), e.g. 'Beşiktaş'"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum results to return"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, district, limit }) =>
      safely(async () => {
        const { total, results } = searchStops(await client.getAllStops(), query, { district, limit });
        if (total === 0) {
          const where = district ? ` in district "${district}"` : "";
          return ok(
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
    "get_line_info",
    {
      title: "Get İETT bus line info",
      description:
        "Look up an Istanbul İETT bus line by its code (e.g. '500T', '25G') or find lines by places in their route name " +
        "(e.g. 'Sarıyer Taksim'). Returns the route endpoints, length, typical trip time and fare type. " +
        "Note: route names only list a line's two ends, not every stop along the way.",
      inputSchema: {
        line: z.string().trim().min(1).describe("Line code like '500T', or place names from the route"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum lines when searching by name"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, limit }) =>
      safely(async () => {
        const { exact, total, results } = findLines(await client.getAllLines(), line, limit);
        if (total === 0) {
          return ok(`No İETT line matches "${line}". Check the code (e.g. '500T') or try a place name from the route.`, {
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
        line: z.string().trim().min(1).describe("Line code, e.g. '25G' or '500T'"),
        toward: z
          .string()
          .trim()
          .min(2)
          .optional()
          .describe("Only return the direction whose final stop matches this, e.g. 'Taksim'"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ line, toward }) =>
      safely(async () => {
        const lines = await client.getAllLines();
        const match = resolveLine(lines, line);
        if (!match) return unknownLine(lines, line);

        const { directions } = await client.getLineStops(match.code);
        if (directions.length === 0) {
          return ok(`İETT has no stop data for line ${match.code} (${match.name}) right now.`, {
            line: match.code,
            directions,
          });
        }

        let shown = directions;
        let note = "";
        if (toward) {
          const target = normalize(toward);
          const filtered = directions.filter((d) => normalize(d.to).includes(target));
          if (filtered.length) shown = filtered;
          else note = `\n(No direction ends at "${toward}", so both are shown.)`;
        }

        const text = `Line ${match.code} (${match.name})${note}\n\n${shown.map(formatDirection).join("\n\n")}`;
        return ok(text, { line: match.code, name: match.name, directions: shown });
      }),
  );

  return server;
}
