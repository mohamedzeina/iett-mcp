import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttp, MAX_BODY_BYTES } from "../src/http.js";
import { IettClient } from "../src/iett/client.js";
import { fakeIettFetch } from "./helpers.js";

const NOW = Date.parse("2026-11-30T15:55:00+03:00");
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function serve(fetchImpl: typeof fetch = fakeIettFetch().fetch, extra: { progressEveryMs?: number } = {}) {
  const http = await startHttp({ port: 0, client: new IettClient({ fetch: fetchImpl, retries: 0 }), now: () => NOW, ...extra });
  closers.push(http.close);
  return http;
}

async function connect(url: string) {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  closers.push(() => client.close());
  return client;
}

/** A raw HTTP request, for what the SDK client would never send. */
function raw(url: string, opts: { method?: string; path?: string; host?: string; body?: string | Buffer }) {
  const u = new URL(url);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      {
        hostname: u.hostname,
        port: u.port,
        path: opts.path ?? u.pathname,
        method: opts.method ?? "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(opts.host && { Host: opts.host }) },
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

const textOf = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { text: string }[])[0]!.text;
const listTools = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

describe("MCP over HTTP", () => {
  it("serves every tool at /mcp, on 127.0.0.1 by default", async () => {
    const { url } = await serve();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const client = await connect(url);
    expect((await client.listTools()).tools).toHaveLength(10);
    expect(textOf(await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } }))).toContain("KADIKÖY (stop code 403031)");
  });

  it("shares one cache between clients", async () => {
    const fake = fakeIettFetch();
    const { url } = await serve(fake.fetch);
    const clients = await Promise.all([connect(url), connect(url), connect(url)]);
    await Promise.all(clients.map((c) => c.callTool({ name: "search_stops", arguments: { query: "taksim" } })));
    await clients[0]!.callTool({ name: "find_stops_near", arguments: { latitude: 41.0369, longitude: 28.985 } });
    expect(fake.calls.filter((op) => op === "GetDurak_json")).toHaveLength(1);
  });

  it("streams progress during a slow download", async () => {
    const base = fakeIettFetch();
    const slow = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body);
      if (body.includes("<hat_kodu></hat_kodu>")) {
        await new Promise((r) => setTimeout(r, 200));
        return base.fetch(url, { ...init, body: body.replace("<hat_kodu></hat_kodu>", "<hat_kodu>25G</hat_kodu>") });
      }
      return base.fetch(url, init);
    }) as typeof fetch;
    const { url } = await serve(slow, { progressEveryMs: 30 });
    const client = await connect(url);
    const seen: number[] = [];
    const r = await client.callTool({ name: "get_stop_lines", arguments: { stop_code: 113352 } }, undefined, { onprogress: (p) => seen.push(p.progress) });
    expect((r.structuredContent as { total: number }).total).toBe(1);
    expect(seen.length).toBeGreaterThanOrEqual(2);
  });

  it("answers health checks, and refuses other paths and methods", async () => {
    const { url } = await serve();
    expect(await raw(url, { method: "GET", path: "/health" })).toEqual({ status: 200, body: '{"status":"ok"}' });
    expect((await raw(url, { path: "/other", body: listTools })).status).toBe(404);
    for (const method of ["GET", "DELETE", "PUT"]) expect((await raw(url, { method })).status).toBe(405);
  });

  it("rejects requests for another host name, so web pages can't reach it by DNS rebinding", async () => {
    const { url } = await serve();
    const port = new URL(url).port;
    expect((await raw(url, { host: `evil.example:${port}`, body: listTools })).status).toBe(403);
    expect((await raw(url, { host: `127.0.0.1:${Number(port) + 1}`, body: listTools })).status).toBe(403);
    expect((await raw(url, { host: `localhost:${port}`, body: listTools })).status).toBe(200);
  });

  it("rejects bodies that are too large or not JSON, and keeps serving", async () => {
    const { url } = await serve();
    expect((await raw(url, { body: Buffer.alloc(MAX_BODY_BYTES + 1, 32) })).status).toBe(413);
    expect((await raw(url, { body: "{not json" })).status).toBe(400);
    expect((await raw(url, { body: listTools })).status).toBe(200);
  });

  it("handles many clients calling at once", async () => {
    const { url } = await serve();
    const clients = await Promise.all(Array.from({ length: 8 }, () => connect(url)));
    const results = await Promise.all(clients.map((c, i) => c.callTool({ name: "get_line_info", arguments: { line: i % 2 ? "25G" : "500T" } })));
    expect(results.every((r) => !r.isError)).toBe(true);
  });

  it("reports a port already in use", async () => {
    const { url } = await serve();
    await expect(startHttp({ port: Number(new URL(url).port) })).rejects.toThrow(/EADDRINUSE/);
  });
});

describe("the iett-mcp command", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
  const run = (args: string[]) => {
    const child = spawn(tsx, ["src/index.ts", ...args], { cwd: root, env: { ...process.env, IETT_MCP_CACHE_DIR: "off" } });
    closers.push(async () => void child.kill());
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((r) => child.on("exit", r));
    return { child, stderr: () => stderr, exited };
  };

  it("serves HTTP with --http, on the port it prints", async () => {
    const p = run(["--http", "--port", "0"]);
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no URL printed: ${p.stderr()}`)), 15_000);
      p.child.stderr.on("data", () => {
        const m = p.stderr().match(/listening at (http:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
    });
    const client = await connect(url);
    expect((await client.listTools()).tools).toHaveLength(10);
  }, 20_000);

  it("refuses HTTP options without --http, and bad ports", async () => {
    const a = run(["--port", "3000"]);
    expect(await a.exited).toBe(1);
    expect(a.stderr()).toContain("--port and --host only apply with --http");
    const b = run(["--http", "--port", "99999"]);
    expect(await b.exited).toBe(1);
    expect(b.stderr()).toContain("Invalid port");
  }, 20_000);

  it("prints usage with --help", async () => {
    const p = run(["--help"]);
    expect(await p.exited).toBe(0);
    expect(p.stderr()).toContain("Usage: iett-mcp [--http");
  }, 20_000);
});
