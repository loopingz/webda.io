import { type CryptoService, SecretString } from "../services/cryptoservice.service.js";
import { JWTOptions } from "../services/icryptoservice.js";
import { Inject, Service } from "../services/service.js";

import { createHash } from "node:crypto";
import { CookieOptions, SecureCookie } from "./cookie.js";
import { Context, isWebContext } from "../contexts/icontext.js";
import { Duration, getUuid } from "@webda/utils";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Session } from "./session.js";
import { rememberUser } from "./user.js";
import { useCertificateResolver, useService, useUserResolver } from "../core/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { isNotFound, SessionNotEnded } from "../errors/errors.js";
import { useCrypto } from "../services/cryptoservice.service.js";
import { type ModelClass, type Repository, UuidModel } from "@webda/models";

/**
 * Resolve a Bearer token that is not a {@link TokenService} access token (OIDC workload identity, ...)
 */
export interface BearerTokenResolver {
  /**
   * Resolve bearer
   * @param token - the Bearer token
   * @param context - the context
   * @returns a logged stateless session, or undefined when the token is not for this resolver
   */
  resolveBearer(token: string, context: Context): Promise<Session | undefined>;
}

/**
 * Registered Bearer resolvers, tried in order
 */
const bearerResolvers: BearerTokenResolver[] = [];

/**
 * Register a Bearer resolver, tried after the TokenService access tokens
 *
 * Registering the same resolver twice is a no-op
 * @param resolver - the resolver
 * @returns a function that unregisters the resolver
 */
export function registerBearerResolver(resolver: BearerTokenResolver): () => void {
  if (!bearerResolvers.includes(resolver)) {
    bearerResolvers.push(resolver);
  }
  return () => unregisterBearerResolver(resolver);
}

/**
 * Unregister a Bearer resolver
 * @param resolver - the resolver
 */
export function unregisterBearerResolver(resolver: BearerTokenResolver): void {
  const index = bearerResolvers.indexOf(resolver);
  if (index >= 0) {
    bearerResolvers.splice(index, 1);
  }
}

/**
 * Return the registered Bearer resolvers
 * @returns the registered Bearer resolvers
 */
export function useBearerResolvers(): readonly BearerTokenResolver[] {
  return bearerResolvers;
}

/**
 * Manage load and save of sessions
 */
export abstract class SessionManager<T extends ServiceParameters = ServiceParameters> extends Service<T> {
  /**
   * Load a session based on context
   * @param context
   */
  abstract load(context: Context): Promise<Session>;
  /**
   * Save the session within the context
   * @param context
   * @param session
   */
  abstract save(context: Context, session: Session): Promise<void>;

  /**
   * Longest time (s) a session this manager wrote can be presented: the {@link TokenService} keeps the revocations
   * at least that long
   * @returns 0 when the manager keeps no session
   */
  getSessionTtl(): number {
    return 0;
  }

  /**
   * Build a stateless session from an access token (any transport)
   *
   * TokenService access tokens first, then each registered {@link BearerTokenResolver}: the first session wins
   * @param context - the context
   * @param token - access token
   * @returns the session, anonymous when the token is invalid
   */
  async loadFromToken(context: Context, token: string): Promise<Session> {
    const session = await this.sessionFromAccessToken(token);
    if (session) {
      return session;
    }
    if (token) {
      for (const resolver of bearerResolvers) {
        let resolved: Session | undefined;
        try {
          resolved = await resolver.resolveBearer(token, context);
        } catch (err) {
          this.log("DEBUG", "Bearer resolver failed", err?.message);
        }
        if (resolved) {
          resolved.stateless = true;
          return resolved;
        }
      }
    }
    const anonymous = new Session();
    anonymous.stateless = true;
    return anonymous;
  }

  /**
   * Build a stateless session from a {@link TokenService} access token
   * @param token - access token
   * @param options - accepted audience(s), defaults to the tokens bound to no resource
   * @param options.audience - accepted audience(s)
   * @returns the session (anonymous when the user is outdated), undefined when the token is invalid
   */
  async sessionFromAccessToken(
    token: string,
    options: { audience?: string | string[] } = {}
  ): Promise<Session | undefined> {
    const claims = await useService("TokenService").verifyAccess(token, options);
    if (!claims) {
      return undefined;
    }
    const session = new Session();
    session.stateless = true;
    session.login(claims.sub, claims.ident, {
      provider: claims.provider,
      amr: claims.amr,
      mfa: claims.mfa,
      mfaAt: claims.mfaAt,
      mfaVerifications: claims.mfaVerifications
    });
    session.roles = claims.roles;
    session.refreshFamily = claims.fam;
    session.authAt = claims.authAt;
    session.hadUser = claims.usr;
    if (typeof claims.scope === "string") {
      session.scopes = claims.scope.split(" ").filter(Boolean);
    }
    if (claims.client_id) {
      session.clientId = claims.client_id;
    }
    if (await this.isOutdated(session)) {
      session.logout();
    }
    return session;
  }

