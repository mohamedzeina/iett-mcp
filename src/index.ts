#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultCacheStore } from "./diskCache.js";
import { IettClient } from "./iett/client.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol, so all logging must go to stderr.
async function main() {
  // Stops, lines and routes are kept on disk, so a new session doesn't download them again.
  const server = createServer(new IettClient({ store: defaultCacheStore() }));
  await server.connect(new StdioServerTransport());
  console.error("iett MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
