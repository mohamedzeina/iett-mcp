import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IettClient } from "../src/iett/client.js";
import { createServer } from "../src/server.js";
import { fakeIettFetch } from "./helpers.js";

/** Connect a real MCP client to the server over an in-memory transport. */
async function connect(fetchImpl: typeof fetch) {
  const server = createServer(new IettClient({ fetch: fetchImpl, retries: 0 }));
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

let cleanup: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("MCP server", () => {
  it("lists the tools as read-only", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_line_info", "search_stops"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("search_stops returns readable text and structured results", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "kadikoy" } });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("KADIKÖY (stop code 403031)");
    expect((result.structuredContent as { total: number }).total).toBeGreaterThan(0);
  });

  it("explains when nothing matches", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "atlantis" } });
    expect(textOf(result)).toMatch(/No İETT stops match "atlantis"/);
  });

  it("reports İETT outages as a tool error the model can explain", async () => {
    const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
    const { client, close } = await connect(down);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "taksim" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 503.*try again/);
  });

  it("rejects invalid input", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "search_stops", arguments: { query: "k" } });
    expect(result.isError).toBe(true);
  });

  it("get_line_info looks up a line by code", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_info", arguments: { line: "25G" } });
    expect(textOf(result)).toContain("25G: SARIYER - TAKSİM | 22.8 km | ~108 min per trip");
  });

  it("get_line_info searches route names", async () => {
    const { client, close } = await connect(fakeIettFetch().fetch);
    cleanup = close;
    const result = await client.callTool({ name: "get_line_info", arguments: { line: "tuzla levent" } });
    expect(textOf(result)).toContain("500T: TUZLA ŞİFA MAHALLESİ - 4. LEVENT METRO");
    expect((result.structuredContent as { exact: boolean }).exact).toBe(false);
  });
});
