/**
 * Minimal client for İETT's SOAP web services.
 *
 * İETT exposes ASP.NET .asmx services whose `*_json` operations return a JSON
 * string wrapped inside a SOAP envelope. We send the envelope, pull out the
 * `<{Operation}Result>` element, decode XML entities and parse the JSON.
 */

export const IETT_BASE_URL = "https://api.ibb.gov.tr/iett";
const SOAP_NAMESPACE = "http://tempuri.org/";

/**
 * Per-attempt timeout. The largest download (all ~15k stops, 3.7 MB) takes
 * about 3 s. With one retry, a hung İETT fails in ~41 s, inside the 60 s
 * many MCP clients allow a tool call, so the assistant gets a real error
 * message instead of a client-side timeout.
 */
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_RETRIES = 1;
export const RETRY_BACKOFF_MS = 500;

export class IettError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = "IettError";
  }
}

/** İETT's live-data quota is used up; the message already says when to retry. */
export class RateLimitError extends IettError {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

export interface SoapOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Extra attempts after the first one, for network errors and 5xx responses. */
  retries?: number;
}

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => XML_ESCAPES[c]!);
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/**
 * Decode XML entities in one pass, so "&amp;lt;" becomes "&lt;" rather than
 * "<". Entities that don't name a valid character are left as they are.
 */
export function decodeXml(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (match, hex, dec, name) => {
    if (name) return NAMED_ENTITIES[name] ?? match;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

export function buildEnvelope(operation: string, params: Record<string, string>): string {
  const body = Object.entries(params)
    .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
    .join("");
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
    `<soap:Body><${operation} xmlns="${SOAP_NAMESPACE}">${body}</${operation}></soap:Body>` +
    "</soap:Envelope>"
  );
}

/** Extract and parse the JSON payload of a SOAP response. Throws IettError on faults. */
const truncated = () => new IettError("İETT's response was cut off before the end.", true);

export function parseSoapJson<T>(operation: string, xml: string): T {
  const fault = xml.match(/<faultstring>([\s\S]*?)<\/faultstring>/);
  if (fault) throw new IettError(`İETT service error: ${decodeXml(fault[1]!).trim()}`);

  const open = `<${operation}Result>`;
  const close = `</${operation}Result>`;
  const start = xml.indexOf(open);
  const end = xml.indexOf(close, start);
  // The result started but never ended: the download was cut off. Treating
  // this as "no data" would cache an empty list for hours.
  if (start !== -1 && end === -1) throw truncated();
  if (start === -1) {
    // A genuinely empty result is a self-closing tag, or a complete response without one.
    const selfClosing = new RegExp(`<${operation}Result\\s*/>`).test(xml);
    const complete = xml.includes(`</${operation}Response>`) || new RegExp(`<${operation}Response[^>]*/>`).test(xml);
    if (selfClosing || complete) return [] as T;
    if (xml.includes(`<${operation}Response`)) throw truncated();
    throw new IettError("Unexpected response from İETT (no result element).");
  }

  const payload = decodeXml(xml.slice(start + open.length, end)).trim();
  if (!payload) return [] as T;
  try {
    return JSON.parse(payload) as T;
  } catch {
    throw new IettError("İETT returned data that is not valid JSON.");
  }
}

export type DataSetRow = Record<string, string>;

/**
 * Parse an ASP.NET DataSet response (`<NewDataSet><Table>...</Table></NewDataSet>`)
 * into one flat record per `<Table>` row. Empty elements become "".
 */
export function parseDataSetRows(xml: string): DataSetRow[] {
  const fault = xml.match(/<faultstring>([\s\S]*?)<\/faultstring>/);
  if (fault) throw new IettError(`İETT service error: ${decodeXml(fault[1]!).trim()}`);
  if (!xml.includes("NewDataSet")) throw new IettError("Unexpected response from İETT (no data set).");
  // Without the closing tag we'd silently return only the rows that arrived.
  if (!xml.includes("</NewDataSet>") && !/<NewDataSet[^>]*\/>/.test(xml)) throw truncated();

  const rows: DataSetRow[] = [];
  for (const [, body] of xml.matchAll(/<Table>([\s\S]*?)<\/Table>/g)) {
    const row: DataSetRow = {};
    for (const [, name, value] of body!.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) {
      row[name!] = decodeXml(value!).trim();
    }
    for (const [, name] of body!.matchAll(/<(\w+)\s*\/>/g)) row[name!] ??= "";
    rows.push(row);
  }
  return rows;
}

/** Call a SOAP operation that returns an XML DataSet. */
export function callSoapDataSet(
  servicePath: string,
  operation: string,
  params: Record<string, string>,
  opts: SoapOptions = {},
): Promise<DataSetRow[]> {
  return callSoap(servicePath, operation, params, parseDataSetRows, opts);
}

/** Call a SOAP operation whose `*_json` result is a JSON string. */
export function callSoapJson<T>(
  servicePath: string,
  operation: string,
  params: Record<string, string>,
  opts: SoapOptions = {},
): Promise<T> {
  return callSoap(servicePath, operation, params, (xml) => parseSoapJson<T>(operation, xml), opts);
}

/**
 * Send a SOAP request and parse the response body with `parse`.
 * Retries network errors and 5xx responses; SOAP faults are not retried.
 */
export async function callSoap<T>(
  servicePath: string,
  operation: string,
  params: Record<string, string>,
  parse: (xml: string) => T,
  opts: SoapOptions = {},
): Promise<T> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = opts.retries ?? DEFAULT_RETRIES;
  const url = `${IETT_BASE_URL}/${servicePath}`;
  const body = buildEnvelope(operation, params);

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          SOAPAction: `"${SOAP_NAMESPACE}${operation}"`,
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      // SOAP faults come back as HTTP 500 with a fault body; surface those as-is.
      if (!res.ok && !text.includes("<faultstring>")) {
        throw new IettError(`İETT responded with HTTP ${res.status}.`, res.status >= 500);
      }
      return parse(text);
    } catch (err) {
      lastError = err;
      const retryable =
        err instanceof IettError ? err.retryable : true; // network errors / timeouts
      if (!retryable || attempt === retries) break;
      await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS * (attempt + 1)));
    }
  }

  if (lastError instanceof IettError) throw lastError;
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new IettError(`Could not reach İETT (${reason}).`, true);
}
