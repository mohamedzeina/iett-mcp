# iett-mcp

[![CI](https://github.com/mohamedzeina/iett-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mohamedzeina/iett-mcp/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server for **Istanbul public transport**. It lets AI assistants like Claude Code, Claude Desktop or Cursor answer questions about İETT bus stops and lines using live data from İETT's official web services.

> **You:** I'm at İstanbul Lounge 2 Sitesi. When is the next bus to Halkalı Marmaray?
> **Claude:** *(calls `find_route`)* Take the MR40 from Lale Şehir, about 300 m away, on the side marked "Bakırköy". The nearest bus is 3 stops away near Olympiakent, and its position was updated 15 seconds ago. The next one is 8 stops away.

No API key needed. İETT's data is public.

[![IETT Istanbul Buses MCP server](https://mcprush.com/badge/iett-istanbul-buses-mcp/card.svg)](https://mcprush.com/to/iett-istanbul-buses-mcp?ref=badge)

## Tools

| Tool | What it does |
|---|---|
| `search_stops` | Find bus stops by name, optionally within a district. Ignores Turkish accents and case, so `kadikoy` finds `KADIKÖY`. Returns stop code, direction, coordinates and accessibility. |
| `find_stops_near` | Stops near a latitude/longitude, nearest first, with distance and a rough walking time. Lets users ask about a place ("near Taksim Square") instead of a stop name. |
| `find_place` | Look up a place by name or address (a residential site, street, landmark) and get its coordinates from [OpenStreetMap](https://www.openstreetmap.org), limited to Istanbul. If the exact name finds nothing, it retries without generic words like "sitesi" or "evleri". Feeds `find_stops_near`, so users can say "I'm at İstanbul Lounge 2 Sitesi". |
| `find_route` | Direct buses from one place to another: which line, where to board and get off, the walk at each end, how far the nearest live bus is, and estimated minutes for the walk, the ride and the bus's arrival. Each end can be a place name, a stop name, a stop code or coordinates. Only buses heading the right way count. Each bus comes with how often it runs at that hour, from its timetable; for a change of bus, at the time the rider gets to the second one. When no line goes directly, or one change is clearly faster, it adds routes with one change of bus, at the same stop or one a short walk away; lines riding the same stops are merged ("125 or 500A"). Nothing slower than walking is suggested. Lines missing from İETT's line list (no timetable, may not run) are flagged and ranked lower. |
| `get_line_info` | Look up a line by code (`500T`, `25G`) or find lines by the places in their route name (`Sarıyer Taksim`). Returns the route ends, length, typical trip time and fare type. |
| `get_line_stops` | List a line's stops in travel order, for each direction. Optional `toward` returns only the direction heading to a place. Codes match loosely, so `78s` finds `78Ş`. Lines missing from İETT's line list (such as 10B) are still found by their stops. |
| `get_live_buses` | Where a line's buses are right now, placed on the route by their nearest stop. With `stop_code`, lists only the buses still heading to that stop, how many stops away each one is and an estimated number of minutes. |
| `get_stop_lines` | Which lines stop at a stop, the direction each is heading and where the stop falls on its route. Lines that end there are listed separately. |
| `get_disruptions` | Current İETT announcements: cancelled trips ("the 17:50 from Bostancı won't run") and notices such as detours and road closures. Filter by line, by a place or street named in the notice, or by kind. |
| `get_timetable` | Scheduled departures from each direction's first stop: today's next buses with the wait, first and last bus, or a whole day grouped by hour, for weekdays, Saturdays or Sundays. Departures İETT has announced as cancelled today are marked, and the next buses listed are ones that run. With `stop_code`, estimates the times at that stop instead: each departure plus the estimated ride from the first stop. Today's view also says how often buses run around now. |

All tools are read-only.

## Setup

Needs Node.js 22 or newer. `npx` downloads and runs the server, so there's nothing to install.

**Claude Code:**
```bash
claude mcp add iett -- npx -y iett-mcp
```

**Claude Desktop / Cursor** (`claude_desktop_config.json` / `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "iett": {
      "command": "npx",
      "args": ["-y", "iett-mcp"]
    }
  }
}
```

**From source:**
```bash
git clone https://github.com/mohamedzeina/iett-mcp.git && cd iett-mcp
npm install
npm run build
claude mcp add iett -- node /absolute/path/to/iett-mcp/dist/index.js
```
If you open Claude Code inside the cloned folder, it picks up the server from `.mcp.json` automatically. That version runs from source, so you don't need to build first.

**Over HTTP** (one server for several clients, or behind a remote connector):
```bash
npx -y iett-mcp --http --port 3000        # MCP at http://127.0.0.1:3000/mcp, health check at /health
claude mcp add --transport http iett http://127.0.0.1:3000/mcp
```
Every client shares one cache, and also İETT's live-data quota (about 100 requests per hour). By default the server only listens on 127.0.0.1 and refuses requests addressed to any other host name. `--host 0.0.0.0` exposes it to your network with no authentication, so only do that behind something that checks who's calling.

## How it works

```
AI assistant ──MCP (stdio)──► server.ts ──► tools/*.ts (one file per group of tools)
                                  │       ──► search.ts (local, accent-insensitive search)
                                  │
                                  └──► iett/client.ts (12h cache, in memory and on disk)
                                           └──► iett/soap.ts ──SOAP/XML──► api.ibb.gov.tr/iett
```

- **The upstream API is SOAP.** İETT exposes ASP.NET `.asmx` services. Some return a JSON string inside the XML envelope; the stop-detail service returns an XML DataSet. `soap.ts` builds the envelope (with input escaped), parses both response styles, turns SOAP faults into readable errors, and retries network errors and 5xx responses.
- **Download once, search locally.** İETT can't search by name, so the full lists (~15k stops, ~800 lines, about 3.7 MB) are fetched on the first call and cached for 12 hours. Each line's stop list is cached the same way. A failed download is never cached.
- **Kept on disk between sessions.** MCP clients start a new server for each session, so the stop list, line list and every route (~12 MB of JSON) are also saved in `~/.cache/iett-mcp` (or `$XDG_CACHE_HOME/iett-mcp`). A new session loads them in well under a second instead of downloading for ~13 s. Copies older than 12 hours are downloaded again, but still serve as a fallback while İETT is down. Files are written whole (temp file, then rename), so two sessions saving at once can't corrupt them; anything unreadable is ignored and downloaded again. Set `IETT_MCP_CACHE_DIR` to use another folder, or to `off` to keep everything in memory.
- **Routes are found locally.** `find_route` downloads every line's ordered stops in one request (~82k rows, ~14 s), cached like the stop list, then checks which lines pass a stop near the start and, later in the same direction, a stop near the end. `route.ts` does that in one pass per line direction; with no direct line, a forward and a backward pass find every stop reachable from each end, and those are joined at shared or nearby stops for one change of bus. Property tests check both against brute-force searches. Ride times come from distance along the route and each line's typical round-trip time. Both ends are resolved while the download runs, so bad input fails fast. If the client asks for progress, the server reports it every 2 s during the download, so clients that reset their timeout on progress don't give up on it.
- **Live data has a quota.** İETT's fleet service allows about 100 requests per hour. Live positions are cached for 30 seconds per line, every call goes through a 90-per-hour sliding-window budget (`rateLimit.ts`), and failed calls aren't retried. When the budget runs out, the tool says when live data will be back.
- **Positions mean more on the route.** A raw GPS point says little. `live.ts` matches each bus's nearest stop against the line's stop list, so the tool can say "5 stops away" and flag reports older than 5 minutes.
- **Service days run past midnight.** A line's day can run from 05:40 to 00:20, and night lines run 23:40 to 05:20. `schedule.ts` uses İETT's listing order, where a jump back of more than 12 hours marks midnight, so "next bus" stays right after midnight. It also checks the previous day's late departures. A "largest gap" rule would fail for lines that only run mornings and evenings.
- **Holidays are flagged, not guessed.** İETT doesn't run its regular timetable on public holidays, and it announces each holiday's plan separately (usually Sunday's timetable on the first day of a bayram and Saturday's on the rest). So on a holiday, `get_timetable` and `find_route` say the regular times may not apply and which day type to try. Fixed-date holidays are built in; bayram dates come from Diyanet's calendar and are listed in `schedule.ts` year by year.
- **Turkish-aware matching.** İETT's data mixes spellings ("Kadiköy", "Sisli", "ŞİŞLİ"), and users type without Turkish characters. `text.ts` lowercases with Turkish rules (İ→i, I→ı) and strips accents, so every spelling matches.
- **Place names go through OpenStreetMap.** `geocode.ts` calls [Nominatim](https://nominatim.org) within Istanbul's bounds. Its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) allows 1 request per second, so requests are queued about 1.1 s apart and results are cached for 24 hours. Small residential sites may be missing from OSM; the tool then suggests trying the neighbourhood or asking for coordinates.
- **Typed results.** Every tool declares an output schema (`schemas.ts`) for its structured result, including guidance answers like "nothing found". Objects are open, so a new field never breaks a client.
- **Errors the model can act on.** When İETT is down, tools return `isError` with a message the assistant can explain, instead of crashing.

## Development

```bash
npm run dev        # run the server from source
npm test           # unit, property, MCP protocol and stdio tests (İETT is faked from fixtures)
npm run smoke      # quick live check against the real İETT service
npm run audit      # live sweep: every tool against a random sample of real lines
npm run inspect    # open the MCP Inspector to call tools by hand
```

The tests are layered:

- **Unit tests** use small, real İETT responses as fixtures.
- **Protocol tests** connect a real MCP client to the server, covering tool registration, input validation and response format.
- **Robustness tests** inject bad conditions: İETT outages and recovery, truncated/HTML/binary responses, 30 concurrent calls on a cold cache, and wrongly typed arguments on every tool.
- **Stdio tests** launch the real process and check that stdout carries only JSON-RPC and survives garbage input.
- **Property tests** ([fast-check](https://fast-check.dev)) check rules that must always hold, using generated inputs. `FC_NUM_RUNS=20000 npm test` runs about 240k cases.
- **`npm run audit`** runs every tool against real lines and checks that the answers are consistent. For example, every bus on a route must count as heading to its final stop.

## Releasing

```bash
npm version patch          # or minor / major: bumps package.json and server.json, commits, tags
git push --follow-tags     # the tag runs .github/workflows/release.yml
```

The release workflow checks the tag matches both files, runs the tests, publishes to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token stored; the package gets a provenance attestation), then updates the [MCP registry](https://registry.modelcontextprotocol.io) using GitHub's OIDC login.

## Data

Data comes from İETT via the [İBB Open Data Portal](https://data.ibb.gov.tr/en/dataset/iett-ibb-web-servisi). Place lookups use [Nominatim](https://nominatim.org); place data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL. This project is not affiliated with İETT, İBB or OpenStreetMap.

## License

MIT