  /**
   * Build a stateless session from the verified client certificate of the request
   *
   * Needs a registered certificate resolver (see `registerCertificateResolver`), the session uses the provider
   * "certificate" and the authentication method "mtls"
   * @param context - the context
   * @returns the session, undefined when no verified certificate resolves to a user
   */
  async loadFromCertificate(context: Context): Promise<Session | undefined> {
    const resolver = useCertificateResolver();
    const cert = isWebContext(context) ? context.getHttpContext()?.getClientCertificate?.() : undefined;
    if (!resolver || resolver.mode === "factor" || !cert?.verified) {
      return undefined;
    }
    let resolution: Awaited<ReturnType<typeof resolver.resolveCertificate>>;
    try {
      resolution = await resolver.resolveCertificate(cert, context);
    } catch (err) {
      this.log("WARN", "Cannot resolve the client certificate, certificate ignored", err?.message);
      return undefined;
    }
    if (!resolution) {
      return undefined;
    }
    const session = new Session();
    session.stateless = true;
    session.login(resolution.userId, resolution.identId, { provider: "certificate", amr: ["mtls"] });
    // The browser presents the certificate by itself: nobody just proved who they are
    delete session.authAt;
    session.roles = resolution.roles;
    return session;
  }

  /**
   * Add the certificate as a request-scoped factor only when it belongs to the session's user.
   * @param context - request context
   * @param session - session authenticated by a cookie or Bearer token
   * @returns the session with the additional factor when it matches
   */
  async addCertificateFactor(context: Context, session: Session): Promise<Session> {
    const resolver = useCertificateResolver();
    const cert = isWebContext(context) ? context.getHttpContext()?.getClientCertificate?.() : undefined;
    if (!resolver || !cert?.verified || !session.userId || session.isApplication()) return session;
    try {
      const resolution = await resolver.resolveCertificate(cert, context);
      if (resolution?.userId === session.userId) {
        session.addTransientAmr("mtls");
      }
    } catch (err) {
      this.log("WARN", "Cannot resolve the client certificate, certificate ignored", err?.message);
    }
    return session;
  }

  /**
   * Whether the user of an authenticated session changed their password after the session was authenticated, or was
   * deleted: a user that was never seen is the one of an application without user objects, its session goes on
   *
   * Costs one user read (through the registered user resolver) per load of a session carrying `authAt` or `hadUser`. A
   * failing read counts as outdated: the session is then anonymous for that request.
   * @param session - loaded session
   * @returns true when the session must be treated as anonymous
   */
  protected async isOutdated(session: Session): Promise<boolean> {
    const startedAt = session.startedAt();
    const dated = typeof startedAt === "number";
    if (session.userId === undefined || (!dated && !session.hadUser)) {
      return false;
    }
    try {
      const user: any = await runAsSystem(() => useUserResolver().resolve(session.userId));
      if (!user) {
        return session.hadUser === true;
      }
      session.hadUser = true;
      const changedAt = user.password?.changedAt;
      return dated && typeof changedAt === "number" && changedAt > startedAt;
    } catch (err) {
      this.log("WARN", "Cannot check the session against the user password, session ignored", err?.message);
      return true;
    }
  }
}

/**
 * How long (s) the end of an anonymous session is remembered: it gives no access, so only the requests in flight
 * matter
 */
const ANONYMOUS_REVOCATION_TTL = 3600;

/**
 * What a request loaded, compared with the session when it is saved
 */
interface LoadedSession {
  /** Identifier of the session */
  sid?: string;
  /** Record of the session, with a session model */
  uuid?: string;
  /** User of the session */
  userId?: string;
  /** When the user logged in */
  authAt?: number;
  /** Serialized session */
  content: string;
  /** When the cookie must be renewed even if the session did not change (ms) */
  renewAt: number;
}

