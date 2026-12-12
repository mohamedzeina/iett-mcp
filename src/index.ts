#!/usr/bin/env node
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultCacheStore } from "./diskCache.js";
import { startHttp } from "./http.js";
import { IettClient } from "./iett/client.js";
import { createServer } from "./server.js";

const USAGE = `Usage: iett-mcp [--http [--port 3000] [--host 127.0.0.1]]

Without options, serves MCP over stdio, the way MCP clients launch it.
  --http         serve MCP over Streamable HTTP at /mcp instead
  --port <n>     HTTP port (default 3000, or $PORT)
  --host <addr>  address to listen on (default 127.0.0.1). Anything else
                 exposes the server to your network: there is no authentication.`;

// stdout carries the MCP protocol over stdio, so all logging must go to stderr.
async function main() {
  const { values } = parseArgs({
    options: {
      http: { type: "boolean", default: false },
      port: { type: "string" },
      host: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return console.error(USAGE);
  // Stops, lines and routes are kept on disk, so a new session doesn't download them again.
  const client = new IettClient({ store: defaultCacheStore() });

  if (!values.http) {
    if (values.port || values.host) throw new Error("--port and --host only apply with --http.");
    await createServer(client).connect(new StdioServerTransport());
    console.error("iett MCP server running on stdio");
    return;
  }
  const port = Number(values.port ?? process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port ?? process.env.PORT}`);
  const { url } = await startHttp({ client, port, host: values.host });
  console.error(`iett MCP server listening at ${url}`);
}

main().catch((err) => {
  console.error("Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
