import type { Line, Stop } from "./iett/client.js";
import { normalize, tokens } from "./text.js";

/**
 * Score how well `text` matches the query tokens.
 * 0 = no match (some token missing), higher is better.
 */
function score(text: string, queryTokens: string[], fullQuery: string): number {
  const n = normalize(text);
  if (!queryTokens.every((t) => n.includes(t))) return 0;
  if (n === fullQuery) return 100;
  if (n.startsWith(fullQuery)) return 50;
  const words = n.split(" ");
  // Reward tokens that start a word ("taksim" in "taksim meydani") over mid-word hits.
  return 10 + queryTokens.filter((t) => words.some((w) => w.startsWith(t))).length;
}

export interface StopSearchOptions {
  district?: string;
  limit: number;
}

export function searchStops(stops: Stop[], query: string, opts: StopSearchOptions) {
  const qTokens = tokens(query);
  const full = qTokens.join(" ");
  const district = opts.district ? normalize(opts.district) : null;

  const matches = stops
    .filter((s) => !district || (s.district && normalize(s.district).includes(district)))
    .map((stop) => ({ stop, score: score(stop.name, qTokens, full) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.stop.name.localeCompare(b.stop.name, "tr"));

  return {
    total: matches.length,
    results: matches.slice(0, opts.limit).map((m) => m.stop),
  };
}

export function findLines(lines: Line[], query: string, limit: number) {
  const code = query.trim().toLocaleUpperCase("tr-TR").replace(/\s+/g, "");
  const exact = lines.find((l) => l.code.toLocaleUpperCase("tr-TR") === code);
  if (exact) return { exact: true, total: 1, results: [exact] };

  const qTokens = tokens(query);
  const full = qTokens.join(" ");
  const matches = lines
    .map((line) => ({
      line,
      // Codes like "500" should also surface "500T", "500L"...
      score: Math.max(score(line.name, qTokens, full), line.code.startsWith(code) && code ? 60 : 0),
    }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.line.code.localeCompare(b.line.code, "tr", { numeric: true }));

  return { exact: false, total: matches.length, results: matches.slice(0, limit).map((m) => m.line) };
}