/** Persistent session data stored in a model with a TTL */
export class SessionModel extends UuidModel {
  /**
   * TTL
   */
  ttl: number;
  /**
   * Session
   */
  session: any;
  /** Create a new SessionModel
   * @param data - the session data, none when a store reads the record
   */
  constructor(data: any = {}) {
    super(data);
    this.ttl = data.ttl || 0;
    this.session = data.session || {};
  }
}

/** Parameters for the cookie-based session manager */
export class CookieSessionParameters extends ServiceParameters {
  /**
   * Options for issue JWT token
   *
   * `secretOrPublicKey` can be encrypted with `webda config encrypt`
   */
  jwt?: JWTOptions;
  /**
   * Cookie configuration for session
   *
   * `maxAge` is the idle lifetime of a session: the cookie and the session it carries expire that long after they
   * were last written, see `renewAfter`
   */
  cookie?: CookieOptions;
  /**
   * Age from which a response renews the cookie of a session that did not change: seconds, or a duration such as
   * "1h". 0 renews it with each response
   * @default a tenth of `cookie.maxAge`
   */
  renewAfter?: number | string;
  /**
   * Longest life of an authenticated session whatever its activity, counted from the login: seconds, or a duration
   * such as "30d"
   * @default 30d
   */
  maxLifetime?: number | string;

