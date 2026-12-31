import { createHash, timingSafeEqual } from "node:crypto";
import {
  ACCESS_AUDIENCE,
  callOperation,
  canCallOperation,
  collapse,
  covers,
  expand,
  formatScope,
  type HttpMethodType,
  intersect,
  type IssuedTokens,
  isUserGone,
  InvalidScope,
  InvalidTarget,
  getScopeRule,
  listProtectedResources,
  listOperations,
  OFFLINE_ACCESS,
  Operation,
  OperationIdTransport,
  operationGlobs,
  type OperationRule,
  parseScope,
  ReauthenticationRequired,
  RefreshToken,
  resolveProtectedResources,
  runAsSystem,
  type Scope,
  scopeMatches,
  Service,
  Session,
  TokenInvalid,
  type TokenService,
  union,
  useContext,
  useCrypto,
  useCore,
  useDynamicService,
  useService,
  type WebContext,
  WebdaError,
  ServiceParameters
} from "@webda/core";
import type { ReadOnly } from "@webda/core";
import { countAttempts, recordAttempt } from "./attempts.js";
import { OAuthError } from "./errors.js";
import { GRANT_TYPES, parseRegistration, RESPONSE_TYPES } from "./registration.js";
import {
  cleanLabel,
  ClientRegistry,
  isLoopbackRedirect,
  rateLimitKey,
  REGISTERED_PREFIX,
  UNNAMED_CLIENT
} from "./clients.js";
import {
  formatUserCode,
  generateUserCode,
  normalizeUserCode,
  randomToken,
  sha256,
  splitDeviceCode
} from "./devicecode.js";
import { type GrantIdentity, OAuthCode, OAuthDeviceCode, OAuthGrant, OAuthRegisteredClient } from "./models.model.js";
import { type OAuthClient, OAuthServerParameters } from "./parameters.js";
import { parsePrompt, PROMPT_VALUES, type PromptRequest } from "./prompt.js";
import { type PendingRequest, PENDING_TTL, readPending, writePending } from "./pending.js";
import { consentHtml, deviceHtml, errorHtml, MAX_ECHO, newNonce, pageHeaders, resultHtml } from "./pages.js";

/** Name of the pending request cookie */
export const PENDING_COOKIE = "webda_oauth_pending";
/** Maximum length of the `state` parameter */
const MAX_STATE = 256;
/** Maximum length of the `scope` parameter */
const MAX_SCOPE = 1024;
/** Maximum length of the `hostname` parameter */
const MAX_HOSTNAME = 64;
/** Device authorization grant type (RFC 8628) */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** PKCE code_verifier: 43 to 128 unreserved characters (RFC 7636 §4.1) */
const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** Maximum size of a token request body */
const MAX_TOKEN_BODY = 64 * 1024;
/** Headers of every token endpoint response (RFC 6749 §5.1) */
const TOKEN_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" };
/** Maximum number of records deleted per query by a sweep pass */
const SWEEP_BATCH = 100;
/** Attempts at drawing a free user code */
const USER_CODE_ATTEMPTS = 5;
/** Window of the device lookup rate limit (ms) */
const LOOKUP_WINDOW = 10 * 60 * 1000;
/** Failed device lookups allowed per browser session in the window */
const LOOKUP_SESSION_FAILURES = 5;
/** Failed device lookups allowed per client IP in the window */
const LOOKUP_IP_FAILURES = 20;
/** Device authorization requests allowed per client IP in the window: each one stores a device code */
const DEVICE_AUTHORIZATION_IP_LIMIT = 20;
/** Query parameters of the authorization endpoint */
const AUTHORIZE_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "prompt",
  "max_age",
  "hostname",
  "resource"
];

/** Browser operations served on routes below `url`: method, path, operation */
const BROWSER_OPERATIONS: [HttpMethodType, string, string][] = [
  ["GET", "/consent/request", "OAuth.Consent.Get"],
  ["POST", "/consent/decide", "OAuth.Consent.Decide"],
  ["POST", "/device/lookup", "OAuth.Device.Lookup"]
];

/** Live refresh family of a connected app */
export interface ConnectedSession {
  /** Refresh family */
  family: string;
  /** Client the family was issued to */
  clientId: string;
  /** Display name, e.g. "Webda CLI on remi-mbp" */
  name?: string;
  /** Granted scope */
  scope?: string;
  /** Creation, ms since epoch, when known */
  createdAt?: number;
  /** Last refresh, ms since epoch */
  lastUsedAt?: number;
}

/** Host shown for unverified clients redirecting to the machine of the user */
const LOCAL_APPLICATION = "local application";
/** Hosts of a server reached on the machine it runs on */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Remembered consent of the user for a client */
export interface RememberedGrant {
  /**
   * Client ID
   */
  clientId: string;
  /**
   * Scope
   */
  scope: string;
  /**
   * Created at
   */
  createdAt: number;
  /**
   * Last used at
   */
  lastUsedAt: number;
  /**
   * Expires at
   */
  expiresAt: number;
}

/** Consent request shown to the user */
export interface ConsentRequest {
  /** Authorization code or device flow */
  flow: "code" | "device";
  /** Requesting client */
  client: {
    /** client_id */
    id: string;
    /** Name, chosen by the client unless it is `verified` */
    name: string;
    /** Logo URL, chosen by the client unless it is `verified` */
    logo?: string;
    /** Home page, chosen by the client unless it is `verified` */
    uri?: string;
    /**
     * Metadata document client: the host that publishes it, and the one it redirects to when it differs. Registered
     * client: the host it redirects to, "local application" for the machine of the user
     */
    host?: string;
    /** Listed in the configuration of the server: nobody checked the others */
    verified: boolean;
    /** Described by a document at the address of its id */
    published: boolean;
  };
  /** Signed-in user */
  user: { id: string; name?: string };
  /**
   * Name the requesting device gave itself: chosen by the caller and never verified, to show as a claim only
   */
  hostname?: string;
  /**
   * Device flow: what the server knows of the device authorization request. The client cannot be authenticated in
   * this flow, so the code is the only link between the request and the device in front of the user
   */
  device?: {
    /** Code the device displays, `XXXX-XXXX` */
    userCode: string;
    /** Address the request came from, as seen by the server */
    requestedFrom?: string;
    /** Time of the request (ms since epoch) */
    requestedAt?: number;
  };
  /**
   * Protected resources (absolute URIs) the tokens may be issued for: the one they are bound to first, then the others
   * the family may mint tokens for; empty for the application audience only
   */
  resources: string[];
  /** Requested operations the user can call, by first segment */
  operations: {
    group: string;
    ids: {
      id: string;
      summary?: string;
      /** Named exactly by the request, or granted by a remembered consent: never an operation of a wildcard */
      preselected: boolean;
      alreadyAllowed?: boolean;
      /** Wildcard of the request (`Task.*`) the operation comes from, absent when the request names it exactly */
      wildcard?: string;
    }[];
  }[];
  /** A refresh token is requested */
  offlineAccess: boolean;
  /** The decision can be remembered */
  rememberable: boolean;
  /** CSRF token to send back with the decision */
  csrf: string;
}

/** Successful token endpoint response (RFC 6749 §5.1) */
export interface TokenResponse {
  /**
   * Access token
   */
  access_token: string;
  /**
   * Token type
   */
  token_type: "Bearer";
  /** Access token lifetime (s) */
  expires_in: number;
  /** Granted scope */
  scope: string;
  /** Only when `offline_access` is granted */
  refresh_token?: string;
}

/**
 * Return the error for an authorization code that cannot be exchanged: one description for every cause
 * @returns the error for an authorization code that cannot be exchanged: one description for every cause
 */
function invalidCode(): OAuthError {
  return new OAuthError("invalid_grant", "Invalid authorization code");
}

/**
 * Return true when equal, compared in constant time
 * @param a - received secret
 * @param b - expected secret
 * @returns true when equal, compared in constant time
 */
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Check whether resource URI
 * @param value - configured resource
 * @returns true when it is an absolute http(s) URI without fragment (RFC 8707 §2)
 */
function isResourceUri(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.hash && !value.includes("#");
  } catch {
    return false;
  }
}

/**
 * Configure with query
 * @param url - base URL, possibly with a query
 * @param params - parameters to append, undefined values are skipped
 * @returns the URL with the parameters
 */
function withQuery(url: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams(
    Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
  ).toString();
  return query ? `${url}${url.includes("?") ? "&" : "?"}${query}` : url;
}

/**
 * The public origin of a server, for the URLs it gives to its clients: the configured one. Without one, the origin
 * of a request to a loopback host is accepted (development), and any other request is refused: its `Host` header is
 * chosen by the caller
 * @param ctx - web context of the request
 * @param configured - configured public URL
 * @param missing - message of the refusal
 * @returns the origin, without trailing slash
 * @throws ServiceUnavailable when nothing is configured and the request is not for a loopback host
 */
export function trustedOrigin(ctx: WebContext, configured: string | undefined, missing: string): string {
  if (configured) return configured.replace(/\/$/, "");
  const origin = ctx.getHttpContext().getAbsoluteUrl("/");
  // A malformed Host header does not parse
  if (!LOOPBACK_HOSTS.includes(URL.parse(origin)?.hostname ?? "")) throw new WebdaError.ServiceUnavailable(missing);
  return origin.replace(/\/$/, "");
}

/** Shown to the browser when the server has no public URL for the address of the request */
const NOT_CONFIGURED = "This server is not configured for this address. Contact its administrator.";

/**
 * Return the identity carried by the issued tokens
 * @param session - logged-in session
 * @returns the identity carried by the issued tokens
 */
function identityOf(session: Session): GrantIdentity {
  return {
    userId: session.userId!,
    identId: session.identUsed!,
    provider: session.provider,
    amr: session.amr ?? [],
    ...(session.mfaAt !== undefined ? { mfaAt: session.mfaAt } : {}),
    ...(session.authAt !== undefined ? { authAt: session.authAt } : {}),
    ...(session.hadUser ? { hadUser: true } : {}),
    ...(session.mfaVerifications && Object.keys(session.mfaVerifications).length > 0
      ? { mfaVerifications: session.mfaVerifications }
      : {}),
    mfa: session.mfa ?? "none",
    consentedAt: Date.now()
  };
}

/**
 * OAuth 2.1 authorization server issuing scoped TokenService tokens to native and MCP clients
 *
 * Routes:
 * - `GET /.well-known/oauth-authorization-server`: server metadata (RFC 8414)
 * - `GET <url>/authorize`: authorization endpoint (code flow, PKCE S256 only)
 *
 * - `POST <url>/token`: token endpoint (authorization code, refresh token and device code grants)
 * - `POST <url>/revoke`: revocation endpoint (RFC 7009)
 * - `POST <url>/device_authorization`: device authorization endpoint (RFC 8628)
 *
 * Browser operations (browser session, pending request cookie), hidden from the transports and served on routes of
 * their own below `url`, the path of the pending request cookie, whatever transports are configured:
 * - `GET <url>/consent/request`: `OAuth.Consent.Get`
 * - `POST <url>/consent/decide`: `OAuth.Consent.Decide`
 * - `POST <url>/device/lookup`: `OAuth.Device.Lookup`
 *
 * Connected apps operations (logged-in user, own records only): `OAuth.Sessions`, `OAuth.Grants`, `OAuth.Revoke`,
 * `OAuth.Forget`
 *
 * @WebdaModda OAuthServer
 */
