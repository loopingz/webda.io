import { type CryptoService, SecretString } from "../services/cryptoservice.service.js";
import { JWTOptions } from "../services/icryptoservice.js";
import { Inject, Service } from "../services/service.js";
// @ts-expect-error — untyped package (no @types/jsonwebtoken)
import jwt from "jsonwebtoken";

import { createHash } from "node:crypto";
import { CookieOptions, cookiePurpose, SecureCookie } from "./cookie.js";
import { Context, isWebContext } from "../contexts/icontext.js";
import { Duration, getUuid } from "@webda/utils";
import { ServiceParameters } from "../services/serviceparameters.js";
import {
  getSessionCredential,
  markKeptOnServer,
  Session,
  type SessionCredential,
  setSessionCredential
} from "./session.js";
import { rememberUser } from "./user.js";
import { useCertificateResolver, useCore, useService, useUserResolver } from "../core/hooks.js";
import { useCoreEvents } from "../events/events.js";
import type { IUser } from "../models/types.js";
import { runAsSystem } from "../contexts/execution.js";
import { isNotFound, SessionNotEnded } from "../errors/errors.js";
import { readInGroups } from "./groupedreads.js";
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
 * For how long (ms) an open connection reuses what a store answered about its session
 */
const CHECK_AGE = 10000;

/**
 * For how long (ms) an open connection does not ask again what a grouped read could not answer
 */
const FAILURE_AGE = 5000;

/**
 * A read of a store: when it started, until when it is used (ms) and what it returns
 */
type Read<V> = { at: number; until: number; value: Promise<V> };

/**
 * The last reads of the stores for the open connections, each reused for {@link CHECK_AGE}
 */
class RecentReads<V> {
  /**
   * Oldest first
   */
  private readonly reads = new Map<string, Read<V>>();

  /**
   * Get a read that can be used again
   * @param key - what was read
   * @returns the read, undefined when it is too old. A single read that failed is forgotten
   */
  get(key: string): Read<V> | undefined {
    const read = this.reads.get(key);
    return read && Date.now() < read.until ? read : undefined;
  }

  /**
   * Keep a read
   * @param key - what is read
   * @param value - what it returns
   * @returns what it returns
   */
  add(key: string, value: Promise<V>): Promise<V> {
    const read = this.set(key, value, Date.now() + CHECK_AGE);
    value.catch(() => this.reads.get(key) === read && this.reads.delete(key));
    return value;
  }

  /**
   * Keep a read, and forget the old ones
   * @param key - what is read
   * @param value - what it returns
   * @param until - until when it is used (ms)
   * @returns the read
   */
  private set(key: string, value: Promise<V>, until: number): Read<V> {
    const now = Date.now();
    const read = { at: now, until, value };
    this.reads.delete(key);
    this.reads.set(key, read);
    for (const [old, known] of this.reads) {
      if (now < known.until) break;
      this.reads.delete(old);
    }
    return read;
  }

  /**
   * Read together what is not known. A failure is kept for {@link FAILURE_AGE}: the checks do not ask one by one what
   * the store just refused
   * @param keys - what to read
   * @param load - reads some of the keys, in the same order
   */
  load(keys: Iterable<string>, load: (keys: string[]) => Promise<V[]>): void {
    const missing = [...new Set(keys)].filter(key => !this.get(key));
    for (const [key, value] of readInGroups(missing, load)) {
      const read = this.set(key, value, Infinity);
      value.then(
        // Usable by the check that waits for it, even when it took longer
        () => (read.until = Math.max(read.at + CHECK_AGE, Date.now() + 1000)),
        () => (read.until = Date.now() + FAILURE_AGE)
      );
    }
  }

  /**
   * Wait for a read
   * @param key - what is read
   * @returns once it is known or failed
   */
  async settled(key: string | undefined): Promise<void> {
    if (key === undefined) {
      return;
    }
    await Promise.allSettled([this.get(key)?.value]);
  }
}

/**
 * A user as the session manager reads it: only some user models have a password
 */
