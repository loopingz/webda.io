import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AsyncEventUnknown,
  type AuthResult,
  CookieOptions,
  type ProviderInfo,
  type ResolvedIdentity,
  registerOperation,
  Route,
  SecretString,
  runWithContext,
  SecureCookie,
  Service,
  ServiceParameters,
  useContext,
  useCrypto,
  useDynamicService,
  type WebContext,
  WebdaError
} from "@webda/core";
import { type AuthProvider, useAuthentication } from "../provider.js";
import { TokenInvalid, UnsupportedMediaType } from "../errors.js";

/**
 * Credentials as returned by an OAuth token endpoint (google-auth-library `Credentials` shape): `id_token`,
 * `access_token`, `refresh_token`, `expiry_date`, `token_type`, `scope`... Values are not typed by the schema
 * (providers send nulls); providers check what they use.
 */
export interface OAuthTokens {
  /** Any provider field */
  [key: string]: any;
}

/**
 * Input of the `Auth.<Provider>.Token` operations: `token`, or the provider credentials `tokens`
 * @WebdaSchema
 */
export interface OAuthTokenRequest {
  /**
   * Token issued by the provider to the client (an ID token for OpenID Connect providers)
   */
  token?: string;
  /**
   * Credentials obtained by the client from the provider (v3 body; its `id_token` is verified)
   */
  tokens?: OAuthTokens;
  /**
   * Add the identity to the logged user, instead of logging its own user in
   */
  link?: boolean;
}

/** Parameters of an authorization request */
export interface OAuthAuthorizationRequest {
  /** Random state to send back on the callback */
  state: string;
  /** Callback url */
  redirectUri: string;
  /** Scopes to request */
  scope: string[];
  /** PKCE code challenge (base64url SHA-256 of the verifier) */
  codeChallenge: string;
  /** PKCE method */
  codeChallengeMethod: "S256";
  /** OpenID Connect nonce: the ID token of the callback must carry it */
  nonce: string;
  /** Ask the user to log in again, or to choose the account, even with a session open at the provider */
  prompt?: "login";
}

/** Parameters of a code exchange */
export interface OAuthCallbackRequest {
  /** Authorization code */
  code: string;
  /** redirect_uri of the authorization request */
  redirectUri: string;
  /** PKCE code verifier */
  codeVerifier: string;
  /** Nonce of the authorization request: providers returning an ID token must check it */
  nonce: string;
}

/** Browser redirects of the OAuth callback */
export interface OAuthRedirects {
  /**
   * Where a successful login lands when the login did not carry an allowed `redirect` parameter
   * @default "/"
   */
  success: string;
  /**
   * Where a failed login or callback lands, with `?reason=<CODE>` (required)
   */
  failure?: string;
}

/** OAuthProvider parameters */
export class OAuthProviderParameters extends ServiceParameters {
  /**
   * Route prefix of the login (`<url>`) and callback (`<url>/callback`) routes (defaults to `/auth/<providerName>`)
   */
  url?: string;
  /**
   * OAuth client id
   */
  client_id: string;
  /**
   * OAuth client secret
   *
   * Can be encrypted with `webda config encrypt`
   */
  client_secret?: string | SecretString;
  /**
   * Scopes requested from the provider (the default depends on the provider)
   */
  scope?: string[];
  /**
   * Callback url registered at the provider, e.g. `https://api.example.com/auth/google/callback`. Required outside a
   * local development: without it only the logins requested on a loopback host are started, with the callback on that
   * host
   */
  redirect_uri?: string;
  /**
   * Allowed post-login targets for the `redirect` query parameter of the login route: absolute http(s) urls, a
   * target matches when it has the same origin and its path is the listed path or below it
   * @default []
   */
  authorized_uris: string[];
  /**
   * Browser redirects of the callback
   * @default { "success": "/" }
   */
  redirects: OAuthRedirects;
  /** Only these email domains may use this provider (see ProviderEmailPolicy) */
  allowedEmailDomains?: string[];
  /** Whether the verification of the email is believed (see ProviderEmailPolicy) */
  trustEmailVerification?: boolean | string[];

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.authorized_uris ??= [];
    this.redirects = { ...this.redirects, success: this.redirects?.success ?? "/" };
    return this;
  }
}

