import { OperationContext } from "./operationcontext.js";
import acceptLanguage from "accept-language";
import * as http from "http";
import { HttpContext } from "./httpcontext.js";
import { refreshSessionRoles, restoreSessionRoles } from "./sessionroles.js";
import { textOrBytes } from "./output.js";
import { Readable, Writable } from "node:stream";
import { WritableStreamBuffer } from "stream-buffers";
import { stringifySetCookie } from "cookie";
import { useCore, useDynamicService, useService } from "../core/hooks.js";
import { SessionNotEnded } from "../errors/errors.js";
import { useLog } from "../loggers/hooks.js";

/**
 * Cookie implementation
 * @category CoreFeatures
 */
class Cookie {
  /**
   * Name
   */
  name: string;
  /**
   * Value
   */
  value: string;
  /**
   * Options
   */
  options: any;
}

/**
 * Headers of a response, unless the application sets its own
 *
 * - `Cache-Control: private` keeps a shared cache from storing the answer made for one user
 * - `X-Content-Type-Options: nosniff` keeps a browser from running a response as another type than its `Content-Type`
 * - `X-Frame-Options: SAMEORIGIN` keeps another site from displaying the application in a frame
 * - `Referrer-Policy` keeps the path and the query of a page from the sites it links to
 */
export const DEFAULT_RESPONSE_HEADERS: Readonly<{ [key: string]: string }> = Object.freeze({
  "Cache-Control": "private",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin"
});

/**
 * `Strict-Transport-Security` of a response served over HTTPS
 *
 * Without `includeSubDomains`: the other hosts of the domain are not known to serve HTTPS
 */
export const DEFAULT_HSTS = "max-age=15552000";

/**
 * Default headers of the response to a request
 *
 * A configured header replaces the default with the same name, whatever its case, and an empty value removes it.
 * `Strict-Transport-Security` is only sent over HTTPS, and not to `localhost`: a browser would then refuse plain HTTP
 * on every port of the machine.
 * @param httpContext - the request
 * @param configured - headers to add to the defaults, or to replace them
 * @returns the headers
 */
export function getDefaultResponseHeaders(
  httpContext?: HttpContext,
  configured: { [key: string]: string } = {}
): http.OutgoingHttpHeaders {
  const headers: { [key: string]: string } = { ...DEFAULT_RESPONSE_HEADERS, "Strict-Transport-Security": DEFAULT_HSTS };
  for (const [name, value] of Object.entries(configured)) {
    const known = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
    if (known) {
      delete headers[known];
    }
    if (value) {
      headers[name] = value;
    }
  }
  const hsts = Object.keys(headers).find(key => key.toLowerCase() === "strict-transport-security");
  const hostname = httpContext?.getHostName() ?? "";
  if (
    hsts &&
    (httpContext?.getProtocol() !== "https:" || hostname === "localhost" || hostname.endsWith(".localhost"))
  ) {
    delete headers[hsts];
  }
  return headers;
}

/**
 * This represent in fact a WebContext
 * In 3.0 an abstract version of Context will replace this (closer to OperationContext)
 * @category CoreFeatures
 *
 */
export class WebContext<T = any, P = any, U = any> extends OperationContext<T, P, U> {
  /**
   * @override
   */
  hasRequestBody(): boolean {
    return true;
  }

  /**
   * Contains the response headers
   */
  protected _outputHeaders: http.OutgoingHttpHeaders;

  /**
   * Current status code
   */
  statusCode: number;
  /**
   * Cookies to send back
   */
  _cookie: Map<string, Cookie>;
  /**
   * Headers
   */
  headers: Map<string, string>;
  /**
   * Route
   */
  _route: any;

  /**
   * Ended
   */
  _ended: Promise<any> = undefined;
  /**
   * Whether the session was already saved
   */
  protected _sessionSaved: boolean = false;

  /**
   * If headers were flushed
   */
  protected headersFlushed: boolean;

  /**
   * Init
   */
  private _init: Promise<this>;

  /**
   * Set current http context
   * @param httpContext current http context
   */
  public setHttpContext(httpContext: HttpContext) {
    this.setExtension("http", httpContext);
    this.reinit();
  }

