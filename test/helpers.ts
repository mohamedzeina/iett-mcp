import { escapeXml } from "../src/iett/soap.js";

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
