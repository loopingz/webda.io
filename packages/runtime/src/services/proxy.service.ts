import {
  Counter,
  Gauge,
  emitCoreEvent,
  Histogram,
  HttpContext,
  Route,
  runWithContext,
  runWithInstanceStorage,
  SecretString,
  Service,
  ServiceParameters,
  useCore,
  useCoreEvents,
  useDynamicService,
  useInstanceStorage,
  useRouter,
  WebContext,
  WebdaError
} from "@webda/core";
import * as http from "http";
import * as https from "https";
import type { Duplex } from "stream";

/**
 * Build a raw HTTP header block from a status line and header map
 * @param line - status line (e.g. "HTTP/1.1 101 Switching Protocols")
 * @param headers - header key-value map (values may be arrays for multi-value headers)
 * @returns formatted header string terminated by CRLFCRLF
 */
export function createHttpHeader(line: string, headers: http.IncomingHttpHeaders | http.OutgoingHttpHeaders): string {
  const clean = (v: unknown) => String(v).replace(/[\r\n]+/g, "");
  return (
    Object.keys(headers)
      .reduce(
        (head, key) => {
          const value = headers[key];
          const safeKey = clean(key);

          if (!Array.isArray(value)) {
            head.push(safeKey + ": " + clean(value));
            return head;
          }

          for (let i = 0; i < value.length; i++) {
            head.push(safeKey + ": " + clean(value[i]));
          }
          return head;
        },
        <string[]>[clean(line)]
      )
      .join("\r\n") + "\r\n\r\n"
  );
}

/**
 * Hop-by-hop headers (RFC 9110 section 7.6.1): they describe the client connection, not the request,
 * so they are never forwarded. `transfer-encoding` is kept: Node frames the piped body from it.
 */
export const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade"
];

/**
 * The headers that only concern one connection of a message: the hop-by-hop ones and those it lists in `Connection`
 * @param headers - headers of the message, keys lowercased
 * @returns the names, lowercased
 */
export function getConnectionHeaders(headers: { [key: string]: any }): string[] {
  const connection = headers["connection"];
  return [
    ...HOP_BY_HOP_HEADERS,
    ...(Array.isArray(connection) ? connection.join(",") : (connection ?? ""))
      .split(",")
      .map((h: string) => h.trim().toLowerCase())
  ];
}

/**
 * Client credentials, only forwarded when `forwardCredentials` is set
 */
export const CREDENTIAL_HEADERS = ["authorization", "cookie"];

/**
 * Copy a header map with every key lowercased, so a later header cannot sit beside another casing
 * @param headers - header map
 * @returns the same headers, keys lowercased
 */
export function lowercaseHeaders(headers: { [key: string]: any } = {}): { [key: string]: any } {
  const result: { [key: string]: any } = {};
  for (const key in headers) {
    result[key.toLowerCase()] = headers[key];
  }
  return result;
}

/**
 * How many times a path is percent-decoded to look for a dot segment
 */
const MAX_ENCODING_DEPTH = 4;

/**
 * How much a client may send before the backend accepted its WebSocket upgrade
 */
const MAX_EARLY_BYTES = 65536;

/**
 * Close a socket once what it still has to send is sent, without waiting for its peer to close its side
 * @param socket - the socket
 * @param data - last data to send
 */
function closeSoon(socket: Duplex, data?: string): void {
  socket.end(data, () => socket.destroy());
}

/**
 * Build the backend URL of a request: the path and query of the request under the configured backend
 *
 * The scheme, host, port and credentials only come from the backend, and the path is sent as received under the
 * backend one: a dot segment (`.` or `..`) is refused in every encoding a backend may decode (`%2e`, an encoded
 * separator, nested encodings, a path parameter `..;x`), and so are the characters a URL parser rewrites, drops or
 * takes for a delimiter (backslash, whitespace, control characters, `#`)
 * @param backend - configured backend URL
 * @param subUrl - path and query of the request, relative to the proxy
 * @returns the URL to request
 * @throws BadRequest when the request cannot be mapped under the backend path
 */
