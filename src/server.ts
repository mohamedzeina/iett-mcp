import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { IettClient, type Stop } from "./iett/client.js";
import { IettError } from "./iett/soap.js";
import { searchStops } from "./search.js";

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

  return server;
}
