import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Geocoder } from "./geocode.js";
import { IettClient } from "./iett/client.js";
import { NETWORK_PROGRESS, SERVER_NAME, SERVER_VERSION, withProgress, type ServerOptions, type ToolContext, type ToolExtra } from "./tools/common.js";
import { registerDisruptions } from "./tools/disruptions.js";
import { registerFindRoute } from "./tools/findRoute.js";
import { registerLineTools } from "./tools/lines.js";
import { registerStopTools } from "./tools/stops.js";
import { registerTimetable } from "./tools/timetable.js";

export { SERVER_NAME, SERVER_VERSION, withProgress, type ServerOptions, type ToolExtra } from "./tools/common.js";
export { clusterStops, paceIndex } from "./tools/findRoute.js";

export function createServer(client: IettClient = new IettClient(), options: ServerOptions = {}): McpServer {
  const progressEveryMs = options.progressEveryMs ?? 2000;
  const ctx: ToolContext = {
    client,
    geocoder: options.geocoder ?? new Geocoder(),
    now: options.now ?? Date.now,
    whileDownloading: (extra, run) => withProgress(extra, progressEveryMs, NETWORK_PROGRESS, () => !client.loadedNetwork(), run),
  };
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // Registration order is the order clients list the tools in.
  registerStopTools(server, ctx);
  registerLineTools(server, ctx);
  registerFindRoute(server, ctx);
  registerDisruptions(server, ctx);
  registerTimetable(server, ctx);
  return server;
}