  /**
   * Get current http context
   * @returns the result
   */
  public getHttpContext(): HttpContext {
    return this.getExtension<HttpContext>("http");
  }

  /**
   * What can be logged of this context: the request without its credentials, and the status of the response
   * @returns the kind of context, the request and the status code
   */
  toLog(): { [key: string]: unknown } {
    return { ...super.toLog(), http: this.getHttpContext()?.toLog(), statusCode: this.statusCode };
  }

  /**
   * Get the raw input as string
   *
   * Any WHATWG Encoding Standard label is accepted as encoding (utf-8, iso-8859-1, shift_jis, ...)
   * If no encoding is given, the charset of the Content-Type header is used, falling back to UTF-8
   *
   * @override
   */
  async getRawInputAsString(limit?: number, timeout?: number, encoding?: string): Promise<string> {
    return this.getHttpContext().getRawBodyAsString(limit, timeout, encoding);
  }

  /**
   * A multipart or binary body (file upload: `application/octet-stream`, `image/*`, `audio/*`, `video/*`,
   * `font/*`) is never JSON: return the default value instead of letting the parent try to `JSON.parse` it.
   * The raw body stays available to `getRawInput()`/`getRawStream()`.
   * @override
   */
  async getInput(sanitizedOptions?: Parameters<OperationContext["getInput"]>[0]): Promise<T> {
    const contentType = this.getHttpContext()?.getUniqueHeader("content-type", "").toLowerCase() ?? "";
    if (/^(multipart\/|application\/octet-stream|image\/|audio\/|video\/|font\/)/.test(contentType)) {
      return sanitizedOptions?.defaultValue;
    }
    return super.getInput(sanitizedOptions);
  }

  /**
   * @override
   */
  async getRawInput(limit?: number, timeout?: number) {
    return (await this.getHttpContext().getRawBody(limit, timeout)) || Buffer.from("");
  }

  /**
   * @override
   */
  getRawStream(): Readable {
    return this.getHttpContext().getRawStream();
  }

  /**
   * Remove everything that was about to be sent
   */
  public resetResponse() {
    this._outputHeaders = {};
    super.resetResponse();
  }

  /**
   * Write data to the client
   *
   * @param output If it is an object it will be serializeb with toPublicJSON, if it is a String it will be appended to the result, if it is a buffer it will replace the result
   * @param ...args any arguments to pass to the toPublicJSON method
   * @param encoding - the encoding to use
   * @param cb - the callback function
   * @returns true if the condition is met
   */
  // @ts-ignore
  public write(output: U, encoding?: string, cb?: (error: Error) => void): boolean {
    if (this.statusCode === 204) {
      this.statusCode = 200;
    }
    if (typeof output === "object" && !(output instanceof Buffer) && !this.hasFlushedHeaders()) {
      this.setHeader("Content-type", "application/json");
    }
    return super.write(output, encoding, cb);
  }

  /**
   * Write the http return code and some headers
   * Those headers are not flushed yet so can still be overwritten
   *
   * @param {Number} statusCode to return to the client
   * @param {Object} headers to add to the response
   * @returns this for chaining
   */
  writeHead(statusCode: number, headers: http.OutgoingHttpHeaders = undefined): this {
    Object.entries(headers || {}).forEach(([key, value]) => {
      this.setHeader(key, value);
    });
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
    return this;
  }

  /**
   * Get the response code
   * @returns the result
   */
  getResponseCode() {
    return this.statusCode || 200;
  }

  /**
   * Redirect to another url
   * @param url - the URL
   */
  redirect(url: string) {
    this.writeHead(302, { Location: url });
  }
  /**
   * For compatibility reason
   * @param param - the parameter name
   * @param value - the value to set
   * @param options - the options
   */
  cookie(param, value, options = undefined) {
    /** @ignore */
    if (this._cookie === undefined) {
      this._cookie = new Map();
    }
    this._cookie[param] = { name: param, value, options };
  }

  /**
   * Get all cookies set on the response
   * @returns the result map
   */
  getResponseCookies(): Map<string, Cookie> {
    return this._cookie;
  }

