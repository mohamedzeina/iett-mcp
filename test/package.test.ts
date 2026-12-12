import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SERVER_VERSION } from "../src/server.js";
import { USER_AGENT } from "../src/geocode.js";

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const pkg = readJson("../package.json");
const serverJson = readJson("../server.json");

describe("package metadata", () => {
  it("reports the same version as package.json", () => {
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(USER_AGENT).toBe(`iett-mcp/${pkg.version}`);
  });

  it("builds before publishing and ships only dist", () => {
    expect(pkg.scripts.prepublishOnly).toMatch(/npm run build/);
    expect(pkg.files).toEqual(["dist"]);
    expect(pkg.bin["iett-mcp"]).toBe("dist/index.js");
  });

  it("keeps the MCP registry entry in step with package.json", () => {
    expect(serverJson.name).toBe(pkg.mcpName);
    expect(serverJson.version).toBe(pkg.version);
    expect(serverJson.packages[0]).toMatchObject({ registryType: "npm", identifier: pkg.name, version: pkg.version });
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
  });

  it("tests in CI on the oldest Node version it supports", () => {
    const min = Number(pkg.engines.node.match(/^>=(\d+)/)![1]);
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const matrix = ci.match(/node: \[([\d, ]+)\]/)![1]!.split(",").map(Number);
    expect(Math.min(...matrix)).toBe(min);
  });
});
