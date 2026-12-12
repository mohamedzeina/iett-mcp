import { mkdtemp, readdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_FORMAT, defaultCacheStore, FileCache, type CacheHit, type CacheStore } from "../src/diskCache.js";
import { IettClient } from "../src/iett/client.js";
import { fakeIettFetch } from "./helpers.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "iett-cache-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Let background saves to an in-memory store finish. */
const settle = () => new Promise((r) => setTimeout(r, 20));
/** Wait until a background save has put `name` in the cache folder (rename makes it appear whole). */
const saved = (name: string) => vi.waitFor(async () => expect(await readdir(dir)).toContain(name), { timeout: 5000, interval: 10 });

describe("FileCache", () => {
  it("reads back what it wrote, with the save time", async () => {
    const cache = new FileCache(join(dir, "nested", "folder")); // creates missing folders
    await cache.write("stops", [{ code: 1, name: "KADIKÖY" }], 1234);
    expect(await cache.read("stops")).toEqual({ savedAt: 1234, value: [{ code: 1, name: "KADIKÖY" }] });
  });

  it("treats a missing, corrupt, old-format or empty file as no copy", async () => {
    const cache = new FileCache(dir);
    expect(await cache.read("stops")).toBeUndefined();
    for (const content of [
      "{not json",
      "",
      JSON.stringify({ format: CACHE_FORMAT + 1, savedAt: 1, value: [1] }),
      JSON.stringify({ format: CACHE_FORMAT, savedAt: "yesterday", value: [1] }),
      JSON.stringify({ format: CACHE_FORMAT, savedAt: 1, value: [] }),
      JSON.stringify({ format: CACHE_FORMAT, savedAt: 1, value: { not: "a list" } }),
      "null",
    ]) {
      await writeFile(join(dir, "stops.json"), content);
      expect(await cache.read("stops"), content).toBeUndefined();
    }
  });

  it("leaves no temporary files, and concurrent writes leave one whole file", async () => {
    const cache = new FileCache(dir);
    const big = (n: number) => Array.from({ length: 20_000 }, (_, i) => ({ code: i, writer: n }));
    await Promise.all([1, 2, 3, 4, 5].map((n) => cache.write("network", big(n), n)));
    expect(await readdir(dir)).toEqual(["network.json"]);
    const hit = (await cache.read<{ writer: number }[]>("network"))!;
    expect(hit.value).toHaveLength(20_000);
    expect(new Set(hit.value.map((r) => r.writer)).size).toBe(1); // one writer's data, not a mix
    expect(hit.value[0]!.writer).toBe(hit.savedAt);
  });

  it("never lets a reader see half a file while another process saves", async () => {
    const cache = new FileCache(dir);
    const big = Array.from({ length: 50_000 }, (_, i) => ({ code: i, name: `STOP ${i}` }));
    await cache.write("network", big, 0);
    let writing = true;
    const writes = (async () => {
      for (let i = 1; i <= 15; i++) await cache.write("network", big, i);
      writing = false;
    })();
    let reads = 0;
    while (writing) {
      const hit = await cache.read<unknown[]>("network");
      expect(hit?.value.length).toBe(50_000); // an old or a new copy, never nothing or a fragment
      reads++;
    }
    await writes;
    expect(reads).toBeGreaterThan(0);
  });

  it("refuses keys that could reach outside its folder", async () => {
    const cache = new FileCache(dir);
    await expect(cache.write("../escape", [1], 1)).rejects.toThrow(/Invalid cache key/);
    await expect(cache.read("../escape")).resolves.toBeUndefined();
  });
});

describe("defaultCacheStore", () => {
  it("uses IETT_MCP_CACHE_DIR, then XDG_CACHE_HOME, then ~/.cache", () => {
    expect((defaultCacheStore({ IETT_MCP_CACHE_DIR: "/tmp/x" }) as FileCache).dir).toBe("/tmp/x");
    expect((defaultCacheStore({ XDG_CACHE_HOME: "/var/cache" }) as FileCache).dir).toBe(join("/var/cache", "iett-mcp"));
    expect((defaultCacheStore({}) as FileCache).dir).toMatch(/[/\\]\.cache[/\\]iett-mcp$/);
  });

  it("can be turned off", () => {
    for (const off of ["off", "OFF", "", "  "]) expect(defaultCacheStore({ IETT_MCP_CACHE_DIR: off })).toBeUndefined();
  });
});

/** A store in memory, recording what's written. */
function memoryStore(initial: Record<string, CacheHit<unknown>> = {}) {
  const data = new Map(Object.entries(initial));
  const writes: string[] = [];
  const store: CacheStore = {
    read: async <T>(key: string) => data.get(key) as CacheHit<T> | undefined,
    write: async (key, value, savedAt) => {
      writes.push(key);
      data.set(key, { savedAt, value });
    },
  };
  return { store, data, writes };
}