  /**
   * Load parameters and initialize cookie options
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.cookie = new CookieOptions(this.cookie || {});
    this.maxLifetime = new Duration(this.maxLifetime ?? "30d").toSeconds();
    this.renewAfter = new Duration(this.renewAfter ?? Math.floor(this.cookie.maxAge / 10)).toSeconds();
    return this;
  }
}

/**
 * SessionManager that store info in a cookie
 *
 * If SessionStore service exists, only uuid is in the cookie
 * the rest of data is stored within the session store
 *
 * @WebdaModda
 */
export class CookieSessionManager<
  T extends CookieSessionParameters = CookieSessionParameters
> extends SessionManager<T> {
  /**
   * Crypto service
   */
  @Inject("CryptoService")
  cryptoService: CryptoService;

  /**
   * Session model
   */
  sessionModel: Repository<ModelClass<SessionModel>>;

  /**
   * What each request loaded: a save compares it with the session to end the one that was replaced
   */
  protected loaded = new WeakMap<object, LoadedSession>();

  /**
   * @override
   */
  getSessionTtl(): number {
    return Math.max(this.parameters.cookie.maxAge, <number>this.parameters.maxLifetime);
  }

  /**
   * What a session holds, to know whether a request changed it
   * @param session - the session
   * @returns its serialized content, without the identifiers
   */
  protected contentOf(session: Session): string {
    return JSON.stringify({ ...this.toStored(session), sid: undefined, uuid: undefined });
  }

  /**
   * The session without what was only proved for the current request
   * @param session - the session
   * @returns the session to write
   */
  protected toStored(session: Session): Session {
    return session.transientAmr?.length
      ? Object.assign(new Session(), session, { amr: session.getPersistentAmr() })
      : session;
  }

  /**
   * @override
   */
  async load(context: Context): Promise<Session> {
    if (!isWebContext(context)) {
      return new Session();
    }
    // A Bearer scheme is authoritative: an invalid token yields an anonymous session, never the cookie
    const authorization = context.getHttpContext().getHeader("authorization");
    if (typeof authorization === "string" && /^bearer(\s|$)/i.test(authorization)) {
      const session = await this.loadFromToken(context, authorization.substring(7).trim());
      return useCertificateResolver()?.mode === "factor" ? this.addCertificateFactor(context, session) : session;
    }
    // A verified client certificate of a known user comes next: an unknown one falls back to the cookie
    if (useCertificateResolver()?.mode !== "factor") {
      const certSession = await this.loadFromCertificate(context);
      if (certSession) return certSession;
    }
    const session = new Session();
    // maxAge also bounds a cookie signed without an expiry by an earlier version
    const cookie = await SecureCookie.load(
      this.parameters.cookie.name,
      session,
      context,
      SecretString.unwrap({ ...this.parameters.jwt, maxAge: this.parameters.cookie.maxAge })
    );
    const { sub, iat, exp } = cookie;
    // Claims of the signer, written again by each save
    for (const claim of ["exp", "iat", "sub"]) {
      delete session[claim];
    }
    if (session.userId !== undefined) {
      // Signed by an earlier version, without identifier: its own claims name it, so that it can be ended
      session.sid ??= createHash("sha256")
        .update(JSON.stringify({ ...session, iat }))
        .digest("base64url");
    }
    // Without `exp`: signed by an earlier version, or no cookie at all
    let renewAt = exp === undefined ? 0 : iat * 1000 + <number>this.parameters.renewAfter * 1000;
    if (this.sessionModel) {
      const stored = sub ? await this.readRecord(sub) : undefined;
      if (stored?.ttl > Date.now()) {
        Object.assign(session, stored.session);
        session.uuid = sub;
      } else {
        renewAt = Infinity;
      }
    }
    // Only bearer sessions carry a token scope: a browser session is never restricted
    delete session.scopes;
    delete session.clientId;
    const { hadUser } = session;
    // The cookie of a session that is over is left as it is: the browser may have got another one since
    if (iat === undefined || (await this.isEnded(session))) {
      session.logout();
      delete session.uuid;
      renewAt = Infinity;
    } else if (session.hadUser !== hadUser) {
      // Learned now: written at once, or the session would outlive its user
      renewAt = 0;
    }
    if (this.sessionModel) {
      session.uuid ??= getUuid("base64");
    }
    this.track(context, session, renewAt);
    return useCertificateResolver()?.mode === "factor" ? this.addCertificateFactor(context, session) : session;
  }

  /**
   * Remember what a request loaded or wrote
   * @param context - context of the request
   * @param session - the session
   * @param renewAt - when its cookie must be renewed (ms)
   */
  protected track(context: Context, session: Session, renewAt: number): void {
    const { sid, uuid, userId, authAt } = session;
    this.loaded.set(context, { sid, uuid, userId, authAt, content: this.contentOf(session), renewAt });
  }

  /**
   * Whether an authenticated session reached its longest lifetime, was revoked (logout, login or second factor that
   * replaced it, revocation of its user), is older than the last password change of its user, or outlived its user
   *
   * Costs the cached denylist lookups of {@link TokenService.isSessionRevoked} and the user read of
   * {@link SessionManager.isOutdated}
   * @param session - loaded session
   * @returns true when the session must be treated as anonymous
   */
  protected async isEnded(session: Session): Promise<boolean> {
    if (session.userId === undefined) {
      return false;
    }
    const startedAt = session.startedAt();
    if (typeof startedAt === "number" && Date.now() - startedAt >= this.maxLifetimeMs()) {
      return true;
    }
    if (await useService("TokenService").isSessionRevoked(session)) {
      return true;
    }
    return this.isOutdated(session);
  }

  /**
   * Longest life of an authenticated session
   * @returns milliseconds
   */
  protected maxLifetimeMs(): number {
    return <number>this.parameters.maxLifetime * 1000;
  }

  /**
   * Seconds the session stays valid when it is written now: the idle lifetime, shortened so that an authenticated
   * session never outlives its longest lifetime
   * @param session - session to write
   * @returns seconds, at least 1
   */
  protected remainingTtl(session: Session): number {
    const idle = this.parameters.cookie.maxAge;
    if (session.userId === undefined) {
      return idle;
    }
    return Math.max(1, Math.min(idle, Math.floor((session.startedAt() + this.maxLifetimeMs() - Date.now()) / 1000)));
  }

  /**
   * Whether a session was ended since the request loaded it
   *
   * Reads the store: another instance may have ended it since this one looked. Only the responses that write the
   * cookie of a session that goes on pay for it.
   * @param session - session about to be written
   * @returns true when it must not be written
   */
  protected async isEndedMeanwhile(session: Session): Promise<boolean> {
    return (await this.isOutdated(session)) || useService("TokenService").isSessionRevoked(session, true);
  }

  /**
   * End the session a request loaded, since another one replaces it
   * @param loaded - what the request loaded
   * @returns whether this request ended it (false when it was already ended), and what prevented to record it
   */
  protected async endLoaded(loaded: LoadedSession): Promise<{ ended: boolean; failure?: any }> {
    const result: { ended: boolean; failure?: any } = { ended: true };
    if (loaded.sid) {
      const ttl = loaded.userId === undefined ? ANONYMOUS_REVOCATION_TTL : this.getSessionTtl();
      try {
        result.ended = await useService("TokenService").revokeSession(loaded.sid, ttl);
      } catch (err) {
        result.failure = err;
      }
    }
    if (this.sessionModel && loaded.uuid) {
      try {
        await this.deleteRecord(loaded.uuid);
      } catch (err) {
        result.failure ??= err;
      }
    }
    return result;
  }

  /**
   * Read the record of a session
   * @param uuid - the record, that may be gone: logout from another browser window, or cleaned up after its lifetime
   * @returns the record, undefined when it is gone
   */
  protected async readRecord(uuid: string): Promise<Pick<SessionModel, "ttl" | "session"> | undefined> {
    try {
      return await this.sessionModel.get(uuid);
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Delete the record of a session
   * @param uuid - the record, that may be gone
   */
  protected async deleteRecord(uuid: string): Promise<void> {
    if (await this.sessionModel.exists(uuid)) {
      await this.sessionModel.delete(uuid);
    }
  }

  /**
   * Write the session cookie when the session changed or its cookie is old enough to be renewed
   *
   * A session that was ended while the request ran is never written: the response would put it back in a browser that
   * got another cookie, or none, since.
   * @override
   * @throws SessionNotEnded when the end of the session cannot be recorded: for a logout, after the cookie is cleared
   */
  async save(context: Context, session: Session) {
    if (!isWebContext(context)) {
      return;
    }
    if (session.stateless) {
      return;
    }
    const loaded: LoadedSession = this.loaded.get(context) ?? {
      content: this.contentOf(new Session()),
      renewAt: Infinity
    };
    const logged = session.userId !== undefined;
    const sameUser = session.userId === loaded.userId;
    const replaced = !sameUser || (logged && (!session.sid || session.sid !== loaded.sid));
    if (!replaced && Date.now() < loaded.renewAt && this.contentOf(session) === loaded.content) {
      return;
    }
    // The same login goes on, under another identifier when it was replaced (second factor)
    const continued = sameUser && session.authAt === loaded.authAt;
    if (!session.sid || (!sameUser && session.sid === loaded.sid)) {
      session.sid = (!replaced && loaded.sid) || getUuid("base64");
    }
    let failure: any;
    if (replaced) {
      const end = await this.endLoaded(loaded);
      if (continued && end.failure) {
        this.log("ERROR", "Cannot end the session replaced by a second factor", end.failure);
        throw new SessionNotEnded();
      }
      if (continued && !end.ended) {
        return;
      }
      failure = end.failure;
    }
    if ((!replaced || continued) && (await this.isEndedMeanwhile(session))) {
      return;
    }
    if (logged && session.startedAt() === undefined) {
      // Authenticated without Session.login, or by an earlier version: its lifetime starts now
      session.firstSeenAt = Date.now();
    }
    await rememberUser(session);
    const ttl = this.remainingTtl(session);
    if (this.sessionModel) {
      // A login, a second factor or a logout never keeps the identifier the browser already had
      session.uuid = replaced ? getUuid("base64") : (session.uuid ?? loaded.uuid ?? getUuid("base64"));
      const record = { uuid: session.uuid, session: this.toStored(session), ttl: Date.now() + ttl * 1000 };
      if (await this.sessionModel.exists(session.uuid)) {
        await this.sessionModel.update(record);
      } else {
        await this.sessionModel.create(record);
      }
    }
    const value = await useCrypto().jwtSign(
      this.sessionModel ? {} : { ...this.toStored(session) },
      SecretString.unwrap({
        ...this.parameters.jwt,
        ...(this.sessionModel ? { subject: session.uuid.toString() } : {}),
        expiresIn: ttl
      })
    );
    // Checked last: nothing is awaited between this and the cookie of the response
    if ((!replaced || continued) && (await this.isEndedMeanwhile(session))) {
      if (this.sessionModel) {
        await this.deleteRecord(session.uuid);
      }
      return;
    }
    this.track(context, session, Date.now() + <number>this.parameters.renewAfter * 1000);
    SecureCookie.sendCookie(
      context,
      this.parameters.cookie.name,
      value,
      new CookieOptions(
        Object.assign(new CookieOptions(this.parameters.cookie), { maxAge: ttl }),
        context.getHttpContext()
      )
    );
    if (failure) {
      this.log("ERROR", "Cannot end the session that was replaced", failure);
      if (!logged && loaded.userId !== undefined) {
        throw new SessionNotEnded();
      }
    }
  }
}