  /**
   * The Set-Cookie header values of the response, one per cookie
   * @returns the serialized cookies
   */
  getSetCookieHeaders(): string[] {
    return Object.values(this._cookie ?? {}).map((c: Cookie) =>
      // maxAge is an accessor of CookieOptions: a spread alone would drop it
      stringifySetCookie({ ...c.options, maxAge: c.options?.maxAge, name: c.name, value: c.value })
    );
  }

  /**
   * Answer without any cookie: the ones set so far are dropped and the session is not saved
   *
   * For a request that is refused, so that it cannot replace a cookie of the browser it comes from
   */
  discardCookies(): void {
    this._cookie = undefined;
    this._sessionSaved = true;
  }

  /**
   * Whether the response has been ended
   * @returns the result
   */
  isEnded() {
    return this._ended;
  }

  /******************************
   *
   * Express Compatibiliy method
   *
   ******************************/

  /**
   * Express response allow statusCode to be defined this way
   * @param code to return
   * @returns this for chaining
   */
  public status(code: number): this {
    this.statusCode = code;
    return this;
  }

  /**
   * Express response allow answer to be sent this way
   * @param code to return
   * @param obj - the target object
   * @returns this for chaining
   */
  public json(obj: any): this {
    this.write(obj);
    return this;
  }

  /**
   * Return the response size
   * @returns the result
   */
  getResponseSize(): number | undefined {
    return this._body ? Buffer.byteLength(this._body, "utf8") : undefined;
  }

  /**
   * Save the session through the SessionManager, once
   *
   * The SessionManager writes the session cookie: call it before the headers are flushed. A request that ends a
   * session answers 503 when the end cannot be recorded, even if its operation succeeded.
   */
  async saveSession(): Promise<void> {
    if (this._sessionSaved || !this.getExtension("http") || !this.session) {
      return;
    }
    restoreSessionRoles(this.session);
    this._sessionSaved = true;
    try {
      const sm = useDynamicService("SessionManager");
      if (sm) await (sm as any).save(this, this.session);
    } catch (err) {
      useLog("ERROR", "Cannot save the session", err);
      if (err instanceof SessionNotEnded && !(this.statusCode >= 400)) {
        this.resetResponse();
        this.statusCode = err.getResponseCode();
        this.write(<any>{ error: { code: err.code, message: err.message } });
      }
    }
  }

  /**
   * Flush the request
   *
   * @emits 'finish' event
   * @throws Error if the request was already ended
   * @returns the result
   */
  async end() {
    /** @ignore */
    if (this._ended) {
      return this._ended;
    }
    this._ended = (async () => {
      await this.saveSession();
      await super.end();
      if (this._stream instanceof WritableStreamBuffer && (<WritableStreamBuffer>this._stream).size()) {
        this._body = textOrBytes(<Buffer>(<WritableStreamBuffer>this._stream).getContents());
        this.statusCode = this.statusCode < 300 ? 200 : this.statusCode;
      }
      // Flush headers and body to the HTTP response stream
      await this.flushHeaders();
      if (this._stream && !(this._stream instanceof WritableStreamBuffer) && !(this._stream as any).writableEnded) {
        if (this._body) {
          (this._stream as any).end(this._body);
        } else {
          (this._stream as any).end();
        }
      }
    })();
    return this._ended;
  }

  /**
   * Alias to keep compatibility with WebContext
   * @param sanitizedOptions - the sanitized options
   * @returns the result
   */
  async getRequestBody(
    sanitizedOptions: any = {
      allowedTags: [],
      allowedAttributes: {}
    }
  ): Promise<T> {
    return this.getInput(sanitizedOptions);
  }

  /**
   * Get request body
   * @returns the result
   */
  getResponseBody() {
    if (!this._body && this._stream instanceof WritableStreamBuffer) {
      return (<WritableStreamBuffer>this._stream).getContents();
    }
    return this._body;
  }

  /**
   * Retrieve a http.IncomingMessage valid from Context
   *
   * Need more testing
   * @returns the result
   */
  getRequest(): http.IncomingMessage {
    const stream = Readable.from([JSON.stringify(this.getRequestBody())]);
    return <http.IncomingMessage>(<unknown>{
      httpVersionMajor: 1,
      httpVersionMinor: 0,
      headers: this.headers,
      httpVersion: "1.0",
      method: this.getHttpContext().getMethod(),
      rawHeaders: [], // TODO Regenerate headers based on the map
      rawTrailers: [],
      setTimeout: (msec, callback) => {
        setTimeout(callback, msec);
      },
      socket: undefined,
      statusCode: 200,
      trailers: {},
      url: this.getHttpContext().getUrl(),
      connection: undefined,
      ...stream
    });
  }

