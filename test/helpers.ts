import stops from "./fixtures/stops.json" with { type: "json" };
import lines from "./fixtures/lines.json" with { type: "json" };
import live500T from "./fixtures/live-500T.json" with { type: "json" };
import timetable500T from "./fixtures/timetable-500T.json" with { type: "json" };
import announcements from "./fixtures/announcements.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { escapeXml } from "../src/iett/soap.js";

/** Small samples of real İETT responses (captured 2026-11-30). */
export const rawStops = stops;
export const rawLines = lines;

/** Real GetHatOtoKonum_json records for 500T. */
export const rawLive500T = live500T;

/** Real GetPlanlananSeferSaati_json rows for 500T, trimmed to a few per direction and day type. */
export const rawTimetable500T = timetable500T;

/**
 * Real GetDuyurular_json records (captured 2026-11-30): 4 notices and 4
 * cancelled trips, plus two made-up rows at the end: a 500T cancellation
 * (500T is in the line fixture) and a repeat of the 10B notice recorded earlier.
 */
export const rawAnnouncements = announcements;

/** Made-up live positions for 25G, placed at stops from the 25G stop fixture. */
export const rawLive25G = [
  { kapino: "A-101", boylam: "28.98", enlem: "41.05", hatkodu: "25G", guzergahkodu: "25G_D_D0", hatad: "SARIYER - TAKSİM", yon: "SARIYER", son_konum_zamani: "2026-11-30 15:54:30", yakinDurakKodu: "121212" },
  { kapino: "A-102", boylam: "29.01", enlem: "41.07", hatkodu: "25G", guzergahkodu: "25G_D_D0", hatad: "SARIYER - TAKSİM", yon: "SARIYER", son_konum_zamani: "2026-11-30 15:54:50", yakinDurakKodu: "113352" },
  { kapino: "A-103", boylam: "29.05", enlem: "41.16", hatkodu: "25G", guzergahkodu: "25G_G_D0", hatad: "SARIYER - TAKSİM", yon: "TAKSİM", son_konum_zamani: "2026-11-30 15:54:40", yakinDurakKodu: "112911" },
];

/** Real DurakDetay_GYY response for line 25G, trimmed to a few stops per direction. */
export const lineStops25G = readFileSync(new URL("./fixtures/line-stops-25G.xml", import.meta.url), "utf8");
const emptyDataSet =
  '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><DurakDetay_GYYResponse xmlns="http://tempuri.org/">' +
  '<DurakDetay_GYYResult><NewDataSet xmlns="" /></DurakDetay_GYYResult></DurakDetay_GYYResponse></soap:Body></soap:Envelope>';

/** Wrap data the way İETT does: a JSON string inside a SOAP envelope. */
export function soapResponse(operation: string, data: unknown): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
    `<soap:Body><${operation}Response xmlns="http://tempuri.org/"><${operation}Result>` +
    escapeXml(JSON.stringify(data)) +
    `</${operation}Result></${operation}Response></soap:Body></soap:Envelope>`
  );
}

export function soapFault(message: string): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
    `<soap:Body><soap:Fault><faultcode>soap:Server</faultcode><faultstring>${escapeXml(message)}</faultstring></soap:Fault></soap:Body></soap:Envelope>`
  );
}

/** A fetch stand-in that answers İETT operations from the fixtures and counts calls. */
export function fakeIettFetch() {
  const calls: string[] = [];
  const fn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const action = String((init?.headers as Record<string, string>)["SOAPAction"]).replace(/"/g, "");
    const op = action.split("/").pop()!;
    calls.push(op);
    if (op === "DurakDetay_GYY") {
      const is25G = String(init?.body).includes("<hat_kodu>25G</hat_kodu>");
      return new Response(is25G ? lineStops25G : emptyDataSet, { status: 200 });
    }
    if (op === "GetPlanlananSeferSaati_json") {
      const data = String(init?.body).includes("<HatKodu>500T<") ? rawTimetable500T : [];
      return new Response(soapResponse(op, data), { status: 200 });
    }
    if (op === "GetHatOtoKonum_json") {
      const body = String(init?.body);
      const data = body.includes("<HatKodu>25G<") ? rawLive25G : body.includes("<HatKodu>500T<") ? rawLive500T : [];
      return new Response(soapResponse(op, data), { status: 200 });
    }
    const data =
      op === "GetDurak_json" ? rawStops : op === "GetHat_json" ? rawLines : op === "GetDuyurular_json" ? rawAnnouncements : [];
    return new Response(soapResponse(op, data), { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, calls };
}
