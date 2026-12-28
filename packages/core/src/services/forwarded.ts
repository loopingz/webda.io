import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import type { ClientCertificate } from "../contexts/clientcertificate.js";
import * as WebdaError from "../errors/errors.js";
import { normalizeIp } from "./subnetchecker.js";
import { useLog } from "@webda/workout";

/** Headers of a request, as Node.js or a platform event gives them (lowercase names) */
export type RequestHeaders = Record<string, string | string[] | undefined>;

/** Tells whether an address is one of the trusted proxies */
export type ProxyTrust = (ip: string | undefined) => boolean;

/**
 * What the transport itself knows of a request: its connection, or the fields the platform fills in an event.
 * Nothing in it is chosen by the client, the host excepted
 */
export interface RequestConnection {
  /** Address of the peer of the connection */
  peer?: string;
  /** Whether the connection is encrypted */
  scheme: "http" | "https";
  /** Host the request names, with or without its port */
  host?: string;
  /** Port the request was received on */
  port?: number;
}

/** Where a request comes from and what it addresses, once the forwarded headers are read or refused */
export interface RequestOrigin {
  /** Host name, without port */
  host: string;
  /** Scheme the client used */
  scheme: "http" | "https";
  /** Port the client used */
  port?: number;
  /** Address of the client */
  clientIp?: string;
}

/** The headers a proxy describes the original request with */
export const FORWARDED_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"];

/**
 * Read a `trustedProxies` parameter
 * @param proxies - a list, or a comma-separated string, of addresses and CIDRs
 * @returns the list, empty when nothing is configured
 */
export function parseTrustedProxies(proxies: string | string[] | undefined): string[] {
  if (typeof proxies !== "string") return proxies ?? [];
  return proxies
    .split(",")
    .map(n => n.trim())
    .filter(n => n !== "");
}

/**
 * The first value of a header that may be repeated or hold a list
 * @param value - the header
 * @returns its first value, undefined when it is absent or empty
 */
function firstValue(value: string | string[] | undefined): string | undefined {
  const first = (Array.isArray(value) ? value.join(",") : (value ?? "")).split(",")[0].trim();
  return first === "" ? undefined : first;
}

/**
 * The name of a host without its port
 * @param host - a host, with or without port, an IPv6 address in brackets
 * @returns the name
 */
function hostName(host: string): string {
  if (host.startsWith("[")) {
    return host.slice(0, host.indexOf("]") + 1) || host;
  }
  return host.includes(":") ? host.slice(0, host.indexOf(":")) : host;
}

/**
 * Resolve the address of the client of a request
 *
 * The `X-Forwarded-For` header is walked from the right, skipping the trusted proxies, and only read when the peer
 * is itself a trusted proxy. When every hop is trusted, the leftmost one is returned.
 * @param peer - the address of the peer of the connection
 * @param forwardedFor - the `X-Forwarded-For` header
 * @param isProxyTrusted - tells whether an address is a trusted proxy
 * @returns the client address normalized with `normalizeIp`, undefined when unknown
 */
export function resolveClientAddress(
  peer: string | undefined,
  forwardedFor: string | string[] | undefined,
  isProxyTrusted: ProxyTrust
): string | undefined {
  const address = normalizeIp(peer);
  if (!forwardedFor || !isProxyTrusted(address)) {
    return address;
  }
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor)
    .split(",")
    .map(h => normalizeIp(h.trim()))
    .filter(h => h !== "");
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isProxyTrusted(hops[i])) return hops[i];
  }
  return hops[0] ?? address;
}

/**
 * Resolve the host, scheme, port and client address of a request: from its connection, and from the
 * `X-Forwarded-*` headers only when the peer is a trusted proxy
 *
 * Every transport resolves them here, so a header means the same thing on all of them.
 * @param connection - what the transport knows of the request
 * @param headers - the headers of the request
 * @param isProxyTrusted - tells whether an address is a trusted proxy
 * @returns the origin of the request
 * @throws WebdaError.BadRequest when a forwarded header comes from a peer that is not a trusted proxy
 */
export function resolveRequestOrigin(
  connection: RequestConnection,
  headers: RequestHeaders,
  isProxyTrusted: ProxyTrust
): RequestOrigin {
  if (FORWARDED_HEADERS.some(name => headers[name]) && !isProxyTrusted(connection.peer)) {
    useLog("WARN", `X-Forwarded-* headers set from an unknown source: ${connection.peer}`);
    throw new WebdaError.BadRequest("X-Forwarded-* headers set from an unknown source");
  }
  const forwardedProto = firstValue(headers["x-forwarded-proto"])?.toLowerCase();
  const scheme = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : connection.scheme;
  let port = connection.port;
  if (headers["x-forwarded-port"] !== undefined) {
    port = parseInt(firstValue(headers["x-forwarded-port"]) ?? "");
  } else if (headers["x-forwarded-proto"] !== undefined) {
    port = scheme === "http" ? 80 : 443;
  }
  return {
    host: firstValue(headers["x-forwarded-host"]) ?? hostName(connection.host || "localhost"),
    scheme,
    port,
    clientIp: resolveClientAddress(connection.peer, headers["x-forwarded-for"], isProxyTrusted)
  };
}

/**
 * What the connection of a Node.js request says of it
 * @param req - the incoming message, HTTP/1 or HTTP/2
 * @returns its peer, whether it is encrypted, the host it names and the port it reached
 */
export function requestConnection(req: IncomingMessage): RequestConnection {
  const socket = req.socket as TLSSocket | undefined;
  const local = socket?.address?.() as AddressInfo | undefined;
  return {
    peer: socket?.remoteAddress,
    scheme: socket?.encrypted ? "https" : "http",
    host: req.headers?.host || (req.headers?.[":authority"] as string | undefined),
    port: local?.port
  };
}

/**
 * The HttpContext of a Node.js request: its host, scheme, port, client address and client certificate come from
 * the connection, and from the headers of a proxy only when the peer is trusted
 * @param req - the incoming message, HTTP/1 or HTTP/2
 * @param server - what knows the trusted proxies and reads the client certificate; without it no proxy is trusted
 * @param server.isProxyTrusted - tells whether an address is a trusted proxy
 * @param server.extractClientCertificate - the client certificate of the request
 * @returns the context, without body
 * @throws WebdaError.BadRequest when a header only a proxy may set comes from a peer that is not a trusted proxy
 */
export function createHttpContext(
  req: IncomingMessage,
  server: {
    isProxyTrusted?(ip: string | undefined): boolean;
    extractClientCertificate?(req: IncomingMessage): ClientCertificate | undefined;
  } = {}
): HttpContext {
  const origin = resolveRequestOrigin(
    requestConnection(req),
    req.headers,
    ip => server.isProxyTrusted?.(ip as string) ?? false
  );
  const clientCertificate = server.extractClientCertificate?.(req);
  // HTTP/2 pseudo-headers are not headers of the request
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith(":")));
  const httpContext = new HttpContext(
    origin.host,
    <HttpMethodType>req.method,
    req.url,
    origin.scheme,
    origin.port,
    headers as any
  );
  httpContext.setClientIp(origin.clientIp);
  httpContext.setClientCertificate(clientCertificate);
  return httpContext;
}
