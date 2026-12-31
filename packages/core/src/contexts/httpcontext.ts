import { parseCookie } from "cookie";
import { type IncomingHttpHeaders } from "http";
import { Readable } from "stream";
import { BadRequest, HttpError, UnsupportedMediaType } from "../errors/errors.js";
import type { ClientCertificate } from "./clientcertificate.js";
import { normalizeIp } from "../services/subnetchecker.js";
import { Redactor } from "@webda/workout";

/** Filter of what a request shows of itself: it does not follow the configuration of the loggers */
const requestRedactor = new Redactor();

/**
 * HTTP method type type definition
 */
export type HttpMethodType = "GET" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
/**
 * All methods supported by Webda
 */
export const HttpMethodTypeAny: HttpMethodType[] = ["GET", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];

/** Size of a body when nothing sets it, in bytes */
const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;
/** Time to read a body when nothing sets it, in milliseconds */
const DEFAULT_BODY_TIMEOUT = 60000;
/** Longest delay of a Node.js timer, in milliseconds: a longer one fires at once */
const MAX_TIMER = 2 ** 31 - 1;

/**
 * Time to read a body, as a timer accepts it
 * @param timeout - the time as configured, in milliseconds
 * @returns the time, 0 for no limit, the default one if it is negative or not a number
 */
export function getBodyTimeout(timeout: unknown): number {
  const value = String(timeout ?? "").trim() === "" ? NaN : Number(timeout);
  return value >= 0 ? Math.min(value, MAX_TIMER) : DEFAULT_BODY_TIMEOUT;
}

/** How to read a body from its stream */
type BodyOptions = {
  /**
   * Default size limit, in bytes
   */
  limit?: number;
  /**
   * Default time to read it, in milliseconds (0 for no limit)
   */
  timeout?: number;
  /**
   * Called when the reading of the body stops before its end, too big or too slow
   */
  onAbandoned?: () => void;
};

/**
 * Refuse a message that is too big: cut, it would be another message
 * @param message - the message
 * @param limit - its maximum size, in bytes
 * @returns the message
 * @throws HttpError 413 if it is bigger
 */
export function limitMessage(message: Buffer, limit: number = DEFAULT_BODY_LIMIT): Buffer {
  if (message.length > limit) {
    throw new HttpError("Request oversized", 413);
  }
  return message;
}

/**
 * Extract the charset parameter from a Content-Type header value
 *
 * The parameter name is matched case-insensitively, surrounding quotes and whitespace are removed
 *
 * @param contentType the Content-Type header value
 * @returns the charset label or undefined if none is present
 */
