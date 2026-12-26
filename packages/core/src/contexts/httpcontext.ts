import { parseCookie } from "cookie";
import { type IncomingHttpHeaders } from "http";
import { Readable } from "stream";
import { BadRequest, HttpError, UnsupportedMediaType } from "../errors/errors.js";
import type { ClientCertificate } from "./clientcertificate.js";
import { normalizeIp } from "../services/subnetchecker.js";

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

/** How to read a body from its stream */
type BodyOptions = {
  /**
   * Default size limit, in bytes
   */
  limit?: number;
  /**
   * Default time to read it, in milliseconds
   */
  timeout?: number;
  /**
   * Called when the rest of the body will not be read, too big or too slow: the stream is destroyed by default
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
   * The body being read from its stream, rejected for good when it could not be read
   */
  private reading?: Promise<Buffer>;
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
    // @ts-ignore
    this.protocol = <unknown>protocol + ":";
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
   * The body is read once: the next calls get the same body, or the same error.
   * @param limit the size of readable request, the `requestLimit` of the server by default
   * @param timeout the time to read the request, the `requestTimeout` of the server by default
   * @returns the result
   * @throws HttpError 413 if the body is bigger than limit, 408 if it is not read within timeout, 400 if the client
   * leaves before its end
   */
  async getRawBody(
    limit: number = this.bodyOptions.limit ?? DEFAULT_BODY_LIMIT,
    timeout: number = this.bodyOptions.timeout ?? DEFAULT_BODY_TIMEOUT
  ): Promise<Buffer | undefined> {
    if (this.body instanceof Readable) {
      this.reading ??= this.readBody(this.body, limit, timeout);
      return this.reading;
    }
    return this.body;
  }

  /**
   * Read the body from its stream
   * @param req - the stream
   * @param limit - the size of readable request
   * @param timeout - the time to read the request
   * @returns the body
   */
  private readBody(req: Readable, limit: number, timeout: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const body: Buffer[] = [];
      let total = 0;
      const onReadable = () => {
        let chunk: Buffer | null;
        while ((chunk = req.read()) !== null) {
          total += chunk.length;
          if (total > limit) {
            abandon(new HttpError("Request oversized", 413));
            return;
          }
          body.push(chunk);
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
        this.body = Buffer.concat(body);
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
        if (this.bodyOptions.onAbandoned) {
          this.bodyOptions.onAbandoned();
        } else {
          req.destroy();
        }
        reject(err);
      };
      const timeoutId = setTimeout(() => abandon(new HttpError("Request timeout", 408)), timeout);
      if (Number(this.getUniqueHeader("content-length")) > limit) {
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
   * @param def - the default value
   * @returns the list of results
   */
  getHeader(name: string, def?: string): string | string[] {
    return this.headers[name.toLowerCase()] || def;
  }

  /**
   * Return the last header found with that name
   * @param name - the name to use
   * @param def - the default value
   * @returns the result string
   */
  getUniqueHeader(name: string, def?: string): string {
    const header = this.getHeader(name, def);
    if (Array.isArray(header)) {
      return header[header.length - 1] || def;
    }
    return header || def;
  }

  /**
   * Set the body of the request
   * @param body - the request body
   * @param options - how to read it, when it is a stream
   * @returns this for chaining
   */
  setBody(body: Buffer | string | Readable | any, options: BodyOptions = {}): this {
    this.bodyOptions = options;
    this.reading = undefined;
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
