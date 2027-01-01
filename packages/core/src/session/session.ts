import { getUuid, NotEnumerable } from "@webda/utils";

/**
 * MFA progress of a session
 */
export type MfaState = "none" | "pending" | "verified";

/** Verification of one MFA operation on one owner, with its original timestamp. */
export interface MfaVerification {
  /**
   * Method
   */
  method: string;
  /**
   * Verified at
   */
  verifiedAt: number;
  /**
   * Owner
   */
  owner: string;
}

/**
 * Options for {@link Session.login}
 */
export interface LoginOptions {
  /**
   * Provider
   */
  provider?: string;
  /**
   * Amr
   */
  amr?: string[];
  /**
   * MFA
   */
  mfa?: MfaState;
  /** When the second factor was verified (ms), only kept with `mfa: "verified"` */
  mfaAt?: number;
  /**
   * MFA verifications
   */
  mfaVerifications?: Record<string, MfaVerification>;
}

/**
 * Workload identity of an application session, see {@link Session.loginApplication}
 */
export interface ApplicationIdentity {
  /**
   * Application principal name, IAM sees it as `app:<principal>`
   */
  principal: string;
  /**
   * Issuer (`iss`) of the token that authenticated the application
   */
  issuer: string;
  /**
   * Subject (`sub`) of the token
   */
  subject: string;
  /**
   * Extra groups of the application, IAM sees them as `app-group:<group>`
   */
  groups?: string[];
  /**
   * Verified claims of the token
   */
  claims?: Record<string, unknown>;
}

/**
 * What the check of a session reads
 */
export interface SessionReads extends Partial<Pick<Session, "sid" | "refreshFamily" | "userId" | "authAt">> {
  /**
   * Key of its record, with a session model
   */
  record?: string;
}

/**
 * What a session was loaded from, to check it again on a connection that stays open
 */
export interface SessionCredential {
  /**
   * User it authenticates
   */
  userId?: string;
  /**
   * When it expires (ms)
   */
  expiresAt?: number;
  /**
   * What {@link isActive} looks for in the stores, so that the checks of many connections read it together
   */
  reads?: SessionReads;
  /**
   * Whether a new request carrying it would still get the session, its expiry apart
   *
   * The answer may be a few seconds old: it is asked for each operation of an open connection.
   * @returns false when it is not accepted anymore
   * @throws any error when it cannot tell
   */
  isActive(): Promise<boolean>;
}

/**
 * Credential of the sessions: never part of what a session holds, stores or sends
 */
const credentials = new WeakMap<Session, SessionCredential>();

/**
 * Declare what a session was loaded from
 * @param session - the session
 * @param credential - its credential
 */
export function setSessionCredential(session: Session, credential: SessionCredential): void {
  credentials.set(session, credential);
}

/**
 * Get what a session was loaded from
 * @param session - the session
 * @returns its credential, undefined when nothing declared it
 */
export function getSessionCredential(session: Session): SessionCredential | undefined {
  return credentials.get(session);
}

/** The sessions a session manager keeps in a store: the browser only has their identifier */
const keptOnServer = new WeakSet<object>();

/**
 * Declare that the content of a session stays on the server, for a session manager that keeps it in a store
 * @param session - the session
 */
export function markKeptOnServer(session: Session): void {
  keptOnServer.add(session);
}

/**
 * Whether the content of a session stays on the server: what it holds is then not given to its user
 * @param session - the session
 * @returns true when a session manager keeps it in a store
 */
export function isKeptOnServer(session: Session): boolean {
  return keptOnServer.has(session);
}

/** A result kept by `@SessionCache()` */
export type SessionCacheEntry = { value?: any; timestamp: number; ttl?: number };

/**
 * Session
 */
export class Session {
  /**
   * Whether changed is enabled
   */
  @NotEnumerable
  protected changed: boolean = false;
  /**
   * Session uuid
   */
  uuid?: string;
  /**
   * User id
   */
  userId?: string;
  /**
   * Ident used
   */
  identUsed?: string;

  /**
   * User current roles
   */
  roles?: string[];