describe("IettClient with a disk cache", () => {
  const TTL = 12 * 60 * 60 * 1000;

  it("uses a fresh copy from disk instead of downloading", async () => {
    const { store } = memoryStore({ stops: { savedAt: 1000, value: [{ code: 7, name: "FROM DISK" }] } });
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, store, now: () => 5000 });
    expect(await client.getAllStops()).toEqual([{ code: 7, name: "FROM DISK" }]);
    expect(fake.calls).toEqual([]);
  });

  it("lets a disk copy expire when it would have, not a full TTL after reading it", async () => {
    let now = TTL - 1000; // the copy, saved at 0, has a second left
    const { store } = memoryStore({ lines: { savedAt: 0, value: [{ code: "OLD" }] } });
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, store, now: () => now });
    await client.getAllLines();
    now = TTL + 1;
    expect((await client.getAllLines()).map((l) => l.code)).not.toContain("OLD");
    expect(fake.calls).toEqual(["GetHat_json"]);
  });

  it("downloads when the disk copy is too old, and saves the new one", async () => {
    const now = TTL * 3;
    const mem = memoryStore({ stops: { savedAt: 0, value: [{ code: 7 }] } });
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, store: mem.store, now: () => now });
    const stops = await client.getAllStops();
    expect(stops.length).toBeGreaterThan(1);
    await settle();
    expect(mem.data.get("stops")).toEqual({ savedAt: now, value: stops });
  });

  it("serves an old disk copy when İETT is down, and retries after a minute", async () => {
    let now = TTL * 3;
    const { store } = memoryStore({ stops: { savedAt: 0, value: [{ code: 7, name: "OLD" }] } });
    const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
    let calls = 0;
    const counting = (async (...args: Parameters<typeof fetch>) => (calls++, down(...args))) as typeof fetch;
    const client = new IettClient({ fetch: counting, retries: 0, store, now: () => now });
    expect(await client.getAllStops()).toEqual([{ code: 7, name: "OLD" }]);
    now += 30_000;
    await client.getAllStops();
    expect(calls).toBe(1);
    now += 31_000;
    await client.getAllStops();
    expect(calls).toBe(2);
  });

  it("ignores a copy dated in the future", async () => {
    const { store } = memoryStore({ lines: { savedAt: 10_000_000, value: [{ code: "FUTURE" }] } });
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, store, now: () => 1000 });
    expect((await client.getAllLines()).map((l) => l.code)).not.toContain("FUTURE");
  });

  it("only persists stops, lines and every route; live data, timetables and announcements stay in memory", async () => {
    const mem = memoryStore();
    const client = new IettClient({ fetch: fakeIettFetch().fetch, store: mem.store });
    await Promise.all([client.getAllStops(), client.getAllLines(), client.getLineStops("25G"), client.getTimetable("500T"), client.getAnnouncements(), client.getLiveBuses("500T")]);
    await settle();
    expect(mem.writes.sort()).toEqual(["lines", "stops"]);
  });

  it("persists every route, the slow download, and reuses it", async () => {
    const base = fakeIettFetch();
    const withNetwork = (async (url: string | URL | Request, init?: RequestInit) =>
      base.fetch(url, { ...init, body: String(init?.body).replace("<hat_kodu></hat_kodu>", "<hat_kodu>25G</hat_kodu>") })) as typeof fetch;
    const network = await new IettClient({ fetch: withNetwork, store: new FileCache(dir) }).getNetwork();
    await saved("network.json");
    const again = fakeIettFetch();
    expect(await new IettClient({ fetch: again.fetch, store: new FileCache(dir) }).getNetwork()).toEqual(network);
    expect(again.calls).toEqual([]);
  });

  it("never saves a failed or empty download", async () => {
    const mem = memoryStore();
    const empty = (async (url: string | URL | Request, init?: RequestInit) =>
      new Response('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetDurak_jsonResponse xmlns="http://tempuri.org/"><GetDurak_jsonResult>[]</GetDurak_jsonResult></GetDurak_jsonResponse></soap:Body></soap:Envelope>')) as typeof fetch;
    const client = new IettClient({ fetch: empty, store: mem.store });
    await expect(client.getAllStops()).rejects.toThrow(/no stops/);
    await settle();
    expect(mem.writes).toEqual([]);
  });

  it("keeps working when the disk can't be read or written, and says so once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: CacheStore = {
      read: async () => { throw new Error("EIO"); },
      write: async () => { throw new Error("ENOSPC: no space left"); },
    };
    const fake = fakeIettFetch();
    const client = new IettClient({ fetch: fake.fetch, store: broken });
    await expect(client.getAllStops()).resolves.not.toHaveLength(0);
    await expect(client.getAllLines()).resolves.not.toHaveLength(0);
    await settle();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toMatch(/couldn't save .*ENOSPC/);
  });

  it("lets a second server process start without downloading anything", async () => {
    const first = fakeIettFetch();
    await new IettClient({ fetch: first.fetch, store: new FileCache(dir) }).getAllStops();
    await saved("stops.json");
    const second = fakeIettFetch();
    const client = new IettClient({ fetch: second.fetch, store: new FileCache(dir) });
    expect(await client.getAllStops()).toEqual(await new IettClient({ fetch: fakeIettFetch().fetch }).getAllStops());
    expect(second.calls).toEqual([]);
  });

  it("survives a read-only cache folder", async () => {
    if (process.getuid?.() === 0) return; // root can write anywhere
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await chmod(dir, 0o500);
    try {
      const client = new IettClient({ fetch: fakeIettFetch().fetch, store: new FileCache(join(dir, "sub")) });
      await expect(client.getAllLines()).resolves.not.toHaveLength(0);
      // Wait for the save to fail before making the folder writable again.
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/couldn't save/)), { timeout: 5000, interval: 10 });
    } finally {
      await chmod(dir, 0o700);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("writes plain JSON a person can inspect", async () => {
    await new IettClient({ fetch: fakeIettFetch().fetch, store: new FileCache(dir) }).getAllLines();
    await saved("lines.json");
    const file = JSON.parse(await readFile(join(dir, "lines.json"), "utf8"));
    expect(file).toMatchObject({ format: CACHE_FORMAT, value: expect.arrayContaining([expect.objectContaining({ code: "25G" })]) });
  });
});
