import { createHash, randomBytes } from "node:crypto";
import { getUuid } from "@webda/utils";
import * as WebdaError from "../errors/errors.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { useCrypto } from "./cryptoservice.service.js";
import { runAsSystem } from "../contexts/execution.js";
import { readMany, useService, useUserResolver } from "../core/hooks.js";
import { RefreshToken } from "../models/refreshtoken.model.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";
import { readInGroups } from "../session/groupedreads.js";
import { covers, formatScope, InvalidScope, parseScope, type Scope } from "../session/scope.js";
import { registerOperationAuthorizer } from "../core/operations.js";
import { scopeAuthorizer } from "./scopeauthorizer.js";
import { MfaState, type MfaVerification, Session } from "../session/session.js";
import { rememberUser } from "../session/user.js";

/** Audience of the access tokens that are not bound to a resource */
export const ACCESS_AUDIENCE = "webda-access";

/** JWT `typ` of the access tokens issued for an issuer (RFC 9068) */
export const ACCESS_TOKEN_TYPE = "at+jwt";

/** Raised for unknown, expired, revoked or reused tokens (403 TOKEN_INVALID) */
export class TokenInvalid extends WebdaError.HttpError {
  /**
   * Create a new TokenInvalid instance
   * @param message - error message
   */
  constructor(message: string = "Invalid token") {
    super(message, 403);
  }
}

/** Requested resource differs from the one the token is bound to (RFC 8707 `invalid_target`) */
export class InvalidTarget extends WebdaError.BadRequest {
  /** OAuth error code */
  code = "invalid_target";
}

/** Tokens returned by a successful login or refresh */
export interface IssuedTokens {
  /**
   * Access token
   */
  accessToken: string;
  /**
   * Refresh token
   */
  refreshToken: string;
  /**
   * Expires in
   */
  expiresIn: number;
}

/**
 * The tokens to answer a client, out of what {@link TokenService.issue} or {@link TokenService.refresh} returns:
 * the refresh family, the session and the scope they also return are server-side bookkeeping
 * @param issued - result of an issue or a refresh
 * @returns the access token, the refresh token and the lifetime of the access token
 */
export function toIssuedTokens(issued: IssuedTokens): IssuedTokens {
  return { accessToken: issued.accessToken, refreshToken: issued.refreshToken, expiresIn: issued.expiresIn };
}

/** Options of {@link TokenService.issue} */
export interface IssueOptions {
  /** OAuth client */
  clientId?: string;
  /** Granted scope */
  scope?: Scope;
  /**
   * Resource (RFC 8707) the access tokens are bound to: becomes their audience unless `audience` chooses another;
   * kept by the family on refresh
   */
  resource?: string;
  /**
   * Other resources (RFC 8707 §2.2) the family may mint access tokens for: a refresh naming one of them gets a token
   * with that audience, from the same family; kept by the family on refresh
   */
  resources?: string[];
  /**
   * Audience of this access token when it is not `resource`: one of `resources`. The family keeps `resource` as its
   * default audience
   */
  audience?: string;
  /**
   * Authorization server issuing the tokens: becomes their `iss`, with the RFC 9068 `at+jwt` type, so another
   * application can verify them from the issuer keys. Not stored: give it again on refresh
   */
  issuer?: string;
  /** Display name of the refresh family */
  name?: string;
  /** Access token lifetime (s), defaults to the `accessTtl` parameter; kept by the family on refresh */
  accessTtl?: number;
  /** Refresh token lifetime (s), defaults to the `refreshTtl` parameter; kept by the family on refresh */
  refreshTtl?: number;
  /**
   * Creation of the family (ms), carried across rotations; defaults to now
   * @internal set by {@link TokenService.refresh}
   */
  createdAt?: number;
  /**
   * Last refresh of the family (ms)
   * @internal set by {@link TokenService.refresh}
   */
  lastUsedAt?: number;
  /**
   * The raw refresh token to store, instead of a new random one
   * @internal set by {@link TokenService.refresh}, which records its hash on the rotated token before issuing it
   */
  refreshToken?: string;
}

