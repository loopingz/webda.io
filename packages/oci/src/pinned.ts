import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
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
 * Send a request to addresses that are already resolved, with the answer of `fetch`
 *
 * `fetch` resolves the name again when it connects, so an address checked before can differ from the one it
 * contacts. The host of the URL is still the one of the TLS certificate and of the `Host` header. A redirection is
 * returned as it is and the proxy settings of the process are not used.
 *
 * @param url - the URL
 * @param init - method, headers and body
 * @param addresses - the addresses to connect to, instead of resolving the host
 * @param idleTimeout - milliseconds without any activity before giving up
 * @returns the response, its body is streamed
 */
export function pinnedFetch(
  url: URL,
  init: PinnedRequestInit,
  addresses: string[],
  idleTimeout: number = 300000
): Promise<Response> {
  const entries = addresses.map(address => ({ address, family: isIP(address) }));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: init.method,
      headers: init.headers,
      agent: false,
      timeout: idleTimeout,
      lookup: ((_host: string, options: { all?: boolean }, callback: (...args: any[]) => void) =>
        options.all ? callback(null, entries) : callback(null, entries[0].address, entries[0].family)) as any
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