type SessionUser = IUser & { password?: { changedAt?: number } };

/**
 * Whether a password was changed after a login
 * @param changedAt - last change (ms)
 * @param authAt - login (ms)
 * @returns true when it was
 */
function isNewer(changedAt: number | undefined, authAt: number): boolean {
  return typeof changedAt === "number" && changedAt > authAt;
}

/**
 * Read the expiry of a token that was verified
 * @param token - the token
 * @returns milliseconds, undefined when it is not a JWT or has none
 */
function getTokenExpiry(token: string): number | undefined {
  const claims = jwt.decode(token);
  const exp = claims !== null && typeof claims === "object" ? claims.exp : undefined;
  return typeof exp === "number" ? exp * 1000 : undefined;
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
        } catch (err: any) {
          this.log("DEBUG", "Bearer resolver failed", err?.message);
        }
        if (resolved) {
          resolved.stateless = true;
          if (!getSessionCredential(resolved)) {
            setSessionCredential(resolved, {
              userId: resolved.userId,
              expiresAt: getTokenExpiry(token),
              isActive: this.reuse(async () => {
                const again = await resolver.resolveBearer(token, context);
                return again !== undefined && again.userId === resolved.userId;
              })
            });
          }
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
      return session;
    }
    const { userId, authAt, refreshFamily } = session;
    setSessionCredential(session, {
      userId,
      expiresAt: (<any>claims).exp * 1000,
      reads: { userId, authAt, refreshFamily },
      isActive: async () =>
        !(await useService("TokenService").isRevoked(claims)) && !(await this.hasLostUser(session, userId, authAt))
    });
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
    } catch (err: any) {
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
    setSessionCredential(session, {
      userId: resolution.userId,
      expiresAt: cert.validTo?.getTime(),
      isActive: this.reuse(async () => (await resolver.resolveCertificate(cert, context))?.userId === resolution.userId)
    });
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
    } catch (err: any) {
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
      const at = Date.now();
      const user = await this.readUser(session.userId);
      if (!user) {
        return session.hadUser === true;
      }
      session.hadUser = true;
      this.knownUsers.set(session, { userId: session.userId, at });
      return dated && isNewer(user.password?.changedAt, startedAt);
    } catch (err: any) {
      this.log("WARN", "Cannot check the session against the user password, session ignored", err?.message);
      return true;
    }
  }

  /**
   * Users of the open connections
   */
  private readonly users = new RecentReads<SessionUser | undefined>();

  /**
   * User that existed when a session was loaded or checked, and when (ms): the application may have sessions without
   * user object
   */
  private readonly knownUsers = new WeakMap<Session, { userId: string; at: number }>();

  /**
   * Read a user
   * @param userId - the user
   * @returns the user, undefined when it does not exist
   */
  private async readUser(userId: string): Promise<SessionUser | undefined> {
    return runAsSystem(() => useUserResolver().resolve(userId));
  }

  /**
   * Get a user that was just read for an open connection
   * @param userId - the user
   * @returns when the read started (ms) and the user, undefined when it was not read or not recently
   */
  getRecentUser(userId: string): { at: number; value: Promise<SessionUser | undefined> } | undefined {
    return this.users.get(userId);
  }

  /**
   * Whether a user was deleted, or changed its password since it logged in, like {@link isOutdated} for the open
   * connections: the read is shared by the ones of the user and reused for {@link CHECK_AGE}
   * @param session - the session
   * @param userId - the user
   * @param authAt - when it logged in, or was first seen when that is unknown (ms)
   * @returns true when the session is over
   * @throws any error when the user cannot be read
   */
  protected async hasLostUser(
    session: Session,
    userId: string | undefined,
    authAt: number | undefined
  ): Promise<boolean> {
    const hadUser = session.hadUser === true && session.userId === userId;
    if (userId === undefined || (typeof authAt !== "number" && !hadUser)) {
      return false;
    }
    let at = Date.now();
    let user: SessionUser | undefined;
    const recent = this.users.get(userId);
    if (recent) {
      ({ at } = recent);
      user = await recent.value;
    }
    const known = this.knownUsers.get(session);
    const knownAt = known?.userId === userId ? known.at : undefined;
    const existed = hadUser || knownAt !== undefined;
    // Another connection may have looked for the user before it was created
    if (!recent || (!user && existed && !(knownAt !== undefined && at > knownAt))) {
      at = Date.now();
      user = await this.users.add(userId, this.readUser(userId));
    }
    if (!user) {
      return existed;
    }
    this.knownUsers.set(session, { userId, at });
    return typeof authAt === "number" && isNewer(user.password?.changedAt, authAt);
  }

  /**
   * Read together what the checks of several open connections need, for the {@link isActive} that follow
   *
   * What a store cannot read in groups is read by each check.
   * @param credentials - what the connections were opened with
   * @returns for each credential, a promise that is resolved when its check can be done, and rejected when it cannot:
   * a connection does not wait for the others, nor fails with them
   */
  prepareChecks(credentials: SessionCredential[]): Promise<void>[] {
    const reads = credentials.map(credential => credential.reads ?? {});
    const resolver = useUserResolver();
    const resolveMany = resolver.resolveMany;
    if (resolveMany) {
      const users = reads.filter(
        (read): read is typeof read & { userId: string } => read.userId !== undefined && typeof read.authAt === "number"
      );
      this.users.load(
        users.map(read => read.userId),
        ids => runAsSystem(() => resolveMany.call(resolver, ids))
      );
    }
    const revocations = useService("TokenService").readRevocations(reads);
    return reads.map(async ({ userId }, i) => {
      await revocations[i];
      await this.users.settled(userId);
    });
  }

  /**
   * Reuse the positive answer of a check for {@link CHECK_AGE}
   * @param check - the check
   * @returns the check, that runs at most once in that time
   */
  protected reuse(check: () => Promise<boolean>): () => Promise<boolean> {
    let checkedAt = Date.now();
    return async () => {
      if (Date.now() - checkedAt < CHECK_AGE) {
        return true;
      }
      const startedAt = Date.now();
      const active = await check();
      if (active) {
        checkedAt = startedAt;
      }
      return active;
    };
  }

  /**
   * Whether the session of a connection that stays open would still be given to a new request
   *
   * It is asked for each operation of the connection: what it reads from the stores is shared and reused for a few
   * seconds. The revocations this instance did are seen at once.
   * @param session - the session as it is now: the connection may have logged another user in
   * @param credential - what it was loaded from
   * @returns false when it is over
   * @throws any error when it cannot tell
   */
  async isActive(session: Session | undefined, credential?: SessionCredential): Promise<boolean> {
    if (credential && !(await credential.isActive())) {
      return false;
    }
    if (session?.userId === undefined || session.userId === credential?.userId) {
      return true;
    }
    return (
      !(await useService("TokenService").isSessionRevoked(session)) &&
      !(await this.hasLostUser(session, session.userId, session.startedAt()))
    );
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

/**
 * Bring what another request changed in the record of a session to an open connection, which may have changed its own
 * session too
 * @param session - the session of the connection
 * @param before - what the record held
 * @param after - what it holds
 */
function applyChanges(session: Session, before: any, after: any): void {
  const target = session as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) {
      continue;
    }
    if (after[key] === undefined) {
      delete target[key];
    } else {
      target[key] = after[key];
    }
  }
}