/** Claims carried by an access token */
export interface AccessClaims {
  /**
   * Sub
   */
  sub: string;
  /**
   * Ident
   */
  ident: string;
  /**
   * Provider
   */
  provider?: string;
  /**
   * Amr
   */
  amr: string[];
  /**
   * Roles
   */
  roles?: string[];
  /**
   * Fam
   */
  fam: string;
  /**
   * MFA
   */
  mfa: MfaState;
  /** When the second factor was verified (ms), carried unchanged across refreshes */
  mfaAt?: number;
  /**
   * MFA verifications
   */
  mfaVerifications?: Record<string, MfaVerification>;
  /** When the session was authenticated (ms): checked against the user's last password change */
  authAt?: number;
  /** When the user logged in, seconds, in the tokens issued to an OAuth client (RFC 9068 §2.2.1) */
  auth_time?: number;
  /** Whether the user has an object: the token ends with it, see {@link Session.hadUser} */
  usr?: boolean;
  /** Audience: the bound resource, or {@link ACCESS_AUDIENCE} */
  aud?: string | string[];
  /** Granted scope (space-separated operation globs) */
  scope?: string;
  /** OAuth client the token was issued to */
  client_id?: string;
  /** Issued at, seconds (set by the JWT signer) */
  iat?: number;
  /** Issued at, ms: `iat` only has a 1 s resolution, which is too coarse to order a token against a revocation */
  iatMs?: number;
}

/** TokenService parameters */
export class TokenServiceParameters extends ServiceParameters {
  /**
   * Access token lifetime in seconds
   * @default 900
   */
  accessTtl: number;
  /**
   * Refresh token lifetime in seconds
   * @default 2592000
   */
  refreshTtl: number;
  /**
   * Reject access tokens whose family or user was revoked
   * @default true
   */
  revocationCheck: boolean;
  /**
   * Seconds a "not revoked" answer is cached: bounds how long a revocation done by another instance can be missed
   * @default 10
   */
  revocationCacheTtl: number;
  /**
   * Seconds during which a rotated refresh token presented again is rotated once more, as long as the token it was
   * exchanged for was never used: a client that lost the answer of its refresh (laptop asleep, network drop)
   * retries with the token it still holds instead of losing its session. The unused replacement is retired; if it
   * is presented later anyway (two holders), the family is revoked. 0 disables it: any replay revokes the family
   * @default 86400
   */
  refreshGrace: number;
  /**
   * Seconds after a rotation during which the rotated refresh token presented again gets another valid token of the
   * family, without retiring the first replacement nor revoking anything: refreshes racing with the same token (a
   * client running several instances that share their stored credentials) all succeed. After it, `refreshGrace` and
   * reuse detection apply. 0 disables it: of concurrent refreshes, only one succeeds and the family is revoked
   * @default 10
   */
  refreshReuseInterval: number;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.accessTtl ??= 900;
    this.refreshTtl ??= 2592000;
    this.revocationCheck ??= true;
    this.revocationCacheTtl ??= 10;
    this.refreshGrace ??= 86400;
    this.refreshReuseInterval ??= 10;
    return this;
  }
}

/**
 * Issues access tokens (JWT) and rotating refresh tokens
 * @WebdaModda TokenService
 */
