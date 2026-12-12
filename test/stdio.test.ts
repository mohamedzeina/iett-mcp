import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Runs the real entry point as a child process, the way MCP clients launch it.
// Only calls that don't reach İETT, so the test works offline.
const root = fileURLToPath(new URL("..", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const entry = ["src/index.ts"];

describe("stdio server process", () => {
  it("serves tools over stdio", async () => {
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: tsx, args: entry, cwd: root, stderr: "pipe" }));

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(10);

    const r = await client.callTool({ name: "find_stops_near", arguments: { latitude: 39.93, longitude: 32.85 } });
    expect((r.content as { text: string }[])[0]!.text).toContain("outside Istanbul");
    await client.close();
  }, 20_000);

  it("writes only JSON-RPC to stdout and survives garbage input", async () => {
    const child = spawn(tsx, entry, { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

    const send = (msg: unknown) => child.stdin.write(`${typeof msg === "string" ? msg : JSON.stringify(msg)}\n`);
    const waitFor = async (pred: () => boolean, ms = 15_000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`timed out; stdout=${stdout} stderr=${stderr}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    send("this is not json");
    send('{"jsonrpc":"2.0","id":');
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    await waitFor(() => stdout.includes('"id":1'));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "no/such/method" });
    await waitFor(() => stdout.includes('"id":2') && stdout.includes('"id":3'));

    const messages = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(messages.every((m) => m.jsonrpc === "2.0")).toBe(true);
    expect(messages.find((m) => m.id === 2).result.tools).toHaveLength(10);
    expect(messages.find((m) => m.id === 3).error.code).toBe(-32601); // method not found
    expect(child.exitCode).toBeNull(); // still running

    child.kill();
  }, 20_000);
});
