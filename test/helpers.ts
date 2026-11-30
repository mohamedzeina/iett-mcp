import stops from "./fixtures/stops.json" with { type: "json" };
import lines from "./fixtures/lines.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { escapeXml } from "../src/iett/soap.js";

/** Small samples of real İETT responses (captured 2026-11-30). */
export const rawStops = stops;
export const rawLines = lines;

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
    const data = op === "GetDurak_json" ? rawStops : op === "GetHat_json" ? rawLines : [];
    return new Response(soapResponse(op, data), { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, calls };
}
