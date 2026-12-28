import { X509Certificate } from "node:crypto";

/**
 * X.509 client certificate presented with a request (mTLS)
 */
export interface ClientCertificate {
  /**
   * Subject attributes, a repeated attribute (several OU) is a list
   *
   * @example { CN: "alice", OU: ["dev", "ops"] }
   */
  subject: Record<string, string | string[]>;
  /**
   * Subject distinguished name, attributes in certificate order separated by ", "
   *
   * @example "O=Webda, CN=alice"
   */
  subjectDN: string;
  /**
   * Issuer attributes, a repeated attribute is a list
   */
  issuer: Record<string, string | string[]>;
  /**
   * Issuer distinguished name, attributes in certificate order separated by ", "
   */
  issuerDN: string;
  /**
   * Serial number (hexadecimal)
   */
  serialNumber: string;
  /**
   * SHA-256 fingerprint, uppercase hexadecimal pairs separated by ":"
   */
  fingerprint256: string;
  /**
   * Start of validity
   */
  validFrom: Date;
  /**
   * End of validity
   */
  validTo: Date;
  /**
   * Subject alternative names as "<type>:<value>"
   *
   * @example ["email:alice@example.com", "URI:spiffe://example.com/alice", "DNS:alice.example.com"]
   */
  san?: string[];
  /**
   * PEM encoded certificate
   */
  raw?: string;
  /**
   * PEM encoded certificates of its issuers, as presented with it or known by the TLS server: not verified by
   * themselves, see {@link getCertificateIssuers}
   */
  chain?: string[];
  /**
   * Whether the certificate chain was verified against a trusted CA (by the TLS stack or by the trusted proxy), and the
   * certificate is within its dates: a resumed TLS session or a proxy may not have checked them
   */
  verified: boolean;
  /**
   * Where the certificate comes from: the TLS socket, or a header set by a trusted proxy
   */
  source: "tls" | "proxy";
}

/**
 * Format of a header carrying the client certificate forwarded by a proxy
 *
 * - `traefik`: url-encoded base64 DER without PEM armour, comma-separated chain (Traefik `passTLSClientCert` with
 *   `pem: true`); full PEM blocks are also accepted
 * - `pem-urlencoded`: url-encoded PEM (nginx `$ssl_client_escaped_cert`)
 * - `xfcc`: Envoy `x-forwarded-client-cert`, the `Cert` field of the last element (the one added by the closest proxy)
 */
export type ClientCertificateHeaderFormat = "traefik" | "pem-urlencoded" | "xfcc";

/**
 * Split a string on a separator, ignoring separators within double quotes
 * @param value - the string to split
 * @param separator - single character separator
 * @returns the parts, trimmed
 */
function splitOutsideQuotes(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "\\" && quoted && i + 1 < value.length) {
      current += c + value[++i];
      continue;
    }
    if (c === '"') {
      quoted = !quoted;
    } else if (c === separator && !quoted) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += c;
  }
  parts.push(current.trim());
  return parts.filter(p => p !== "");
}

/**
 * Remove the double quotes around a value, as Node.js quotes names containing special characters
 * @param value - the value
 * @returns the unquoted value
 */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.substring(1, value.length - 1);
    }
  }
  return value;
}

/**
 * Parse a distinguished name as formatted by Node.js `X509Certificate` (one "KEY=value" per line)
 * @param name - the formatted name
 * @returns the attributes and the one-line distinguished name
 */
export function parseDistinguishedName(name: string): { attributes: Record<string, string | string[]>; dn: string } {
  const attributes: Record<string, string | string[]> = {};
  const lines = (name || "").split("\n").filter(l => l.includes("="));
  for (const line of lines) {
    const idx = line.indexOf("=");
    const key = line.substring(0, idx).trim();
    const value = unquote(line.substring(idx + 1).trim());
    const current = attributes[key];
    if (current === undefined) {
      attributes[key] = value;
    } else {
      attributes[key] = [...(Array.isArray(current) ? current : [current]), value];
    }
  }
  return { attributes, dn: lines.map(l => l.trim()).join(", ") };
}

/**
 * Parse the subject alternative names as formatted by Node.js `X509Certificate.subjectAltName`
 * @param san - "DNS:a, email:b, URI:c"
 * @returns the names as "<type>:<value>"
 */
export function parseSubjectAltName(san: string | undefined): string[] | undefined {
  if (!san) {
    return undefined;
  }
  return splitOutsideQuotes(san, ",").map(entry => {
    const idx = entry.indexOf(":");
    return idx < 0 ? entry : `${entry.substring(0, idx)}:${unquote(entry.substring(idx + 1))}`;
  });
}

/**
 * Whether a certificate is within its dates
 * @param cert - the certificate
 * @returns false before its start or after its end
 */
export function isWithinValidity(cert: Pick<ClientCertificate, "validFrom" | "validTo">): boolean {
  const now = Date.now();
  return !(cert.validFrom?.getTime() > now) && !(cert.validTo?.getTime() < now);
}

/**
 * Describe a parsed X.509 certificate
 * @param x509 - the certificate
 * @param verified - whether its chain was verified
 * @param source - where it comes from
 * @param chain - certificates of its issuers presented with it
 * @returns the client certificate, `verified` only within its dates
 */
