import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SERVER_VERSION } from "../src/server.js";
import { USER_AGENT } from "../src/geocode.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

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
});