export function resolveBackendUrl(backend: string, subUrl: string = "/"): URL {
  const base = new URL(backend);
  const queryIndex = subUrl.indexOf("?");
  let path = queryIndex < 0 ? subUrl : subUrl.substring(0, queryIndex);
  if (/[\u0000-\u0020\u007f#]/.test(subUrl) || path.includes("\\")) {
    throw new WebdaError.BadRequest("Invalid character in the proxied path");
  }
  if (!path.startsWith("/")) {
    path = "/" + path;
  }
  let decoded = path;
  for (let depth = 0; /%(2e|2f|5c|25)/i.test(decoded); depth++) {
    if (depth === MAX_ENCODING_DEPTH) {
      throw new WebdaError.BadRequest("Too many encodings in the proxied path");
    }
    decoded = decoded.replace(/%(2e|2f|5c|25)/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  }
  if (decoded.split(/[\\/]/).some(segment => [".", ".."].includes(segment.split(";")[0]))) {
    throw new WebdaError.BadRequest("Dot segment in the proxied path");
  }
  const target = new URL(
    `${base.protocol}//${base.host}${base.pathname.replace(/\/+$/, "")}${path}${queryIndex < 0 ? "" : subUrl.substring(queryIndex)}`
  );
  target.username = base.username;
  target.password = base.password;
  return target;
}

/**
 * Proxy to a backend service
 */
export class ProxyParameters extends ServiceParameters {
  /**
   * URL to expose
   */
  url?: string;
  /**
   * URL to proxy to
   *
   * Can be encrypted with `webda config encrypt` (when it holds credentials)
   */
  backend: string | SecretString;
  /**
   * Helper to refuse any request if user is not auth
   */
  requireAuthentication?: boolean;
  /**
   * Add X-Forwarded-* headers
   *
   * @default true
   */
  proxyHeaders: boolean;
  /**
   * Forward the client `Authorization` and `Cookie` headers to the backend
   *
   * They carry the caller's credentials for this application (session cookie, bearer token):
   * enable it only when the backend is trusted with them
   *
   * @default false
   */
  forwardCredentials: boolean;
  /**
   * Time the backend has to answer, in milliseconds: to send its response headers, or to accept a WebSocket upgrade
   *
   * @default 30000
   */
  timeout: number;

  /**
   * Create the parameters
   * @param params - raw configuration values, loaded when given
   */
  constructor(params?: any) {
    super();
    if (params) {
      this.load(params);
    }
  }

  /**
   * Normalize backend URL and set defaults
   * @param params - raw configuration values
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    // An encrypted backend is normalized when read, in getBackend
    if (typeof this.backend === "string" && this.backend.endsWith("/")) {
      this.backend = this.backend.substring(0, this.backend.length - 1);
    }
    this.proxyHeaders ??= true;
    this.forwardCredentials ??= false;
    this.timeout ??= 30000;
    return this;
  }
}

/**
 * Proxy to starling computation api
 *
 * @WebdaModda
 */
export class ProxyService<T extends ProxyParameters = ProxyParameters> extends Service<T> {
  /**
   * Metrics
   */
  metrics: {
    http_request_total: Counter;
    http_request_in_flight: Gauge;
    http_request_duration_milliseconds: Histogram;
    http_errors: Counter;
  };

  /**
   * @override
   */
  initMetrics() {
    super.initMetrics();
    this.metrics.http_request_total = this.getMetric(Counter, {
      name: "proxy_request_total",
      help: "number of request",
      labelNames: ["method", "statuscode", "handler", "host"]
    });
    this.metrics.http_request_in_flight = this.getMetric(Gauge, {
      name: "proxy_request_in_flight",
      help: "number of request in flight",
      labelNames: ["method", "statuscode", "handler", "host"]
    });
    this.metrics.http_request_duration_milliseconds = this.getMetric(Histogram, {
      name: "proxy_request_duration_milliseconds",
      help: "request duration",
      labelNames: ["method", "statuscode", "handler", "host"]
    });
    this.metrics.http_errors = this.getMetric(Counter, {
      name: "proxy_request_errors",
      help: "request errors",
      labelNames: ["method", "statuscode", "handler", "host"]
    });
  }

  /**
   * Stops listening for the HTTP servers, set once the service listens for them
   */
  protected upgradeEvents?: () => void;

  /**
   * HTTP servers whose upgrades this service already serves
   */
  protected upgradeServers = new WeakSet<object>();

  /**
   * Serve the WebSocket upgrades of every HTTP server once it listens
   * @returns this instance for chaining
   */
  resolve() {
    if (!this.upgradeEvents) {
      const storage = useInstanceStorage();
      this.upgradeEvents = useCoreEvents("Webda.Init.Http" as any, (server: any) =>
        this.attachUpgrade(server, storage)
      );
    }
    return super.resolve();
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.upgradeEvents?.();
    this.upgradeEvents = undefined;
    await super.stop();
  }

  /**
   * Serve the WebSocket upgrades of an HTTP server (once per server)
   * @param server - the server emitted by Webda.Init.Http
   * @param storage - the instance storage to run the upgrades in
   */
  protected attachUpgrade(server: http.Server, storage: ReturnType<typeof useInstanceStorage>): void {
    if (this.upgradeServers.has(server)) {
      return;
    }
    this.upgradeServers.add(server);
    server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      runWithInstanceStorage(storage, () => {
        this.proxyWS(req, socket, head, server).catch(err => {
          this.onError(err);
          socket.destroy();
        });
      });
    });
  }

  /**
   * Create the request to the backend
   * @param url - full backend URL to request
   * @param method - HTTP method (GET, POST, etc.)
   * @param headers - headers to forward
   * @param callback - response handler invoked when the backend responds
   * @param options - request options
   * @param options.timeout - request timeout in milliseconds (default 30000)
   * @returns the outgoing ClientRequest
   */
  createRequest(
    url: string,
    method: string,
    headers: any,
    callback: (response: http.IncomingMessage) => void,
    options: { timeout?: number } = { timeout: 30000 }
  ) {
    let mod: any = http;
    if (url.startsWith("https://")) {
      mod = https;
    }
    return mod.request(
      url,
      {
        method,
        headers,
        ...options
      },
      callback
    );
  }

  /**
   * Whether a `Set-Cookie` header of the backend writes the session cookie of this application
   * @param setCookie - value of the header
   * @returns true for the session cookie or one of its numbered parts
   */
  protected isSessionCookie(setCookie: string): boolean {
    const session: string | undefined = useDynamicService<any>("SessionManager")?.getParameters().cookie?.name;
    const name = setCookie.split("=")[0].trim();
    return session !== undefined && name.startsWith(session) && /^\d*$/.test(name.substring(session.length));
  }

  /**
   * Filter backend headers to send to the client
   *
   * Dropped: the CORS headers (this application decides them), the headers of the backend connection
   * (hop-by-hop, listed in `Connection`, `Transfer-Encoding`: the body is framed again), and the `Set-Cookie`
   * of the session cookie of this application unless `forwardCredentials` trusts the backend with it
   * @param responseHeaders - headers from the backend response
   * @returns filtered headers safe to forward to the client
   */
  filterHeaders(responseHeaders: http.IncomingHttpHeaders = {}): http.OutgoingHttpHeaders {
    const dropped = [...getConnectionHeaders(responseHeaders), "transfer-encoding", ""];
    const headers: http.OutgoingHttpHeaders = {};
    Object.keys(responseHeaders)
      .filter(k => !k.startsWith("access") && !dropped.includes(k))
      .forEach(k => {
        headers[k] = responseHeaders[k];
      });
    const cookies = responseHeaders["set-cookie"];
    if (cookies && !this.parameters.forwardCredentials) {
      headers["set-cookie"] = cookies.filter(cookie => !this.isSessionCookie(cookie));
    }
    return headers;
  }

  /**
   * Forward the response from the backend to the client.
   * Override to intercept or transform the proxied response.
   *
   * @param response - incoming HTTP response from the backend
   * @param context - WebContext to write the proxied response to
   */
  async forwardResponse(response: http.IncomingMessage, context: WebContext) {
    // Always set on the response of a client request
    const status = response.statusCode as number;
    // Checked before anything is written, so the client gets a 502 and not a half-written response
    if (!(status >= 200 && status <= 999)) {
      throw new WebdaError.HttpError(`Backend answered with status ${status}`, 502);
    }
    context.writeHead(status, this.filterHeaders(response.headers));
    response.pipe(await context.getOutputStream());
  }

  /**
   * Build request headers to forward, adding X-Forwarded-* if configured
   *
   * Keys are lowercased. Hop-by-hop headers (and those the client lists in `Connection`) are dropped,
   * and so are `Authorization` and `Cookie` unless `forwardCredentials` is set
   * @param context - the original HTTP context from the client
   * @returns header map to send to the backend including proxy headers
   */
  getRequestHeaders(context: HttpContext) {
    const headers: { [key: string]: any } = lowercaseHeaders(context.getHeaders());
    const stripped = [
      ...getConnectionHeaders(headers),
      ...(this.parameters.forwardCredentials ? [] : CREDENTIAL_HEADERS)
    ];
    for (const name of stripped) {
      delete headers[name];
    }
    if (this.parameters.proxyHeaders) {
      const existing = context.getHeader("x-forwarded-for");
      const previous = Array.isArray(existing) ? existing.join(", ") : existing;
      // Append the client to the chain built by upstream proxies, or start the chain. The address of a client
      // that already left is unknown
      const xff = [previous, context.getClientIp()].filter(hop => hop).join(", ");
      const protocol = context.getProtocol();
      const forwarded: Record<string, string | string[]> = {
        "X-Rewrite-URL": context.getRelativeUri(),
        // Keep the values set by an upstream proxy, they describe the original request
        "X-Forwarded-Host": context.getHeader("x-forwarded-host", `${context.getHost()}`),
        "X-Forwarded-Proto": context.getHeader("x-forwarded-proto", protocol.substring(0, protocol.length - 1)),
        "X-Forwarded-Port": context.getHeader("x-forwarded-port", `${context.getPortNumber()}`),
        ...(xff ? { "X-Forwarded-For": xff } : {})
      };
      Object.assign(headers, lowercaseHeaders(forwarded));
    }
    return headers;
  }

  /**
   * Proxy the request to a backend after stripping the local URL prefix
   * @param ctx - incoming web context
   * @param host - backend base URL to proxy to
   * @param url - local URL prefix to strip before forwarding
   * @returns promise resolving when the proxied response is fully streamed
   */
  async proxy(ctx: WebContext, host: string, url: string) {
    const subUrl = ctx.getHttpContext().getRelativeUri().substring(url.length);
    return this.rawProxy(ctx, host, subUrl);
  }

  /**
   * Handle proxy request errors (logged at ERROR level)
   * @param e - the error that occurred during proxying
   */
  onError(e: unknown) {
    this.log("ERROR", "Proxying error", e);
  }

  /**
   * URL prefix of this proxy a request is made under: the router serves its URL with and without the route
   * prefix of the application
   * @param uri - path and query of the request
   * @returns the prefix, undefined for a request this proxy does not serve
   */
  protected getPrefix(uri: string): string | undefined {
    const url = this.parameters.url;
    if (url === undefined) {
      return undefined;
    }
    return [useRouter().getFinalUrl(url), url].find(prefix => {
      const rest = uri.substring(prefix.length);
      return uri.startsWith(prefix) && (prefix.endsWith("/") || rest === "" || /^[/?]/.test(rest));
    });
  }

  /**
   * Check that the caller may use the proxy, for an HTTP request and for a WebSocket upgrade alike.
   * Override to add controls
   * @param ctx - context of the request
   * @throws Unauthorized when authentication is required and the caller has none
   */
  async authorize(ctx: WebContext): Promise<void> {
    if (this.parameters.requireAuthentication && !ctx.getCurrentUserId()) {
      throw new WebdaError.Unauthorized("You need to be authenticated to access this route");
    }
  }

  /**
   * Answer an upgrade request with an HTTP error and close its connection
   * @param socket - socket of the upgrade request
   * @param status - HTTP status
   */
  protected refuseUpgrade(socket: Duplex, status: number): void {
    closeSoon(
      socket,
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || "Refused"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
    );
  }

  /**
   * Proxy a WebSocket upgrade request made under the URL of this proxy
   *
   * The request goes through what an HTTP request does (`Webda.Request`, the request filters of the router with
   * their origin check, {@link authorize}, the path checks) and is answered with the same status when refused.
   * A request for another URL is left to the other upgrade listeners
   * @param req - upgrade request
   * @param socket - its socket
   * @param head - first packet of the upgraded stream
   * @param server - HTTP server that received the request
   * @returns once the upgrade is refused or requested from the backend
   */
  async proxyWS(req: http.IncomingMessage, socket: Duplex, head: Buffer, server?: object): Promise<void> {
    const url = req.url ?? "";
    const prefix = this.getPrefix(url);
    if (prefix === undefined) {
      return;
    }
    const rest = url.substring(prefix.length);
    // Node.js removes its error listener from an upgraded socket: without one, a connection reset is an
    // uncaught exception
    socket.on("error", () => socket.destroy());
    if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") {
      return this.refuseUpgrade(socket, 400);
    }
    const httpServer: any = Object.values(useCore().getServices()).find(
      (s: any) => s?.server === server && typeof s.getContextFromRequest === "function"
    );
    const context: WebContext | undefined = httpServer && (await httpServer.getContextFromRequest(req));
    if (!context) {
      return this.refuseUpgrade(socket, 400);
    }
    await context.init();
    const target = await runWithContext(context, async () => {
      try {
        emitCoreEvent("Webda.Request", { context });
      } catch {
        // listener error
      }
      if (!(await useRouter().checkRequest(context))) {
        return 403;
      }
      try {
        await this.authorize(context);
        return resolveBackendUrl(this.getBackend(context), rest);
      } catch (err) {
        if (err instanceof WebdaError.HttpError) {
          return err.getResponseCode();
        }
        throw err;
      }
    });
    if (typeof target === "number") {
      return this.refuseUpgrade(socket, target);
    }
    return this.rawProxyWS(context, target.href, socket, head);
  }

  /**
   * Create the request to the WS backend
   * @param url - full WebSocket backend URL
   * @param context - web context supplying headers and client info
   * @returns an outgoing HTTP client request configured for WS upgrade
   */
  createWSRequest(url: string, context: WebContext): http.ClientRequest {
    const target = new URL(url);
    return (target.protocol === "http:" ? http : https).request(target, {
      method: "GET",
      // The upgrade headers are hop-by-hop: set them again for the backend connection
      headers: {
        ...this.getRequestHeaders(context.getHttpContext()),
        host: target.host,
        connection: "Upgrade",
        upgrade: "websocket"
      },
      timeout: this.parameters.timeout
    });
  }

  /**
   * Low-level WebSocket proxy: requests the upgrade from the backend, then pipes both sockets to each other
   *
   * A backend that refuses the upgrade has its answer relayed, one that fails or does not answer in time gets
   * the client a 502 or a 504. Once upgraded, each socket closes with the other
   * @param context - web context for header forwarding
   * @param url - full backend WebSocket URL
   * @param socket - client-side duplex socket from the HTTP upgrade
   * @param head - first packet of the upgraded stream, received with the upgrade request
   */
  async rawProxyWS(context: WebContext, url: string, socket: Duplex, head?: Buffer) {
    const target = new URL(url);
    this.log("DEBUG", "Proxying upgrade request", `${target.origin}${target.pathname}`);
    const proxyReq = this.createWSRequest(url, context);
    let backend: Duplex | undefined;
    let answered = false;
    let timedOut = false;
    // The client socket is read while the backend answers, to know when the client leaves: what it sends
    // meanwhile is kept for the backend
    const early: Buffer[] = head?.length ? [head] : [];
    let earlySize = 0;
    /**
     * Keep what the client sends before the backend accepted the upgrade
     * @param chunk - data from the client
     */
    const onEarlyData = (chunk: Buffer) => {
      early.push(chunk);
      earlySize += chunk.length;
      if (earlySize > MAX_EARLY_BYTES) {
        socket.destroy();
      }
    };
    /**
     * A client that ends its side before the upgrade has left
     */
    const onEarlyEnd = () => {
      socket.destroy();
    };
    socket.on("data", onEarlyData).on("end", onEarlyEnd);
    socket.once("close", () => {
      proxyReq.destroy();
      if (backend) {
        closeSoon(backend);
      }
    });
    proxyReq.on("timeout", () => {
      timedOut = true;
      proxyReq.destroy();
    });
    proxyReq.on("error", err => {
      // The client left first: the request was only cancelled
      if (socket.destroyed) {
        return;
      }
      this.onError(err);
      if (answered) {
        socket.destroy();
      } else {
        this.refuseUpgrade(socket, timedOut ? 504 : 502);
      }
    });
    proxyReq.on("response", res => {
      answered = true;
      socket.off("data", onEarlyData).off("end", onEarlyEnd);
      socket.write(
        createHttpHeader(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`, {
          ...this.filterHeaders(res.headers),
          connection: "close"
        })
      );
      res.on("error", () => socket.destroy());
      res.on("end", () => closeSoon(socket));
      res.pipe(socket, { end: false });
    });
    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      backend = proxySocket;
      answered = true;
      proxySocket.on("error", () => socket.destroy());
      proxySocket.on("close", () => closeSoon(socket));
      // The handshake timeout does not apply to an established connection
      proxySocket.setTimeout(0);
      proxySocket.setNoDelay(true);
      proxySocket.setKeepAlive(true, 0);
      if (proxyHead.length) {
        proxySocket.unshift(proxyHead);
      }
      socket.off("data", onEarlyData).off("end", onEarlyEnd);
      early.forEach(chunk => proxySocket.write(chunk));
      socket.write(
        createHttpHeader("HTTP/1.1 101 Switching Protocols", {
          ...this.filterHeaders(proxyRes.headers),
          connection: "Upgrade",
          upgrade: "websocket"
        })
      );
      proxySocket.pipe(socket).pipe(proxySocket);
    });
    proxyReq.end();
  }

  /**
   * Labels of the metrics of a request
   *
   * Every value is bounded: the proxied path, its query string and the credentials of the backend URL never
   * become a label
   * @param ctx - incoming web context
   * @param target - backend URL of the request
   * @returns the method, the URL prefix of this proxy (its name without one) and the backend origin
   */
  getMetricLabels(ctx: WebContext, target: URL): { method: string; handler: string; host: string } {
    return {
      method: ctx.getHttpContext().getMethod(),
      handler: this.parameters.url ?? this.getName(),
      host: target.origin
    };
  }

  /**
   * Low-level HTTP proxy: pipes request body to backend and streams the response back
   *
   * Resolves once the response is forwarded or the request is over for another reason: a backend that fails
   * (502) or does not send its response headers in time (504), reported to {@link onError}, or a client that
   * left, whose backend request is cancelled. A failure after the response started closes the client connection
   * @param ctx - incoming web context
   * @param host - backend base URL
   * @param url - path to append to the host
   * @param headers - extra headers to merge into the forwarded request
   * @throws BadRequest when the path cannot be mapped under the backend one
   */
  async rawProxy(ctx: WebContext, host: string, url: string = "/", headers: any = {}) {
    let target: URL;
    try {
      target = resolveBackendUrl(host, url);
    } catch (err) {
      if (err instanceof WebdaError.HttpError) {
        throw err;
      }
      this.onError(err);
      ctx.writeHead(502);
      return;
    }
    const labels = this.getMetricLabels(ctx, target);
    this.log("DEBUG", "Proxying to", `${labels.method} ${target.origin}${target.pathname}`);
    this.metrics.http_request_in_flight.inc();
    await new Promise<void>(resolve => {
      const output = ctx._stream;
      let req: http.ClientRequest | undefined;
      let timedOut = false;
      let settled = false;
      /**
       * End the proxying of this request, once
       * @returns false when it was over already
       */
      const settle = (): boolean => {
        if (settled) {
          return false;
        }
        settled = true;
        output?.off("close", onClientClose);
        this.metrics.http_request_in_flight.dec();
        resolve();
        return true;
      };
      /**
       * The client connection is closed: nobody reads the response anymore
       */
      const onClientClose = () => {
        req?.destroy();
        settle();
      };
      /**
       * The backend failed: answer for it, or cut a response that already started
       * @param e - the failure
       */
      const onError = (e: unknown) => {
        req?.destroy();
        if (!settle()) {
          return;
        }
        this.metrics.http_errors.inc({ ...labels, statuscode: -1 });
        this.onError(e);
        if (ctx.hasFlushedHeaders()) {
          output.destroy();
        } else {
          ctx.writeHead(timedOut ? 504 : 502);
        }
      };
      output?.once("close", onClientClose);
      try {
        const request: http.ClientRequest = this.createRequest(
          target.href,
          labels.method,
          {
            ...this.getRequestHeaders(ctx.getHttpContext()),
            host: target.host,
            // Lowercased so the headers given here replace the client ones
            ...lowercaseHeaders(headers)
          },
          res => {
            // The timeout is for the response headers: a stream can stay idle longer
            request.setTimeout(0);
            res.on("error", onError);
            res.on("close", settle);
            this.metrics.http_request_total.inc({
              ...labels,
              statuscode: res.statusCode
            });
            if (res.statusCode !== undefined && res.statusCode >= 400) {
              this.metrics.http_errors.inc(labels);
            }
            (async () => this.forwardResponse(res, ctx))().catch(onError);
          },
          { timeout: this.parameters.timeout }
        );
        req = request;
        request.on("error", onError);
        request.on("timeout", () => {
          timedOut = true;
          request.destroy(new Error(`No answer from the backend in ${this.parameters.timeout}ms`));
        });
        // An interrupted request body is a client that left
        ctx.getHttpContext().getRawStream().on("error", onClientClose).pipe(request);
      } catch (e) {
        onError(e);
      }
    });
  }

  /**
   * Resolve the backend URL for a given request. Override for dynamic routing.
   * @param _ctx - web context (unused in base implementation)
   * @returns the backend base URL to proxy to
   */
  getBackend(_ctx: WebContext): string {
    const backend = SecretString.unwrap(this.parameters.backend) as string;
    return backend?.endsWith("/") ? backend.substring(0, backend.length - 1) : backend;
  }

  /**
   * Main proxy route handler: checks the caller with {@link authorize}, then proxies
   * @param ctx - incoming web context
   */
  @Route("./{+path}", ["GET", "POST", "DELETE", "PUT", "PATCH"])
  @Route(".", ["GET", "POST", "DELETE", "PUT", "PATCH"])
  async proxyRoute(ctx: WebContext) {
    await this.authorize(ctx);
    await this.proxy(ctx, this.getBackend(ctx), this.getPrefix(ctx.getHttpContext().getRelativeUri()) ?? "");
  }
}
