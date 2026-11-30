import stops from "./fixtures/stops.json" with { type: "json" };
import lines from "./fixtures/lines.json" with { type: "json" };
import { escapeXml } from "../src/iett/soap.js";

/** Small samples of real İETT responses (captured 2026-11-30). */
export const rawStops = stops;
export const rawLines = lines;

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
    const data = op === "GetDurak_json" ? rawStops : op === "GetHat_json" ? rawLines : [];
    return new Response(soapResponse(op, data), { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, calls };
}