  /**
   * Results of the `@SessionCache()` methods, by object then by call, for a session kept on the server
   */
  cache?: Record<string, Record<string, SessionCacheEntry>>;

  /**
   * Authentication provider used
   */
  provider?: string;

  /**
   * Authentication methods used
   */
  amr?: string[];

  /** Authentication methods verified only for this request */
  @NotEnumerable
  transientAmr?: string[];

  /**
   * MFA state of the session
   */
  mfa?: MfaState;
  /**
   * When the second factor was last verified (ms timestamp): a proof time, never advanced by a token refresh.
   * Undefined unless `mfa === "verified"`; sessions verified before it existed have none and are never fresh
   */
  mfaAt?: number;
  /**
   * MFA verifications
   */
  mfaVerifications?: Record<string, MfaVerification>;

  /**
   * Refresh token family identifier
   */
  refreshFamily?: string;

  /**
   * When the session was authenticated (ms timestamp, stamped by {@link Session.login}): a session older than the
   * last password change of its user, or than the longest session lifetime, is loaded as anonymous
   */
  authAt?: number;

  /**
   * When the session manager first wrote a session whose login time is unknown (ms): it bounds its life like
   * `authAt`, without proving a recent login
   */
  firstSeenAt?: number;

  /**
   * Identifier of the authenticated session: new at each login and each second factor verification, so the session
   * manager can end the session it replaces
   */
  sid?: string;

  /**
   * Whether the user was seen in the user store since the login: such a session ends with its user. Undefined for an
   * application that keeps no object for its users
   */
  hadUser?: boolean;

  /**
   * Operation globs the bearer token is restricted to (OAuth scope); undefined means unrestricted. Never set on
   * cookie sessions.
   */
  scopes?: string[];

  /**
   * OAuth client the bearer token was issued to
   */
  clientId?: string;

  /**
   * Application (workload) identity when authenticated by OIDC: mutually exclusive with userId
   *
   * An application session has no current user, so ownership checks never mistake an application for a user
   */
  application?: ApplicationIdentity;

  /**
   * Session is stateless (not persisted in cookies)
   */
  @NotEnumerable
  stateless?: boolean;

  /**
   * Login
   * @param userId - the user identifier
   * @param identUsed - the identity used
   * @param options - login options including provider, amr, and mfa state
   */
  login(userId: string, identUsed: string, options: LoginOptions = {}) {
    delete this.application;
    // Computed for who the session was
    delete this.cache;
    // Read again from the user it is now logged as
    delete this.roles;
    this.userId = userId;
    this.identUsed = identUsed;
    this.provider = options.provider;
    this.amr = options.amr ?? [];
    delete this.transientAmr;
    this.mfa = options.mfa ?? "none";
    if (this.mfa === "verified" && options.mfaAt !== undefined) {
      this.mfaAt = options.mfaAt;
    } else {
      delete this.mfaAt;
    }
    this.mfaVerifications = options.mfaVerifications ?? {};
    this.authAt = Date.now();
    delete this.firstSeenAt;
    delete this.hadUser;
    this.sid = getUuid("base64");
  }
  /**
   * Login an application (workload identity): the session becomes stateless and has no user
   * @param application - the application identity
   * @param options - authentication methods, `["oidc"]` by default
   * @param options.amr - authentication methods used
   */
  loginApplication(application: ApplicationIdentity, options: { amr?: string[] } = {}) {
    this.logout();
    this.stateless = true;
    this.application = application;
    this.provider = application.issuer;
    this.amr = options.amr ?? ["oidc"];
  }

  /**
   * If session is authenticated as an application
   * @returns true if the condition is met
   */
  isApplication(): boolean {
    return this.application !== undefined && this.userId === undefined;
  }

  /**
   * Logout
   */
  logout() {
    delete this.application;
    delete this.cache;
    delete this.userId;
    delete this.identUsed;
    delete this.roles;
    delete this.provider;
    delete this.amr;
    delete this.transientAmr;
    delete this.mfa;
    delete this.mfaAt;
    delete this.mfaVerifications;
    delete this.refreshFamily;
    delete this.authAt;
    delete this.firstSeenAt;
    delete this.sid;
    delete this.hadUser;
    delete this.scopes;
    delete this.clientId;
  }

