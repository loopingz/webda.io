import { FileSize } from "@webda/utils";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import {
  FORWARDED_HEADERS,
  type ProxyTrust,
  type RequestConnection,
  type RequestHeaders,
  parseTrustedProxies,
  resolveRequestOrigin
} from "./forwarded.js";

/** Parameters of a server that receives its requests from the gateway of a serverless platform */
export class GatewayServerParameters extends ServiceParameters {
  /**
   * Parsed request size limit in bytes
   */
  protected _requestLimit?: number;
  /**
   * Refuse to read a request bigger than this, once decoded (bytes, or a size string like `"10M"` / `"10 MB"`)
   *
   * This parameter can be overriden by a direct call to
   * getHttpContext().getRawBody(xxx)
   *
   * @default "10M"
   */
  set requestLimit(value: number | string | FileSize | undefined) {
    this._requestLimit = value === undefined ? undefined : new FileSize(value).valueOf();
  }
  /**
   * Refuse to read a request bigger than this, once decoded (bytes, or a size string like `"10M"` / `"10 MB"`)
   *
   * This parameter can be overriden by a direct call to
   * getHttpContext().getRawBody(xxx)
   *
   * @returns the limit in bytes, or undefined
   */
  get requestLimit(): number | undefined {
    return this._requestLimit;
  }
  /**
   * Proxies in front of the gateway (addresses or CIDRs): their `X-Forwarded-For` and `X-Forwarded-Proto` headers give
   * the address and the scheme of the client. From any other peer these headers are ignored
   *
   * @default []
   */
  trustedProxies: string[];
  /**
   * Header the `trustedProxies` give the public host in. The proxy must write it on every request, over what the client
   * sent. Without it the host is the one of the gateway: `X-Forwarded-Host` is never read by default, as a proxy may
   * pass on the one of its client
   */
  hostHeader?: string;
  /**
   * Header the `trustedProxies` give the scheme of the client in, instead of `X-Forwarded-Proto`. The proxy must write
   * it on every request, over what the client sent
   */
  schemeHeader?: string;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.requestLimit ??= 10 * 1024 * 1024;
    this.trustedProxies = parseTrustedProxies(params.trustedProxies);
    return this;
  }
}

/** The headers of a proxy the origin is not resolved with: a proxy may pass on the ones of its client */
const UNRELIABLE_HEADERS = ["x-forwarded-host", "x-forwarded-port"];

/**
 * The HttpContext of a request received through the gateway of a serverless platform: its host, scheme, port and
 * client address are the ones the platform gives. A trusted proxy gives the scheme and the client address instead, and
 * the host in the header configured for it
 *
 * A gateway adds `X-Forwarded-*` headers to every request, so they cannot be refused as the HttpServer does: the ones
 * that are not used are removed, and `x-forwarded-host` is only there for the application when it is the resolved host.
 * @param request - the request
 * @param request.connection - what the platform says of the request
 * @param request.method - its method
 * @param request.uri - its path and query string
 * @param request.headers - its headers
 * @param proxies - the trusted proxies
 * @param proxies.isTrusted - tells whether an address is one of them
 * @param proxies.hostHeader - the header they give the public host in, if any
 * @param proxies.schemeHeader - the header they give the scheme in, `x-forwarded-proto` by default
 * @returns the context, without body
 * @throws WebdaError.BadRequest when the host, or what a trusted proxy gives, is malformed
 */
export function createGatewayHttpContext(
  request: { connection: RequestConnection; method: string; uri: string; headers: RequestHeaders },
  proxies: { isTrusted: ProxyTrust; hostHeader?: string; schemeHeader?: string }
): HttpContext {
  const trusted = proxies.isTrusted(request.connection.peer);
  const removed = trusted ? UNRELIABLE_HEADERS : FORWARDED_HEADERS;
  const received = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value] as const)
  );
  const headers = Object.fromEntries(Object.entries(received).filter(([name]) => !removed.includes(name)));
  if (trusted) {
    const configured = { "x-forwarded-host": proxies.hostHeader, "x-forwarded-proto": proxies.schemeHeader };
    for (const [target, source] of Object.entries(configured)) {
      const value = source && received[source.toLowerCase()];
      // The closest proxy writes last
      if (value) headers[target] = String(value).split(",").pop()!.trim();
    }
  }
  const origin = resolveRequestOrigin(request.connection, headers, proxies.isTrusted);
  const httpContext = new HttpContext(
    origin.host,
    <HttpMethodType>request.method,
    request.uri,
    origin.scheme,
    origin.port,
    headers as Record<string, string | string[]>
  );
  if (origin.clientIp) {
    httpContext.setClientIp(origin.clientIp);
  }
  return httpContext;
}