/** Pending login, kept in an encrypted cookie between the login and the callback */
interface PendingLogin {
  /** Provider that started it */
  provider: string;
  /** Random state sent to the provider */
  state: string;
  /** PKCE code verifier */
  verifier: string;
  /** OpenID Connect nonce */
  nonce: string;
  /** Post-login target, already checked against authorized_uris */
  redirect?: string;
  /** redirect_uri sent to the provider: the code exchange must use the same */
  redirectUri: string;
  /** The identity is added to the user of that session, instead of logging its own user in */
  link?: boolean;
  /** User ID of the session that started the login, if any */
  userId?: string;
  /**
   * Login time of that session, which tells it from another one of the same user (a session kept in a cookie has no
   * id): an identity is only linked to the session that asked for it
   */
  authAt?: number;
  /** Start timestamp (ms) */
  startedAt: number;
  /** Expiry timestamp (ms) */
  expires: number;
}

/** Hosts of a local development: the only ones a callback url is built from */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Shown to the browser when there is no callback url for the address of the request */
const NOT_CONFIGURED_PAGE =
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in unavailable</title></head><body><main>` +
  `<h1>Sign-in unavailable</h1><p>This server is not configured for this address. Contact its administrator.</p>` +
  `</main></body></html>`;

/** Validity of a pending login, in seconds */
const PENDING_TTL = 600;

/**
 * Maximum length of a login `redirect`: the pending login cookie must stay a single cookie (SecureCookie splits
 * values above ~4 KB, and the encrypted cookie is about 1.8 times the size of its content)
 */
const REDIRECT_MAX = 1024;

/**
 * Return the code of a WebdaError.HttpError, undefined for anything else
 * @param err - any error
 * @returns the code of a WebdaError.HttpError, undefined for anything else
 */
function httpErrorCode(err: any): string | undefined {
  return typeof err?.getResponseCode === "function" &&
    typeof err?.code === "string" &&
    /^[A-Z][A-Z0-9_]*$/.test(err.code)
    ? err.code
    : undefined;
}

/**
 * Loggable reason of an error: library messages may contain tokens or their payload, so only a short code or the
 * error class name is kept
 * @param err - any error
 * @returns a reason without any part of the message
 */
export function safeErrorReason(err: any): string {
  const safe = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(value);
  const name = safe(err?.name) ? err.name : "Error";
  const code = err?.code;
  if (safe(code) || (typeof code === "number" && Number.isFinite(code))) {
    return `${name}(${code})`;
  }
  return name;
}

/** Credentials keys kept from a client `tokens` body */
const TOKEN_KEYS = ["id_token", "access_token", "refresh_token", "expiry_date", "token_type", "scope"];

/** Maximum length of a kept credentials value */
const TOKEN_VALUE_MAX = 4096;

/**
 * Keep only the known credentials keys, as bounded strings or finite numbers
 * @param tokens - client provided credentials
 * @returns the sanitised credentials
 */
export function sanitizeTokens(tokens: OAuthTokens): OAuthTokens {
  const out: OAuthTokens = {};
  for (const key of TOKEN_KEYS) {
    const value = tokens?.[key];
    if (
      (typeof value === "string" && value.length <= TOKEN_VALUE_MAX) ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Configure with query
 * @param url - absolute or relative url
 * @param params - query parameters to add
 * @returns the url with the parameters appended
 */
function withQuery(url: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  const hash = url.indexOf("#");
  const [base, fragment] = hash < 0 ? [url, ""] : [url.substring(0, hash), url.substring(hash)];
  return `${base}${base.includes("?") ? "&" : "?"}${query}${fragment}`;
}

/**
 * Parse HTTP URL
 * @param url - candidate
 * @returns the parsed url when it is an absolute http(s) url without credentials
 */
function parseHttpUrl(url: unknown): URL | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Constant-time comparison of two secrets
 * @param a - received value
 * @param b - expected value
 * @returns true when equal
 */
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Return a random base64url string
 * @param bytes - entropy
 * @returns a random base64url string
 */
function randomSecret(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

/**
 * Base of the OAuth 2.0 / OpenID Connect login providers
 *
 * Exposes, under `url` (default `/auth/<providerName>`):
 * - `GET <url>{?redirect,link}`: starts a login, or adds an identity to the logged user with `link=1`, with a random `state`, a PKCE (S256) verifier and an OpenID `nonce`, kept
 *   in a dedicated encrypted cookie (10 min, HttpOnly, SameSite=Lax, path `url`), then redirects to the provider;
 *   `redirect` must match `authorized_uris`
 * - `GET <url>/callback`: consumes that cookie, checks the state, exchanges the code (`handleCallback`) and hands
 *   the identity to `Authentication.complete()`; never throws, failures go to `redirects.failure?reason=<CODE>`
 * - operation `Auth.<Provider>.Token` (`POST auth/<providerName>/token`, JSON body `{ token }` or `{ tokens }`) for
 *   non-browser clients; `link: true` adds the identity to the session user
 *
 * Subclasses implement `providerName`, `getAuthorizationUrl`, `handleCallback` and `handleToken`; the provider of the
 * returned identities is always forced to `providerName`.
 */
export abstract class OAuthProvider<
  T extends OAuthProviderParameters = OAuthProviderParameters,
  E extends AsyncEventUnknown = {}
>
  extends Service<T, E>
  implements AuthProvider
{
  /**
   * Parameters
   */
  static Parameters = OAuthProviderParameters;

  /** Unique provider name, used in ident keys ("google") */
  abstract readonly providerName: string;

  /**
   * Build the authorization url of the provider, sending the PKCE challenge and the nonce
   * @param request - authorization request
   * @returns the url to redirect the browser to
   */
  abstract getAuthorizationUrl(request: OAuthAuthorizationRequest): string | Promise<string>;

  /**
   * Exchange an authorization code (with the PKCE verifier) and verify the result, including the nonce of an ID
   * token
   * @param request - code exchange
   * @returns the identity proven by the provider
   * @throws an HttpError (for example TokenInvalid) whose code is used as the failure reason
   */
  abstract handleCallback(request: OAuthCallbackRequest): Promise<ResolvedIdentity>;

  /**
   * Verify a token presented by a non-browser client
   * @param request - `token` and/or `tokens` (at least one is present)
   * @returns the identity proven by the provider
   * @throws TokenInvalid when the token cannot be verified
   */
  abstract handleToken(request: OAuthTokenRequest): Promise<ResolvedIdentity>;

  /**
   * Called after a successful `Authentication.complete()` (status ok or mfa_required)
   * @param _identity - the identity
   * @param _result - the result
   * @param _source - browser callback or token operation
   * @param _request - the token operation request (token operation only)
   */
  protected async onAuthenticated(
    _identity: ResolvedIdentity,
    _result: AuthResult,
    _source: "callback" | "token",
    _request?: OAuthTokenRequest
  ): Promise<void> {
    // Hook for providers
  }

  /**
   * Return false when the provider works without client secret (public clients)
   * @returns false when the provider works without client secret (public clients)
   */
  protected requiresClientSecret(): boolean {
    return true;
  }

  /**
   * Get the name of the pending login cookie
   * @returns the name of the pending login cookie, without the prefix it has over https
   */
  protected getCookieName(): string {
    return `webda_oauth_${this.providerName}`;
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [
      ...super.getLiveParameters(),
      "access_type",
      "allowedEmailDomains",
      "audiences",
      "auth_options",
      "authorized_uris",
      "client_id",
      "client_secret",
      "redirect_uri",
      "redirects",
      "scope",
      "trustEmailVerification"
    ];
  }

  /** @override */
  resolve(): this {
    super.resolve();
    this.parameters.url ??= `/auth/${this.providerName}`;
    return this;
  }

  /** @override */
  async init(): Promise<this> {
    await super.init();
    this.checkParameters();
    const name = `${this.constructor.name} '${this.getName()}'`;
    if (!useDynamicService("Authentication")) {
      throw new WebdaError.FatalInitError(`${name} requires the Authentication service`);
    }
    if (!this.parameters.redirect_uri) {
      this.log(
        "WARN",
        `The parameter 'redirect_uri' of ${name} is not set, only the logins on a loopback host are started`
      );
    }
    return this;
  }

  /**
   * Refuse a change that the start would refuse
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    if (this.getState() === "running") this.checkParameters();
  }

  /**
   * Check what a login needs
   * @throws FatalInitError when a parameter is missing or not valid
   */
  protected checkParameters(): void {
    const name = `${this.constructor.name} '${this.getName()}'`;
    const params = this.parameters;
    if (!params.client_id) {
      throw new WebdaError.FatalInitError(`${name} requires the 'client_id' parameter`);
    }
    if (this.requiresClientSecret() && !params.client_secret) {
      throw new WebdaError.FatalInitError(`${name} requires the 'client_secret' parameter`);
    }
    if (!params.redirects?.failure) {
      throw new WebdaError.FatalInitError(`${name} requires the 'redirects.failure' parameter`);
    }
    for (const uri of params.authorized_uris ?? []) {
      if (!parseHttpUrl(uri)) {
        throw new WebdaError.FatalInitError(
          `${name}: authorized_uris entries must be absolute http(s) urls, got '${uri}'`
        );
      }
    }
  }

  /**
   * Register `Auth.<Provider>.Token`: its id and path depend on the provider name
   * @override
   */
  initOperations(): void {
    super.initOperations();
    const name = this.providerName;
    const id = this.getOperationId(`Auth.${name.substring(0, 1).toUpperCase()}${name.substring(1)}.Token`);
    if (!id) return;
    registerOperation(id, {
      service: this.getName(),
      method: "tokenRequest",
      // Schemas are compiled per class: a shared named schema serves every provider
      input: "Webda/OAuthTokenRequest",
      summary: `Log in with a ${name} token`,
      tags: ["Authentication"],
      rest: { method: "post", path: `auth/${name}/token` }
    } as any);
  }

  /**
   * Get public info
   * @returns public info
   */
  getPublicInfo(): ProviderInfo {
    return { name: this.providerName, type: "oauth", startUrl: this.parameters.url ?? `/auth/${this.providerName}` };
  }

  /**
   * Body of the operation `Auth.<Provider>.Token`: its arguments are the fields of the schema, in alphabetical order
   * @param link - see {@link token}
   * @param token - see {@link token}
   * @param tokens - see {@link token}
   * @returns the auth result
   */
  tokenRequest(link?: boolean, token?: string, tokens?: OAuthTokens): Promise<AuthResult> {
    return this.token(token, tokens, link);
  }

  /**
   * Log in with a token obtained by the client from the provider
   *
   * Requires a JSON request (a cross-site form or `text/plain` POST is refused). It replaces the session of a logged
   * user, unless `link` asks to add the identity to that user.
   * @param token - token (an ID token for OpenID Connect providers)
   * @param tokens - credentials obtained from the provider (v3 body)
   * @param link - add the identity to the logged user
   * @returns the auth result
   */
  async token(token?: string, tokens?: OAuthTokens, link?: boolean): Promise<AuthResult> {
    const ctx = useContext<any>();
    this.requireJson(ctx);
    if (link === true && this.isForeignLink(ctx, true)) {
      throw new WebdaError.Forbidden("Another site cannot link an identity");
    }
    if (token !== undefined && (typeof token !== "string" || !token)) {
      throw new WebdaError.BadRequest("token must be a non-empty string");
    }
    if (tokens !== undefined && (tokens === null || typeof tokens !== "object" || Array.isArray(tokens))) {
      throw new WebdaError.BadRequest("tokens must be an object");
    }
    if (!token && !tokens) {
      throw new WebdaError.BadRequest("token or tokens is required");
    }
    // Only known credentials keys are verified, stored or published
    tokens = tokens ? sanitizeTokens(tokens) : undefined;
    let identity: ResolvedIdentity;
    try {
      identity = this.ownIdentity(this.checkIdentity(await this.handleToken({ token, tokens })));
    } catch (err) {
      if (httpErrorCode(err)) throw err;
      // Fail closed: an unexpected verification failure is an invalid token
      this.log("WARN", `${this.providerName} token verification failed:`, safeErrorReason(err));
      throw new TokenInvalid();
    }
    const result = await useAuthentication().complete(identity, { link: link === true });
    await this.onAuthenticated(identity, result, "token", { token, tokens });
    return result;
  }

  /**
   * Refuse a request that is not JSON: cross-site requests can only send form or `text/plain` bodies without a
   * preflight
   * @param ctx - operation context
   * @throws UnsupportedMediaType when the HTTP request is not `application/json`
   */
  protected requireJson(ctx: any): void {
    const http = ctx?.getHttpContext?.();
    if (!http) return;
    const type = `${http.getUniqueHeader?.("content-type", "") ?? ""}`;
    if (!/^application\/json\s*(;|$)/i.test(type.trim())) {
      throw new UnsupportedMediaType();
    }
  }

  /**
   * Whether nothing shows that the application itself asks to link an identity
   *
   * An older browser does not send `Sec-Fetch-Site`: the `Origin`, or the `Referer`, must then be the API or one of the
   * `authorized_uris`. A JSON request with none of them does not come from a page: browsers add an `Origin` to it.
   * @param ctx - context
   * @param json - the request was checked to be JSON
   * @returns true when the link must be refused
   */
  protected isForeignLink(ctx: any, json: boolean): boolean {
    const http = ctx?.getHttpContext?.();
    if (!http) return false;
    const site = http.getUniqueHeader("sec-fetch-site");
    if (site) return site === "cross-site";
    const from = http.getUniqueHeader("origin") || http.getUniqueHeader("referer");
    if (!from) return !json;
    const origin = parseHttpUrl(from)?.origin;
    return (
      !origin ||
      ![http.getAbsoluteUrl("/"), ...(this.parameters.authorized_uris ?? [])].some(
        uri => parseHttpUrl(uri)?.origin === origin
      )
    );
  }

  /**
   * Check identity
   * @param identity - identity returned by the subclass
   * @returns the identity
   * @throws TokenInvalid when it has no subject
   */
  protected checkIdentity(identity: ResolvedIdentity): ResolvedIdentity {
    if (!identity?.providerUid || typeof identity.providerUid !== "string") {
      throw new TokenInvalid("Provider returned no subject");
    }
    return identity;
  }

  /**
   * Return the identity, always attributed to this provider
   * @param identity - identity returned by the subclass
   * @returns the identity, always attributed to this provider
   */
  protected ownIdentity(identity: ResolvedIdentity): ResolvedIdentity {
    return {
      ...identity,
      provider: this.providerName,
      amr: identity.amr?.length ? identity.amr : ["oauth"]
    };
  }

  /**
   * Check a post-login target against `authorized_uris`: same origin, and the listed path or below it; an encoded
   * slash or backslash in the path is refused
   * @param redirect - candidate
   * @returns the normalised url, undefined when not allowed
   */
  protected allowedRedirect(redirect: unknown): string | undefined {
    if (typeof redirect !== "string" || redirect.length > REDIRECT_MAX || /%2f|%5c/i.test(redirect.split(/[?#]/)[0])) {
      return undefined;
    }
    const target = parseHttpUrl(redirect);
    if (!target) return undefined;
    for (const uri of this.parameters.authorized_uris ?? []) {
      const allowed = parseHttpUrl(uri);
      if (!allowed || allowed.origin !== target.origin) continue;
      const path = allowed.pathname;
      if (target.pathname === path || target.pathname.startsWith(path.endsWith("/") ? path : `${path}/`)) {
        return target.href;
      }
    }
    return undefined;
  }

  /**
   * Get the callback url sent to the provider: the configured one, else the callback on the host of the request when
   * it is a loopback host. The host of any other request is chosen by the caller, it is not used
   * @param ctx - web context
   * @returns the callback url sent to the provider
   * @throws ServiceUnavailable without `redirect_uri` when the request is not for a loopback host
   */
  protected getRedirectUri(ctx: WebContext): string {
    if (this.parameters.redirect_uri) return this.parameters.redirect_uri;
    const callback = ctx.getHttpContext().getAbsoluteUrl(`${this.parameters.url}/callback`);
    // A malformed Host header does not parse
    if (!LOOPBACK_HOSTS.includes(URL.parse(callback)?.hostname ?? "")) {
      throw new WebdaError.ServiceUnavailable(`${this.getName()}: 'redirect_uri' is not set`);
    }
    return callback;
  }

  /**
   * What the encrypted pending login is bound to: no other encrypted value, nor the one of another provider, is
   * accepted in its place
   * @returns the context
   */
  protected getPendingContext(): string {
    return `oauth-pending-login:${this.providerName}`;
  }

  /**
   * Attributes of the pending login cookie, scoped to the callback path: the path of the effective
   * redirect_uri, which includes any deployment prefix (API Gateway stage, path-stripping proxy) the routes do not see
   *
   * Over https its name has the `__Secure-` prefix: a page served over http cannot set it
   * @param ctx - web context
   * @param redirectUri - callback url
   * @returns the cookie options, its name included
   */
  protected getPendingCookie(ctx: WebContext, redirectUri: string): CookieOptions {
    const callback = parseHttpUrl(redirectUri);
    const options = new CookieOptions(
      {
        name: this.getCookieName(),
        path: callback?.pathname || "/",
        maxAge: PENDING_TTL,
        sameSite: "lax",
        httpOnly: true
      },
      ctx.getHttpContext()
    );
    // Secure when the request or the callback is https
    options.secure = options.secure || callback?.protocol === "https:";
    if (options.secure) options.name = `__Secure-${options.name}`;
    return options;
  }

  /**
   * Read and clear the pending login cookie
   * @param ctx - web context
   * @returns the pending login, undefined when absent, invalid, expired or of another provider
   */
  protected async consumePending(ctx: WebContext): Promise<PendingLogin | undefined> {
    const options = this.getPendingCookie(ctx, this.getRedirectUri(ctx));
    const raw = ctx.getHttpContext()?.getCookies?.()?.[options.name!];
    // Always cleared, on the path it was set on (the callback): single use
    options.maxAge = 0;
    ctx.cookie(options.name!, "", options);
    if (typeof raw !== "string" || !raw) return undefined;
    let pending: PendingLogin;
    try {
      pending = await useCrypto().decrypt(raw, this.getPendingContext());
    } catch {
      return undefined;
    }
    if (
      !pending ||
      pending.provider !== this.providerName ||
      typeof pending.state !== "string" ||
      typeof pending.verifier !== "string" ||
      typeof pending.nonce !== "string" ||
      pending.userId !== ctx.getCurrentUserId() ||
      (pending.userId !== undefined && pending.authAt !== ctx.getSession().authAt) ||
      !(Date.now() <= pending.expires)
    ) {
      return undefined;
    }
    return pending;
  }

  /**
   * Redirect without caching
   * @param ctx - web context
   * @param url - target
   */
  protected redirect(ctx: WebContext, url: string): void {
    ctx.setHeader("Cache-Control", "no-store");
    ctx.redirect(url);
  }

  /**
   * Fail operation
   * @param ctx - web context
   * @param reason - failure code
   */
  protected fail(ctx: WebContext, reason: string): void {
    const failure = this.parameters.redirects.failure;
    if (!failure) throw new WebdaError.BadRequest("Missing OAuth failure redirect");
    this.redirect(ctx, withQuery(failure, { reason }));
  }

  /**
   * Check that there is a callback url for the address of the request; otherwise render a page telling the user, and
   * log the reason for the administrator
   * @param ctx - web context
   * @returns false when the response is written
   */
  protected checkAddress(ctx: WebContext): boolean {
    try {
      this.getRedirectUri(ctx);
      return true;
    } catch (err) {
      this.log("WARN", (err as Error).message);
      ctx.writeHead(503, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff"
      });
      ctx.write(NOT_CONFIGURED_PAGE);
      return false;
    }
  }

  /**
   * Start a login: redirect the browser to the provider
   * @param ctx - web context
   */
  @Route(".{?redirect?,link?,prompt?}", ["GET"], {
    get: {
      summary: "Start an OAuth login",
      description:
        "Redirects to the provider; `redirect` must match the provider authorized_uris; `link=1` adds the identity to the logged user instead of logging its own user in; `prompt=login` asks for a new login",
      responses: {
        "302": { description: "Redirect to the provider, or to redirects.failure" },
        "503": { description: "The server is not configured for the address of the request" }
      }
    }
  })
  async login(ctx: WebContext): Promise<void> {
    if (!this.checkAddress(ctx)) return;
    try {
      const requested = ctx.parameter("redirect");
      let redirect: string | undefined;
      if (requested !== undefined && requested !== "") {
        redirect = this.allowedRedirect(requested);
        if (!redirect) {
          this.fail(ctx, "REDIRECT_NOT_ALLOWED");
          return;
        }
      }
      const link = ["1", "true"].includes(`${ctx.parameter("link")}`);
      if (link && this.isForeignLink(ctx, false)) {
        this.fail(ctx, "LINK_NOT_ALLOWED");
        return;
      }
      if (link && !ctx.getSession()?.isLogged()) {
        this.fail(ctx, "LOGIN_REQUIRED");
        return;
      }
      const pending: PendingLogin = {
        provider: this.providerName,
        link,
        state: randomSecret(32),
        verifier: randomSecret(32),
        nonce: randomSecret(24),
        redirect,
        redirectUri: this.getRedirectUri(ctx),
        userId: ctx.getCurrentUserId(),
        authAt: ctx.getSession()?.authAt,
        startedAt: Date.now(),
        expires: Date.now() + PENDING_TTL * 1000
      };
      const url = await this.getAuthorizationUrl({
        state: pending.state,
        redirectUri: pending.redirectUri,
        scope: this.parameters.scope ?? [],
        codeChallenge: createHash("sha256").update(pending.verifier).digest("base64url"),
        codeChallengeMethod: "S256",
        nonce: pending.nonce,
        ...(ctx.parameter("prompt") === "login" ? { prompt: "login" as const } : {})
      });
      const cookie = this.getPendingCookie(ctx, pending.redirectUri);
      const value = await useCrypto().encrypt(pending, this.getPendingContext(), { shortLived: true });
      SecureCookie.sendCookie(ctx, cookie.name!, value, cookie);
      this.redirect(ctx, url);
    } catch (err) {
      this.log("ERROR", `Cannot start ${this.providerName} login:`, safeErrorReason(err));
      this.fail(ctx, "OAUTH_ERROR");
    }
  }

  /**
   * Provider callback: verify the state, exchange the code, complete the login and redirect; never throws
   * @param ctx - web context
   */
  @Route("./callback{?code?,state?,error?}", ["GET"], {
    get: {
      summary: "OAuth callback",
      description: "Completes the login started by the login route",
      responses: {
        "302": { description: "Redirect to the login target, or to redirects.failure?reason=CODE" },
        "503": { description: "The server is not configured for the address of the request" }
      }
    }
  })
  async callback(ctx: WebContext): Promise<void> {
    if (!this.checkAddress(ctx)) return;
    try {
      const pending = await this.consumePending(ctx);
      const state = ctx.parameter("state");
      if (!pending || typeof state !== "string" || !sameSecret(state, pending.state)) {
        this.fail(ctx, "STATE_MISMATCH");
        return;
      }
      const code = ctx.parameter("code");
      if (ctx.parameter("error") !== undefined || typeof code !== "string" || !code) {
        this.fail(ctx, "PROVIDER_ERROR");
        return;
      }
      const result = await runWithContext(ctx, async () => {
        const identity = this.ownIdentity(
          this.checkIdentity(
            await this.handleCallback({
              code,
              redirectUri: pending.redirectUri,
              codeVerifier: pending.verifier,
              nonce: pending.nonce
            })
          )
        );
        const { startedAt, link } = pending;
        const res = await useAuthentication().complete(identity, { startedAt, link });
        await this.onAuthenticated(identity, res, "callback");
        return res;
      });
      const target = pending.redirect ?? this.parameters.redirects.success;
      const params = {
        ...(result.status === "mfa_required" ? { mfa: "required" } : {}),
        ...(result.unverifiedAccount ? { unverifiedAccount: "true" } : {})
      };
      this.redirect(ctx, Object.keys(params).length ? withQuery(target, params) : target);
    } catch (err) {
      const code = httpErrorCode(err);
      if (!code) {
        this.log("ERROR", `${this.providerName} callback failed:`, safeErrorReason(err));
      }
      this.fail(ctx, code ?? "OAUTH_ERROR");
    }
  }
}
