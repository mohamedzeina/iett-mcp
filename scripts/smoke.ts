// Live check against the real İETT service: `npm run smoke`.
// Not part of `npm test`, so CI doesn't depend on İETT being up.
import { IettClient } from "../src/iett/client.js";
import { findLines, searchStops } from "../src/search.js";

const client = new IettClient();
const t0 = Date.now();
const [stops, lines] = await Promise.all([client.getAllStops(), client.getAllLines()]);
console.log(`Downloaded ${stops.length} stops and ${lines.length} lines in ${Date.now() - t0} ms`);

const kadikoy = searchStops(stops, "kadikoy", { limit: 3 });
console.log(`"kadikoy" -> ${kadikoy.total} stops, top: ${kadikoy.results.map((s) => s.name).join(", ")}`);

const line = findLines(lines, "500T", 1).results[0];
console.log(`500T -> ${line ? `${line.name} (${line.lengthKm} km)` : "NOT FOUND"}`);

const route = await client.getLineStops("25G");
console.log(`25G stops -> ${route.directions.map((d) => `${d.from} → ${d.to} (${d.stops.length})`).join(", ")}`);

const timetable = await client.getTimetable("500T");
console.log(`500T timetable -> ${timetable.departures.length} scheduled departures`);

// Uses 1 of İETT's ~100 live requests per hour.
const live = await client.getLiveBuses("500T");
console.log(`500T live -> ${live.length} buses reporting`);

if (stops.length < 1000 || lines.length < 100 || !line || route.directions.length === 0 || timetable.departures.length === 0) {
  console.error("Smoke test failed: data looks incomplete.");
  process.exit(1);
}
console.log("Smoke test passed.");