/** Persistent session data stored in a model with a TTL */
export class SessionModel extends UuidModel {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "SessionModel";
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
   * Longest time between two checks of the session of a connection that stays open (WebSocket, streamed response,
   * gRPC stream): seconds, at least 1, or a duration such as "5m". The operations it starts check it too
   * @default 60
   */
  connectionCheckInterval?: number | string;
  /**
   * For how long an open connection is kept while its session cannot be checked (a store does not answer): seconds,
   * or a duration such as "5m"
   * @default 300
   */
  connectionGrace?: number | string;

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
    this.connectionCheckInterval = new Duration(this.connectionCheckInterval ?? 60).toSeconds();
    this.connectionGrace = new Duration(this.connectionGrace ?? 300).toSeconds();
    return this;
  }
}

/**
 * SessionManager that store info in a cookie
 *
 * The cookie is signed, not encrypted: its holder can read everything the session contains. With {@link sessionModel}
 * the cookie only names a record that holds the session.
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
   * Repository of the records that hold the sessions, set by a subclass: without it the cookie holds the session
   *
   * No parameter sets it, and no service is used for its name.
   */
  sessionModel: Repository<ModelClass<SessionModel>>;

  /**
   * What each request loaded: a save compares it with the session to end the one that was replaced
   */
  protected loaded = new WeakMap<object, LoadedSession>();

  /**
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    // A subclass can set its session model at any time of its own init()
    useCoreEvents("Webda.Init.Services", () => this.checkSessionStore(), true);
    return this;
  }

  /**
   * Warn when the configuration has a session store: Webda 3 kept the sessions in it, here they stay in the cookie
   */
  protected checkSessionStore(): void {
    if (this.sessionModel) return;
    const { services = {}, parameters = {} } = useCore().applicationConfiguration ?? {};
    const found = [
      ...Object.keys(services)
        .filter(name => /^sessionstore$/i.test(name))
        .map(name => `the service ${name}`),
      ...("sessionStore" in parameters ? ["the parameter sessionStore"] : []),
      ...(services[this.getName()]?.sessionStore ? [`the parameter sessionStore of ${this.getName()}`] : [])
    ];
    if (found.length === 0) return;
    this.log(
      "WARN",
      `The sessions are not kept in a store: ${found.join(" and ")} has no effect on them. The cookie holds the whole ` +
        "session, signed but readable by its user. To keep it on the server, set `sessionModel` in a class that " +
        "extends CookieSessionManager"
    );
  }

  /**
   * Cookie options configured on this manager, initialized with defaults if unset
   * @returns the cookie options
   */
  protected getCookieOptions(): CookieOptions {
    return (this.parameters.cookie ??= new CookieOptions({}));
  }

  /**
   * @override
   */
  getSessionTtl(): number {
    return Math.max(this.getCookieOptions().maxAge, <number>this.parameters.maxLifetime);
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
    const cookieOpts = this.getCookieOptions();
    const cookieName = cookieOpts.name!;
    // maxAge also bounds a cookie signed without an expiry by an earlier version
    const cookie = await SecureCookie.load(
      cookieName,
      session,
      context,
      SecretString.unwrap({ ...this.parameters.jwt, maxAge: cookieOpts.maxAge })
    );
    const { sub, iat, exp } = cookie;
    // Claims of the signer, written again by each save
    const sessionRecord = session as unknown as Record<string, unknown>;
    for (const claim of ["exp", "iat", "sub"]) {
      delete sessionRecord[claim];
    }
    if (session.userId !== undefined) {
      // Signed by an earlier version, without identifier: its own claims name it, so that it can be ended
      session.sid ??= createHash("sha256")
        .update(JSON.stringify({ ...session, iat }))
        .digest("base64url");
    }
    // Without `exp`: signed by an earlier version, or no cookie at all
    let renewAt = exp === undefined ? 0 : iat * 1000 + <number>this.parameters.renewAfter * 1000;
    let record: string | undefined;
    if (this.sessionModel) {
      const stored = sub ? await this.readRecord(sub) : undefined;
      if (stored && stored.ttl > Date.now()) {
        Object.assign(session, stored.session);
        session.uuid = sub;
        // As it is now: the request may change what the session shares with it
        record = JSON.stringify(stored.session);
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
    if (session.userId !== undefined) {
      const expiresAt = (exp ?? iat + cookieOpts.maxAge) * 1000;
      this.trackCredential(session, expiresAt, record === undefined ? undefined : { uuid: sub, content: record });
    }
    if (this.sessionModel) {
      session.uuid ??= getUuid("base64");
      markKeptOnServer(session);
    }
    this.track(context, session, renewAt);
    return useCertificateResolver()?.mode === "factor" ? this.addCertificateFactor(context, session) : session;
  }

  /**
   * Declare the cookie of an authenticated session as its credential
   * @param session - the session
   * @param expiresAt - when the cookie expires (ms)
   * @param record - what its record held, with a session model
   * @param record.uuid - its key
   * @param record.content - the session it holds, serialized
   */
  protected trackCredential(session: Session, expiresAt: number, record?: { uuid: string; content: string }): void {
    // The connection may log out or log another user in: the cookie is the one it was opened with
    const { sid, refreshFamily, userId, authAt, firstSeenAt, mfaAt } = session;
    const loaded = Object.assign(new Session(), { sid, refreshFamily, userId, authAt, firstSeenAt, mfaAt });
    const startedAt = session.startedAt();
    let content = record?.content;
    const checkRecord = record
      ? this.reuse(async () => {
          const stored = await (this.records.get(record.uuid)?.value ?? this.readRecord(record.uuid));
          if (!stored || !(stored.ttl > Date.now()) || stored.session.userId !== userId) {
            return false;
          }
          const current = JSON.stringify(stored.session);
          if (session.userId === userId && current !== content) {
            applyChanges(session, JSON.parse(content!), JSON.parse(current));
          }
          content = current;
          return true;
        })
      : undefined;
    setSessionCredential(session, {
      userId,
      expiresAt: typeof startedAt === "number" ? Math.min(expiresAt, startedAt + this.maxLifetimeMs()) : expiresAt,
      reads: { sid, refreshFamily, userId, authAt: startedAt, record: record?.uuid },
      isActive: async () =>
        !(await useService("TokenService").isSessionRevoked(loaded)) &&
        (!checkRecord || (await checkRecord())) &&
        !(await this.hasLostUser(session, userId, startedAt))
    });
  }

  /**
   * Records read for the open connections
   */
  private readonly records = new RecentReads<Pick<SessionModel, "ttl" | "session"> | undefined>();

  /**
   * @override
   */
  prepareChecks(credentials: SessionCredential[]): Promise<void>[] {
    const records = credentials.map(({ reads }) => reads?.record);
    if (this.sessionModel?.getMany) {
      this.records.load(
        records.filter(uuid => uuid !== undefined),
        uuids => this.sessionModel.getMany(uuids)
      );
    }
    return super.prepareChecks(credentials).map(async (ready, i) => {
      await ready;
      await this.records.settled(records[i]);
    });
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
    const idle = this.getCookieOptions().maxAge;
    const startedAt = session.startedAt();
    if (session.userId === undefined || startedAt === undefined) {
      return idle;
    }
    return Math.max(1, Math.min(idle, Math.floor((startedAt + this.maxLifetimeMs() - Date.now()) / 1000)));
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
    const cookieOpts = this.getCookieOptions();
    const cookieName = cookieOpts.name!;
    const value = await useCrypto().jwtSign(
      this.sessionModel ? {} : { ...this.toStored(session) },
      SecretString.unwrap({
        ...this.parameters.jwt,
        ...(this.sessionModel ? { subject: session.uuid!.toString() } : {}),
        expiresIn: ttl,
        purpose: cookiePurpose(cookieName)
      })
    );
    // Checked last: nothing is awaited between this and the cookie of the response
    if ((!replaced || continued) && (await this.isEndedMeanwhile(session))) {
      if (this.sessionModel && session.uuid) {
        await this.deleteRecord(session.uuid);
      }
      return;
    }
    this.track(context, session, Date.now() + <number>this.parameters.renewAfter * 1000);
    SecureCookie.sendCookie(
      context,
      cookieName,
      value,
      new CookieOptions(Object.assign(new CookieOptions(cookieOpts), { maxAge: ttl }), context.getHttpContext())
    );
    if (failure) {
      this.log("ERROR", "Cannot end the session that was replaced", failure);
      if (!logged && loaded.userId !== undefined) {
        throw new SessionNotEnded();
      }
    }
  }
}
