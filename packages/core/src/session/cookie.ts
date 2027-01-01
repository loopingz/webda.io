import { type SerializeOptions as CookieSerializeOptions, stringifySetCookie } from "cookie";
import type { JWTOptions } from "../services/icryptoservice.js";
import type { HttpContext } from "../contexts/httpcontext.js";
import { isWebContext, IWebContext } from "../contexts/icontext.js";
import { useCrypto } from "../services/cryptoservice.service.js";
import { useLog } from "../loggers/hooks.js";
import { Duration } from "@webda/utils";

/**
 * Cookie cannot be more than 4096, so we split them by this constant
 * @hidden
 */
const SPLIT = 4096;

/**
 * Cookie Options
 */
export class CookieOptions implements Omit<CookieSerializeOptions, "domain"> {
  /**
   * Same site
   * @default lax
   */
  sameSite?: "none" | "strict" | "lax";
  /**
   * if true domain will be set to the request hostname
   * if undefined no domain will be output (browser will use the current domain and only this one)
   * if a string is provided it will be used as the domain
   *
   * When provided a domain is setting the cookie to be available to all subdomains
   */
  domain?: string | true;

  /**
   * Duration storage
   */
  _maxAge?: Duration;
  /**
   * Set max age
   * @minimum 1
   * @default 7d
   */
  set maxAge(value: string | number) {
    this._maxAge = new Duration(value);
  }
  /**
   * Get the max age in seconds, defaulting to 7 days
   * @returns the result number
   */
  get maxAge(): number {
    return this._maxAge?.toSeconds() ?? 86400 * 7;
  }
  /**
   * Path
   * @default /
   */
  path?: string;
  /**
   * Whether HTTP only is enabled
   * @default true
   */
  httpOnly?: boolean;
  /**
   * If not set will be true if https request and false otherwise
   * If defined it will be set to the value
   * @default undefined
   */
  secure?: boolean;
  /**
   * Name of the cookie
   */
  name?: string;

  /**
   * Load with default value
   * @param options - the options
   * @param httpContext - the HTTP context
   */
  constructor(options: Partial<CookieOptions> = {}, httpContext?: HttpContext) {
    Object.assign(this, options);
    this.httpOnly ??= true;
    this.path ??= "/";
    this.maxAge ??= 86400 * 7;
    this.sameSite ??= "lax";
    this.name ??= "webda";
    if (httpContext) {
      if (this.domain === true) {
        this.domain = httpContext.getHostName();
      }
      this.secure ??= httpContext.getProtocol() === "https:";
    }
  }
}

/**
 * Purpose of the token of a cookie: no other token of the application, and no cookie of another name, is
 * accepted in its place
 * @param name - the cookie name
 * @returns the purpose
 */
export function cookiePurpose(name: string): string {
  return `cookie:${name}`;
}

/**
 * Object that handle the session
 *
 * To keep the server stateless the session is in the cookie, as a signed JWT: its holder cannot change it but can read
 * it, so it must hold no secret and no large data. `CookieSessionManager.sessionModel` keeps the session on the server
 *
 * It is part of the core framework implementation, you should not rely on any method of this object, as the implementation can change if needed
 * An object session is exposed by the framework, so use this one ( for now it is a SecureCookie.getProxy() but can evolve )
 *
 * The object use Object.observe if available or try Proxy in other case, so old JS VM won't run it
 *
 * You cannot store variables starting with _ in the session if you do use them they won't be persist, so it can be used to add some context
 *
 * @category CoreFeatures
 */
export class SecureCookie {
  /**
   * Load cookie
   *
   * It manages the split of the cookie to 4096 if required
   *
   * @param name cookie name
   * @param options - the options
   * @param context - the execution context
   * @param session - the session object
   * @returns the result
   */
  static async load(name: string, session: object, context: IWebContext, options?: JWTOptions) {
    let cookies: Record<string, string> | undefined = {};
    let raw = "";
    name ??= "webda";

    // No http context
    if (!isWebContext(context)) {
      return session;
    }

    cookies = context.getHttpContext().getCookies();
    if (cookies) {
      raw = cookies[name] || "";
      let j = 2;
      let cookieName = `${name}${j++}`;
      while (cookies[cookieName]) {
        raw += cookies[cookieName];
        cookieName = `${name}${j++}`;
      }
    }

    // No cookie found or empty
    if (raw === "") {
      return session;
    }

    try {
      const header = useCrypto().getJWTHeader(raw);
      const verified = await useCrypto().jwtVerify(raw, { ...options, purpose: cookiePurpose(name) });
      if (
        (header?.typ && header.typ !== "JWT") ||
        !verified ||
        typeof verified !== "object" ||
        Array.isArray(verified) ||
        verified.fam !== undefined ||
        verified.client_id !== undefined ||
        typeof verified.scope === "string" ||
        (!options?.audience && verified.aud !== undefined)
      ) {
        throw new Error("Non-cookie JWT rejected in SecureCookie.load");
      }
      return Object.assign(session, verified);
    } catch (err) {
      const http = context.getHttpContext();
      const { name, message } = err as Error;
      // The message of a parser quotes what it read
      const reason = /^[a-z ]{1,60}$/i.test(message) ? message : name;
      // Neither the cookie nor the request: both hold credentials
      useLog("WARN", "Ignoring bad cookie:", reason, "on", http.getMethod(), http.path);
      return session;
    }
  }

  /**
   * Send a cookie, split it if required
   *
   * @param name - the name to use
   * @param context - the execution context
   * @param data - the data to process
   * @param options - the options
   * @param cookieOptions - the cookie options
   */
  static async save(
    name: string,
    context: IWebContext,
    data: any,
    options?: JWTOptions,
    cookieOptions?: Partial<CookieOptions>
  ) {
    const value = await useCrypto().jwtSign(Object.assign({}, data), { ...options, purpose: cookiePurpose(name) });
    this.sendCookie(context, name, value, new CookieOptions(cookieOptions, context.getHttpContext()));
  }

  /**
   * Will send the cookie to context and split it
   * if needed as max length for cookies are 4096
   * including the params (the whole Set-Cookie header)
   *
   * @param ctx to send cookie to
   * @param name name of the cookie
   * @param value of the cookie
   * @param params for the cookie
   */
  static sendCookie(ctx: IWebContext, name: string, value: string, params: CookieOptions) {
    let j = 1;
    name ??= "webda";
    let cookieName = name;
    let limit;
    const mapLength = stringifySetCookie({
      ...(<CookieSerializeOptions>params),
      maxAge: params.maxAge,
      name,
      value: ""
    }).length;
    for (let i = 0; i < value.length;) {
      limit = SPLIT - mapLength;
      if (j > 1) {
        cookieName = `${name}${j}`;
        limit--;
      }
      ctx.cookie(cookieName, value.substring(i, i + limit), params);
      j++;
      i += limit;
    }
    const existing = ctx.getHttpContext().getCookies();
    while (existing?.[`${name}${j}`]) {
      ctx.cookie(`${name}${j}`, "", { ...params, maxAge: 0 });
      j++;
    }
  }
}
