import { createHash } from "node:crypto";
import {
  ACCESS_AUDIENCE,
  formatScope,
  InvalidScope,
  InvalidTarget,
  type IssuedTokens,
  isUserGone,
  OFFLINE_ACCESS,
  operationGlobs,
  parseScope,
  RefreshToken,
  resolveProtectedResources,
  runAsSystem,
  type Scope,
  Session,
  TokenInvalid,
  type TokenService,
  useContext,
  useService,
  type WebContext,
  WebdaError
} from "@webda/core";
import { REGISTERED_PREFIX } from "../clients.js";
import { sha256, splitDeviceCode } from "../devicecode.js";
import { OAuthError } from "../errors.js";
import { type GrantIdentity, OAuthCode, OAuthDeviceCode, OAuthGrant, OAuthRegisteredClient } from "../models.model.js";
import { type OAuthClient } from "../parameters.js";
import {
  type ConnectedSession,
  DEVICE_GRANT,
  invalidCode,
  MAX_SCOPE,
  MAX_TOKEN_BODY,
  PKCE_VERIFIER,
  type RememberedGrant,
  sameSecret,
  TOKEN_HEADERS,
  type TokenResponse
} from "./types.js";

/**
 * Token endpoint: authorization code, refresh token and device code grants. Accepts form-encoded and JSON bodies;
 * every response, errors included, is JSON and never cached
 * @param ctx - web context
 */
export async function token(this: any, ctx: WebContext): Promise<void> {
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
export function toOAuthError(this: any, err: unknown): OAuthError {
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
export async function tokenBody(this: any, ctx: WebContext): Promise<Record<string, string>> {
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
export function tokenService(this: any): TokenService {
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
export async function exchangeCode(this: any, body: Record<string, string>): Promise<TokenResponse> {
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
export async function codeReused(this: any, ref: ReturnType<typeof OAuthCode.ref>): Promise<void> {
  await ref.patch({ reusedAt: Date.now() } as any);
  const { family } = (await ref.get()) as OAuthCode;
  if (family) await this.tokenService().revokeFamily(family);
}

/**
 * Check whether condition failure
 * @param err - error thrown by a conditional write
 * @returns true if the error is a failed write condition
 */
export function isConditionFailure(this: any, err: any): boolean {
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
export async function exchangeRefresh(
  this: any,
  body: Record<string, string>,
  address: string
): Promise<TokenResponse> {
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
export async function exchangeDevice(this: any, body: Record<string, string>): Promise<TokenResponse> {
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
export async function deviceClient(this: any, clientId: string | undefined): Promise<OAuthClient | undefined> {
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
export async function issueTokens(
  this: any,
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
export async function touchRegisteredClient(this: any, clientId: string): Promise<void> {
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
export async function tokenResponse(this: any, tokens: IssuedTokens, scope: Scope): Promise<TokenResponse> {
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
export async function revoke(this: any, ctx: WebContext): Promise<void> {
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
export async function refreshFamily(this: any, token: string, clientId: string): Promise<string | undefined> {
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
export async function accessFamily(
  this: any,
  token: string,
  clientId: string,
  issuer: string
): Promise<string | undefined> {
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
export function connectedAppsUser(this: any): string {
  const session = useContext<WebContext>().getSession();
  // A delegated token cannot list or revoke the other delegations of its user
  if (!session?.isLogged() || session.scopes !== undefined) throw new WebdaError.Unauthorized("Login required");
  return session.userId!;
}

/**
 * Connected apps of the user: the live refresh families issued to OAuth clients
 * @returns the current token of each live family
 */
export async function sessions(this: any): Promise<ConnectedSession[]> {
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
export async function grants(this: any): Promise<RememberedGrant[]> {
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
export async function revokeSession(this: any, family?: string, clientId?: string): Promise<void> {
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
export async function forget(this: any, clientId: string): Promise<void> {
  const userId = this.connectedAppsUser();
  if (typeof clientId !== "string" || !clientId) throw new WebdaError.BadRequest("clientId is required");
  await runAsSystem(() => this.forgetGrant(userId, clientId));
}

/**
 * Perform forget grant
 * @param userId - user
 * @param clientId - client
 */
export async function forgetGrant(this: any, userId: string, clientId: string): Promise<void> {
  const ref = OAuthGrant.ref(`${userId}:${clientId}`);
  if (await ref.exists()) await ref.delete();
}