export class OAuthServer<T extends OAuthServerParameters = OAuthServerParameters> extends Service<T> {
  /** Client resolution */
  clients: ClientRegistry;
  /** Periodic sweep of the expired OAuth records */
  protected sweepTimer?: ReturnType<typeof setInterval>;
  /** Sweep in progress: a new sweep joins it */
  protected sweeping?: Promise<number>;
  /** Times of the recent failed device lookups, by `session:<uuid>` and `ip:<client ip>` */
  lookupFailures: Map<string, number[]> = new Map();
  /** Times of the recent device authorization requests, by `ip:<client ip>` */
  deviceRequests: Map<string, number[]> = new Map();
  /** Times of the recent client registrations, by `ip:<client ip>` */
  registrationRequests: Map<string, number[]> = new Map();

  /** @override */
  checkDependencies(): void {
    super.checkDependencies();
    this.checkRemoteResources();
  }

  /** @override */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ loginUrl }) => {
      if (!loginUrl) {
        throw new WebdaError.CodeError("OAUTH_LOGIN_URL", "OAuthServer requires the 'loginUrl' parameter");
      }
    });
    this.parameters.with(({ issuer }) => {
      if (!issuer) {
        this.log("WARN", `${this.getName()}: 'issuer' is not set, only the requests to a loopback host are answered`);
      }
    });
    // The callback below gives the registry its limit, now and after a change
    this.clients = ServiceParameters.untracked(() => new ClientRegistry(this.parameters));
    this.parameters.with(({ clientMetadataMaxRequests }) => this.clients.setMaxRequests(clientMetadataMaxRequests));
    // Its address does not depend on the url of the server
    ServiceParameters.untracked(() =>
      this.addRoute("/.well-known/oauth-authorization-server", ["GET"], this.metadata, { hidden: true })
    );
    this.parameters.with(params => this.serve(params));
    return this;
  }

  /**
   * Serve the endpoints and the pages below the url of the server
   * @param params - the parameters
   * @param params.url - the `url` parameter
   * @returns what stops serving them
   */
  protected serve({ url }: T): () => void {
    const routes: [string, HttpMethodType, (ctx: WebContext) => Promise<unknown>][] = [
      [`${url}/authorize{?${AUTHORIZE_PARAMS.map(p => `${p}?`).join(",")}}`, "GET", this.authorize],
      [`${url}/token`, "POST", this.token],
      [`${url}/revoke`, "POST", this.revoke],
      [`${url}/device_authorization`, "POST", this.deviceAuthorization],
      [`${url}/register`, "POST", this.register],
      [`${url}/consent`, "GET", this.consentPage],
      [`${url}/device{?user_code?}`, "GET", this.devicePage],
      [`${url}/done{?status?,error?}`, "GET", this.resultPage],
      // The browser operations are hidden from the transports: served here, below the pending cookie path
      ...BROWSER_OPERATIONS.map(
        ([method, path, operationId]) =>
          [`${url}${path}`, method, (ctx: WebContext) => this.browserOperation(ctx, operationId)] as (typeof routes)[0]
      )
    ];
    for (const [route, method, executer] of routes) {
      this.addRoute(route, [method], executer, { hidden: true });
    }
    return () => {
      const router = useDynamicService<any>("Router");
      for (const [route] of routes) {
        (router?.getRoutes()[router.getFinalUrl(route)] ?? [])
          .filter((info: { executor: string }) => info.executor === this.getName())
          .forEach((info: object) => router.removeRoute(route, info));
      }
    };
  }

  /** @override */
  async init(): Promise<this> {
    await super.init();
    // At the start, and again when a lifetime that the sweep reads changes
    await this.parameters.with(async () => {
      await this.sweep().catch(err => this.log("WARN", "OAuth sweep failed", err));
    }, true);
    this.parameters.with(params => this.useLifetimes(params));
    return this;
  }

  /**
   * Keep the revocations of the users as long as a code lives, and sweep the expired records at its pace
   * @param params - the parameters
   * @param params.codeTtl - the `codeTtl` parameter
   * @param params.deviceCodeTtl - the `deviceCodeTtl` parameter
   * @throws FatalInitError when a lifetime is not a duration
   */
  protected useLifetimes({ codeTtl, deviceCodeTtl }: T): void {
    for (const [name, value] of Object.entries({ codeTtl, deviceCodeTtl })) {
      if (!(typeof value === "number" && value > 0 && Number.isFinite(value))) {
        throw new WebdaError.FatalInitError(
          `Invalid OAuth ${name} ${JSON.stringify(value)}: a positive number of seconds`
        );
      }
    }
    this.tokenService().keepUserRevocations(Math.max(codeTtl, deviceCodeTtl));
    // init() can run again: one timer whatever the number of runs
    clearInterval(this.sweepTimer);
    this.sweepTimer = setInterval(
      () => this.sweep().catch(err => this.log("WARN", "OAuth sweep failed", err)),
      codeTtl * 10 * 1000
    );
    this.sweepTimer.unref();
  }

  /**
   * Remote resources verify the tokens from the issuer keys: they need a fixed issuer, an asymmetric signature and
   * the published JWKS
   * @throws CodeError OAUTH_REMOTE_RESOURCES when the configuration cannot serve them
   */
  protected checkRemoteResources(): void {
    const { resources, issuer } = this.parameters;
    const fail = (reason: string) => {
      throw new WebdaError.CodeError("OAUTH_REMOTE_RESOURCES", `OAuthServer resources: ${reason}`);
    };
    if (!Array.isArray(resources)) fail("must be an array of absolute URIs");
    for (const resource of resources) {
      if (!isResourceUri(resource)) fail(`${JSON.stringify(resource)} is not an absolute http(s) URI without fragment`);
    }
    if (!resources.length) return;
    if (!issuer) fail("the 'issuer' parameter is required");
    const crypto = useCrypto();
    const algorithm = crypto.getParameters().jwt?.algorithm ?? "HS256";
    if (algorithm.startsWith("HS")) fail(`the CryptoService must sign with an asymmetric algorithm, not ${algorithm}`);
    if (!crypto.getJWKSUrl()) fail("the CryptoService must publish its JWKS (set its 'url')");
  }

  /**
   * Return the issuer of the access tokens, undefined when the issuer is not configured
   * @returns the issuer of the access tokens, undefined when the issuer is not configured
   */
  protected tokenIssuer(): string | undefined {
    return this.parameters.issuer?.replace(/\/$/, "");
  }

  /** @override */
  async stop(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    await super.stop();
  }

  /**
   * Delete the expired OAuth records: authorization codes an access token lifetime after their expiry (a used code is
   * kept that long to detect its reuse), device codes and remembered consents once expired. A sweep started while
   * another runs joins it
   * @returns number of deleted records
   */
  sweep(): Promise<number> {
    this.sweeping ??= runAsSystem(() => this.sweepExpired()).finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  /**
   * Sweep expired
   * @returns number of deleted records
   */
  protected async sweepExpired(): Promise<number> {
    const now = Date.now();
    this.pruneLookupFailures(now);
    const codeLimit = now - this.accessTtl() * 1000;
    let removed = await this.sweepBatches(
      () => OAuthCode.iterate("expiresAt < ?", [codeLimit]),
      async code => {
        await code.ref().delete();
        return true;
      }
    );
    removed += await this.sweepBatches(
      () => OAuthDeviceCode.iterate("expiresAt < ?", [now]),
      async device => {
        await device.ref().delete();
        return true;
      }
    );
    removed += await this.sweepBatches(
      () => OAuthGrant.iterate("expiresAt < ?", [now]),
      async grant => {
        // A re-consent since the read extended the grant: it survives; a grant forgotten since the read is skipped
        try {
          await grant.ref().delete("expiresAt" as any, grant.expiresAt as any);
          return true;
        } catch (err) {
          if (!this.isConditionFailure(err) && (await grant.ref().exists())) throw err;
          return false;
        }
      }
    );
    removed += await this.sweepBatches(
      () => OAuthRegisteredClient.iterate("expiresAt < ?", [now]),
      async client => {
        await this.revokeRegisteredClient(client.uuid);
        // A use since the read extended the client: it survives (its tokens were revoked with it, as it was expired)
        try {
          await client.ref().delete("expiresAt" as any, client.expiresAt as any);
          return true;
        } catch (err) {
          if (!this.isConditionFailure(err) && (await client.ref().exists())) throw err;
          return false;
        }
      }
    );
    return removed;
  }

  /**
   * Revoke every refresh family issued to a client and forget the consents given to it
   * @param clientId - client
   */
  protected async revokeRegisteredClient(clientId: string): Promise<void> {
    const families = new Set<string>();
    for await (const token of RefreshToken.iterate("clientId = ?", [clientId])) families.add(token.family);
    for (const family of families) await this.tokenService().revokeFamily(family);
    const grants: ReadOnly<OAuthGrant>[] = [];
    for await (const grant of OAuthGrant.iterate("clientId = ?", [clientId])) grants.push(grant);
    for (const grant of grants) await grant.ref().delete();
  }

  /**
   * Delete matching records by batches: a batch is read, then deleted, so deleting never shifts the pages of a running
   * query. Repeated until a batch is not full or deletes nothing
   * @param query - query of the records to delete, run again for each batch
   * @param remove - delete a record, false when it was kept
   * @returns number of deleted records
   */
  protected async sweepBatches<M>(
    query: () => AsyncIterable<M>,
    remove: (item: M) => Promise<boolean>
  ): Promise<number> {
    let removed = 0;
    for (;;) {
      const batch: M[] = [];
      for await (const item of query()) {
        batch.push(item);
        if (batch.length >= SWEEP_BATCH) break;
      }
      let deleted = 0;
      for (const item of batch) {
        if (await remove(item)) deleted++;
      }
      removed += deleted;
      if (batch.length < SWEEP_BATCH || deleted === 0) return removed;
    }
  }

  /**
   * Return lifetime of the issued access tokens (s)
   * @returns lifetime of the issued access tokens (s)
   */
  protected accessTtl(): number {
    return this.parameters.accessTtl ?? this.tokenService().getParameters().accessTtl;
  }

  /**
   * The public origin of the server: the configured issuer. Without one, the origin of a request to a loopback host
   * is used, for development; the `Host` header of any other request is never trusted to build URLs
   * @param ctx - web context
   * @returns issuer URL, without trailing slash
   * @throws ServiceUnavailable when the issuer is not configured and the request is not for a loopback host
   */
  issuer(ctx: WebContext): string {
    return trustedOrigin(ctx, this.parameters.issuer, `${this.getName()}: the 'issuer' parameter is required`);
  }

  /**
   * Return absolute URL of the page: the configured one, or the built-in page
   * @param ctx - web context
   * @param kind - page
   * @returns absolute URL of the page: the configured one, or the built-in page
   */
  pageUrl(ctx: WebContext, kind: "consent" | "device" | "result"): string {
    const configured = {
      consent: this.parameters.consentUrl,
      device: this.parameters.deviceUrl,
      result: this.parameters.resultUrl
    }[kind];
    const path = configured ?? `${this.parameters.url}/${kind === "result" ? "done" : kind}`;
    return /^https?:\/\//.test(path) ? path : `${this.issuer(ctx)}${path}`;
  }

  /**
   * Rate limit key of the address a request comes from: IPv6 clients share the bucket of their /64, requests without
   * a client address share one
   * @param ctx - web context
   * @returns the key
   */
  protected addressKey(ctx: WebContext): string {
    return rateLimitKey(ctx.getHttpContext()?.getClientIp());
  }

  /**
   * Return path of the pending request cookie: the server url, below the deployment prefix
   * @param ctx - web context
   * @returns path of the pending request cookie: the server url, below the deployment prefix
   */
  protected pendingPath(ctx: WebContext): string {
    return new URL(ctx.getHttpContext().getAbsoluteUrl(this.parameters.url)).pathname;
  }

  /**
   * Find operations transport
   * @returns the operation-id transport, if one is configured
   */
  protected findOperationsTransport(): OperationIdTransport | undefined {
    return Object.values(useCore().getServices()).find(
      (service): service is OperationIdTransport => service instanceof OperationIdTransport
    );
  }

  /**
   * Authorization server metadata (RFC 8414)
   * @param ctx - web context
   */
  async metadata(ctx: WebContext): Promise<void> {
    const issuer = this.issuer(ctx);
    const base = `${issuer}${this.parameters.url}`;
    const operations = this.findOperationsTransport();
    const jwks = useCrypto().getJWKSUrl();
    // Announced only when a client may use it: the others would ask for it and be refused
    const device = Object.values(this.parameters.clients).some(client => client?.deviceFlow === true);
    // Without a configured issuer the document depends on the loopback host used: no shared cache keeps it
    ctx.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Host" });
    ctx.write(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        revocation_endpoint: `${base}/revoke`,
        jwks_uri: jwks ? `${issuer}${jwks}` : undefined,
        device_authorization_endpoint: device ? `${base}/device_authorization` : undefined,
        registration_endpoint: this.registrationOpen() ? `${base}/register` : undefined,
        response_types_supported: RESPONSE_TYPES,
        grant_types_supported: [...GRANT_TYPES, ...(device ? [DEVICE_GRANT] : [])],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: this.scopesSupported(),
        prompt_values_supported: PROMPT_VALUES,
        // RFC 9207: a client of several servers checks who answers it
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: this.parameters.clientMetadataDocuments,
        webda_result_uri: this.pageUrl(ctx, "result"),
        webda_operations_uri: operations ? `${issuer}${operations.getParameters().url}` : undefined
      })
    );
  }

  /**
   * Return true when dynamic client registration is open: configured, or a protected resource is registered
   * @returns true when dynamic client registration is open: configured, or a protected resource is registered
   */
  protected registrationOpen(): boolean {
    return (this.parameters.registration ?? (listProtectedResources().length > 0 ? "open" : "off")) === "open";
  }

  /**
   * Return the requested scope tokens the server advertises, undefined when none
   * @param requested - scope string of a registration
   * @returns the requested scope tokens the server advertises, undefined when none
   */
  protected supportedScope(requested: string): string | undefined {
    const supported = parseScope(this.scopesSupported().join(" "));
    const kept = requested.split(/\s+/).filter(token => {
      try {
        return token !== "" && covers(supported, parseScope(token));
      } catch {
        return false;
      }
    });
    return kept.length ? kept.join(" ") : undefined;
  }

  /**
   * Dynamic client registration endpoint (RFC 7591): public clients only, rate limited per client IPv4 address or
   * IPv6 /64 prefix. `404` when registration is off
   * @param ctx - web context
   */
  async register(ctx: WebContext): Promise<void> {
    if (!this.registrationOpen()) {
      ctx.writeHead(404, TOKEN_HEADERS);
      ctx.write(JSON.stringify({ error: "not_found", error_description: "Registration is not enabled" }));
      return;
    }
    let status = 201;
    let payload: Record<string, unknown>;
    try {
      const ip = ctx.getHttpContext()?.getClientIp() ?? "unknown";
      const key = this.addressKey(ctx);
      const now = Date.now();
      const window = this.parameters.registrationRateWindow * 1000;
      if (countAttempts(this.registrationRequests, key, now, window) >= this.parameters.registrationRateLimit) {
        throw new OAuthError("slow_down", "Too many registration requests", 429);
      }
      recordAttempt(this.registrationRequests, [key], now);
      let body: unknown;
      try {
        const type = ctx.getHttpContext().getUniqueHeader("content-type", "").split(";")[0].trim().toLowerCase();
        if (type !== "application/json") throw new Error("content type");
        body = JSON.parse(await ctx.getRawInputAsString(MAX_TOKEN_BODY));
      } catch {
        throw new OAuthError("invalid_client_metadata", "A JSON body is required");
      }
      const request = parseRegistration(
        body,
        this.parameters.registrationRedirectPatterns,
        this.parameters.clientRedirectSchemes
      );
      const scope = request.scope === undefined ? undefined : this.supportedScope(request.scope);
      const client = await OAuthRegisteredClient.create({
        uuid: `${REGISTERED_PREFIX}${randomToken(24)}`,
        name: request.client_name ?? UNNAMED_CLIENT,
        clientUri: request.client_uri,
        logoUri: request.logo_uri,
        redirect_uris: request.redirect_uris,
        scope,
        createdAt: now,
        expiresAt: now + this.parameters.registrationUnusedTtl * 1000,
        ip
      } as any);
      payload = {
        client_id: client.uuid,
        client_id_issued_at: Math.floor(now / 1000),
        client_name: client.name,
        // RFC 7591 §3.2.1: the registered metadata, undefined (absent) when not sent
        client_uri: client.clientUri,
        logo_uri: client.logoUri,
        redirect_uris: client.redirect_uris,
        grant_types: GRANT_TYPES,
        response_types: RESPONSE_TYPES,
        token_endpoint_auth_method: "none",
        scope
      };
    } catch (err) {
      const oauth = this.toOAuthError(err);
      status = oauth.getResponseCode();
      payload = oauth.toJSON();
    }
    ctx.writeHead(status, TOKEN_HEADERS);
    ctx.write(JSON.stringify(payload));
  }

  /**
   * Return the operations a delegated token may be granted: all but the OAuth operations, which manage consent
   * @returns the operations a delegated token may be granted: all but the OAuth operations, which manage consent
   * and only serve browser sessions
   */
  protected delegableOperations(): string[] {
    return Object.keys(listOperations()).filter(id => !id.startsWith("OAuth."));
  }

  /** @override The scopes of the static clients: the ones of the registered clients are only known at runtime */
  getOperationRules(): OperationRule[] {
    const rules = [getScopeRule(`The scopesSupported of ${this.getName()}`, this.parameters.scopesSupported ?? [])];
    for (const [id, client] of Object.entries(this.parameters.clients)) {
      for (const name of ["allowedScopes", "defaultScope"] as const) {
        rules.push(getScopeRule(`The ${name} of the OAuth client ${id}`, parseScope(client?.[name])));
      }
    }
    return rules;
  }

  /**
   * Return advertised scopes: configured, or `
   * @returns advertised scopes: configured, or `*`, the top-level operation groups and `offline_access`
   */
  protected scopesSupported(): string[] {
    if (this.parameters.scopesSupported) return this.parameters.scopesSupported;
    const groups = new Set(this.delegableOperations().map(id => `${id.split(".")[0]}.*`));
    return ["*", ...groups, OFFLINE_ACCESS];
  }

  /**
   * Authorization endpoint: validate the request, keep it in the pending cookie and send the browser to the login
   * or the consent page.
   *
   * Errors before the client and its redirect_uri are validated render an error page and never redirect; the others
   * redirect when {@link OAuthServer.mayRedirectError} allows it
   * @param ctx - web context
   * @returns once the response is written
   */
  async authorize(ctx: WebContext): Promise<void> {
    const p = (name: string): string | undefined => {
      const v = ctx.parameter(name);
      return typeof v === "string" ? v : undefined;
    };
    // Before anything is sent to a client: a server without a public origin for this request answers nothing
    if (!this.checkAddress(ctx)) return;
    let client: OAuthClient | undefined;
    try {
      client = await this.clients.get(p("client_id")!, this.addressKey(ctx));
    } catch (err) {
      const status = this.toOAuthError(err).getResponseCode();
      const reason = status === 429 ? "Too many requests" : "The application cannot be checked now";
      return this.errorPage(ctx, status, `${reason}: try again later`);
    }
    const redirectUri = p("redirect_uri");
    if (!client || !redirectUri || !this.clients.matchRedirect(client, redirectUri)) {
      return this.errorPage(ctx, 400, "Unknown client or redirect URI");
    }
    const rawState = p("state");
    // An oversized state is not echoed: it could not be kept in the pending cookie anyway
    const state = rawState !== undefined && rawState.length <= MAX_STATE ? rawState : undefined;
    // The router keeps a single value of a repeated query parameter: they are read from the URL
    const { searchParams } = new URL(ctx.getHttpContext().getUrl(), "http://localhost");
    let prompt: PromptRequest | undefined;
    let invalidPrompt: string | undefined;
    try {
      prompt = parsePrompt(searchParams, Date.now());
    } catch (err) {
      invalidPrompt = (err as Error).message;
    }
    const fail = async (error: string, description: string) => {
      if (!(await this.mayRedirectError(ctx, client, redirectUri, prompt?.silent === true))) {
        return this.errorPage(ctx, 400, `The application sent a request that cannot be answered (${error})`);
      }
      const iss = this.issuer(ctx);
      return this.redirectWith(ctx, redirectUri, { error, error_description: description, state, iss });
    };
    if (rawState !== undefined && state === undefined) return fail("invalid_request", "state is too long");
    if (p("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
    if (!prompt) return fail("invalid_request", invalidPrompt!);
    const challenge = p("code_challenge");
    if (p("code_challenge_method") !== "S256" || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail("invalid_request", "PKCE S256 required");
    }
    let scope: Scope;
    try {
      scope = this.requestedScope(client, p("scope"));
    } catch (err) {
      return fail("invalid_scope", (err as Error).message);
    }
    let resource: string | undefined;
    let resources: string[] | undefined;
    try {
      ({ resource, resources } = this.resolveResources(ctx, client, searchParams.getAll("resource")));
    } catch (err) {
      return fail("invalid_target", (err as Error).message);
    }
    const pending: PendingRequest = {
      flow: "code",
      clientId: client.id,
      redirectUri,
      state,
      codeChallenge: challenge,
      scope: formatScope(scope),
      hostname: this.cleanHostname(p("hostname")),
      resource,
      resources,
      requireAuthAfter: prompt.requireAuthAfter,
      csrf: randomToken(24),
      expires: Date.now() + PENDING_TTL * 1000
    };
    const session = ctx.getSession();
    if (!this.isBrowserSession(session) || prompt.login || !this.isLoginRecent(session, pending)) {
      if (prompt.silent) return fail("login_required", "Login required");
      if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
        return fail("invalid_request", "Authorization request is too large");
      }
      return this.redirect(
        ctx,
        this.loginLocation(this.pageUrl(ctx, "consent"), prompt.requireAuthAfter !== undefined)
      );
    }
    if (!prompt.consent) {
      // A remembered grant is per client, not per resource: it never answers for another application
      const remembered = this.isRemoteResource(ctx, resource)
        ? undefined
        : await this.rememberedScope(session.userId!, client.id);
      // Any program on the machine of the user can receive a loopback or private-use scheme redirect (RFC 8252
      // §8.6): a code only goes there after the user confirmed, the remembered operations are preselected
      if (
        remembered &&
        this.redirectHost(redirectUri) !== LOCAL_APPLICATION &&
        (await this.rememberedCovers(ctx, remembered, scope))
      ) {
        await this.touchGrant(session.userId!, client.id);
        return this.approveCode(ctx, pending, intersect(scope, remembered));
      }
      if (prompt.silent) return fail("consent_required", "Consent required");
    }
    // Bound to the signed-in user: consent from another user of the browser is refused
    pending.userId = session.userId;
    if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
      return fail("invalid_request", "Authorization request is too large");
    }
    return this.redirect(ctx, this.pageUrl(ctx, "consent"));
  }

  /**
   * Whether a session can authorize a client: a bearer (scoped) or MFA-pending session cannot, consent comes from a
   * browser session
   * @param session - session of the request
   * @returns true for a user logged in with a browser session
   */
  protected isBrowserSession(session: Session | undefined): session is Session {
    return !!session?.isLogged() && session.mfa !== "pending" && session.scopes === undefined;
  }

  /**
   * Whether the login of a session answers what a request asked with `prompt` and `max_age`
   * @param session - browser session
   * @param pending - pending request
   * @returns false when the user must log in again; a session whose login has no known time does not answer
   */
  protected isLoginRecent(session: Session, pending: PendingRequest): boolean {
    return pending.requireAuthAfter === undefined || (session.authAt ?? -Infinity) >= pending.requireAuthAfter;
  }

  /**
   * Address of the login page of the application
   * @param back - where the page sends the user back
   * @param again - ask the page for a new login, even of a user already logged in: `prompt=login`
   * @returns the address
   */
  protected loginLocation(back: string, again: boolean = false): string {
    return withQuery(this.parameters.loginUrl, { redirect: back, prompt: again ? "login" : undefined });
  }

  /**
   * Whether an error of an authorization request is sent to the redirect URI (RFC 9700 §4.11.2). Anyone can register
   * a client or publish the document of one: a link to this server must not lead to their site before the user agreed
   * to anything. The clients of the configuration are trusted, a loopback address leads nowhere else, and
   * `prompt=none`, which has no page to show, is answered to a client the user already accepted
   * @param ctx - web context
   * @param client - requesting client
   * @param redirectUri - validated redirect URI
   * @param silent - the request has `prompt=none`
   * @returns false when the error is shown to the user instead
   */
  protected async mayRedirectError(
    ctx: WebContext,
    client: OAuthClient,
    redirectUri: string,
    silent: boolean
  ): Promise<boolean> {
    if (this.isConfigured(client) || isLoopbackRedirect(redirectUri)) return true;
    const session = ctx.getSession();
    return silent && this.isBrowserSession(session) && (await this.hasAccepted(session.userId!, client.id));
  }

  /**
   * Whether a client is one of the configuration
   * @param client - client
   * @returns false for a registered or a metadata document client, that nobody checked
   */
  protected isConfigured(client: OAuthClient): boolean {
    return !client.registered && !client.metadataDocument;
  }

  /**
   * Whether a user accepted a client and did not revoke it since
   * @param userId - user
   * @param clientId - client
   * @returns true with a remembered consent, or a token issued to the client that was not revoked
   */
  protected async hasAccepted(userId: string, clientId: string): Promise<boolean> {
    if (await this.rememberedScope(userId, clientId)) return true;
    return runAsSystem(async () => {
      for await (const _ of RefreshToken.iterate("userId = ? AND clientId = ? AND revokedAt IS NULL LIMIT 1", [
        userId,
        clientId
      ])) {
        return true;
      }
      return false;
    });
  }

  /**
   * Scope of an authorization request
   * @param client - requesting client
   * @param raw - `scope` parameter, the client default scope when absent
   * @returns the parsed scope
   * @throws InvalidScope when too long, malformed, beyond the client allowed scope or without any operation
   */
  protected requestedScope(client: OAuthClient, raw: string | undefined): Scope {
    const value = raw ?? client.defaultScope ?? "";
    if (value.length > MAX_SCOPE) throw new InvalidScope("Scope is too long");
    const scope = parseScope(value);
    if (client.allowedScopes !== undefined && !covers(parseScope(client.allowedScopes), scope)) {
      throw new InvalidScope("Scope exceeds what the client may request");
    }
    if (!operationGlobs(scope).length) throw new InvalidScope("No operation requested");
    return scope;
  }

  /**
   * Resource the tokens of an authorization request are bound to (RFC 8707): only a registered protected resource.
   * Without `resource`, the client default resource; else, for registered and metadata document clients, the only
   * registered resource; static clients without a default resource get tokens bound to no resource. The `resources`
   * of other applications are accepted when named, never chosen by default
   * @param ctx - web context
   * @param client - requesting client
   * @param requested - `resource` parameter
   * @returns the absolute URI of the resource, undefined for tokens bound to no resource
   * @throws OAuthError invalid_target when the resource is not registered or cannot be chosen
   */
  protected resolveResource(ctx: WebContext, client: OAuthClient, requested?: string): string | undefined {
    const known = resolveProtectedResources(this.issuer(ctx));
    const target = requested ?? client.defaultResource;
    if (target !== undefined) {
      if (!known.includes(target) && !this.parameters.resources.includes(target)) {
        throw new OAuthError("invalid_target", "Unknown resource");
      }
      return target;
    }
    if (!client.id.startsWith("dcr_") && !client.metadataDocument) return undefined;
    if (known.length > 1) throw new OAuthError("invalid_target", "A resource parameter is required");
    return known[0];
  }

  /**
   * Resources of an authorization request (RFC 8707 §2.2): the one the tokens are bound to, from the first `resource`
   * parameter (see {@link resolveResource}), and the others the family may mint access tokens for: the further
   * `resource` parameters and the `resources` of the client configuration, each a registered protected resource. The
   * consent for a resource of another application differs, so such a resource is never combined with another one
   * @param ctx - web context
   * @param client - requesting client
   * @param requested - `resource` parameters, in order
   * @returns the bound resource and the other ones, in request order then configuration order
   * @throws OAuthError invalid_target when a resource is not registered, cannot be chosen or is combined with one of
   * another application
   */
  protected resolveResources(
    ctx: WebContext,
    client: OAuthClient,
    requested: string[]
  ): { resource?: string; resources?: string[] } {
    const resource = this.resolveResource(ctx, client, requested[0]);
    const known = resolveProtectedResources(this.issuer(ctx));
    const others = new Set<string>();
    for (const target of [...requested.slice(1), ...(client.resources ?? [])]) {
      if (target === resource) continue;
      if (!known.includes(target) && !this.parameters.resources.includes(target)) {
        throw new OAuthError("invalid_target", "Unknown resource");
      }
      others.add(target);
    }
    if (!others.size) return { resource };
    if ([resource, ...others].some(r => this.isRemoteResource(ctx, r))) {
      throw new OAuthError("invalid_target", "A resource of another application is not combined with another one");
    }
    return { resource, resources: [...others] };
  }

  /**
   * Grant resources
   * @param pending - pending request
   * @returns the resources of its grant: the bound one first, then the others
   */
  protected grantResources(pending: PendingRequest): string[] {
    return [...(pending.resource !== undefined ? [pending.resource] : []), ...(pending.resources ?? [])];
  }

  /**
   * Check whether remote resource
   * @param ctx - web context
   * @param resource - resource of a request
   * @returns true for a resource of another application (`resources`): its operations and their permissions are not
   * known here
   */
  protected isRemoteResource(ctx: WebContext, resource: string | undefined): boolean {
    return (
      resource !== undefined &&
      this.parameters.resources.includes(resource) &&
      !resolveProtectedResources(this.issuer(ctx)).includes(resource)
    );
  }

  /**
   * Scope entries offered for a resource of another application: the requested globs as they are, the remote
   * application enforcing its own permissions
   * @param requested - requested scope
   * @returns the requested entries but `offline_access`
   */
  protected remoteEntries(requested: Scope): string[] {
    return requested.filter(s => s !== OFFLINE_ACCESS);
  }

  /**
   * Remembered consent of a user for a client
   * @param userId - user
   * @param clientId - client
   * @returns the remembered scope, undefined when none, expired or when remembering consent is disabled
   */
  protected async rememberedScope(userId: string, clientId: string): Promise<Scope | undefined> {
    if (!this.parameters.rememberConsent) return undefined;
    const ref = OAuthGrant.ref(`${userId}:${clientId}`);
    if (!(await ref.exists())) return undefined;
    const grant = await ref.get();
    if (!(grant.expiresAt > Date.now())) return undefined;
    return parseScope(grant.scope);
  }

  /**
   * Whether a remembered consent answers a request: it covers every operation the request matches that the user can
   * call now (an operation added or made callable since is asked again), grants at least one of them, and
   * `offline_access` when requested. Checked on operations, not globs: a `*` request remembered as group globs is
   * answered
   * @param ctx - web context of the user
   * @param remembered - remembered scope
   * @param requested - requested scope
   * @returns true when the consent page can be skipped
   */
  protected async rememberedCovers(ctx: WebContext, remembered: Scope, requested: Scope): Promise<boolean> {
    if (requested.includes(OFFLINE_ACCESS) && !remembered.includes(OFFLINE_ACCESS)) return false;
    const callable = await this.callableOperations(ctx, requested);
    return callable.length > 0 && callable.every(id => scopeMatches(remembered, id));
  }

  /**
   * Record the use of a remembered consent
   * @param userId - user
   * @param clientId - client
   */
  protected async touchGrant(userId: string, clientId: string): Promise<void> {
    await OAuthGrant.ref(`${userId}:${clientId}`).patch({ lastUsedAt: Date.now() });
  }

  /**
   * Clean hostname
   * @param hostname - untrusted hostname shown on the consent page
   * @returns the hostname without control or format (bidi, zero-width) characters, capped; undefined when empty
   */
  protected cleanHostname(hostname: string | undefined): string | undefined {
    return cleanLabel(hostname, MAX_HOSTNAME);
  }

  /**
   * Pending consent request of the browser
   * @returns the request to display
   */
  @Operation({ id: "OAuth.Consent.Get", hidden: true })
  async consentGet(): Promise<ConsentRequest> {
    const ctx = useContext<WebContext>();
    const pending = await this.requirePending(ctx);
    const client = await this.clients.getForPending(pending.clientId, this.addressKey(ctx));
    if (!client) throw new WebdaError.BadRequest("Unknown client");
    const requested = parseScope(pending.scope);
    const ops = listOperations();
    const remote = this.isRemoteResource(ctx, pending.resource);
    const callable = remote ? this.remoteEntries(requested) : await this.callableOperations(ctx, requested);
    const userId = ctx.getSession().userId!;
    // Consent is never skipped for the device flow, the remembered scope only pre-selects in the code flow; it is
    // never used for a remote resource
    const remembered = pending.flow === "code" && !remote ? await this.rememberedScope(userId, client.id) : undefined;
    // The decision adds to the remembered grant (step-up): its operations outside the request are carried into the
    // token too, so they are listed as well, bounded by what the client may still be granted
    let carried: string[] = [];
    if (remembered) {
      let kept = remembered.filter(s => s !== OFFLINE_ACCESS);
      if (client.allowedScopes !== undefined) kept = intersect(kept, parseScope(client.allowedScopes));
      carried = (await this.callableOperations(ctx, kept)).filter(id => !callable.includes(id));
    }
    const groups = new Map<string, ConsentRequest["operations"][number]>();
    for (const id of [...callable, ...carried]) {
      const group = id.split(".")[0];
      if (!groups.has(group)) groups.set(group, { group, ids: [] });
      // An entry of a remote resource may be a wildcard itself
      const named = requested.includes(id) && !id.includes("*");
      groups.get(group)!.ids.push({
        id,
        summary: ops[id]?.summary,
        // An operation only reached through a wildcard is left to the user
        preselected: remembered ? scopeMatches(remembered, id) : named,
        wildcard: named ? undefined : requested.find(s => s === id || (s.includes("*") && scopeMatches([s], id))),
        // Comes from the remembered grant: the decision cannot withdraw it
        alreadyAllowed: remembered && scopeMatches(remembered, id) ? true : undefined
      });
    }
    return {
      flow: pending.flow,
      client: {
        id: client.id,
        name: client.name,
        logo: client.logo,
        uri: client.client_uri,
        host: client.registered
          ? this.redirectHost(pending.redirectUri)
          : this.metadataHost(client, pending.redirectUri),
        verified: this.isConfigured(client),
        published: client.metadataDocument === true
      },
      user: { id: userId },
      hostname: pending.hostname,
      device: pending.flow === "device" ? await this.deviceFacts(pending.userCode!) : undefined,
      resources: this.grantResources(pending),
      operations: [...groups.values()],
      offlineAccess: requested.includes(OFFLINE_ACCESS),
      rememberable: pending.flow === "code" && !remote && this.parameters.rememberConsent,
      csrf: pending.csrf
    };
  }

  /**
   * What the server recorded of a device authorization request
   * @param userCode - user code of the pending request
   * @returns the code as the device displays it, the address and the time of the request
   */
  protected async deviceFacts(userCode: string): Promise<ConsentRequest["device"]> {
    const device = await OAuthDeviceCode.ref(userCode).getOrNull();
    return {
      userCode: formatUserCode(userCode),
      requestedFrom: device?.requestIp ?? undefined,
      requestedAt: device?.createdAt ?? undefined
    };
  }

  /**
   * Return the host publishing a metadata document client, undefined for the others
   * @param client - requesting client
   * @param redirectUri - redirect URI of the pending request
   * @returns the host publishing a metadata document client, undefined for the others
   */
  protected metadataHost(client: OAuthClient, redirectUri?: string): string | undefined {
    if (!client.metadataDocument) return undefined;
    const docHost = new URL(client.id).host;
    const redirHost = this.redirectHost(redirectUri);
    return redirHost && redirHost !== docHost && redirHost !== "local application"
      ? `${docHost} (redirects to ${redirHost})`
      : docHost;
  }

  /**
   * Return where an unverified client redirects: its host, or "local application" for loopback and private-use
   * @param redirectUri - redirect URI of the pending request
   * @returns where an unverified client redirects: its host, or "local application" for loopback and private-use
   * scheme redirects
   */
  protected redirectHost(redirectUri: string | undefined): string | undefined {
    if (!redirectUri) return undefined;
    try {
      const url = new URL(redirectUri);
      if (url.protocol !== "http:" && url.protocol !== "https:") return LOCAL_APPLICATION;
      if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        return LOCAL_APPLICATION;
      }
      return url.host;
    } catch {
      return undefined;
    }
  }

  /**
   * Record the user's decision on the pending request
   * @param allow - grant or deny
   * @param operations - selected operation ids
   * @param csrf - token from OAuth.Consent.Get
   * @param remember - remember the consent for this client
   * @returns where the browser goes next
   */
  @Operation({ id: "OAuth.Consent.Decide", hidden: true })
  async consentDecide(
    allow: boolean,
    operations: string[],
    csrf: string,
    remember?: boolean
  ): Promise<{ redirect: string }> {
    const ctx = useContext<WebContext>();
    const pending = await this.requirePending(ctx);
    if (typeof csrf !== "string" || !sameSecret(csrf, pending.csrf)) {
      throw new WebdaError.Forbidden("Invalid CSRF token");
    }
    if (allow !== true) {
      await this.clearPending(ctx);
      if (pending.flow === "device") {
        await this.denyDevice(pending);
        return { redirect: withQuery(this.pageUrl(ctx, "result"), { status: "error", error: "access_denied" }) };
      }
      const iss = this.issuer(ctx);
      return { redirect: withQuery(pending.redirectUri!, { error: "access_denied", state: pending.state, iss }) };
    }
    const requested = parseScope(pending.scope);
    const remote = this.isRemoteResource(ctx, pending.resource);
    const callable = remote ? this.remoteEntries(requested) : await this.callableOperations(ctx, requested);
    // Only operation ids both requested and callable by the user: never a glob; the grant is these plus the
    // still-valid remembered grant (code flow), narrowed to what the client may still be granted. For a remote
    // resource, only requested entries
    const selected = (Array.isArray(operations) ? operations : []).filter(
      (id): id is string => typeof id === "string" && callable.includes(id)
    );
    // A requested glob is kept only when every delegable operation it matches is selected, callable or not: a glob
    // covering operations the user never saw (a later role) would silently widen the grant
    let granted = remote ? [...new Set(selected)] : collapse(selected, requested, this.delegableOperations());
    const client = await this.clients.getForPending(pending.clientId, this.addressKey(ctx));
    if (!client) throw new WebdaError.BadRequest("Unknown client");
    const identity = identityOf(ctx.getSession());
    // Step-up: the still-valid remembered grant is kept, whether or not the new decision is remembered.
    // offline_access is never carried over: a refresh token is issued only when this request asked for it
    if (pending.flow === "code" && !remote) {
      const earlier = await this.rememberedScope(identity.userId, pending.clientId);
      if (earlier) {
        granted = union(
          earlier.filter(s => s !== OFFLINE_ACCESS),
          granted
        );
      }
    }
    // After the union: an administrator narrowing the client also narrows what was remembered
    if (client.allowedScopes !== undefined) granted = intersect(granted, parseScope(client.allowedScopes));
    if (!operationGlobs(granted).length) throw new WebdaError.BadRequest("Select at least one operation");
    if (requested.includes(OFFLINE_ACCESS)) granted.push(OFFLINE_ACCESS);
    await this.clearPending(ctx);
    if (pending.flow === "device") {
      await this.approveDevice(pending, identity, granted);
      return { redirect: withQuery(this.pageUrl(ctx, "result"), { status: "success", client: pending.clientId }) };
    }
    if (remember === true && !remote && this.parameters.rememberConsent) {
      await this.remember(identity.userId, pending.clientId, granted);
    }
    return { redirect: await this.codeRedirect(ctx, pending, identity, granted) };
  }

  /**
   * The pending request of a browser session, bound to its user
   * @param ctx - web context
   * @returns the pending request
   * @throws Unauthorized without a browser (cookie) session logged in
   * @throws ReauthenticationRequired when the request asked for a more recent login
   * @throws BadRequest without a pending request
   * @throws Forbidden when the request belongs to another user
   */
  protected async requirePending(ctx: WebContext): Promise<PendingRequest> {
    const session = ctx.getSession();
    if (!this.isBrowserSession(session)) throw new WebdaError.Unauthorized("Login required");
    const pending = await readPending(ctx, PENDING_COOKIE);
    if (!pending) throw new WebdaError.BadRequest("No pending authorization request");
    // Before the request is bound to the user: another one may log in
    if (!this.isLoginRecent(session, pending)) throw new ReauthenticationRequired();
    if (pending.userId === undefined) {
      // Started before the login: bind it to the user who reviews it
      pending.userId = session.userId;
      if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
        throw new WebdaError.BadRequest("Authorization request is too large");
      }
    } else if (pending.userId !== session.userId) {
      throw new WebdaError.Forbidden("The authorization request belongs to another user");
    }
    return pending;
  }

  /**
   * Clear pending
   * @param ctx - web context
   */
  protected async clearPending(ctx: WebContext): Promise<void> {
    await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), undefined);
  }

  /**
   * Return the requested operations the user can call, in registration order
   * @param ctx - web context of the user
   * @param requested - requested scope
   * @returns the requested operations the user can call, in registration order
   */
  protected async callableOperations(ctx: WebContext, requested: Scope): Promise<string[]> {
    const callable: string[] = [];
    for (const id of expand(requested, this.delegableOperations())) {
      if (await canCallOperation(ctx, id)) callable.push(id);
    }
    return callable;
  }

  /**
   * Remember the consent of a user for a client, adding to the previous one when still valid
   * @param userId - user
   * @param clientId - client
   * @param scope - granted scope
   */
  protected async remember(userId: string, clientId: string, scope: Scope): Promise<void> {
    const uuid = `${userId}:${clientId}`;
    const now = Date.now();
    const update = {
      scope: formatScope(scope),
      lastUsedAt: now,
      expiresAt: now + this.parameters.rememberConsentTtl * 1000
    };
    const ref = OAuthGrant.ref(uuid);
    if (await ref.exists()) {
      const existing = await ref.get();
      if (existing.expiresAt > now) update.scope = formatScope(union(parseScope(existing.scope), scope));
      await ref.patch(update);
    } else {
      await OAuthGrant.create({ uuid, userId, clientId, createdAt: now, ...update } as any);
    }
  }

  /**
   * Return the client redirect carrying a new authorization code
   * @param ctx - web context
   * @param pending - approved request
   * @param identity - identity of the user
   * @param scope - granted scope
   * @returns the client redirect carrying a new authorization code
   */
  protected async codeRedirect(
    ctx: WebContext,
    pending: PendingRequest,
    identity: GrantIdentity,
    scope: Scope
  ): Promise<string> {
    const code = await this.issueCode(pending, identity, scope);
    return withQuery(pending.redirectUri!, { code, state: pending.state, iss: this.issuer(ctx) });
  }

  /**
   * Issue an authorization code for an approved request and redirect to the client
   * @param ctx - web context
   * @param pending - pending request
   * @param scope - granted scope
   */
  protected async approveCode(ctx: WebContext, pending: PendingRequest, scope: Scope): Promise<void> {
    this.redirect(ctx, await this.codeRedirect(ctx, pending, identityOf(ctx.getSession()), scope));
  }

  /**
   * Create an authorization code, stored hashed
   * @param pending - pending request
   * @param identity - identity of the user
   * @param scope - granted scope
   * @returns the code
   */
  protected async issueCode(pending: PendingRequest, identity: GrantIdentity, scope: Scope): Promise<string> {
    const code = randomToken(32);
    await OAuthCode.create({
      hash: sha256(code),
      clientId: pending.clientId,
      redirectUri: pending.redirectUri!,
      codeChallenge: pending.codeChallenge!,
      scope: formatScope(scope),
      identity,
      name: await this.familyName(pending),
      resource: pending.resource,
      resources: pending.resources,
      expiresAt: Date.now() + this.parameters.codeTtl * 1000
    } as any);
    return code;
  }

  /**
   * Return display name of the refresh family, e.g. "Webda CLI on remi-mbp"
   * @param pending - approved request
   * @returns display name of the refresh family, e.g. "Webda CLI on remi-mbp"
   */
  protected async familyName(pending: PendingRequest): Promise<string> {
    const client = await this.clients.getForPending(pending.clientId);
    const name = client?.name ?? pending.clientId;
    return pending.hostname ? `${name} on ${pending.hostname}` : name;
  }

  /**
   * Approve a pending device authorization: compare-and-set of its status from `pending`, so a code is decided once
   * @param pending - pending request
   * @param identity - identity of the user
   * @param scope - granted scope
   * @throws BadRequest when the device code is gone, expired or already decided
   */
  protected async approveDevice(pending: PendingRequest, identity: GrantIdentity, scope: Scope): Promise<void> {
    const decided = await this.decideDevice(pending, {
      status: "approved",
      identity,
      grantedScope: formatScope(scope),
      name: await this.familyName(pending)
    });
    if (!decided) throw new WebdaError.BadRequest("The device authorization is no longer pending");
  }

  /**
   * Deny a pending device authorization; a device code gone, expired or already decided is left as it is
   * @param pending - pending request
   */
  protected async denyDevice(pending: PendingRequest): Promise<void> {
    await this.decideDevice(pending, { status: "denied" });
  }

  /**
   * Return false when the device code is gone, expired, of another client or no longer pending
   * @param pending - pending device request
   * @param update - decision
   * @returns false when the device code is gone, expired, of another client or no longer pending
   */
  protected async decideDevice(pending: PendingRequest, update: Partial<OAuthDeviceCode>): Promise<boolean> {
    const ref = OAuthDeviceCode.ref(pending.userCode!);
    if (!(await ref.exists())) return false;
    const stored = await ref.get();
    if (stored.clientId !== pending.clientId || !(stored.expiresAt > Date.now())) return false;
    try {
      await ref.patch(update as any, "status" as any, "pending");
      return true;
    } catch (err) {
      if (!this.isConditionFailure(err) && (await ref.exists())) throw err;
      return false;
    }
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
   * Redirect to a validated URI with extra query parameters, keeping its own
   * @param ctx - web context
   * @param uri - validated redirect URI
   * @param params - parameters, undefined values are skipped
   */
  protected redirectWith(ctx: WebContext, uri: string, params: Record<string, string | undefined>): void {
    const query = new URLSearchParams(
      Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
    ).toString();
    this.redirect(ctx, query ? `${uri}${uri.includes("?") ? "&" : "?"}${query}` : uri);
  }

  /**
   * Check that the server has a public URL for the address of a page request; otherwise render a page telling the
   * user, and log the reason for the administrator
   * @param ctx - web context
   * @returns false when the response is written
   */
  protected checkAddress(ctx: WebContext): boolean {
    try {
      this.issuer(ctx);
      return true;
    } catch (err) {
      this.log("WARN", (err as Error).message);
      this.errorPage(ctx, 503, NOT_CONFIGURED);
      return false;
    }
  }

  /**
   * Render an error to the browser, without redirecting
   * @param ctx - web context
   * @param status - HTTP status
   * @param message - message, never derived from the request
   */
  protected errorPage(ctx: WebContext, status: number, message: string): void {
    this.writePage(ctx, status, () => errorHtml(message));
  }

  /**
   * Write a built-in page: not cached, not framed, only its nonce-bound script runs
   * @param ctx - web context
   * @param status - HTTP status
   * @param render - render the page with the nonce of its script
   */
  protected writePage(ctx: WebContext, status: number, render: (nonce: string) => string): void {
    const nonce = newNonce();
    ctx.writeHead(status, pageHeaders(nonce));
    ctx.write(render(nonce));
  }

  /**
   * Serve a browser operation on its route: called through core, so input validation and the operation authorizers
   * apply as on any transport
   * @param ctx - web context
   * @param operationId - operation
   */
  protected async browserOperation(ctx: WebContext, operationId: string): Promise<void> {
    await callOperation(ctx, operationId);
  }

  /**
   * Query parameter
   * @param ctx - web context
   * @param name - query parameter
   * @returns its value, capped, undefined when absent or not a string
   */
  protected queryParameter(ctx: WebContext, name: string): string | undefined {
    const value = ctx.parameter(name);
    return typeof value === "string" ? value.slice(0, MAX_ECHO) : undefined;
  }

  /**
   * Token endpoint: authorization code, refresh token and device code grants. Accepts form-encoded and JSON bodies;
   * every response, errors included, is JSON and never cached
   * @param ctx - web context
   */
  async token(ctx: WebContext): Promise<void> {
    let status = 200;
    let payload: TokenResponse | { error: string; error_description: string };
    try {
      const body = await this.tokenBody(ctx);
      switch (body.grant_type) {
        case "authorization_code":
          payload = await this.exchangeCode(body);
          break;
        case "refresh_token":
          payload = await this.exchangeRefresh(body, this.addressKey(ctx));
          break;
        case DEVICE_GRANT:
          payload = await this.exchangeDevice(body);
          break;
        case undefined:
          throw new OAuthError("invalid_request", "grant_type is required");
        default:
          throw new OAuthError("unsupported_grant_type", "Unsupported grant_type");
      }
    } catch (err) {
      const oauth = this.toOAuthError(err);
      status = oauth.getResponseCode();
      payload = oauth.toJSON();
    }
    ctx.writeHead(status, TOKEN_HEADERS);
    ctx.write(JSON.stringify(payload));
  }

  /**
   * Convert to o auth error
   * @param err - error raised while serving a token request
   * @returns the RFC 6749 error to send: never an internal message
   */
  protected toOAuthError(err: unknown): OAuthError {
    if (err instanceof OAuthError) return err;
    if (err instanceof InvalidScope) {
      return new OAuthError("invalid_scope", "Requested scope is invalid or exceeds the granted scope");
    }
    if (err instanceof TokenInvalid) return new OAuthError("invalid_grant", "Invalid refresh token");
    if (err instanceof InvalidTarget) {
      return new OAuthError("invalid_target", "Requested resource is invalid or differs from the granted one");
    }
    if (err instanceof WebdaError.ServiceUnavailable) {
      return new OAuthError("temporarily_unavailable", "The server is not configured to answer this request", 503);
    }
    this.log("ERROR", "Token request failed", err);
    return new OAuthError("server_error", "Internal error", 500);
  }

  /**
   * Return the string parameters of a form-encoded or JSON body
   * @param ctx - web context
   * @returns the string parameters of a form-encoded or JSON body
   * @throws OAuthError invalid_request on an unreadable body, another content type or a repeated parameter
   */
  protected async tokenBody(ctx: WebContext): Promise<Record<string, string>> {
    const type = ctx.getHttpContext().getUniqueHeader("content-type", "").split(";")[0].trim().toLowerCase();
    let raw: string;
    try {
      raw = await ctx.getRawInputAsString(MAX_TOKEN_BODY);
    } catch {
      throw new OAuthError("invalid_request", "Unreadable request body");
    }
    const body: Record<string, string> = {};
    if (type === "application/x-www-form-urlencoded") {
      for (const [key, value] of new URLSearchParams(raw)) {
        // RFC 6749 §3.2: request parameters must not be included more than once
        if (Object.prototype.hasOwnProperty.call(body, key)) {
          // RFC 8707: several resources are allowed by the spec, a single one is supported here
          if (key === "resource") throw new OAuthError("invalid_target", "A single resource is supported");
          throw new OAuthError("invalid_request", "Repeated parameter");
        }
        body[key] = value;
      }
      return body;
    }
    if (type === "application/json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new OAuthError("invalid_request", "Malformed JSON body");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new OAuthError("invalid_request", "Body must be a JSON object");
      }
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") body[key] = value;
        // A resource array (or any other non-string) is refused, never taken as absent
        else if (key === "resource" && value !== undefined && value !== null) {
          throw new OAuthError("invalid_target", "A single resource is supported");
        }
      }
      return body;
    }
    throw new OAuthError("invalid_request", "Unsupported content type");
  }

  /**
   * Return the token service
   * @returns the token service
   */
  protected tokenService(): TokenService {
    return useService("TokenService") as TokenService;
  }

  /**
   * Exchange an authorization code (RFC 6749 §4.1.3, PKCE RFC 7636 §4.6).
   *
   * The code is consumed by a compare-and-set on `usedAt` before anything else is checked, so it is exchanged at most
   * once whatever the outcome. A code presented again revokes the family issued from it
   * @param body - token request
   * @returns the tokens
   */
  protected async exchangeCode(body: Record<string, string>): Promise<TokenResponse> {
    const { code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri } = body;
    if (!code || !verifier || !clientId || !redirectUri) {
      throw new OAuthError("invalid_request", "code, code_verifier, client_id and redirect_uri are required");
    }
    const ref = OAuthCode.ref(sha256(code));
    if (!(await ref.exists())) throw invalidCode();
    const stored = await ref.get();
    if (stored.usedAt) {
      await this.codeReused(ref);
      throw invalidCode();
    }
    // Compare-and-set: only one caller moves usedAt from undefined to a value
    try {
      await ref.patch({ usedAt: Date.now() } as any, "usedAt" as any, undefined);
    } catch (err) {
      if (!this.isConditionFailure(err)) throw err;
      await this.codeReused(ref);
      throw invalidCode();
    }
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (
      !(stored.expiresAt > Date.now()) ||
      stored.clientId !== clientId ||
      stored.redirectUri !== redirectUri ||
      !PKCE_VERIFIER.test(verifier) ||
      !sameSecret(challenge, stored.codeChallenge)
    ) {
      throw invalidCode();
    }
    // RFC 8707 §2.2: the resource of the token request, when given, chooses the audience among the consented ones
    // (TokenService refuses another with InvalidTarget); the family stays bound to the authorized one
    const issued = await this.issueTokens(stored.identity, stored.clientId, parseScope(stored.scope), {
      name: stored.name,
      resource: stored.resource ?? undefined,
      resources: stored.resources ?? undefined,
      audience: body.resource
    });
    // Recorded only while the code is not marked reused: a concurrent presentation that marked it first could not
    // see the family, so revoke it here (the tokens are returned but no longer valid)
    try {
      await ref.patch({ family: issued.family } as any, "reusedAt" as any, undefined);
    } catch (err) {
      if (!this.isConditionFailure(err)) throw err;
      await this.tokenService().revokeFamily(issued.family);
    }
    return issued.response;
  }

  /**
   * A used code was presented again: mark it, then revoke the family issued from it once recorded. The exchange that
   * records the family checks the mark afterwards, so the family is revoked whichever runs first
   * @param ref - code reference
   */
  protected async codeReused(ref: ReturnType<typeof OAuthCode.ref>): Promise<void> {
    await ref.patch({ reusedAt: Date.now() } as any);
    const { family } = (await ref.get()) as OAuthCode;
    if (family) await this.tokenService().revokeFamily(family);
  }

  /**
   * Check whether condition failure
   * @param err - error thrown by a conditional write
   * @returns true if the error is a failed write condition
   */
  protected isConditionFailure(err: any): boolean {
    return /condition/i.test(`${err?.name} ${err?.message}`);
  }

  /**
   * Refresh token grant (RFC 6749 §6): rotation, reuse detection, client binding and narrowing are done by
   * TokenService. The client is looked up once its token is found: a request without one causes none to the address
   * it names
   * @param body - token request
   * @param address - rate limit key of the address asking
   * @returns the tokens, with the rotated refresh token while `offline_access` is kept
   */
  protected async exchangeRefresh(body: Record<string, string>, address: string): Promise<TokenResponse> {
    const { refresh_token: refreshToken, client_id: clientId } = body;
    if (!refreshToken || !clientId) throw new OAuthError("invalid_request", "refresh_token and client_id are required");
    // An unknown client the server registered or listed is told so whatever its token: it can register again
    if (this.clients.isDocument(clientId) && !(await this.refreshFamily(refreshToken, clientId))) {
      throw new TokenInvalid();
    }
    const client = await this.clients.getForRefresh(clientId, address);
    if (!client) throw new OAuthError("invalid_client", "Unknown client", 401);
    let requested: Scope | undefined;
    if (body.scope !== undefined) {
      if (body.scope.length > MAX_SCOPE) throw new InvalidScope("Scope is too long");
      requested = parseScope(body.scope);
      if (!operationGlobs(requested).length) throw new InvalidScope("No operation requested");
    }
    const tokens = await this.tokenService().refresh(refreshToken, {
      clientId,
      scope: requested,
      resource: body.resource,
      issuer: this.tokenIssuer(),
      maxAge: client.maxSessionAge
    });
    if (clientId.startsWith(REGISTERED_PREFIX)) await this.touchRegisteredClient(clientId);
    return this.tokenResponse(tokens, tokens.scope ?? []);
  }

  /**
   * Device code grant (RFC 8628 §3.4, §3.5). The approved code is consumed by a compare-and-set of its status, so it
   * yields tokens once
   * @param body - token request
   * @returns the tokens
   */
  protected async exchangeDevice(body: Record<string, string>): Promise<TokenResponse> {
    const { device_code: deviceCode, client_id: clientId } = body;
    if (!deviceCode || !clientId) throw new OAuthError("invalid_request", "device_code and client_id are required");
    if (!(await this.deviceClient(clientId))) {
      throw new OAuthError("unauthorized_client", "The client may not use the device authorization grant");
    }
    const invalid = () => new OAuthError("invalid_grant", "Invalid device code");
    const parts = splitDeviceCode(deviceCode);
    if (!parts) throw invalid();
    const ref = OAuthDeviceCode.ref(parts.userCode);
    if (!(await ref.exists())) throw invalid();
    const stored = await ref.get();
    if (stored.clientId !== clientId || !sameSecret(sha256(parts.secret), stored.secretHash)) throw invalid();
    const now = Date.now();
    if (!(stored.expiresAt > now)) throw new OAuthError("expired_token", "The device code has expired");
    if (stored.status === "consumed") throw invalid();
    if (stored.lastPolledAt && now - stored.lastPolledAt < stored.interval * 1000) {
      await ref.patch({ interval: stored.interval + 5, lastPolledAt: now } as any);
      throw new OAuthError("slow_down", "Polling too fast");
    }
    await ref.patch({ lastPolledAt: now } as any);
    switch (stored.status) {
      case "pending":
        throw new OAuthError("authorization_pending", "The user has not decided yet");
      case "denied":
        await ref.delete();
        throw new OAuthError("access_denied", "The user denied the authorization");
      case "approved":
        break;
      default:
        throw invalid();
    }
    // Compare-and-set: only one poll moves the status from approved to consumed
    try {
      await ref.patch({ status: "consumed" } as any, "status" as any, "approved");
    } catch (err) {
      if (!this.isConditionFailure(err) && (await ref.exists())) throw err;
      throw invalid();
    }
    const issued = await this.issueTokens(stored.identity!, stored.clientId, parseScope(stored.grantedScope!), {
      name: stored.name,
      resources: stored.resources ?? undefined
    });
    return issued.response;
  }

  /**
   * Return the client when it is a configured client allowed to use the device flow. Never fetches a metadata
   * @param clientId - client_id
   * @returns the client when it is a configured client allowed to use the device flow. Never fetches a metadata
   * document: such clients never get the device flow
   */
  protected async deviceClient(clientId: string | undefined): Promise<OAuthClient | undefined> {
    if (typeof clientId !== "string" || !Object.prototype.hasOwnProperty.call(this.parameters.clients, clientId)) {
      return undefined;
    }
    const client = await this.clients.get(clientId);
    return client?.deviceFlow === true ? client : undefined;
  }

  /**
   * Issue the tokens of a new family for a consented identity, unless the user revoked the tokens or changed the
   * password since the consent
   * @param identity - identity captured at consent
   * @param clientId - client
   * @param scope - granted scope
   * @param options - issue options
   * @param options.name - display name of the family
   * @param options.resource - resource the tokens are bound to (RFC 8707), none by default
   * @param options.resources - other resources the family may mint access tokens for (RFC 8707 §2.2)
   * @param options.audience - audience of this access token when it is one of `resources`
   * @returns the family and the response
   * @throws OAuthError `invalid_grant` when the consent does not hold any more, or its user was deleted
   */
  protected async issueTokens(
    identity: GrantIdentity,
    clientId: string,
    scope: Scope,
    options: { name?: string; resource?: string; resources?: string[]; audience?: string } = {}
  ): Promise<{ family: string; response: TokenResponse }> {
    const session = new Session();
    session.login(identity.userId, identity.identId, {
      provider: identity.provider,
      amr: identity.amr,
      mfa: identity.mfa,
      mfaAt: identity.mfaAt,
      mfaVerifications: identity.mfaVerifications
    });
    // The exchange of a code is not a login
    session.authAt = identity.authAt;
    session.hadUser = identity.hadUser;
    if (await isUserGone(session)) {
      throw new OAuthError("invalid_grant", "The user does not exist anymore");
    }
    const tokens = await this.tokenService().issue(session, undefined, {
      clientId,
      scope,
      ...options,
      issuer: this.tokenIssuer(),
      accessTtl: this.parameters.accessTtl,
      refreshTtl: this.parameters.refreshTtl
    });
    // Checked once the tokens are stored: a revocation either finds them or is seen here
    let revoked = true;
    try {
      revoked = await this.tokenService().isGrantRevoked(identity.userId, identity.consentedAt, identity.authAt);
    } finally {
      if (revoked) await this.tokenService().revokeFamily(tokens.family);
    }
    if (revoked) throw new OAuthError("invalid_grant", "The authorization was revoked");
    if (clientId.startsWith(REGISTERED_PREFIX)) await this.touchRegisteredClient(clientId);
    this.clients.keep(clientId);
    return { family: tokens.family, response: await this.tokenResponse(tokens, scope) };
  }

  /**
   * A registered client was used: extend its lifetime to the idle TTL
   * @param clientId - `dcr_` client_id
   */
  protected async touchRegisteredClient(clientId: string): Promise<void> {
    const now = Date.now();
    const ref = OAuthRegisteredClient.ref(clientId);
    try {
      await ref.patch({ lastUsedAt: now, expiresAt: now + this.parameters.registrationIdleTtl * 1000 } as any);
    } catch (err) {
      // Deleted concurrently (swept): nothing to extend
      if (await ref.exists()) throw err;
    }
  }

  /**
   * Return the response; without `offline_access` the refresh token is withheld and made unusable
   * @param tokens - issued tokens
   * @param scope - granted scope
   * @returns the response; without `offline_access` the refresh token is withheld and made unusable
   */
  protected async tokenResponse(tokens: IssuedTokens, scope: Scope): Promise<TokenResponse> {
    const offline = scope.includes(OFFLINE_ACCESS);
    if (!offline) {
      // Expired rather than revoked: the record still tells a later revocation how long its access token lives
      await RefreshToken.ref({ hash: sha256(tokens.refreshToken) } as any).patch({ expiresAt: Date.now() - 1 } as any);
    }
    return {
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      scope: formatScope(scope),
      ...(offline ? { refresh_token: tokens.refreshToken } : {})
    };
  }

  /**
   * Revocation endpoint (RFC 7009): a refresh or access token issued to the client revokes its whole family, whatever
   * became of the client. Any other token, unknown, invalid or issued to another client, is ignored with the same `200`
   * response
   * @param ctx - web context
   */
  async revoke(ctx: WebContext): Promise<void> {
    let status = 200;
    let payload: { error: string; error_description: string } | undefined;
    try {
      const { token, client_id: clientId } = await this.tokenBody(ctx);
      if (!token || !clientId) throw new OAuthError("invalid_request", "token and client_id are required");
      // token_type_hint is only an optimization (RFC 7009 §2.1): both kinds are always tried
      const family =
        (await this.refreshFamily(token, clientId)) ?? (await this.accessFamily(token, clientId, this.issuer(ctx)));
      if (family) await this.tokenService().revokeFamily(family);
    } catch (err) {
      const oauth = this.toOAuthError(err);
      status = oauth.getResponseCode();
      payload = oauth.toJSON();
    }
    ctx.writeHead(status, TOKEN_HEADERS);
    if (payload) ctx.write(JSON.stringify(payload));
  }

  /**
   * Refresh family
   * @param token - presented token
   * @param clientId - authenticated client
   * @returns the family of the refresh token, when it is one issued to the client
   */
  protected async refreshFamily(token: string, clientId: string): Promise<string | undefined> {
    const ref = RefreshToken.ref({ hash: sha256(token) } as any);
    if (!(await ref.exists())) return undefined;
    const stored = await ref.get();
    return stored.clientId === clientId ? stored.family : undefined;
  }

  /**
   * Return the family of the access token, when it is a valid one issued to the client, bound to no resource or to
   * @param token - presented token
   * @param clientId - authenticated client
   * @param issuer - issuer, origin of the protected resources
   * @returns the family of the access token, when it is a valid one issued to the client, bound to no resource or to
   * a registered one
   */
  protected async accessFamily(token: string, clientId: string, issuer: string): Promise<string | undefined> {
    const claims = await this.tokenService().verifyAccess(token, {
      audience: [ACCESS_AUDIENCE, ...resolveProtectedResources(issuer)]
    });
    return claims?.client_id === clientId ? claims.fam : undefined;
  }

  /**
   * Return the user managing their connected apps
   * @returns the user managing their connected apps
   * @throws Unauthorized without a logged-in session, or with a delegated (scoped) token
   */
  protected connectedAppsUser(): string {
    const session = useContext<WebContext>().getSession();
    // A delegated token cannot list or revoke the other delegations of its user
    if (!session?.isLogged() || session.scopes !== undefined) throw new WebdaError.Unauthorized("Login required");
    return session.userId!;
  }

  /**
   * Connected apps of the user: the live refresh families issued to OAuth clients
   * @returns the current token of each live family
   */
  @Operation({ id: "OAuth.Sessions", rest: { method: "get", path: "oauth/sessions" } })
  async sessions(): Promise<ConnectedSession[]> {
    const userId = this.connectedAppsUser();
    return runAsSystem(async () => {
      const sessions: ConnectedSession[] = [];
      // Families without offline_access have an expired, not revoked, record: they are not live sessions; a token
      // retired by a replay of its predecessor (TokenService grace) is not the family's live one either
      for await (const token of RefreshToken.iterate(
        "userId = ? AND clientId IS NOT NULL AND revokedAt IS NULL AND rotatedAt IS NULL AND retiredAt IS NULL AND expiresAt > ?",
        [userId, Date.now()]
      )) {
        sessions.push({
          family: token.family,
          clientId: token.clientId!,
          name: token.name,
          scope: token.scope,
          createdAt: token.createdAt,
          lastUsedAt: token.lastUsedAt
        });
      }
      return sessions;
    });
  }

  /**
   * Remembered consents of the user
   * @returns the unexpired grants
   */
  @Operation({ id: "OAuth.Grants", rest: { method: "get", path: "oauth/grants" } })
  async grants(): Promise<RememberedGrant[]> {
    const userId = this.connectedAppsUser();
    return runAsSystem(async () => {
      const grants: RememberedGrant[] = [];
      for await (const grant of OAuthGrant.iterate("userId = ? AND expiresAt > ?", [userId, Date.now()])) {
        const { clientId, scope, createdAt, lastUsedAt, expiresAt } = grant;
        grants.push({ clientId, scope, createdAt, lastUsedAt, expiresAt });
      }
      return grants;
    });
  }

  /**
   * Revoke a refresh family of the user, or every family of the user for a client and its remembered consent. A
   * family of another user is ignored
   * @param family - family to revoke
   * @param clientId - client whose families are revoked
   */
  @Operation({ id: "OAuth.Revoke", rest: { method: "post", path: "oauth/revoke-session" } })
  async revokeSession(family?: string, clientId?: string): Promise<void> {
    const userId = this.connectedAppsUser();
    const hasFamily = typeof family === "string" && family !== "";
    const hasClient = typeof clientId === "string" && clientId !== "";
    if (!hasFamily && !hasClient) throw new WebdaError.BadRequest("family or clientId is required");
    await runAsSystem(async () => {
      const families = new Set<string>();
      if (hasFamily) {
        for await (const _ of RefreshToken.iterate("family = ? AND userId = ? LIMIT 1", [family, userId])) {
          families.add(family!);
        }
      }
      if (hasClient) {
        // Expired records too: a family without offline_access still has live access tokens
        for await (const token of RefreshToken.iterate("userId = ? AND clientId = ? AND revokedAt IS NULL", [
          userId,
          clientId
        ])) {
          families.add(token.family);
        }
        await this.forgetGrant(userId, clientId!);
      }
      for (const f of families) await this.tokenService().revokeFamily(f);
    });
  }

  /**
   * Forget the remembered consent of the user for a client: the issued tokens stay valid
   * @param clientId - client
   */
  @Operation({ id: "OAuth.Forget", rest: { method: "post", path: "oauth/forget" } })
  async forget(clientId: string): Promise<void> {
    const userId = this.connectedAppsUser();
    if (typeof clientId !== "string" || !clientId) throw new WebdaError.BadRequest("clientId is required");
    await runAsSystem(() => this.forgetGrant(userId, clientId));
  }

  /**
   * Perform forget grant
   * @param userId - user
   * @param clientId - client
   */
  protected async forgetGrant(userId: string, clientId: string): Promise<void> {
    const ref = OAuthGrant.ref(`${userId}:${clientId}`);
    if (await ref.exists()) await ref.delete();
  }

  /**
   * Device authorization endpoint (RFC 8628 §3.1, §3.2): `client_id`, `scope?`, `hostname?`. Every response, errors
   * included, is JSON and never cached.
   *
   * Rate limited: 20 requests per client IP in 10 minutes, then `429` with `{"error": "slow_down"}`
   * @param ctx - web context
   */
  async deviceAuthorization(ctx: WebContext): Promise<void> {
    let status = 200;
    let payload: Record<string, string | number>;
    try {
      // Unauthenticated and storing a device code: rate limited per client IP
      const key = this.addressKey(ctx);
      const now = Date.now();
      if (countAttempts(this.deviceRequests, key, now, LOOKUP_WINDOW) >= DEVICE_AUTHORIZATION_IP_LIMIT) {
        throw new OAuthError("slow_down", "Too many device authorization requests", 429);
      }
      recordAttempt(this.deviceRequests, [key], now);
      const body = await this.tokenBody(ctx);
      const client = await this.deviceClient(body.client_id);
      if (!client) throw new OAuthError("unauthorized_client", "The client may not use the device authorization grant");
      const scope = this.requestedScope(client, body.scope);
      // Bound to no resource; the client configuration may allow others
      const { resources } = this.resolveResources(ctx, client, []);
      const secret = randomToken(32);
      const ttl = this.parameters.deviceCodeTtl;
      const userCode = await this.createDeviceCode({
        secretHash: sha256(secret),
        clientId: client.id,
        requestedScope: formatScope(scope),
        status: "pending",
        hostname: this.cleanHostname(body.hostname),
        requestIp: ctx.getHttpContext()?.getClientIp(),
        createdAt: now,
        resources,
        expiresAt: Date.now() + ttl * 1000,
        interval: this.parameters.devicePollInterval
      });
      const formatted = formatUserCode(userCode);
      payload = {
        device_code: `${userCode}.${secret}`,
        user_code: formatted,
        // No verification_uri_complete: the user types the code read on the device, a link never carries it
        verification_uri: this.pageUrl(ctx, "device"),
        expires_in: ttl,
        interval: this.parameters.devicePollInterval
      };
    } catch (err) {
      const oauth = this.toOAuthError(err);
      status = oauth.getResponseCode();
      payload = oauth.toJSON();
    }
    ctx.writeHead(status, TOKEN_HEADERS);
    ctx.write(JSON.stringify(payload));
  }

  /**
   * Return a random user code
   * @returns a random user code
   */
  protected newUserCode(): string {
    return generateUserCode();
  }

  /**
   * Store a device code under a free user code: a drawn code already taken is drawn again, a bounded number of times
   * @param data - the device code but its user code
   * @returns the user code
   */
  protected async createDeviceCode(data: Omit<Partial<OAuthDeviceCode>, "userCode">): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const userCode = this.newUserCode();
      try {
        await OAuthDeviceCode.create({ ...data, userCode } as any);
        return userCode;
      } catch (err) {
        // The create failed on an existing record: draw again
        if (attempt >= USER_CODE_ATTEMPTS || !(await OAuthDeviceCode.ref(userCode).exists())) throw err;
      }
    }
  }

  /**
   * Bind a device code typed by the user to the browser: the pending request then goes through the consent page, which
   * is never skipped for the device flow.
   *
   * Rate limited on failures: 5 per browser session and 20 per client IP in 10 minutes. Every failure (malformed,
   * unknown, expired or already decided code) is the same `404`
   * @param userCode - code displayed by the device, case, spaces and dashes ignored
   * @returns the consent page
   */
  @Operation({ id: "OAuth.Device.Lookup", hidden: true })
  async deviceLookup(userCode: string): Promise<{ redirect: string }> {
    const ctx = useContext<WebContext>();
    const session = ctx.getSession();
    // A bearer (scoped) session cannot consent: consent comes from a browser session
    if (!session?.isLogged() || session.scopes !== undefined) throw new WebdaError.Unauthorized("Login required");
    const keys = [`session:${session.uuid ?? `user:${session.userId}`}`, this.addressKey(ctx)];
    const now = Date.now();
    if (
      this.countLookupFailures(keys[0], now) >= LOOKUP_SESSION_FAILURES ||
      this.countLookupFailures(keys[1], now) >= LOOKUP_IP_FAILURES
    ) {
      throw new WebdaError.TooManyRequests("Too many attempts");
    }
    // Counted before the lookup, so concurrent attempts are all counted; withdrawn on success
    this.recordLookupFailure(keys, now);
    const code = normalizeUserCode(userCode);
    let device: ReadOnly<OAuthDeviceCode> | undefined;
    if (code) {
      const ref = OAuthDeviceCode.ref(code);
      device = (await ref.exists()) ? await ref.get() : undefined;
    }
    if (!device || device.status !== "pending" || !(device.expiresAt > Date.now())) {
      throw new WebdaError.NotFound("Unknown or expired code");
    }
    this.withdrawLookupFailure(keys, now);
    const pending: PendingRequest = {
      flow: "device",
      clientId: device.clientId,
      scope: device.requestedScope,
      hostname: device.hostname,
      resources: device.resources ?? undefined,
      userCode: device.userCode,
      userId: session.userId,
      csrf: randomToken(24),
      expires: Math.min(Date.now() + PENDING_TTL * 1000, device.expiresAt)
    };
    if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
      throw new WebdaError.BadRequest("Authorization request is too large");
    }
    return { redirect: this.pageUrl(ctx, "consent") };
  }

  /**
   * Count lookup failures
   * @param key - rate limit key
   * @param now - current time
   * @returns failed lookups of the key in the window
   */
  protected countLookupFailures(key: string, now: number): number {
    return countAttempts(this.lookupFailures, key, now, LOOKUP_WINDOW);
  }

  /**
   * Record lookup failure
   * @param keys - rate limit keys
   * @param now - time of the failure
   */
  protected recordLookupFailure(keys: string[], now: number): void {
    recordAttempt(this.lookupFailures, keys, now);
  }

  /**
   * Perform withdraw lookup failure
   * @param keys - rate limit keys
   * @param time - time of the failure recorded for the attempt
   */
  protected withdrawLookupFailure(keys: string[], time: number): void {
    for (const key of keys) {
      const times = this.lookupFailures.get(key);
      const index = times?.lastIndexOf(time) ?? -1;
      if (index >= 0) times!.splice(index, 1);
    }
  }

  /**
   * Forget the failed lookups out of the window
   * @param now - current time
   */
  protected pruneLookupFailures(now: number): void {
    for (const attempts of [this.lookupFailures, this.deviceRequests]) {
      for (const key of [...attempts.keys()]) countAttempts(attempts, key, now, LOOKUP_WINDOW);
    }
    const window = this.parameters.registrationRateWindow * 1000;
    for (const key of [...this.registrationRequests.keys()]) {
      countAttempts(this.registrationRequests, key, now, window);
    }
    this.clients.prune(now);
  }

  /**
   * Built-in consent page: renders OAuth.Consent.Get, sends OAuth.Consent.Decide
   * @param ctx - web context
   */
  async consentPage(ctx: WebContext): Promise<void> {
    if (!this.checkAddress(ctx)) return;
    const login = this.loginLocation(this.pageUrl(ctx, "consent"), true);
    this.writePage(ctx, 200, nonce => consentHtml(this.pendingPath(ctx), nonce, login));
  }

  /**
   * Built-in device code entry page: sends OAuth.Device.Lookup, which needs a signed-in browser. A signed-out browser
   * goes to the configured login page first, which brings it back here. The code is always typed by the user: the
   * page takes none from its URL
   * @param ctx - web context
   * @returns once the response is written
   */
  async devicePage(ctx: WebContext): Promise<void> {
    if (!this.checkAddress(ctx)) return;
    const session = ctx.getSession();
    if (!session?.isLogged() || session.scopes !== undefined) {
      const back = `${this.issuer(ctx)}${this.parameters.url}/device`;
      return this.redirect(ctx, this.loginLocation(back));
    }
    this.writePage(ctx, 200, nonce => deviceHtml(this.pendingPath(ctx), nonce));
  }

  /**
   * Built-in result page
   * @param ctx - web context
   */
  async resultPage(ctx: WebContext): Promise<void> {
    const status = this.queryParameter(ctx, "status") ?? "error";
    this.writePage(ctx, 200, () => resultHtml(status, this.queryParameter(ctx, "error")));
  }
}
