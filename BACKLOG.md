# Backlog

Improvements found in a code review (Dec 2026), most valuable first within each group.
Tick items off as they land.

## Bugs and inconsistencies

- [x] **Lines missing from İETT's line list.** `find_route` suggests lines from the all-routes download, which includes lines missing from `GetHat_json` (10B, some airport and express lines). `get_line_stops`, `get_live_buses` and `get_timetable` only look in `GetHat_json` and answer "no İETT line with code …". Fall back to the route data.
- [x] **Log unexpected errors.** `safely()` turns them into a message but never writes the stack to stderr.
- [x] **One walking speed.** `server.ts` hard-codes `80` m/min twice instead of using `WALK_M_PER_MIN`.

## UX

- [x] **Persist caches on disk** (`~/.cache/iett-mcp`, same 12 h TTL) for stops, lines and the route download, so a new session's first `find_route` doesn't wait ~17 s.
- [x] **Progress notifications** during the route download, when the client sends a progress token.

## Features

- [x] **Minutes away in `get_live_buses`** with `stop_code`, from the same distance-based clock `find_route` uses.
- [x] **Lines at a stop**: `get_stop_lines`, from the all-routes data.
- [x] **Estimated times at any stop** in `get_timetable`: first-stop departure plus the clock offset to the stop, labelled as estimates.
- [x] **How often buses run** (headway at the current hour, from the timetable) in `find_route` and `get_timetable`; covers the second bus of a one-change route.
- [x] **Public holidays**: İETT picks a timetable per holiday (usually Sunday's on a bayram's first day, Saturday's after), so holidays are flagged with that advice rather than swapping timetables. Fixed dates plus a yearly bayram table.

## Protocol and structure

- [x] **`outputSchema`** for every tool, since they all return `structuredContent`.
- [x] **Split `server.ts`** (974 lines) into one module per tool plus shared formatting; one helper for the "announcements with a 5 s timeout" race used twice (done: `withinMs`).
- [x] **Optional HTTP transport** (`--http`) so it can run as a remote connector.

## Maintenance

- [x] **Node versions**: 18 and 20 are end-of-life. Move `engines` to `>=22`, CI matrix to 22 and 24, and `@types/node` to match.
- [x] **Release supply chain**: pin `npm` and `mcp-publisher` versions (with a checksum) and pin actions by commit SHA in `release.yml`.

## Found while testing

- [x] **Lines that only appear in the all-routes data.** 321 of them; none has a timetable (all 40 sampled listed lines do), and 15 sampled had no buses out at 22:30 on a Saturday when busy listed lines did. A few do run: İETT posts detours for 10B, 16, 19SB, 39D, 49Z. `find_route` now flags options on them and ranks them 15 min lower, unless İETT announced something for the line today; on real trips that's ~20% of options.
- [ ] **Bayram dates for 2028** in `BAYRAMS` (`src/schedule.ts`) once Diyanet publishes them (not out as of Dec 2026; usually in the second half of the year before). The table covers 2026–2027; `npm run audit` reminds you from 2027 on.
