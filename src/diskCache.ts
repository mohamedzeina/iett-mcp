/**
 * Keeps İETT's big downloads (stops, lines, every route) on disk between runs.
 * MCP clients start a fresh server process for each session, so without this
 * every session's first route search waits ~17 s for the same data.
 *
 * Files are plain JSON under the user's cache folder. A file that is missing,
 * unreadable, from another format version or not a non-empty list is ignored,
 * and the data is downloaded again. Writes go to a temporary file first and are
 * renamed into place, so a reader never sees half a file.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Bump when the shape of cached data changes, so old files are ignored. */
export const CACHE_FORMAT = 1;

export interface CacheHit<T> {
  /** When the data was downloaded, in ms since the epoch. */
  savedAt: number;
  value: T;
}

export interface CacheStore {
  read<T>(key: string): Promise<CacheHit<T> | undefined>;
  write<T>(key: string, value: T, savedAt: number): Promise<void>;
}

interface CacheFile {
  format: number;
  savedAt: number;
  value: unknown;
}

export class FileCache implements CacheStore {
  constructor(readonly dir: string) {}

  private path(key: string): string {
    if (!/^[a-z0-9-]+$/.test(key)) throw new Error(`Invalid cache key: ${key}`);
    return join(this.dir, `${key}.json`);
  }

  async read<T>(key: string): Promise<CacheHit<T> | undefined> {
    let file: CacheFile;
    try {
      file = JSON.parse(await readFile(this.path(key), "utf8"));
    } catch {
      return undefined; // missing or corrupt: download again
    }
    if (file?.format !== CACHE_FORMAT || !Number.isFinite(file.savedAt)) return undefined;
    // Every cached download is a list İETT never sends empty.
    if (!Array.isArray(file.value) || file.value.length === 0) return undefined;
    return { savedAt: file.savedAt, value: file.value as T };
  }

  async write<T>(key: string, value: T, savedAt: number): Promise<void> {
    const target = this.path(key);
    await mkdir(this.dir, { recursive: true });
    // Unique per process and write, so two servers saving at once can't mix their bytes.
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const file: CacheFile = { format: CACHE_FORMAT, savedAt, value };
    await writeFile(tmp, JSON.stringify(file));
    await rename(tmp, target);
  }
}

/**
 * The cache folder: IETT_MCP_CACHE_DIR if set, else $XDG_CACHE_HOME/iett-mcp or
 * ~/.cache/iett-mcp. IETT_MCP_CACHE_DIR set to "off" (or empty) turns the disk
 * cache off.
 */
export function defaultCacheStore(env: NodeJS.ProcessEnv = process.env): CacheStore | undefined {
  const dir = env.IETT_MCP_CACHE_DIR;
  if (dir !== undefined) return dir.trim() === "" || dir.trim().toLowerCase() === "off" ? undefined : new FileCache(dir);
  return new FileCache(join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "iett-mcp"));
}
