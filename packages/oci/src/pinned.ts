import { normalizeOutboundHost } from "@webda/core";
import { Agent as HttpAgent, request as httpRequest, type RequestOptions } from "node:http";
import { Agent as HttpsAgent, globalAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

/**
 * Request sent by {@link pinnedFetch}
 */
export interface PinnedRequestInit {
  /**
   * HTTP method
   */
  method: string;
  /**
   * Headers of the request
   */
  headers: Record<string, string>;
  /**
   * Content of the request
   */
  body?: string | Buffer | Readable;
}

/**
 * Way to a host: the addresses to connect to, or the proxy that resolves it
 */
export type PinnedRoute = string[] | { proxy: string };

/**
 * Whether an entry of `NO_PROXY` names a host
 * @param entry - `*`, a name, `.example.com` or `*.example.com`, with an optional port
 * @param host - the normalised host
 * @param port - the port
 * @returns true when the entry excludes the host from the proxy
 */
function isProxyExcluded(entry: string, host: string, port: string): boolean {
  const [, name, only] = /^(.*?)(?::(\d+))?$/.exec(entry) as RegExpExecArray;
  if (only && only !== port) {
    return false;
  }
  const suffix = /^\*?\.(.+)$/.exec(name)?.[1];
  return (
    name === "*" || (suffix ? host.endsWith(`.${normalizeOutboundHost(suffix)}`) : host === normalizeOutboundHost(name))
  );
}

/**
 * Proxy the process uses for a URL
 *
 * The proxy variables of the environment only apply when Node uses them (`NODE_USE_ENV_PROXY=1`,
 * `--use-env-proxy`), as for `fetch`.
 * @param url - the URL
 * @param env - the proxy variables Node uses, undefined when it uses none
 * @returns the proxy, undefined for a direct connection
 */
export function getProxy(
  url: URL,
  env: Record<string, string | undefined> | undefined = globalAgent.options.proxyEnv as any
): string | undefined {
  if (!env) {
    return undefined;
  }
  const scheme = url.protocol === "https:" ? "https" : "http";
  const proxy = env[`${scheme}_proxy`] || env[`${scheme.toUpperCase()}_PROXY`];
  const port = url.port || (scheme === "https" ? "443" : "80");
  const excluded = `${env.no_proxy || env.NO_PROXY || ""}`.split(/[\s,]+/).filter(entry => entry);
  return proxy && !excluded.some(entry => isProxyExcluded(entry, normalizeOutboundHost(url.hostname), port))
    ? proxy
    : undefined;
}

/**
 * Send a request to addresses that are already resolved, with the answer of `fetch`
 *
 * `fetch` resolves the name again when it connects, so an address checked before can differ from the one it
 * contacts. The host of the URL is still the one of the TLS certificate and of the `Host` header. A redirection is
 * returned as it is. With a proxy, the name is resolved by the proxy.
 *
 * @param url - the URL
 * @param init - method, headers and body
 * @param route - the addresses to connect to instead of resolving the host, or the proxy to go through
 * @param idleTimeout - milliseconds without any activity before giving up
 * @returns the response, its body is streamed
 */
export function pinnedFetch(
  url: URL,
  init: PinnedRequestInit,
  route: PinnedRoute,
  idleTimeout: number = 300000
): Promise<Response> {
  const secure = url.protocol === "https:";
  let connection: RequestOptions;
  if (Array.isArray(route)) {
    const entries = route.map(address => ({ address, family: isIP(address) }));
    connection = {
      agent: false,
      lookup: ((_host: string, options: { all?: boolean }, callback: (...args: any[]) => void) =>
        options.all ? callback(null, entries) : callback(null, entries[0].address, entries[0].family)) as any
    };
  } else {
    connection = {
      agent: new (secure ? HttpsAgent : HttpAgent)({ proxyEnv: { http_proxy: route.proxy, https_proxy: route.proxy } })
    };
  }
  return new Promise((resolve, reject) => {
    const request = (secure ? httpsRequest : httpRequest)(url, {
      ...connection,
      method: init.method,
      headers: { "user-agent": "webda", ...init.headers },
      timeout: idleTimeout
    });
    request.on("timeout", () => request.destroy(new Error(`No answer from ${url.host} within ${idleTimeout} ms`)));
    request.on("error", reject);
    request.on("response", message => {
      const status = message.statusCode as number;
      const headers = new Headers();
      for (const [name, values] of Object.entries(message.headersDistinct)) {
        for (const value of values as string[]) {
          headers.append(name, value);
        }
      }
      try {
        const empty = init.method === "HEAD" || status === 204 || status === 205 || status === 304;
        resolve(new Response(empty ? null : (Readable.toWeb(message) as any), { status, headers }));
        if (empty) {
          message.resume();
        }
      } catch (err) {
        // A status fetch does not accept
        request.destroy();
        reject(err);
      }
    });
    if (init.body instanceof Readable) {
      init.body.on("error", err => request.destroy(err));
      init.body.pipe(request);
    } else {
      request.end(init.body);
    }
  });
}
