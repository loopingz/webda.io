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
   * Get the request size limit in bytes
   * @returns the limit in bytes, or undefined
   */
  get requestLimit(): number | undefined {
    return this._requestLimit;
  }
  /**
   * Proxies in front of the gateway (addresses or CIDRs), whose `X-Forwarded-*` headers describe the original request.
   * From any other peer these headers are ignored
   */
  trustedProxies: string[];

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

/**
 * The HttpContext of a request received through the gateway of a serverless platform: its host, scheme, port and
 * client address are the ones the platform gives, unless the peer of the gateway is a trusted proxy
 *
 * A gateway adds `X-Forwarded-*` headers to every request, so they cannot be refused as the HttpServer does: from a
 * peer that is not a trusted proxy they are removed.
 * @param request - the request
 * @param request.connection - what the platform says of the request
 * @param request.method - its method
 * @param request.uri - its path and query string
 * @param request.headers - its headers
 * @param isProxyTrusted - tells whether an address is a trusted proxy
 * @returns the context, without body
 */
export function createGatewayHttpContext(
  request: { connection: RequestConnection; method: string; uri: string; headers: RequestHeaders },
  isProxyTrusted: ProxyTrust
): HttpContext {
  const trusted = isProxyTrusted(request.connection.peer);
  const headers = Object.fromEntries(
    Object.entries(request.headers)
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => trusted || !FORWARDED_HEADERS.includes(name))
  );
  const origin = resolveRequestOrigin(request.connection, headers, isProxyTrusted);
  return new HttpContext(
    origin.host,
    <HttpMethodType>request.method,
    request.uri,
    origin.scheme,
    origin.port,
    headers as Record<string, string | string[]>
  ).setClientIp(origin.clientIp);
}
