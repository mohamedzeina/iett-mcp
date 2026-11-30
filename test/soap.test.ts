import { describe, expect, it } from "vitest";
import {
  buildEnvelope,
  callSoapJson,
  decodeXml,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  IettError,
  parseDataSetRows,
  parseSoapJson,
  RETRY_BACKOFF_MS,
} from "../src/iett/soap.js";
import { soapFault, soapResponse } from "./helpers.js";

describe("decodeXml", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeXml("Kad&#305;k&#xF6;y &lt;&amp;&gt; &quot;x&quot; &apos;y&apos;")).toBe(`Kadıköy <&> "x" 'y'`);
  });

  it("decodes in one pass, so escaped entities stay escaped", () => {
    expect(decodeXml("&amp;lt;")).toBe("&lt;");
    expect(decodeXml("&#38;lt;")).toBe("&lt;");
  });

  it("leaves entities for invalid code points as they are", () => {
    expect(decodeXml("a&#x110000;b&#99999999;c")).toBe("a&#x110000;b&#99999999;c");
  });
});

describe("buildEnvelope", () => {
  it("escapes parameter values so input can't break the XML", () => {
    const xml = buildEnvelope("GetHat_json", { HatKodu: "<x>&'\"" });
    expect(xml).toContain("<HatKodu>&lt;x&gt;&amp;&apos;&quot;</HatKodu>");
    expect(xml).toContain('<GetHat_json xmlns="http://tempuri.org/">');
  });
});

describe("parseSoapJson", () => {
  it("extracts and parses the JSON result", () => {
    const data = [{ SHATKODU: "500T", SHATADI: "TUZLA - 4. LEVENT" }];
    expect(parseSoapJson("GetHat_json", soapResponse("GetHat_json", data))).toEqual(data);
  });

  it("turns SOAP faults into IettError", () => {
    expect(() => parseSoapJson("GetDurak_json", soapFault("Object reference not set"))).toThrow(
      /Object reference not set/,
    );
  });

  it("rejects a response that was cut off, instead of reading it as empty", () => {
    const full = soapResponse("GetDurak_json", [{ SDURAKKODU: 1 }]);
    expect(() => parseSoapJson("GetDurak_json", full.slice(0, full.indexOf("</GetDurak_jsonResult>")))).toThrow(/cut off/);
    expect(() => parseSoapJson("GetDurak_json", full.slice(0, full.indexOf("<GetDurak_jsonResult>")))).toThrow(/cut off/);
  });

  it("returns an empty list for an empty result", () => {
    const empty = '<GetHat_jsonResponse xmlns="http://tempuri.org/"><GetHat_jsonResult></GetHat_jsonResult></GetHat_jsonResponse>';
    const selfClosing = '<GetHat_jsonResponse xmlns="http://tempuri.org/"><GetHat_jsonResult /></GetHat_jsonResponse>';
    expect(parseSoapJson("GetHat_json", empty)).toEqual([]);
    expect(parseSoapJson("GetHat_json", selfClosing)).toEqual([]);
  });
});

describe("callSoapJson", () => {
  it("sends the SOAPAction header and parses the response", async () => {
    let seen: RequestInit | undefined;
    const fetchStub = (async (_url: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(soapResponse("GetHat_json", [{ SHATKODU: "25G" }]));
    }) as typeof fetch;

    const result = await callSoapJson("Svc.asmx", "GetHat_json", { HatKodu: "25G" }, { fetch: fetchStub });
    expect(result).toEqual([{ SHATKODU: "25G" }]);
    expect((seen?.headers as Record<string, string>).SOAPAction).toBe('"http://tempuri.org/GetHat_json"');
  });

  it("retries once on a 503, then succeeds", async () => {
    let calls = 0;
    const fetchStub = (async () => {
      calls++;
      return calls === 1
        ? new Response("busy", { status: 503 })
        : new Response(soapResponse("GetHat_json", []));
    }) as typeof fetch;

    await expect(callSoapJson("Svc.asmx", "GetHat_json", {}, { fetch: fetchStub })).resolves.toEqual([]);
    expect(calls).toBe(2);
  });

  it("does not retry SOAP faults", async () => {
    let calls = 0;
    const fetchStub = (async () => {
      calls++;
      return new Response(soapFault("bad input"), { status: 500 });
    }) as typeof fetch;

    await expect(callSoapJson("Svc.asmx", "GetHat_json", {}, { fetch: fetchStub })).rejects.toBeInstanceOf(IettError);
    expect(calls).toBe(1);
  });

  it("gives up on a hung İETT within a typical 60 s MCP tool timeout", () => {
    let worst = 0;
    for (let attempt = 0; attempt <= DEFAULT_RETRIES; attempt++) {
      worst += DEFAULT_TIMEOUT_MS + (attempt < DEFAULT_RETRIES ? RETRY_BACKOFF_MS * (attempt + 1) : 0);
    }
    expect(worst).toBeLessThan(60_000);
  });

  it("times out a request that never answers", async () => {
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const started = Date.now();
    await expect(callSoapJson("Svc.asmx", "GetHat_json", {}, { fetch: hang, timeoutMs: 100, retries: 0 })).rejects.toThrow(
      /Could not reach İETT \(.*timeout.*\)/,
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("wraps network errors after retries", async () => {
    const fetchStub = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    await expect(callSoapJson("Svc.asmx", "GetHat_json", {}, { fetch: fetchStub, retries: 0 })).rejects.toThrow(
      /Could not reach İETT \(fetch failed\)/,
    );
  });
});

describe("parseDataSetRows", () => {
  const wrap = (inner: string) =>
    `<soap:Envelope><soap:Body><DurakDetay_GYYResponse><DurakDetay_GYYResult>${inner}</DurakDetay_GYYResult></DurakDetay_GYYResponse></soap:Body></soap:Envelope>`;

  it("turns each <Table> into a flat record and decodes entities", () => {
    const xml = wrap(
      '<NewDataSet xmlns=""><Table><HATKODU>25G</HATKODU><DURAKADI>A &amp; B </DURAKADI><ILCEADI /></Table>' +
        "<Table><HATKODU>25G</HATKODU><DURAKADI>TAKSİM</DURAKADI></Table></NewDataSet>",
    );
    expect(parseDataSetRows(xml)).toEqual([
      { HATKODU: "25G", DURAKADI: "A & B", ILCEADI: "" },
      { HATKODU: "25G", DURAKADI: "TAKSİM" },
    ]);
  });

  it("rejects a data set that was cut off mid-way", () => {
    const xml = wrap('<NewDataSet xmlns=""><Table><HATKODU>25G</HATKODU></Table><Table><HATKO');
    expect(() => parseDataSetRows(xml)).toThrow(/cut off/);
  });

  it("returns no rows for an empty data set", () => {
    expect(parseDataSetRows(wrap('<NewDataSet xmlns="" />'))).toEqual([]);
  });

  it("throws on SOAP faults and unexpected bodies", () => {
    expect(() => parseDataSetRows(soapFault("boom"))).toThrow(/boom/);
    expect(() => parseDataSetRows("<html>maintenance</html>")).toThrow(IettError);
  });
});