export function getCharset(contentType?: string): string | undefined {
  const match = contentType?.match(/;\s*charset\s*=\s*("[^"]*"|[^;]*)/i);
  if (!match) {
    return undefined;
  }
  const charset = match[1]
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  return charset || undefined;
}

/**
 * Headers request type definition
 */
type HeadersRequest = IncomingHttpHeaders & {
  // Permit any property starting with 'x-'.
  [headerName: `x-${string}`]: string;
};

/**
 * The HttpContext
 *
 * It has similar properties than URL
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/URL_API
 *
 * @category CoreFeatures
 */
export class HttpContext {
  /**
   * Hostname
   *
   * @example test.webda.io
   */
  hostname: string;
  /**
   * HTTP Method
   */
  method: HttpMethodType;
  /**
   * Pathname
   */
  uri: string;
  /**
   * Get the client ip if available
   */
  clientIp: string;
  /**
   * Path
   */
  path: string;
  /**
   * Search
   */
  search: string;
  /**
   * Protocol
   */
  protocol: "http:" | "https:";
  /**
   * Port
   */
  port: string;
  /**
   * Headers
   */
  headers: HeadersRequest;
  /**
   * Origin
   */
  origin: string;
  /**
   * Host
   */
  host: string;
  /**
   * Body
   */
  body: Buffer | Readable | undefined;
  /**
   * How to read the body
   */
  private bodyOptions: BodyOptions = {};
  /**
   * The body being read from its stream, rejected when it could not be read
   */
  private reading?: { limit: number; result: Promise<Buffer> };
  /**
   * The body was given whole, and nothing checked its size yet
   */
  private unchecked: boolean = false;
  /**
   * What was read of the body so far
   */
  private chunks: Buffer[] = [];
  /**
   * Cookies
   */
  cookies: any;
  /**
   * Client certificate presented with the request (mTLS), if any
   */
  clientCertificate?: ClientCertificate;

  /**
   * URI prefix in case it is exposed through something that prefix the uri
   */
  prefix: string = "";

  /** Create a new HttpContext
   * @param hostname - the request hostname
   * @param method - the HTTP method
   * @param uri - the request URI
   * @param protocol - the protocol
   * @param port - the port number
   * @param headers - the request headers
   */
  constructor(
    hostname: string,
    method: HttpMethodType,
    uri: string,
    protocol: "http" | "https" = "http",
    port: number | string = "80",
    headers: { [key: string]: string | string[] } = {}
  ) {
    this.hostname = hostname;
    this.method = method;
    this.uri = uri;
    [this.path, this.search] = uri.split("?");
    if (this.search) {
      this.search = "?" + this.search;
    } else {
      this.search = "";
    }
    this.protocol = `${protocol}:`;
    this.port = port.toString();
    this.headers = {};
    for (const i in headers) {
      if (i.toLowerCase() === "cookie") {
        this.cookies = Array.isArray(headers[i])
          ? Object.assign({}, ...(<string[]>headers[i]).map(c => parseCookie(c)))
          : parseCookie(<string>headers[i]);
      }
      this.headers[i.toLowerCase()] = headers[i];
    }
    let portUrl = "";
    if (
      port !== undefined &&
      ((this.port !== "80" && protocol === "http") || (this.port !== "443" && protocol === "https"))
    ) {
      portUrl = ":" + port;
    } else {
      this.port = "";
    }
    this.origin = this.protocol + "//" + this.hostname + portUrl;
    this.host = this.hostname + portUrl;
  }

  /**
   * What can be logged of this request: no header that holds a credential, no cookie value, no query string value
   * @returns the method, host and path, with the names of the query parameters and cookies and the other headers
   */
  toLog(): {
    method: string;
    host: string;
    path: string;
    query: string[];
    headers: { [key: string]: unknown };
    cookies: string[];
    clientIp?: string;
  } {
    const headers: { [key: string]: unknown } = {};
    for (const name in this.headers) {
      // A referer is a URL of the same application: its query string is not kept either
      headers[name] = name === "referer" ? String(this.headers[name]).split("?")[0] : this.headers[name];
    }
    return {
      method: this.method,
      host: this.host,
      path: this.path,
      query: [...new URLSearchParams(this.search).keys()],
      headers: requestRedactor.redact(headers),
      cookies: Object.keys(this.cookies ?? {}),
      clientIp: this.clientIp
    };
  }

  /**
   * What `util.inspect`, and so a logger, shows of this request
   * @returns see toLog
   */
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toLog();
  }

  /**
   * Set the client ip
   *
   * The address is stored in its canonical form, see `normalizeIp`: an IPv4-mapped IPv6 address
   * (`::ffff:10.0.0.1`) is stored as its IPv4 address
   * @param ip - the IP address
   * @returns this for chaining
   */
  setClientIp(ip: string): this {
    this.clientIp = normalizeIp(ip);
    return this;
  }

  /**
   * Get the client ip
   * @returns the result string
   */
  getClientIp(): string {
    return this.clientIp;
  }

  /**
   * Set the client certificate presented with the request
   * @param cert - the certificate, undefined to remove it
   * @returns this for chaining
   */
  setClientCertificate(cert: ClientCertificate | undefined): this {
    this.clientCertificate = cert;
    return this;
  }

  /**
   * Get the client certificate presented with the request
   *
   * Check `verified` before trusting it: an unverified certificate was not checked against a trusted CA
   * @returns the certificate, undefined when none was presented
   */
  getClientCertificate(): ClientCertificate | undefined {
    return this.clientCertificate;
  }

  /**
   * Get the href
   * @see https://developer.mozilla.org/en-US/docs/Web/API/URL/href
   * @returns the result string
   */
  getHref(): string {
    return this.getAbsoluteUrl();
  }

  /**
   * Set the prefix
   * @param prefix uri to not consider
   */
  setPrefix(prefix: string): void {
    if (prefix.endsWith("/")) {
      prefix = prefix.substring(0, prefix.length - 1);
    }
    this.prefix = prefix;
  }

  /**
   * Return Uri without prefix
   *
   * The prefix is only removed on a path boundary, so prefix `/prod` does not strip `/production`
   * @returns the result string
   */
  getRelativeUri(): string {
    if (!this.prefix || !this.uri.startsWith(this.prefix)) {
      return this.uri;
    }
    const relative = this.uri.substring(this.prefix.length);
    if (relative === "" || relative.startsWith("?")) {
      return "/" + relative;
    }
    if (!relative.startsWith("/")) {
      return this.uri;
    }
    return relative;
  }

  /**
   * Get full URI
   * @returns the result string
   */
  getUrl(): string {
    return this.uri;
  }

  /**
   * Get cookies
   * @returns the result
   */
  getCookies() {
    return this.cookies;
  }

  /**
   * Get port number as string
   *
   * If http on port 80, or https on port 443 will return ""
   * @returns the result string
   */
  getPort(): string {
    return this.port;
  }

  /**
   * Get the port number
   * @returns the result number
   */
  getPortNumber(): number {
    if (this.port) {
      return Number.parseInt(this.port);
    }
    if (this.protocol === "https:") {
      return 443;
    } else {
      return 80;
    }
  }

  /**
   * Return hostname and port
   * @returns the result string
   */
  getHost(): string {
    return this.host;
  }

  /**
   * Return protocol, hostname and port
   * @returns the result string
   */
  getOrigin(): string {
    return this.origin;
  }

  /**
   * Get the hostname
   * @returns the result string
   */
  getHostName(): string {
    return this.hostname;
  }

  /**
   * Get HTTP Method used
   * @returns the result
   */
  getMethod(): HttpMethodType {
    return this.method;
  }

  /**
   * Get protocol used
   * @returns the result
   */
  getProtocol(): "http:" | "https:" {
    return this.protocol;
  }

  /**
   * Get the raw body as string
   *
   * Any WHATWG Encoding Standard label is accepted (utf-8, iso-8859-1, shift_jis, gbk, utf-16le, ...)
   * A leading BOM is stripped
   *
   * @param limit the size of readable request, see {@link getRawBody}
   * @param timeout the time to read the request, see {@link getRawBody}
   * @param encoding to decode with, default to the Content-Type charset or utf-8
   * @returns the result
   * @throws UnsupportedMediaType if the encoding is not supported
   */
  async getRawBodyAsString(limit?: number, timeout?: number, encoding?: string) {
    const label = encoding ?? getCharset(this.getUniqueHeader("content-type")) ?? "utf-8";
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(label);
    } catch (err) {
      if (err instanceof RangeError) {
        throw new UnsupportedMediaType(`Unsupported charset '${label}'`);
      }
      throw err;
    }
    return decoder.decode((await this.getRawBody(limit, timeout)) ?? Buffer.alloc(0));
  }

  /**
   * Get request body
   *
   * The body is read once: the next calls get the same body, or the same error. A body too big for a call can still be
   * read by a call with a bigger limit.
   * @param limit the size of readable request, the `requestLimit` of the server by default
   * @param timeout the time to read the request, 0 for no limit, the `requestTimeout` of the server by default
   * @returns the result
   * @throws HttpError 413 if the body is bigger than limit, 408 if it is not read within timeout, 400 if the client
   * leaves before its end
   */
  async getRawBody(
    limit: number = this.bodyOptions.limit ?? DEFAULT_BODY_LIMIT,
    timeout: number = this.bodyOptions.timeout ?? DEFAULT_BODY_TIMEOUT
  ): Promise<Buffer | undefined> {
    // It can come from the request: what is not a size does not remove the limit
    limit = Number(limit) >= 0 ? Number(limit) : DEFAULT_BODY_LIMIT;
    while (this.body instanceof Readable) {
      const reading = (this.reading ??= { limit, result: this.readBody(this.body, limit, getBodyTimeout(timeout)) });
      try {
        return await reading.result;
      } catch (err) {
        if (!(err instanceof HttpError && err.getResponseCode() === 413) || limit <= reading.limit) {
          throw err;
        }
        // Another reader can already have started again
        if (this.reading === reading) {
          this.reading = undefined;
        }
      }
    }
    if (this.unchecked && this.body) {
      limitMessage(this.body, limit);
      this.unchecked = false;
    }
    return this.body;
  }

  /**
   * Read the body from its stream
   * @param req - the stream
   * @param limit - the size of readable request
   * @param timeout - the time to read the request, 0 for no limit
   * @returns the body
   */
  private readBody(req: Readable, limit: number, timeout: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let total = this.chunks.reduce((size, chunk) => size + chunk.length, 0);
      const onReadable = () => {
        let chunk: Buffer | null;
        while ((chunk = req.read()) !== null) {
          total += chunk.length;
          this.chunks.push(chunk);
          if (total > limit) {
            abandon(new HttpError("Request oversized", 413));
            return;
          }
        }
      };
      const onEnd = () => {
        // An HTTP/2 request ends when its client resets it
        if ((req as { aborted?: boolean }).aborted) {
          onAborted();
          return;
        }
        release();
        // Cache body as stream won't be able to be read twice
        this.body = Buffer.concat(this.chunks);
        this.chunks = [];
        resolve(this.body);
      };
      const onAborted = () => {
        release();
        reject(new BadRequest("Request aborted"));
      };
      const onError = (err: Error & { code?: string }) => {
        if (err.code === "ECONNRESET") {
          onAborted();
          return;
        }
        release();
        reject(err);
      };
      const release = () => {
        clearTimeout(timeoutId);
        req.off("readable", onReadable).off("end", onEnd).off("error", onError).off("close", onAborted);
        // The stream can still fail, once nobody reads it
        req.on("error", () => {});
      };
      const abandon = (err: Error) => {
        release();
        req.pause();
        this.bodyOptions.onAbandoned?.();
        reject(err);
      };
      const timeoutId = timeout ? setTimeout(() => abandon(new HttpError("Request timeout", 408)), timeout) : undefined;
      if (total > limit || Number(this.getUniqueHeader("content-length")) > limit) {
        abandon(new HttpError("Request oversized", 413));
      } else if (req.destroyed) {
        // Nothing will come from it anymore
        onAborted();
      } else {
        req.on("readable", onReadable).on("end", onEnd).on("error", onError).on("close", onAborted);
      }
    });
  }

  /**
   * Get the body as stream
   * @returns the result
   */
  getRawStream(): Readable {
    if (this.body instanceof Readable) {
      return this.body;
    }
    return Readable.from(this.body || Buffer.from(""));
  }

  /**
   * Get HTTP Headers
   * @returns the result
   */
  getHeaders(): Readonly<IncomingHttpHeaders> {
    return this.headers;
  }

  /**
   * Get header value
   * @param name - the name to use
   * @returns the header value or undefined
   */
  getHeader(name: string): string | string[] | undefined;
  /**
   * Get header value
   * @param name - the name to use
   * @param def - the default value
   * @returns the header value or the default value
   */
  getHeader(name: string, def: string): string | string[];
  /**
   * Get header value
   * @param name - the name to use
   * @param def - the default value
   * @returns the list of results
   */
  getHeader(name: string, def?: string): string | string[] | undefined {
    return this.headers[name.toLowerCase()] || def;
  }

  /**
   * Return the last header found with that name
   * @param name - the name to use
   * @returns the result string or undefined
   */
  getUniqueHeader(name: string): string | undefined;
  /**
   * Return the last header found with that name
   * @param name - the name to use
   * @param def - the default value
   * @returns the result string
   */
  getUniqueHeader(name: string, def: string): string;
  /**
   * Return the last header found with that name
   * @param name - the name to use
   * @param def - the default value
   * @returns the result string
   */
  getUniqueHeader(name: string, def?: string): string | undefined {
    const header = def !== undefined ? this.getHeader(name, def) : this.getHeader(name);
    if (Array.isArray(header)) {
      return header[header.length - 1] || def;
    }
    return header || def;
  }

  /**
   * Set the body of the request
   * @param body - the request body
   * @param options - how to read it: `timeout` and `onAbandoned` only matter for a stream
   * @returns this for chaining
   */
  setBody(body: Buffer | string | Readable | any, options: BodyOptions = {}): this {
    this.bodyOptions = options;
    this.chunks = [];
    this.reading = undefined;
    this.unchecked = !(body instanceof Readable);
    if (body instanceof Readable || body instanceof Buffer) {
      this.body = body;
    } else if (typeof body === "string") {
      this.body = Buffer.from(body);
    } else if (body === undefined) {
      this.body = undefined;
    } else {
      this.body = Buffer.from(JSON.stringify(body));
    }
    return this;
  }
  /**
   * Get request path name
   *
   * @see https://developer.mozilla.org/en-US/docs/Web/API/URL/pathname
   * @returns the result
   */
  getPathName() {
    return this.path;
  }

  /**
   * Get search section
   *
   * @see https://developer.mozilla.org/en-US/docs/Web/API/URL/search
   * @returns the result
   */
  getSearch() {
    return this.search;
  }

  /**
   * Return the absolute url of the request, or of an application uri
   *
   * An application uri is relative to the prefix, so the prefix is added to it
   *
   * @param uri to return absolute url from, the request uri by default
   * @returns the result string
   */
  getAbsoluteUrl(uri?: string): string {
    if (uri === undefined) {
      uri = this.uri;
    } else if (uri.match(/^\w{1,10}:\/\//)) {
      return uri;
    } else {
      if (!uri.startsWith("/")) {
        uri = "/" + uri;
      }
      uri = this.prefix + uri;
    }
    if (this.port) {
      return `${this.protocol}//${this.hostname}:${this.port}${uri}`;
    }
    return `${this.protocol}//${this.hostname}${uri}`;
  }
}