  /**
   * Get the request locale if found
   * @returns the result
   */
  getLocale() {
    const locales = useCore().getLocales();
    acceptLanguage.languages(locales);
    const header = this.getHttpContext().getUniqueHeader("accept-language");
    if (header) {
      return acceptLanguage.get(header);
    }
    return locales[0];
  }

  /**
   * Return true if Headers got flushed already
   * @returns the result
   */
  hasFlushedHeaders() {
    return this.headersFlushed;
  }

  /**
   * Set flushed header status
   * @param status - the HTTP status code
   */
  setFlushedHeaders(status: boolean = true) {
    this.headersFlushed = status;
  }

  /**
   * Flush stored headers and status code to the underlying stream.
   * For HTTP ServerResponse, writes via res.writeHead().
   * Called automatically by getOutputStream() before pipeline() and by end().
   */
  /**
   * Return the merged response headers — defaults set by the constructor
   * (`_outputHeaders`) overlaid with any headers added via `setHeader()` /
   * `writeHead()`. Same merge order as `flushHeaders` writes to the wire,
   * so callers (logging, capture, transports) see exactly what the client
   * will receive.
   *
   * @returns the merged response headers
   */
  override getResponseHeaders(): http.OutgoingHttpHeaders {
    const headers = super.getResponseHeaders();
    const names = new Set(Object.keys(headers).map(name => name.toLowerCase()));
    // A header of the response replaces the default with the same name, whatever its case
    const defaults = Object.fromEntries(
      Object.entries(this._outputHeaders).filter(([name]) => !names.has(name.toLowerCase()))
    );
    return { ...defaults, ...headers };
  }

  /**
   * Flush headers
   */
  async flushHeaders(): Promise<void> {
    if (this.flushed) return;
    // The SessionManager writes the session cookie: save the session before the headers leave
    await this.saveSession();
    const headers = this.getResponseHeaders();
    // A response kept in memory is not sent: whoever reads it needs its headers
    const kept = this._stream instanceof WritableStreamBuffer ? { ...headers } : {};
    const setCookies = this.getSetCookieHeaders();
    if (setCookies.length) {
      headers["Set-Cookie"] = setCookies;
    }
    await super.flushHeaders();
    // Write to ServerResponse if the stream supports writeHead (not a WritableStreamBuffer)
    if (
      this._stream &&
      !(this._stream instanceof WritableStreamBuffer) &&
      typeof (this._stream as any).writeHead === "function"
    ) {
      this.headersFlushed = true;
      (this._stream as any).writeHead(this.statusCode || 200, headers);
    }
    this._outputHeaders = kept;
  }

  /**
   * @ignore
   * Used by Webda framework to set the body, session and output stream if known
   */
  constructor(
    httpContext: HttpContext,
    stream: Writable = undefined,
    defaultHeaders: http.OutgoingHttpHeaders = undefined
  ) {
    super(stream);
    this.setExtension("transport", "http");
    this.setHttpContext(httpContext);
    // Cache-Control: "Gotta Cache 'em all: bending the rules of web cache exploitation"
    // https://defcon.org/html/defcon-32/dc-32-speakers.html
    this._outputHeaders = defaultHeaders || getDefaultResponseHeaders(httpContext);
    this.headersFlushed = false;
    this.statusCode = 204;
    this.headers = new Map();
  }

  /**
   * Initialize the web context, loading session and setting up stream listeners
   * @param force - whether to force the operation
   * @returns this for chaining
   */
  async init(force: boolean = false): Promise<this> {
    if (this._init && !force) {
      return this._init;
    }
    this._stream.on("pipe", () => {
      // TODO Check for flush
      //      this._webda.flushHeaders(this);
      this.headersFlushed = true;
    });
    if (this.getExtension("http")) {
      this.session = (await useService("SessionManager").load(this)).getProxy();
      await refreshSessionRoles(this);
    }
    this._init = super.init();
    return this._init;
  }
}
