import {
  type HttpMethodType,
  type IssuedTokens,
  Operation,
  OperationIdTransport,
  type OperationRule,
  RefreshToken,
  runAsSystem,
  type Scope,
  Service,
  ServiceParameters,
  Session,
  type TokenService,
  useCore,
  useCrypto,
  useDynamicService,
  type WebContext,
  WebdaError
} from "@webda/core";
import type { ReadOnly } from "@webda/core";
import { ClientRegistry, rateLimitKey } from "./clients.js";
import { OAuthError } from "./errors.js";
import { type GrantIdentity, OAuthCode, OAuthDeviceCode, OAuthGrant, OAuthRegisteredClient } from "./models.model.js";
import { type OAuthClient, OAuthServerParameters } from "./parameters.js";
import { type PendingRequest } from "./pending.js";
import {
  AUTHORIZE_PARAMS,
  BROWSER_OPERATIONS,
  type ConnectedSession,
  type ConsentRequest,
  isResourceUri,
  type RememberedGrant,
  SWEEP_BATCH,
  type TokenResponse,
  trustedOrigin
} from "./server/types.js";
import * as authorizeMod from "./server/authorize.js";
import * as consentMod from "./server/consent.js";
import * as tokensMod from "./server/tokens.js";
import * as deviceMod from "./server/device.js";