export function toClientCertificate(
  x509: X509Certificate,
  verified: boolean,
  source: ClientCertificate["source"],
  chain: X509Certificate[] = []
): ClientCertificate {
  const subject = parseDistinguishedName(x509.subject);
  const issuer = parseDistinguishedName(x509.issuer);
  const validFrom = new Date(x509.validFrom);
  const validTo = new Date(x509.validTo);
  return {
    subject: subject.attributes,
    subjectDN: subject.dn,
    issuer: issuer.attributes,
    issuerDN: issuer.dn,
    serialNumber: x509.serialNumber,
    fingerprint256: x509.fingerprint256,
    validFrom,
    validTo,
    san: parseSubjectAltName(x509.subjectAltName),
    raw: x509.toString(),
    ...(chain.length ? { chain: chain.map(issuer => issuer.toString()) } : {}),
    verified: verified && isWithinValidity({ validFrom, validTo }),
    source
  };
}

/**
 * Parse the first certificate of a PEM bundle, or of a base64 DER without PEM armour
 * @param value - PEM or base64
 * @returns the certificate
 * @throws Error when the value is not a certificate
 */
function parseCertificate(value: string): X509Certificate {
  const beginMarker = "-----BEGIN CERTIFICATE-----";
  const endMarker = "-----END CERTIFICATE-----";
  const begin = value.indexOf(beginMarker);
  if (begin !== -1) {
    const end = value.indexOf(endMarker, begin + beginMarker.length);
    if (end !== -1) {
      return new X509Certificate(value.slice(begin, end + endMarker.length));
    }
  }
  return new X509Certificate(Buffer.from(value.replace(/\s/g, ""), "base64"));
}

/** Maximum number of issuers read from what a client presents */
const MAX_CHAIN = 10;

/**
 * Parse the certificates of a PEM bundle
 * @param pem - the bundle
 * @returns the certificates, in order
 * @throws Error when one of them is malformed
 */
export function parsePemCertificates(pem: string): X509Certificate[] {
  return pem
    .split("-----BEGIN CERTIFICATE-----")
    .slice(1)
    .map(block => parseCertificate(`-----BEGIN CERTIFICATE-----${block}`));
}

/**
 * Get the issuers of a certificate among some certificates, up to the root: each signature is checked, so a certificate
 * that only has the name of an issuer is not one
 * @param cert - the certificate
 * @param candidates - the certificates to search
 * @returns the issuers, the closest ones first
 */
export function getCertificateIssuers(cert: X509Certificate, candidates: X509Certificate[]): X509Certificate[] {
  const issuers: X509Certificate[] = [];
  const queue = [cert];
  for (let current = queue.shift(); current; current = queue.shift()) {
    for (const candidate of candidates) {
      if (issuers.some(issuer => issuer.fingerprint256 === candidate.fingerprint256)) {
        continue;
      }
      if (current.checkIssued(candidate) && current.verify(candidate.publicKey)) {
        issuers.push(candidate);
        queue.push(candidate);
      }
    }
  }
  return issuers;
}

/**
 * Parse the issuers forwarded by a proxy after the client certificate. They only help to find its CA: what cannot be
 * read is left out
 * @param value - the header value
 * @param format - the header format
 * @returns the certificates that follow the client certificate
 */
export function parseClientCertificateIssuers(
  value: string,
  format: ClientCertificateHeaderFormat = "traefik"
): X509Certificate[] {
  try {
    if (format === "xfcc") {
      const elements = splitOutsideQuotes(value, ",");
      const chain = splitOutsideQuotes(elements[elements.length - 1] ?? "", ";").find(f => /^chain=/i.test(f));
      // The chain starts with the client certificate
      return chain ? parsePemCertificates(decodeURIComponent(unquote(chain.substring(6)))).slice(1, MAX_CHAIN + 1) : [];
    }
    const decoded = decodeURIComponent(value);
    if (decoded.includes("-----BEGIN")) {
      return parsePemCertificates(decoded).slice(1, MAX_CHAIN + 1);
    }
    return decoded
      .split(",")
      .slice(1, MAX_CHAIN + 1)
      .map(der => parseCertificate(der));
  } catch {
    return [];
  }
}

/**
 * Parse the client certificate forwarded by a proxy in a header
 * @param value - the header value
 * @param format - the header format
 * @returns the leaf certificate, undefined when the header holds none
 * @throws Error when the header is malformed
 */
export function parseClientCertificateHeader(
  value: string,
  format: ClientCertificateHeaderFormat = "traefik"
): X509Certificate | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  if (format === "pem-urlencoded") {
    return parseCertificate(decodeURIComponent(value));
  }
  if (format === "xfcc") {
    const elements = splitOutsideQuotes(value, ",");
    const fields = splitOutsideQuotes(elements[elements.length - 1] ?? "", ";");
    const cert = fields.find(f => /^cert=/i.test(f));
    if (!cert) {
      return undefined;
    }
    return parseCertificate(decodeURIComponent(unquote(cert.substring(5))));
  }
  // Traefik: the chain is comma-separated, the leaf comes first
  const decoded = decodeURIComponent(value);
  if (decoded.includes("-----BEGIN")) {
    return parseCertificate(decoded);
  }
  return parseCertificate(decoded.split(",")[0]);
}
