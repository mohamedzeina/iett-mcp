/**
 * Serve MCP over Streamable HTTP instead of stdio, e.g. to run one server for
 * several clients or as a remote connector.
 *
 * Stateless: each POST gets a fresh MCP server object, but all of them share
 * one İETT client and one geocoder, so caches (and İETT's live-data quota, and
 * Nominatim's 1 request/second) are shared by everyone using this server.
 *
 * Listens on 127.0.0.1 by default, and then only accepts requests whose Host
 * header is that address, so a web page can't reach it through DNS rebinding.
 * Bind to another address only behind something that authenticates users.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Geocoder } from "./geocode.js";
import { IettClient } from "./iett/client.js";
import { createServer, type ServerOptions } from "./server.js";

/** JSON-RPC requests here are tiny; anything bigger is a mistake or abuse. */
export const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface HttpOptions extends Omit<ServerOptions, "geocoder"> {
  port?: number;
  host?: string;
  client?: IettClient;
  geocoder?: Geocoder;
}

class TooLarge extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new TooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Start serving at http://host:port/mcp. Resolves once listening; port 0 picks a free one. */
export async function startHttp(opts: HttpOptions = {}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const host = opts.host ?? "127.0.0.1";
  const client = opts.client ?? new IettClient();
  const geocoder = opts.geocoder ?? new Geocoder();
  let allowedHosts: string[] | undefined;

  const http = createHttpServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const reply = (status: number, body: string) => {
      res.writeHead(status, { "Content-Type": "application/json" }).end(body);
    };
    const rpcError = (status: number, message: string) =>
      reply(status, JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));

    if (path === "/health") return reply(200, '{"status":"ok"}');
    if (path !== "/mcp") return rpcError(404, "Not found. The MCP endpoint is /mcp.");
    // Stateless: no sessions, so no server-initiated stream (GET) or session end (DELETE).
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    if (allowedHosts && !allowedHosts.includes(req.headers.host ?? "")) return rpcError(403, "Forbidden host.");

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      return err instanceof TooLarge ? rpcError(413, "Request body too large.") : rpcError(400, "Invalid JSON.");
    }
    const mcp = createServer(client, { ...opts, geocoder });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("iett-mcp: error handling an HTTP request:", err);
      if (!res.headersSent) rpcError(500, "Internal server error.");
    }
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port ?? 3000, host, () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  if (LOOPBACK.has(host)) allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  const shown = host.includes(":") ? `[${host}]` : host;
  return {
    server: http,
    url: `http://${shown}:${port}/mcp`,
    close: () => new Promise<void>((resolve) => {
      http.closeAllConnections();
      http.close(() => resolve());
    }),
  };
}