export {
  DEVICE_GRANT,
  PENDING_COOKIE,
  trustedOrigin,
  type ConnectedSession,
  type ConsentRequest,
  type RememberedGrant,
  type TokenResponse
} from "./server/types.js";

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
    await authorizeMod.metadata.call(this, ctx);
  }

  /**
   * Return true when dynamic client registration is open: configured, or a protected resource is registered
   * @returns true when dynamic client registration is open: configured, or a protected resource is registered
   */
  protected registrationOpen(): boolean {
    return authorizeMod.registrationOpen.call(this);
  }

  /**
   * Return the requested scope tokens the server advertises, undefined when none
   * @param requested - scope string of a registration
   * @returns the requested scope tokens the server advertises, undefined when none
   */
  protected supportedScope(requested: string): string | undefined {
    return authorizeMod.supportedScope.call(this, requested);
  }

  /**
   * Dynamic client registration endpoint (RFC 7591): public clients only, rate limited per client IPv4 address or
   * IPv6 /64 prefix. `404` when registration is off
   * @param ctx - web context
   */
  async register(ctx: WebContext): Promise<void> {
    await authorizeMod.register.call(this, ctx);
  }

  /**
   * Return the operations a delegated token may be granted: all but the OAuth operations, which manage consent
   * @returns the operations a delegated token may be granted: all but the OAuth operations, which manage consent
   * and only serve browser sessions
   */
  protected delegableOperations(): string[] {
    return authorizeMod.delegableOperations.call(this);
  }

  /** @override The scopes of the static clients: the ones of the registered clients are only known at runtime */
  getOperationRules(): OperationRule[] {
    return authorizeMod.getOperationRules.call(this);
  }

  /**
   * Return advertised scopes: configured, or `
   * @returns advertised scopes: configured, or `*`, the top-level operation groups and `offline_access`
   */
  protected scopesSupported(): string[] {
    return authorizeMod.scopesSupported.call(this);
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
    await authorizeMod.authorize.call(this, ctx);
  }

  /**
   * Whether a session can authorize a client: a bearer (scoped) or MFA-pending session cannot, consent comes from a
   * browser session
   * @param session - session of the request
   * @returns true for a user logged in with a browser session
   */
  protected isBrowserSession(session: Session | undefined): session is Session {
    return authorizeMod.isBrowserSession.call(this, session);
  }

  /**
   * Whether the login of a session answers what a request asked with `prompt` and `max_age`
   * @param session - browser session
   * @param pending - pending request
   * @returns false when the user must log in again; a session whose login has no known time does not answer
   */
  protected isLoginRecent(session: Session, pending: PendingRequest): boolean {
    return authorizeMod.isLoginRecent.call(this, session, pending);
  }

  /**
   * Address of the login page of the application
   * @param back - where the page sends the user back
   * @param again - ask the page for a new login, even of a user already logged in: `prompt=login`
   * @returns the address
   */
  protected loginLocation(back: string, again: boolean = false): string {
    return authorizeMod.loginLocation.call(this, back, again);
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
    return authorizeMod.mayRedirectError.call(this, ctx, client, redirectUri, silent);
  }

  /**
   * Whether a client is one of the configuration
   * @param client - client
   * @returns false for a registered or a metadata document client, that nobody checked
   */
  protected isConfigured(client: OAuthClient): boolean {
    return authorizeMod.isConfigured.call(this, client);
  }

  /**
   * Whether a user accepted a client and did not revoke it since
   * @param userId - user
   * @param clientId - client
   * @returns true with a remembered consent, or a token issued to the client that was not revoked
   */
  protected async hasAccepted(userId: string, clientId: string): Promise<boolean> {
    return authorizeMod.hasAccepted.call(this, userId, clientId);
  }

  /**
   * Scope of an authorization request
   * @param client - requesting client
   * @param raw - `scope` parameter, the client default scope when absent
   * @returns the parsed scope
   * @throws InvalidScope when too long, malformed, beyond the client allowed scope or without any operation
   */
  protected requestedScope(client: OAuthClient, raw: string | undefined): Scope {
    return authorizeMod.requestedScope.call(this, client, raw);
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
    return authorizeMod.resolveResource.call(this, ctx, client, requested);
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
    return authorizeMod.resolveResources.call(this, ctx, client, requested);
  }

  /**
   * Grant resources
   * @param pending - pending request
   * @returns the resources of its grant: the bound one first, then the others
   */
  protected grantResources(pending: PendingRequest): string[] {
    return authorizeMod.grantResources.call(this, pending);
  }

  /**
   * Check whether remote resource
   * @param ctx - web context
   * @param resource - resource of a request
   * @returns true for a resource of another application (`resources`): its operations and their permissions are not
   * known here
   */
  protected isRemoteResource(ctx: WebContext, resource: string | undefined): boolean {
    return authorizeMod.isRemoteResource.call(this, ctx, resource);
  }

  /**
   * Scope entries offered for a resource of another application: the requested globs as they are, the remote
   * application enforcing its own permissions
   * @param requested - requested scope
   * @returns the requested entries but `offline_access`
   */
  protected remoteEntries(requested: Scope): string[] {
    return authorizeMod.remoteEntries.call(this, requested);
  }

  /**
   * Remembered consent of a user for a client
   * @param userId - user
   * @param clientId - client
   * @returns the remembered scope, undefined when none, expired or when remembering consent is disabled
   */
  protected async rememberedScope(userId: string, clientId: string): Promise<Scope | undefined> {
    return authorizeMod.rememberedScope.call(this, userId, clientId);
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
    return authorizeMod.rememberedCovers.call(this, ctx, remembered, requested);
  }

  /**
   * Record the use of a remembered consent
   * @param userId - user
   * @param clientId - client
   */
  protected async touchGrant(userId: string, clientId: string): Promise<void> {
    await authorizeMod.touchGrant.call(this, userId, clientId);
  }

  /**
   * Clean hostname
   * @param hostname - untrusted hostname shown on the consent page
   * @returns the hostname without control or format (bidi, zero-width) characters, capped; undefined when empty
   */
  protected cleanHostname(hostname: string | undefined): string | undefined {
    return authorizeMod.cleanHostname.call(this, hostname);
  }

  /**
   * Pending consent request of the browser
   * @returns the request to display
   */
  @Operation({ id: "OAuth.Consent.Get", hidden: true })
  async consentGet(): Promise<ConsentRequest> {
    return consentMod.consentGet.call(this);
  }

  /**
   * What the server recorded of a device authorization request
   * @param userCode - user code of the pending request
   * @returns the code as the device displays it, the address and the time of the request
   */
  protected async deviceFacts(userCode: string): Promise<ConsentRequest["device"]> {
    return consentMod.deviceFacts.call(this, userCode);
  }

  /**
   * Return the host publishing a metadata document client, undefined for the others
   * @param client - requesting client
   * @param redirectUri - redirect URI of the pending request
   * @returns the host publishing a metadata document client, undefined for the others
   */
  protected metadataHost(client: OAuthClient, redirectUri?: string): string | undefined {
    return consentMod.metadataHost.call(this, client, redirectUri);
  }

  /**
   * Return where an unverified client redirects: its host, or "local application" for loopback and private-use
   * @param redirectUri - redirect URI of the pending request
   * @returns where an unverified client redirects: its host, or "local application" for loopback and private-use
   * scheme redirects
   */
  protected redirectHost(redirectUri: string | undefined): string | undefined {
    return consentMod.redirectHost.call(this, redirectUri);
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
    return consentMod.consentDecide.call(this, allow, operations, csrf, remember);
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
    return consentMod.requirePending.call(this, ctx);
  }

  /**
   * Clear pending
   * @param ctx - web context
   */
  protected async clearPending(ctx: WebContext): Promise<void> {
    await consentMod.clearPending.call(this, ctx);
  }

  /**
   * Return the requested operations the user can call, in registration order
   * @param ctx - web context of the user
   * @param requested - requested scope
   * @returns the requested operations the user can call, in registration order
   */
  protected async callableOperations(ctx: WebContext, requested: Scope): Promise<string[]> {
    return consentMod.callableOperations.call(this, ctx, requested);
  }

  /**
   * Remember the consent of a user for a client, adding to the previous one when still valid
   * @param userId - user
   * @param clientId - client
   * @param scope - granted scope
   */
  protected async remember(userId: string, clientId: string, scope: Scope): Promise<void> {
    await consentMod.remember.call(this, userId, clientId, scope);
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
    return consentMod.codeRedirect.call(this, ctx, pending, identity, scope);
  }

  /**
   * Issue an authorization code for an approved request and redirect to the client
   * @param ctx - web context
   * @param pending - pending request
   * @param scope - granted scope
   */
  protected async approveCode(ctx: WebContext, pending: PendingRequest, scope: Scope): Promise<void> {
    await consentMod.approveCode.call(this, ctx, pending, scope);
  }

  /**
   * Create an authorization code, stored hashed
   * @param pending - pending request
   * @param identity - identity of the user
   * @param scope - granted scope
   * @returns the code
   */
  protected async issueCode(pending: PendingRequest, identity: GrantIdentity, scope: Scope): Promise<string> {
    return consentMod.issueCode.call(this, pending, identity, scope);
  }

  /**
   * Return display name of the refresh family, e.g. "Webda CLI on remi-mbp"
   * @param pending - approved request
   * @returns display name of the refresh family, e.g. "Webda CLI on remi-mbp"
   */
  protected async familyName(pending: PendingRequest): Promise<string> {
    return consentMod.familyName.call(this, pending);
  }

  /**
   * Approve a pending device authorization: compare-and-set of its status from `pending`, so a code is decided once
   * @param pending - pending request
   * @param identity - identity of the user
   * @param scope - granted scope
   * @throws BadRequest when the device code is gone, expired or already decided
   */
  protected async approveDevice(pending: PendingRequest, identity: GrantIdentity, scope: Scope): Promise<void> {
    await consentMod.approveDevice.call(this, pending, identity, scope);
  }

  /**
   * Deny a pending device authorization; a device code gone, expired or already decided is left as it is
   * @param pending - pending request
   */
  protected async denyDevice(pending: PendingRequest): Promise<void> {
    await consentMod.denyDevice.call(this, pending);
  }

  /**
   * Return false when the device code is gone, expired, of another client or no longer pending
   * @param pending - pending device request
   * @param update - decision
   * @returns false when the device code is gone, expired, of another client or no longer pending
   */
  protected async decideDevice(pending: PendingRequest, update: Partial<OAuthDeviceCode>): Promise<boolean> {
    return consentMod.decideDevice.call(this, pending, update);
  }

  /**
   * Redirect without caching
   * @param ctx - web context
   * @param url - target
   */
  protected redirect(ctx: WebContext, url: string): void {
    consentMod.redirect.call(this, ctx, url);
  }

  /**
   * Redirect to a validated URI with extra query parameters, keeping its own
   * @param ctx - web context
   * @param uri - validated redirect URI
   * @param params - parameters, undefined values are skipped
   */
  protected redirectWith(ctx: WebContext, uri: string, params: Record<string, string | undefined>): void {
    consentMod.redirectWith.call(this, ctx, uri, params);
  }

  /**
   * Check that the server has a public URL for the address of a page request; otherwise render a page telling the
   * user, and log the reason for the administrator
   * @param ctx - web context
   * @returns false when the response is written
   */
  protected checkAddress(ctx: WebContext): boolean {
    return consentMod.checkAddress.call(this, ctx);
  }

  /**
   * Render an error to the browser, without redirecting
   * @param ctx - web context
   * @param status - HTTP status
   * @param message - message, never derived from the request
   */
  protected errorPage(ctx: WebContext, status: number, message: string): void {
    consentMod.errorPage.call(this, ctx, status, message);
  }

  /**
   * Write a built-in page: not cached, not framed, only its nonce-bound script runs
   * @param ctx - web context
   * @param status - HTTP status
   * @param render - render the page with the nonce of its script
   */
  protected writePage(ctx: WebContext, status: number, render: (nonce: string) => string): void {
    consentMod.writePage.call(this, ctx, status, render);
  }

  /**
   * Serve a browser operation on its route: called through core, so input validation and the operation authorizers
   * apply as on any transport
   * @param ctx - web context
   * @param operationId - operation
   */
  protected async browserOperation(ctx: WebContext, operationId: string): Promise<void> {
    await consentMod.browserOperation.call(this, ctx, operationId);
  }

  /**
   * Query parameter
   * @param ctx - web context
   * @param name - query parameter
   * @returns its value, capped, undefined when absent or not a string
   */
  protected queryParameter(ctx: WebContext, name: string): string | undefined {
    return consentMod.queryParameter.call(this, ctx, name);
  }

  /**
   * Token endpoint: authorization code, refresh token and device code grants. Accepts form-encoded and JSON bodies;
   * every response, errors included, is JSON and never cached
   * @param ctx - web context
   */
  async token(ctx: WebContext): Promise<void> {
    await tokensMod.token.call(this, ctx);
  }

  /**
   * Convert to o auth error
   * @param err - error raised while serving a token request
   * @returns the RFC 6749 error to send: never an internal message
   */
  protected toOAuthError(err: unknown): OAuthError {
    return tokensMod.toOAuthError.call(this, err);
  }

  /**
   * Return the string parameters of a form-encoded or JSON body
   * @param ctx - web context
   * @returns the string parameters of a form-encoded or JSON body
   * @throws OAuthError invalid_request on an unreadable body, another content type or a repeated parameter
   */
  protected async tokenBody(ctx: WebContext): Promise<Record<string, string>> {
    return tokensMod.tokenBody.call(this, ctx);
  }

  /**
   * Return the token service
   * @returns the token service
   */
  protected tokenService(): TokenService {
    return tokensMod.tokenService.call(this);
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
    return tokensMod.exchangeCode.call(this, body);
  }

  /**
   * A used code was presented again: mark it, then revoke the family issued from it once recorded. The exchange that
   * records the family checks the mark afterwards, so the family is revoked whichever runs first
   * @param ref - code reference
   */
  protected async codeReused(ref: ReturnType<typeof OAuthCode.ref>): Promise<void> {
    await tokensMod.codeReused.call(this, ref);
  }

  /**
   * Check whether condition failure
   * @param err - error thrown by a conditional write
   * @returns true if the error is a failed write condition
   */
  protected isConditionFailure(err: any): boolean {
    return tokensMod.isConditionFailure.call(this, err);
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
    return tokensMod.exchangeRefresh.call(this, body, address);
  }

  /**
   * Device code grant (RFC 8628 §3.4, §3.5). The approved code is consumed by a compare-and-set of its status, so it
   * yields tokens once
   * @param body - token request
   * @returns the tokens
   */
  protected async exchangeDevice(body: Record<string, string>): Promise<TokenResponse> {
    return tokensMod.exchangeDevice.call(this, body);
  }

  /**
   * Return the client when it is a configured client allowed to use the device flow. Never fetches a metadata
   * @param clientId - client_id
   * @returns the client when it is a configured client allowed to use the device flow. Never fetches a metadata
   * document: such clients never get the device flow
   */
  protected async deviceClient(clientId: string | undefined): Promise<OAuthClient | undefined> {
    return tokensMod.deviceClient.call(this, clientId);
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
    return tokensMod.issueTokens.call(this, identity, clientId, scope, options);
  }

  /**
   * A registered client was used: extend its lifetime to the idle TTL
   * @param clientId - `dcr_` client_id
   */
  protected async touchRegisteredClient(clientId: string): Promise<void> {
    await tokensMod.touchRegisteredClient.call(this, clientId);
  }

  /**
   * Return the response; without `offline_access` the refresh token is withheld and made unusable
   * @param tokens - issued tokens
   * @param scope - granted scope
   * @returns the response; without `offline_access` the refresh token is withheld and made unusable
   */
  protected async tokenResponse(tokens: IssuedTokens, scope: Scope): Promise<TokenResponse> {
    return tokensMod.tokenResponse.call(this, tokens, scope);
  }

  /**
   * Revocation endpoint (RFC 7009): a refresh or access token issued to the client revokes its whole family, whatever
   * became of the client. Any other token, unknown, invalid or issued to another client, is ignored with the same `200`
   * response
   * @param ctx - web context
   */
  async revoke(ctx: WebContext): Promise<void> {
    await tokensMod.revoke.call(this, ctx);
  }

  /**
   * Refresh family
   * @param token - presented token
   * @param clientId - authenticated client
   * @returns the family of the refresh token, when it is one issued to the client
   */
  protected async refreshFamily(token: string, clientId: string): Promise<string | undefined> {
    return tokensMod.refreshFamily.call(this, token, clientId);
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
    return tokensMod.accessFamily.call(this, token, clientId, issuer);
  }

  /**
   * Return the user managing their connected apps
   * @returns the user managing their connected apps
   * @throws Unauthorized without a logged-in session, or with a delegated (scoped) token
   */
  protected connectedAppsUser(): string {
    return tokensMod.connectedAppsUser.call(this);
  }

  /**
   * Connected apps of the user: the live refresh families issued to OAuth clients
   * @returns the current token of each live family
   */
  @Operation({ id: "OAuth.Sessions", rest: { method: "get", path: "oauth/sessions" } })
  async sessions(): Promise<ConnectedSession[]> {
    return tokensMod.sessions.call(this);
  }

  /**
   * Remembered consents of the user
   * @returns the unexpired grants
   */
  @Operation({ id: "OAuth.Grants", rest: { method: "get", path: "oauth/grants" } })
  async grants(): Promise<RememberedGrant[]> {
    return tokensMod.grants.call(this);
  }

  /**
   * Revoke a refresh family of the user, or every family of the user for a client and its remembered consent. A
   * family of another user is ignored
   * @param family - family to revoke
   * @param clientId - client whose families are revoked
   */
  @Operation({ id: "OAuth.Revoke", rest: { method: "post", path: "oauth/revoke-session" } })
  async revokeSession(family?: string, clientId?: string): Promise<void> {
    await tokensMod.revokeSession.call(this, family, clientId);
  }

  /**
   * Forget the remembered consent of the user for a client: the issued tokens stay valid
   * @param clientId - client
   */
  @Operation({ id: "OAuth.Forget", rest: { method: "post", path: "oauth/forget" } })
  async forget(clientId: string): Promise<void> {
    await tokensMod.forget.call(this, clientId);
  }

  /**
   * Perform forget grant
   * @param userId - user
   * @param clientId - client
   */
  protected async forgetGrant(userId: string, clientId: string): Promise<void> {
    await tokensMod.forgetGrant.call(this, userId, clientId);
  }

  /**
   * Device authorization endpoint (RFC 8628 §3.1, §3.2): `client_id`, `scope?`, `hostname?`. Every response, errors
   * included, is JSON and never cached.
   *
   * Rate limited: 20 requests per client IP in 10 minutes, then `429` with `{"error": "slow_down"}`
   * @param ctx - web context
   */
  async deviceAuthorization(ctx: WebContext): Promise<void> {
    await deviceMod.deviceAuthorization.call(this, ctx);
  }

  /**
   * Return a random user code
   * @returns a random user code
   */
  protected newUserCode(): string {
    return deviceMod.newUserCode.call(this);
  }

  /**
   * Store a device code under a free user code: a drawn code already taken is drawn again, a bounded number of times
   * @param data - the device code but its user code
   * @returns the user code
   */
  protected async createDeviceCode(data: Omit<Partial<OAuthDeviceCode>, "userCode">): Promise<string> {
    return deviceMod.createDeviceCode.call(this, data);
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
    return deviceMod.deviceLookup.call(this, userCode);
  }

  /**
   * Count lookup failures
   * @param key - rate limit key
   * @param now - current time
   * @returns failed lookups of the key in the window
   */
  protected countLookupFailures(key: string, now: number): number {
    return deviceMod.countLookupFailures.call(this, key, now);
  }

  /**
   * Record lookup failure
   * @param keys - rate limit keys
   * @param now - time of the failure
   */
  protected recordLookupFailure(keys: string[], now: number): void {
    deviceMod.recordLookupFailure.call(this, keys, now);
  }

  /**
   * Perform withdraw lookup failure
   * @param keys - rate limit keys
   * @param time - time of the failure recorded for the attempt
   */
  protected withdrawLookupFailure(keys: string[], time: number): void {
    deviceMod.withdrawLookupFailure.call(this, keys, time);
  }

  /**
   * Forget the failed lookups out of the window
   * @param now - current time
   */
  protected pruneLookupFailures(now: number): void {
    deviceMod.pruneLookupFailures.call(this, now);
  }

  /**
   * Built-in consent page: renders OAuth.Consent.Get, sends OAuth.Consent.Decide
   * @param ctx - web context
   */
  async consentPage(ctx: WebContext): Promise<void> {
    await deviceMod.consentPage.call(this, ctx);
  }

  /**
   * Built-in device code entry page: sends OAuth.Device.Lookup, which needs a signed-in browser. A signed-out browser
   * goes to the configured login page first, which brings it back here. The code is always typed by the user: the
   * page takes none from its URL
   * @param ctx - web context
   * @returns once the response is written
   */
  async devicePage(ctx: WebContext): Promise<void> {
    await deviceMod.devicePage.call(this, ctx);
  }

  /**
   * Built-in result page
   * @param ctx - web context
   */
  async resultPage(ctx: WebContext): Promise<void> {
    await deviceMod.resultPage.call(this, ctx);
  }
}
