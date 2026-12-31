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
 * The last value of a header that may be repeated or hold a list: the one the closest proxy wrote. The ones before may
 * come from the client, passed on by a proxy that adds its own
 * @param value - the header
 * @returns its last value, undefined when it is absent or empty
 */
export function lastForwardedValue(value: string | string[] | undefined): string | undefined {
  const last = (Array.isArray(value) ? value.join(",") : (value ?? "")).split(",").pop()!.trim();
  return last === "" ? undefined : last;
}

/**
 * The name of a host without its port
 * @param host - a host, with or without port, an IPv6 address in brackets
 * @returns the name, empty when there is only a port
 */
function hostName(host: string): string {
  return /^(\[[^\]]*\]|[^:]*)/.exec(host)![0];
}

/**
 * A host name or an IP literal, with an optional port: nothing that would change the meaning of a URL built with it
 */
const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i;

/** Scheme for each value of `X-Forwarded-Proto`: some proxies send the WebSocket one on an upgrade */
const FORWARDED_SCHEMES = new Map<string, "http" | "https">([
  ["http", "http"],
  ["https", "https"],
  ["ws", "http"],
  ["wss", "https"]
]);

/**
 * Read a host with an optional port
 * @param value - the value of a `Host` or `X-Forwarded-Host` header
 * @returns the host and its port, undefined when no URL can be built with them
 */
function parseHost(value: string): { hostname: string; port?: number } | undefined {
  const match = HOST.exec(value);
  if (!match || !URL.canParse(`http://${value}`)) {
    return undefined;
  }
  return { hostname: match[1], port: match[2] === undefined ? undefined : Number(match[2]) };
}

/**
 * The host a request was sent to, as its headers write it: the one the closest proxy forwards, else its `Host` header. The
 * servers refuse the header of a proxy that is not trusted
 * @param headers - the headers of the request
 * @returns the host with its port when there is one, undefined without host
 */
export function requestHost(headers: RequestHeaders): string | undefined {
  return lastForwardedValue(headers["x-forwarded-host"]) ?? (headers.host as string | undefined);
}

/**
 * Read the scheme a proxy forwards
 * @param value - the `X-Forwarded-Proto` header
 * @returns the scheme, undefined when it is absent or unknown
 */
export function forwardedScheme(value: string | string[] | undefined): "http" | "https" | undefined {
  return FORWARDED_SCHEMES.get(lastForwardedValue(value)?.toLowerCase() ?? "");
}

/**
 * Refuse a request whose origin cannot be used
 * @param reason - what is wrong with it
 * @param connection - the connection it came from
 * @throws WebdaError.BadRequest always
 */
function refuseOrigin(reason: string, connection: RequestConnection): never {
  useLog("WARN", `${reason}: ${connection.peer}`);
  throw new WebdaError.BadRequest(reason);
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
 * @throws WebdaError.BadRequest when a forwarded header comes from a peer that is not a trusted proxy, or when the
 * host, or what a trusted proxy forwards, is malformed
 */
export function resolveRequestOrigin(
  connection: RequestConnection,
  headers: RequestHeaders,
  isProxyTrusted: ProxyTrust
): RequestOrigin {
  if (FORWARDED_HEADERS.some(name => headers[name]) && !isProxyTrusted(connection.peer)) {
    refuseOrigin("X-Forwarded-* headers set from an unknown source", connection);
  }
  // A Host header with nothing but a port names no host
  const host = parseHost(connection.host && hostName(connection.host) ? connection.host : "localhost");
  if (!host) {
    refuseOrigin("Malformed Host header", connection);
  }
  const hostHeader = lastForwardedValue(headers["x-forwarded-host"]);
  const portHeader = lastForwardedValue(headers["x-forwarded-port"]);
  const proxyHost = hostHeader === undefined ? undefined : parseHost(hostHeader);
  const proxyScheme = forwardedScheme(headers["x-forwarded-proto"]);
  // What a trusted proxy forwards ends up in the URLs the application builds
  if (
    (hostHeader !== undefined && !proxyHost) ||
    (lastForwardedValue(headers["x-forwarded-proto"]) !== undefined && !proxyScheme) ||
    (portHeader !== undefined && !(/^\d{1,5}$/.test(portHeader) && Number(portHeader) <= 65535))
  ) {
    refuseOrigin("Malformed X-Forwarded-* headers", connection);
  }
  const scheme = proxyScheme ?? connection.scheme;
  let port = connection.port;
  if (portHeader !== undefined) {
    port = Number(portHeader);
  } else if (proxyHost?.port !== undefined) {
    port = proxyHost.port;
  } else if (proxyScheme !== undefined) {
    port = scheme === "http" ? 80 : 443;
  }
  return {
    host: (proxyHost ?? host).hostname,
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
    req.url!,
    origin.scheme,
    origin.port,
    headers as any
  );
  if (origin.clientIp) {
    httpContext.setClientIp(origin.clientIp);
  }
  httpContext.setClientCertificate(clientCertificate);
  return httpContext;
}