  /**
   * Time the life of the session is counted from
   * @returns the login, or when the session was first written when its login is unknown (ms)
   */
  startedAt(): number | undefined {
    return this.authAt ?? this.firstSeenAt;
  }

  /**
   * If session is authenticated
   * @returns true if the condition is met
   */
  isLogged(): boolean {
    return this.userId !== undefined && this.mfa !== "pending";
  }

  /**
   * If session is pending MFA verification
   * @returns true if the condition is met
   */
  isPending(): boolean {
    return this.userId !== undefined && this.mfa === "pending";
  }

  /**
   * Record a second factor verified now on an already identified session (login completion or step-up): keeps the
   * user, ident, provider, `authAt` and refresh family, and takes a new session identifier
   * @param amr - second factor method(s) verified, added to the session methods
   * @param now - verification time (ms)
   */
  markMfaVerified(amr: string[], now: number = Date.now()): void {
    this.mfa = "verified";
    this.mfaAt = now;
    this.amr = [...new Set([...(this.amr ?? []), ...amr])];
    this.sid = getUuid("base64");
  }

  /**
   * Return ms since the second factor was verified, Infinity when it never was
   * @param now - reference time (ms)
   * @returns ms since the second factor was verified, Infinity when it never was
   */
  mfaAge(now: number = Date.now()): number {
    return this.mfa === "verified" && typeof this.mfaAt === "number" ? now - this.mfaAt : Infinity;
  }

  /**
   * Session is dirty and requires save
   * @returns true if the condition is met
   */
  isDirty(): boolean {
    return this.changed;
  }

  /**
   * Add a method proved only for the current request.
   * @param method - authentication method
   */
  addTransientAmr(method: string): void {
    if (this.amr?.includes(method)) return;
    this.amr = [...(this.amr ?? []), method];
    this.transientAmr = [...(this.transientAmr ?? []), method];
  }

  /**
   * Get authentication methods safe to persist in a cookie or token
   * @returns authentication methods safe to persist in a cookie or token
   */
  getPersistentAmr(): string[] {
    return (this.amr ?? []).filter(method => !this.transientAmr?.includes(method));
  }

  /**
   * Get the proxy to be able to track modification
   * @returns this for chaining
   */
  getProxy(): this {
    const proxyHandler: ProxyHandler<Record<PropertyKey, any>> = {
      set: (obj, property, value) => {
        this.changed = true;
        obj[property] = value;
        return true;
      },
      deleteProperty: (obj, property) => {
        this.changed = true;
        return Reflect.deleteProperty(obj, property);
      },
      get: (obj, property) => {
        const value = obj[property];
        if (value !== null && typeof value === "object") {
          return new Proxy(value, proxyHandler);
        }
        return value;
      }
    };
    const proxy = new Proxy(this as Record<PropertyKey, any>, proxyHandler) as this;
    const credential = credentials.get(this);
    if (credential) {
      credentials.set(proxy, credential);
    }
    if (keptOnServer.has(this)) {
      keptOnServer.add(proxy);
    }
    return proxy;
  }
}

/**
 * Unknown session that allows all keys
 */
export class UnknownSession extends Session {
  /**
   * Allow any type of fields
   */
  [key: string]: any;
}

/**
 * Session a permission is evaluated on
 *
 * A session waiting for its second factor is not authenticated yet: it already carries its user, its provider and
 * its first factor, so a permission evaluated on it would grant what only a completed login may get. Such a session
 * is seen as an empty one, the way an anonymous caller is.
 * @param session - the session of the caller
 * @returns the session, or an empty object while it waits for its second factor
 */
export function authenticatedSession<T extends object>(session: T | undefined): T | Record<string, never> {
  if (!session || (session as { mfa?: MfaState }).mfa === "pending") {
    return {};
  }
  return session;
}
