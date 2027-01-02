import {
  covers,
  formatScope,
  getScopeRule,
  intersect,
  InvalidScope,
  listOperations,
  listProtectedResources,
  OFFLINE_ACCESS,
  operationGlobs,
  type OperationRule,
  parseScope,
  RefreshToken,
  resolveProtectedResources,
  runAsSystem,
  type Scope,
  scopeMatches,
  Session,
  useCrypto,
  type WebContext
} from "@webda/core";
import { countAttempts, recordAttempt } from "../attempts.js";
import { cleanLabel, isLoopbackRedirect, REGISTERED_PREFIX, UNNAMED_CLIENT } from "../clients.js";
import { randomToken } from "../devicecode.js";
import { OAuthError } from "../errors.js";
import { OAuthGrant, OAuthRegisteredClient } from "../models.model.js";
import { type OAuthClient } from "../parameters.js";
import { type PendingRequest, PENDING_TTL, writePending } from "../pending.js";
import { parsePrompt, PROMPT_VALUES, type PromptRequest } from "../prompt.js";
import { GRANT_TYPES, parseRegistration, RESPONSE_TYPES } from "../registration.js";
import {
  DEVICE_GRANT,
  LOCAL_APPLICATION,
  MAX_HOSTNAME,
  MAX_SCOPE,
  MAX_STATE,
  MAX_TOKEN_BODY,
  PENDING_COOKIE,
  TOKEN_HEADERS,
  withQuery
} from "./types.js";

/**
 * Authorization server metadata (RFC 8414)
 * @param ctx - web context
 */
export async function metadata(this: any, ctx: WebContext): Promise<void> {
  const issuer = this.issuer(ctx);
  const base = `${issuer}${this.parameters.url}`;
  const operations = this.findOperationsTransport();
  const jwks = useCrypto().getJWKSUrl();
  // Announced only when a client may use it: the others would ask for it and be refused
  const device = Object.values(this.parameters.clients as Record<string, OAuthClient>).some(
    client => client?.deviceFlow === true
  );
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
export function registrationOpen(this: any): boolean {
  return (this.parameters.registration ?? (listProtectedResources().length > 0 ? "open" : "off")) === "open";
}

/**
 * Return the requested scope tokens the server advertises, undefined when none
 * @param requested - scope string of a registration
 * @returns the requested scope tokens the server advertises, undefined when none
 */
export function supportedScope(this: any, requested: string): string | undefined {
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
export async function register(this: any, ctx: WebContext): Promise<void> {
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
export function delegableOperations(this: any): string[] {
  return Object.keys(listOperations()).filter(id => !id.startsWith("OAuth."));
}

/** @override The scopes of the static clients: the ones of the registered clients are only known at runtime */
export function getOperationRules(this: any): OperationRule[] {
  const rules = [getScopeRule(`The scopesSupported of ${this.getName()}`, this.parameters.scopesSupported ?? [])];
  for (const [id, client] of Object.entries(this.parameters.clients as Record<string, OAuthClient>)) {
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
export function scopesSupported(this: any): string[] {
  if (this.parameters.scopesSupported) return this.parameters.scopesSupported;
  const groups = new Set((this.delegableOperations() as string[]).map(id => `${id.split(".")[0]}.*`));
  return ["*", ...groups, OFFLINE_ACCESS];
}

/**
 * Authorization endpoint: validate the request, keep it in the pending cookie and send the browser to the login
 * or the consent page.
 *
 * Errors before the client and its redirect_uri are validated render an error page and never redirect; the others
 * redirect when {@link mayRedirectError} allows it
 * @param ctx - web context
 * @returns once the response is written
 */
export async function authorize(this: any, ctx: WebContext): Promise<void> {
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
    return this.redirect(ctx, this.loginLocation(this.pageUrl(ctx, "consent"), prompt.requireAuthAfter !== undefined));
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
export function isBrowserSession(this: any, session: Session | undefined): session is Session {
  return !!session?.isLogged() && session.mfa !== "pending" && session.scopes === undefined;
}

/**
 * Whether the login of a session answers what a request asked with `prompt` and `max_age`
 * @param session - browser session
 * @param pending - pending request
 * @returns false when the user must log in again; a session whose login has no known time does not answer
 */
export function isLoginRecent(this: any, session: Session, pending: PendingRequest): boolean {
  return pending.requireAuthAfter === undefined || (session.authAt ?? -Infinity) >= pending.requireAuthAfter;
}

/**
 * Address of the login page of the application
 * @param back - where the page sends the user back
 * @param again - ask the page for a new login, even of a user already logged in: `prompt=login`
 * @returns the address
 */
export function loginLocation(this: any, back: string, again: boolean = false): string {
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
export async function mayRedirectError(
  this: any,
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
export function isConfigured(this: any, client: OAuthClient): boolean {
  return !client.registered && !client.metadataDocument;
}

/**
 * Whether a user accepted a client and did not revoke it since
 * @param userId - user
 * @param clientId - client
 * @returns true with a remembered consent, or a token issued to the client that was not revoked
 */
export async function hasAccepted(this: any, userId: string, clientId: string): Promise<boolean> {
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
export function requestedScope(this: any, client: OAuthClient, raw: string | undefined): Scope {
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
export function resolveResource(
  this: any,
  ctx: WebContext,
  client: OAuthClient,
  requested?: string
): string | undefined {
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
export function resolveResources(
  this: any,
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
export function grantResources(this: any, pending: PendingRequest): string[] {
  return [...(pending.resource !== undefined ? [pending.resource] : []), ...(pending.resources ?? [])];
}

/**
 * Check whether remote resource
 * @param ctx - web context
 * @param resource - resource of a request
 * @returns true for a resource of another application (`resources`): its operations and their permissions are not
 * known here
 */
export function isRemoteResource(this: any, ctx: WebContext, resource: string | undefined): boolean {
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
export function remoteEntries(this: any, requested: Scope): string[] {
  return requested.filter(s => s !== OFFLINE_ACCESS);
}

/**
 * Remembered consent of a user for a client
 * @param userId - user
 * @param clientId - client
 * @returns the remembered scope, undefined when none, expired or when remembering consent is disabled
 */
export async function rememberedScope(this: any, userId: string, clientId: string): Promise<Scope | undefined> {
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
export async function rememberedCovers(
  this: any,
  ctx: WebContext,
  remembered: Scope,
  requested: Scope
): Promise<boolean> {
  if (requested.includes(OFFLINE_ACCESS) && !remembered.includes(OFFLINE_ACCESS)) return false;
  const callable = await this.callableOperations(ctx, requested);
  return callable.length > 0 && callable.every((id: string) => scopeMatches(remembered, id));
}

/**
 * Record the use of a remembered consent
 * @param userId - user
 * @param clientId - client
 */
export async function touchGrant(this: any, userId: string, clientId: string): Promise<void> {
  await OAuthGrant.ref(`${userId}:${clientId}`).patch({ lastUsedAt: Date.now() });
}

/**
 * Clean hostname
 * @param hostname - untrusted hostname shown on the consent page
 * @returns the hostname without control or format (bidi, zero-width) characters, capped; undefined when empty
 */
export function cleanHostname(this: any, hostname: string | undefined): string | undefined {
  return cleanLabel(hostname, MAX_HOSTNAME);
}