export class TokenService<T extends TokenServiceParameters = TokenServiceParameters> extends Service<T> {
  /** Revoked keys, cached for revocationCacheTtl */
  protected revocationHits = new Map<string, { entry: RevokedAccess; until: number }>();
  /** Keys known not revoked, cached for revocationCacheTtl */
  protected revocationMisses = new Map<string, number>();
  /** Shortest life of a `user:` denylist entry (s), see {@link TokenService.keepUserRevocations} */
  protected userRevocationTtl = 0;
  /** Longest `accessTtl` since the start (s): the tokens issued before a change keep their life */
  protected longestAccessTtl = 0;
  /** Periodic sweep of the expired denylist entries */
  protected sweepTimer?: ReturnType<typeof setInterval>;

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [
      ...super.getLiveParameters(),
      "accessTtl",
      "refreshGrace",
      "refreshReuseInterval",
      "refreshTtl",
      "revocationCacheTtl",
      "revocationCheck"
    ];
  }

  /**
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    this.longestAccessTtl = Math.max(this.longestAccessTtl, this.parameters.accessTtl);
  }

  /**
   * Enforce the bearer token scope on every operation. The authorizer is never unregistered, even on stop: a scoped
   * bearer must stay restricted while the service drains or reloads (fail closed). It does nothing for sessions
   * without scopes
   * @override
   */
  resolve(): this {
    super.resolve();
    registerOperationAuthorizer(scopeAuthorizer);
    return this;
  }

  /**
   * Purge expired denylist entries now and then periodically
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    const sweep = () => this.sweepRevoked().catch(err => this.log("WARN", "Revocation sweep failed", err));
    await sweep();
    clearInterval(this.sweepTimer);
    this.sweepTimer = setInterval(sweep, this.parameters.accessTtl * 1000);
    this.sweepTimer.unref();
    return this;
  }

  /**
   * It enforces the scopes and the revocations of the tokens
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    await super.stop();
  }

  /**
   * Hash operation
   * @param token - raw refresh token
   * @returns SHA-256 hex
   */
  protected hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  /**
   * Return a new raw refresh token
   * @returns a new raw refresh token
   */
  protected newRefreshToken(): string {
    return randomBytes(32).toString("base64url");
  }

  /**
   * Issue an access + refresh token pair for a logged session
   *
   * Roles are not persisted: refreshed access tokens carry no roles until they are re-derived.
   * @param session - logged session (must not be anonymous nor pending MFA)
   * @param family - existing family when rotating
   * @param options - OAuth client, scope and display name
   * @returns the tokens and their family
   */
  async issue(
    session: Session,
    family: string = getUuid("base64"),
    options: IssueOptions = {}
  ): Promise<IssuedTokens & { family: string }> {
    if (!session.isLogged()) {
      throw new TokenInvalid("Session is not fully authenticated");
    }
    const scope = options.scope ? formatScope(options.scope) : undefined;
    const accessTtl = options.accessTtl ?? this.parameters.accessTtl;
    const resources = options.resources?.length ? [...new Set(options.resources)] : undefined;
    const audience = this.audienceOf(options.resource, resources, options.audience);
    const refreshToken = options.refreshToken ?? this.newRefreshToken();
    // A refresh just read the user
    if (!options.refreshToken) await rememberUser(session);
    const now = Date.now();
    await RefreshToken.create({
      hash: this.hash(refreshToken),
      userId: session.userId,
      identId: session.identUsed,
      provider: session.provider,
      amr: session.getPersistentAmr(),
      mfa: session.mfa ?? "none",
      mfaAt: session.mfaAt,
      authAt: session.authAt,
      hadUser: session.hadUser,
      mfaVerifications: session.mfaVerifications,
      family,
      accessExpiresAt: now + accessTtl * 1000,
      expiresAt: Date.now() + (options.refreshTtl ?? this.parameters.refreshTtl) * 1000,
      clientId: options.clientId,
      scope,
      resource: options.resource,
      resources,
      name: options.name,
      accessTtl: options.accessTtl,
      refreshTtl: options.refreshTtl,
      createdAt: options.createdAt ?? now,
      lastUsedAt: options.lastUsedAt
    } as any);
    session.refreshFamily = family;
    const claims: AccessClaims = {
      sub: session.userId,
      ident: session.identUsed,
      provider: session.provider,
      amr: session.getPersistentAmr(),
      roles: session.roles,
      fam: family,
      mfa: session.mfa ?? "none",
      mfaAt: session.mfaAt,
      mfaVerifications: session.mfaVerifications,
      authAt: session.authAt,
      // Of the stored expiry: writing the record may have taken time
      iat: Math.floor(now / 1000),
      iatMs: Date.now(),
      ...(session.hadUser ? { usr: true } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(options.clientId ? { client_id: options.clientId } : {}),
      ...(options.clientId && session.authAt !== undefined ? { auth_time: Math.floor(session.authAt / 1000) } : {})
    };
    const accessToken = await useCrypto().jwtSign(claims, {
      audience,
      expiresIn: accessTtl,
      ...(options.issuer ? { issuer: options.issuer, header: { typ: ACCESS_TOKEN_TYPE } } : {})
    });
    return { accessToken, refreshToken, expiresIn: accessTtl, family };
  }

  /**
   * Audience of an access token of a family (RFC 8707 §2.2)
   * @param resource - default resource of the family, none for the application audience
   * @param resources - other resources the family may mint tokens for
   * @param requested - resource asked for this token, the default one when absent
   * @returns the audience
   * @throws InvalidTarget when the requested resource is neither the default nor one of the others
   */
  protected audienceOf(resource: string | undefined, resources: string[] | undefined, requested?: string): string {
    const bound = resource ?? undefined;
    const target = requested ?? bound;
    if (target !== bound && !resources?.includes(target!)) {
      throw new InvalidTarget("Token family is not bound to the requested resource");
    }
    return target ?? ACCESS_AUDIENCE;
  }

  /**
   * Verify access
   * @param token - access token
   * @param options - accepted audience(s), defaults to {@link ACCESS_AUDIENCE} (tokens bound to no resource)
   * @param options.audience - accepted audience(s)
   * @returns claims, or undefined when invalid/expired
   */
  async verifyAccess(token: string, options: { audience?: string | string[] } = {}): Promise<AccessClaims | undefined> {
    const audience = options.audience === undefined ? ACCESS_AUDIENCE : options.audience;
    // Fail closed: jsonwebtoken skips the audience check on a falsy audience
    const audiences = Array.isArray(audience) ? audience : [audience];
    if (!audiences.length || audiences.some(a => typeof a !== "string" || !a)) {
      return undefined;
    }
    let claims: AccessClaims;
    try {
      claims = await useCrypto().jwtVerify(token, { audience });
    } catch {
      return undefined;
    }
    return (await this.isRevoked(claims)) ? undefined : claims;
  }

  /**
   * Return the entry, or undefined
   * @param key - denylist key
   * @param fresh - read the store, whatever the caches hold
   * @returns the entry, or undefined
   */
  protected async lookupRevoked(key: string, fresh: boolean = false): Promise<RevokedAccess | undefined> {
    const now = Date.now();
    if (!fresh) {
      const hit = this.revocationHits.get(key);
      if (hit && hit.until > now) return hit.entry;
      if ((this.revocationMisses.get(key) ?? 0) > now) return undefined;
    }
    const ref = RevokedAccess.ref({ key } as any);
    const entry = await ref.getOrNull();
    if (entry && entry.expiresAt > now) {
      this.cacheHit(key, entry);
      return entry;
    }
    if (this.parameters.revocationCacheTtl > 0) {
      this.revocationMisses.set(key, now + this.parameters.revocationCacheTtl * 1000);
    }
    return undefined;
  }

  /**
   * Read together the denylist entries of several sessions: the lookups that follow find them in the caches
   *
   * Nothing is read when the caches are disabled.
   * @param sessions - the sessions
   * @returns for each session, a promise that is rejected when one of its entries cannot be read
   */
  readRevocations(sessions: Partial<Pick<Session, "sid" | "refreshFamily" | "userId">>[]): Promise<void>[] {
    const ttl = this.parameters.revocationCacheTtl;
    if (!this.parameters.revocationCheck || !(ttl > 0)) return sessions.map(async () => {});
    const start = Date.now();
    const keys = sessions.map(({ sid, refreshFamily, userId }) => [
      ...(sid ? [`sid:${sid}`] : []),
      ...(refreshFamily ? [`fam:${refreshFamily}`] : []),
      ...(userId ? [`user:${userId}`] : [])
    ]);
    const missing = [...new Set(keys.flat())].filter(
      key => !(this.revocationHits.get(key)?.until > start) && !(this.revocationMisses.get(key) > start)
    );
    const answers = readInGroups(missing, async group => {
      const now = Date.now();
      const entries: RevokedAccess[] = await readMany(RevokedAccess.getRepository(), group);
      entries.forEach((entry, i) => {
        if (entry && entry.expiresAt > now) {
          this.cacheHit(group[i], entry);
        } else if (!(this.revocationHits.get(group[i])?.until > now)) {
          this.revocationMisses.set(group[i], now + ttl * 1000);
        }
      });
      return entries;
    });
    return keys.map(async own => {
      await Promise.all(own.map(key => answers.get(key)));
    });
  }

  /**
   * Cache a revoked entry for revocationCacheTtl: a `user:` notBefore can be raised by a later revocation, and the
   * entries that last as long as a session would otherwise pile up in memory
   * @param key - denylist key
   * @param entry - the entry
   */
  protected cacheHit(key: string, entry: RevokedAccess): void {
    const until = Math.min(entry.expiresAt, Date.now() + this.parameters.revocationCacheTtl * 1000);
    this.revocationHits.set(key, { entry, until });
  }

  /** Drop the expired cache entries */
  protected pruneRevocationCaches(): void {
    const now = Date.now();
    for (const [key, hit] of this.revocationHits) {
      if (hit.until <= now || hit.entry.expiresAt <= now) this.revocationHits.delete(key);
    }
    for (const [key, until] of this.revocationMisses) {
      if (until <= now) this.revocationMisses.delete(key);
    }
  }

  /**
   * Check whether revoked
   * @param claims - verified access claims
   * @param fresh - read the store, whatever the caches hold
   * @returns true when the family or the user was revoked after the token was issued
   */
  async isRevoked(claims: AccessClaims, fresh: boolean = false): Promise<boolean> {
    if (!this.parameters.revocationCheck) return false;
    if (claims.fam && (await this.lookupRevoked(`fam:${claims.fam}`, fresh))) return true;
    if (!claims.sub) return false;
    const user = await this.lookupRevoked(`user:${claims.sub}`, fresh);
    // Tokens without iatMs fall back to iat, rounded down to the second: rejected when in doubt
    // A token issued in the very ms of the revocation is accepted: a login right after a revocation (MFA confirm)
    return user !== undefined && (claims.iatMs ?? (claims.iat ?? 0) * 1000) < (user.notBefore ?? Infinity);
  }

  /**
   * Whether a cookie session was ended: by its identifier (logout, or the login or second factor that replaced it),
   * by its refresh family, or by a revocation of its user after the session last proved who it is
   *
   * Up to three denylist lookups, each cached like the ones of {@link isRevoked}
   * @param session - session loaded by the session manager
   * @param fresh - read the store, whatever the caches hold: the revocations of the other instances are seen at once
   * @returns true when the session must not be honored
   */
  async isSessionRevoked(session: Session, fresh: boolean = false): Promise<boolean> {
    if (!this.parameters.revocationCheck) return false;
    if (session.sid && (await this.lookupRevoked(`sid:${session.sid}`, fresh))) return true;
    return this.isRevoked(
      {
        fam: session.refreshFamily,
        sub: session.userId,
        // A second factor verified after the revocation keeps the session that verified it
        iatMs: Math.max(session.startedAt() ?? 0, session.mfaAt ?? 0)
      } as AccessClaims,
      fresh
    );
  }

  /**
   * End one cookie session
   * @param sid - identifier of the session
   * @param ttl - how long (s) the revocation is kept: the longest time the session could still be presented
   * @returns true when this call ended the session, false when it was already ended. Of concurrent calls, only one
   * gets true
   */
  async revokeSession(sid: string, ttl: number): Promise<boolean> {
    return this.writeDenylist(`sid:${sid}`, undefined, ttl);
  }

  /**
   * Keep the revocations of the users at least this long, for a service that stores the consent of a user and issues
   * the tokens later: {@link TokenService.isGrantRevoked} must still see a revocation when it does
   * @param ttl - longest time (s) between a consent and the issue of its tokens
   */
  keepUserRevocations(ttl: number): void {
    this.userRevocationTtl = Math.max(this.userRevocationTtl, ttl);
  }

  /**
   * Whether a consent stored by the server was withdrawn since: the tokens of the user were revoked after it, or the
   * password was changed after the login it was given with. Reads the denylist without its cache, whatever
   * `revocationCheck` is: it is asked once per consent, not per request
   * @param userId - user who consented
   * @param consentedAt - time of the consent (ms), refused when in doubt if unknown
   * @param authAt - time of the login of the session that consented (ms), the consent when unknown
   * @returns true when no token may be issued from the consent
   */
  async isGrantRevoked(userId: string, consentedAt: number = 0, authAt: number = consentedAt): Promise<boolean> {
    const entry = await RevokedAccess.ref({ key: `user:${userId}` } as any).getOrNull();
    if (entry && consentedAt < (entry.notBefore ?? Infinity)) return true;
    const user: any = await runAsSystem(() => useUserResolver().resolve(userId));
    const changedAt = user?.password?.changedAt;
    return typeof changedAt === "number" && changedAt > authAt;
  }

  /**
   * Perform denylist
   * @param key - denylist key
   * @param notBefore - for user entries, tokens issued before are rejected (ms)
   * @param accessTtl - longest lifetime (s) of what the entry rejects, at least the longest `accessTtl` parameter since
   * the start and the lifetime of a session of the session manager
   */
  protected async denylist(key: string, notBefore?: number, accessTtl: number = 0): Promise<void> {
    const sessionTtl = useService("SessionManager").getSessionTtl();
    await this.writeDenylist(
      key,
      notBefore,
      Math.max(accessTtl, this.longestAccessTtl, this.parameters.accessTtl, sessionTtl)
    );
  }

  /**
   * Write a denylist entry, never shortening the one that is there
   * @param key - denylist key
   * @param notBefore - for user entries, tokens issued before are rejected (ms)
   * @param ttl - how long the entry is kept (s)
   * @returns whether the entry was created: false when there was one
   */
  private async writeDenylist(key: string, notBefore: number | undefined, ttl: number): Promise<boolean> {
    const entry = { key, notBefore, expiresAt: Date.now() + ttl * 1000 };
    let created = true;
    const ref = RevokedAccess.ref({ key } as any);
    try {
      await RevokedAccess.create(entry as any);
    } catch (err) {
      // Created concurrently (or already there): update it, an existing row means the conflict is benign
      if (!(await ref.exists())) throw err;
      created = false;
      // Never shorten an entry: it may cover longer-lived access tokens
      entry.expiresAt = Math.max(entry.expiresAt, (await ref.get()).expiresAt ?? 0);
      await ref.patch(entry as any);
    }
    this.revocationMisses.delete(key);
    this.cacheHit(key, entry as any);
    return created;
  }

  /**
   * Sweep revoked
   * @returns number of removed expired entries
   */
  async sweepRevoked(): Promise<number> {
    this.pruneRevocationCaches();
    let removed = 0;
    for await (const entry of RevokedAccess.iterate("expiresAt < ?", [Date.now()])) {
      await entry.ref().delete();
      removed++;
    }
    return removed;
  }

  /**
   * Exchange a refresh token (rotation with reuse detection)
   *
   * The token is only ever looked up by its hash, so an access token or any
   * arbitrary string simply does not match a stored record.
   * @param refreshToken - raw refresh token
   * @param options - client the token must belong to and optional narrower scope
   * @param options.scope - narrower scope to grant
   * @param options.clientId - client the token must belong to
   * @param options.resource - resource of the new access token: the one the family is bound to, or one of the other
   * resources it may mint tokens for; the family keeps its bound one
   * @param options.issuer - issuer of the new access tokens, see {@link IssueOptions.issuer}
   * @param options.maxAge - longest life of the family since its first token (s): an older family is revoked
   * @returns new tokens, the rebuilt session and the granted scope
   */
  async refresh(
    refreshToken: string,
    options: { scope?: Scope; clientId?: string; resource?: string; issuer?: string; maxAge?: number } = {}
  ): Promise<IssuedTokens & { session: Session; scope?: Scope }> {
    if (typeof refreshToken !== "string" || !refreshToken) {
      throw new TokenInvalid();
    }
    const ref = RefreshToken.ref({ hash: this.hash(refreshToken) } as any);
    if (!(await ref.exists())) {
      throw new TokenInvalid();
    }
    const stored: RefreshToken = await ref.get();
    const now = Date.now();
    if (stored.retiredAt) {
      // replaced, unused, by a replay of its predecessor within the grace, and presented anyway: two holders
      await this.revokeFamily(stored.family);
      throw new TokenInvalid("Refresh token reused");
    }
    if (stored.revokedAt) {
      throw new TokenInvalid();
    }
    if (stored.expiresAt < now) {
      throw new TokenInvalid();
    }
    // A token issued to an OAuth client is only refreshed by that client: never by a first-party (client-less) caller
    if ((stored.clientId ?? undefined) !== (options.clientId ?? undefined)) {
      throw new TokenInvalid("Refresh token issued to another client");
    }
    if (options.maxAge !== undefined && !((stored.createdAt ?? 0) + options.maxAge * 1000 > now)) {
      await this.revokeFamily(stored.family);
      throw new TokenInvalid("Refresh token family expired");
    }
    // Checked before the compare-and-set: a user store that is down does not burn the refresh token
    const hadUser = await this.checkUser(stored);
    // Checked before the compare-and-set so an invalid resource does not burn the refresh token
    this.audienceOf(stored.resource, stored.resources, options.resource);
    /** replay within the grace: the unused token it was exchanged for, to retire (undefined when never stored) */
    let retired: RefreshToken | undefined;
    /** replay within the reuse interval: another token of the family, the rotated record is left as is */
    const reuseInterval = this.parameters.refreshReuseInterval * 1000;
    const sibling = reuseInterval > 0 && !!stored.rotatedAt && now - stored.rotatedAt <= reuseInterval;
    if (stored.rotatedAt && !sibling) {
      const unused = await this.unusedSuccessor(stored, now);
      if (!unused.ok) {
        await this.revokeFamily(stored.family);
        throw new TokenInvalid("Refresh token reused");
      }
      retired = unused.record;
    }
    // Checked before the compare-and-set so an invalid narrowing does not burn the refresh token
    const storedScope = stored.scope !== undefined ? parseScope(stored.scope) : undefined;
    let scope = storedScope;
    if (options.scope) {
      if (storedScope && !covers(storedScope, options.scope)) {
        throw new InvalidScope("Requested scope exceeds the granted scope");
      }
      scope = options.scope;
    }
    // The replacement is retired before the rotation: no write may follow it (see below)
    if (retired) await retired.ref().patch({ retiredAt: now } as any);
    // The new token is drawn first so the rotated record points at it in the same write
    const nextToken = this.newRefreshToken();
    const successor = this.hash(nextToken);
    // Compare-and-set: only one caller can move rotatedAt from undefined to a value (or, within the grace, replace
    // the successor it recorded). A sibling records nothing: the replacement of the rotation stays the successor
    if (!sibling) {
      try {
        if (stored.rotatedAt) {
          await ref.patch({ successor } as any, "successor" as any, stored.successor as any);
        } else {
          await ref.patch({ rotatedAt: now, successor } as any, "rotatedAt" as any, undefined);
        }
      } catch (err) {
        if (!this.isConditionFailure(err)) {
          throw err;
        }
        // Lost the race of the first rotation: read again, the rotation that won is within the reuse interval. Not
        // retried for a replay, nor without reuse interval: treat as reuse and kill the family
        if (!stored.rotatedAt && this.parameters.refreshReuseInterval > 0) {
          return this.refresh(refreshToken, options);
        }
        await this.revokeFamily(stored.family);
        throw new TokenInvalid("Refresh token reused");
      }
    }
    const session = new Session();
    session.login(stored.userId, stored.identId, {
      provider: stored.provider,
      amr: stored.amr,
      mfa: stored.mfa ?? "none",
      // The proof time of the second factor, not the refresh time: refreshing never makes MFA fresher
      mfaAt: stored.mfaAt,
      mfaVerifications: stored.mfaVerifications
    });
    // Holding a refresh token is not a login
    session.authAt = stored.authAt;
    session.hadUser = hadUser;
    const tokens = await this.issue(session, stored.family, {
      clientId: stored.clientId,
      scope,
      resource: stored.resource,
      resources: stored.resources,
      audience: options.resource,
      issuer: options.issuer,
      name: stored.name,
      accessTtl: stored.accessTtl,
      refreshTtl: stored.refreshTtl,
      // Written with the new record: a failing write after the rotation would make the client retry a rotated token
      createdAt: stored.createdAt,
      lastUsedAt: now,
      refreshToken: nextToken
    });
    // A revocation may have run between our read and the issue: its scan would have missed the new record
    for await (const _ of RefreshToken.iterate("family = ? AND revokedAt IS NOT NULL LIMIT 1", [stored.family])) {
      await RefreshToken.ref({ hash: this.hash(tokens.refreshToken) } as any).patch({
        revokedAt: Date.now()
      } as any);
      throw new TokenInvalid("Refresh token revoked");
    }
    return { ...tokens, session, scope };
  }

  /**
   * Refuse the refresh token of a deleted user, and end its family. Without any user object since the login, the
   * application keeps none: the token goes on
   * @param stored - refresh token
   * @returns whether the user was seen, now or before
   * @throws TokenInvalid when the user existed and is gone
   */
  protected async checkUser(stored: RefreshToken): Promise<boolean | undefined> {
    let user: unknown;
    try {
      user = await runAsSystem(() => useUserResolver().resolve(stored.userId));
    } catch (err) {
      if (stored.hadUser) throw err;
      return undefined;
    }
    if (user) return true;
    if (stored.hadUser) {
      await this.revokeFamily(stored.family);
      throw new TokenInvalid("The user does not exist anymore");
    }
    return undefined;
  }

  /**
   * Whether a rotated token presented again may be rotated once more: within `refreshGrace` of its rotation, and
   * the token it was exchanged for was never used (not rotated, not revoked; a record that was never written, the
   * issue having failed after the rotation, counts as unused)
   * @param stored - the rotated token
   * @param now - ms
   * @returns ok, with the successor's record to retire when it exists
   */
  protected async unusedSuccessor(stored: RefreshToken, now: number): Promise<{ ok: boolean; record?: RefreshToken }> {
    const grace = this.parameters.refreshGrace * 1000;
    if (!(grace > 0) || !stored.successor || now - stored.rotatedAt > grace) return { ok: false };
    const ref = RefreshToken.ref({ hash: stored.successor } as any);
    if (!(await ref.exists())) return { ok: true };
    const record: RefreshToken = await ref.get();
    return record.rotatedAt || record.revokedAt || record.retiredAt ? { ok: false } : { ok: true, record };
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
   * How long a revocation must last for the access token issued with a refresh token
   * @param token - the stored refresh token
   * @returns seconds: its lifetime when the family sets one, and until its expiry when it is known
   */
  protected accessTtlOf(token: RefreshToken): number {
    return Math.max(token.accessTtl ?? 0, ((token.accessExpiresAt ?? 0) - Date.now()) / 1000);
  }

  /**
   * Revoke family
   * @param family - family to revoke
   */
  async revokeFamily(family: string): Promise<void> {
    let accessTtl = 0;
    // Revoked records too: their access tokens may outlive the default lifetime
    for await (const token of RefreshToken.iterate("family = ?", [family])) {
      accessTtl = Math.max(accessTtl, this.accessTtlOf(token));
      if (!token.revokedAt) await token.ref().patch({ revokedAt: Date.now() } as any);
    }
    await this.denylist(`fam:${family}`, undefined, accessTtl);
  }

  /**
   * Revoke user
   * @param userId - user whose tokens are revoked
   */
  async revokeUser(userId: string): Promise<void> {
    let accessTtl = this.userRevocationTtl;
    // Written before the tokens are read too: one stored meanwhile is refused by the check that follows its issue
    await this.denylist(`user:${userId}`, Date.now(), accessTtl);
    for await (const token of RefreshToken.iterate("userId = ? AND revokedAt IS NULL", [userId])) {
      accessTtl = Math.max(accessTtl, this.accessTtlOf(token));
      await token.ref().patch({ revokedAt: Date.now() } as any);
    }
    await this.denylist(`user:${userId}`, Date.now(), accessTtl);
  }
}
