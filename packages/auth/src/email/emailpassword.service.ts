import { randomUUID } from "node:crypto";
import {
  type AccountAccess,
  AttemptLedger,
  type AuthResult,
  Ident,
  type AbstractMailer,
  isWebContext,
  MAX_PASSWORD_BYTES,
  MemoryStore,
  markChanged,
  networkPrefix,
  Operation,
  parseEmailAddress,
  type Password,
  type PasswordCaller,
  type PasswordHashing,
  Route,
  type ProviderInfo,
  registerPasswordHashing,
  registerPasswordPolicy,
  registerPasswordThrottle,
  runAsSystem,
  runWithin,
  saveWhen,
  SecureCookie,
  Store,
  Service,
  ServiceParameters,
  useContext,
  useCrypto,
  useDynamicService,
  useModelMetadata,
  UnknownStoredTypeError,
  type EscrowBlob,
  type ThrottleParameters,
  type User,
  type UserKeys,
  verifyDummyPassword,
  type WebContext,
  WebdaError
} from "@webda/core";
import { WEBDA_PRIMARY_KEY } from "@webda/models";
import { getUuid } from "@webda/utils";
import type { AuthProvider } from "../provider.js";
import { useAuthentication } from "../provider.js";
import {
  AccountExists,
  AccountUnverified,
  IdentLinkedElsewhere,
  InvalidCredentials,
  ReauthenticationRequired,
  RegistrationDisabled,
  Throttled,
  TokenInvalid
} from "../errors.js";
import { EMAIL_TOKEN_TTL, signEmailToken, verifyEmailToken } from "./tokens.js";
import { canSend, isConditionFailure, type SendSlot } from "../throttle.js";
import { LoginAttempts } from "./loginattempts.model.js";
import { type LoginAttempt, type LoginCount, LoginCounter, type OpenedLogin } from "./logincounter.js";

/** When the email is verified relative to account creation */
export type VerificationMode = "before" | "after" | "none";

/** EmailPasswordProvider parameters */
export class EmailPasswordParameters extends ServiceParameters {
  /**
   * Mailer service name
   * @default "Mailer"
   */
  mailer: string;
  /**
   * Verification mode
   * @default "before"
   */
  verification: VerificationMode;
  /** Password rules
   * @default { "policy": ".{8,}" }
   */
  password: {
    /**
     * Policy
     * @default ".{8,}"
     */
    policy: string;
    verifier?: string;
  };
  /** Throttling
   * @default { "resendDelay": 14400000, "failedBeforeDelay": 3, "lockout": 900000, "delay": 1000 }
   */
  throttle: {
    /**
     * Resend delay
     * @default 14400000
     */
    resendDelay: number;
    /**
     * Failed logins of one source (client address) on one account, and failed checks of the current password of an
     * account, before a delay is asked between two attempts
     * @default 3
     */
    failedBeforeDelay: number;
    /**
     * Longest delay between two attempts, in milliseconds
     * @default 900000
     */
    lockout: number;
    /**
     * First delay between two attempts, in milliseconds: each further failure doubles it, up to `lockout`
     * @default 1000
     */
    delay?: number;
    /**
     * Failed logins on one account, from all the sources that never logged in to it, before they are delayed
     * @default 10 times `failedBeforeDelay`
     */
    accountFailedBeforeDelay?: number;
    /**
     * Failed logins of one source, on all the accounts it never logged in to, before they are delayed
     * @default 10 times `failedBeforeDelay`
     */
    sourceFailedBeforeDelay?: number;
    /**
     * Failed logins of one IPv6 /48 network, on all the accounts its addresses never logged in to, before they are
     * delayed
     * @default 10 times `sourceFailedBeforeDelay`
     */
    networkFailedBeforeDelay?: number;
    /**
     * Registrations of one source before they are delayed (10 times more for an IPv6 /48 network)
     * @default 10 times `failedBeforeDelay`
     */
    registrationsBeforeDelay?: number;
    /**
     * Records kept in the store of `Webda/LoginAttempts` to count the failed logins per email, with or without account.
     * Emails share one when there are more. Same value on every instance
     * @default 100000
     */
    slots?: number;
  };
  /**
   * Algorithm and cost of the password hashes and how many are computed or wait at once (process-wide, like the
   * password policy)
   * @default { "algorithm": "scrypt", "cost": 15, "parallelization": 3, "concurrency": 2, "queue": 32 }
   */
  hashing?: Partial<PasswordHashing>;
  /**
   * Cookie that recognizes a browser that already logged in to an account: its failed logins have their own count.
   * Set `sameSite` to "none" when the pages are on another site than the API, as for the session cookie
   * @default { "name": "webda-device", "maxAge": 7776000, "sameSite": "lax" }
   */
  deviceCookie?: {
    /** Name of the cookie */
    name?: string;
    /** Lifetime in seconds */
    maxAge?: number;
    /** Same site */
    sameSite?: "none" | "strict" | "lax";
    /** Domain of the cookie, the host of the request only when not set */
    domain?: string;
  };
  /**
   * Browser redirects for emailed links (no defaults: init() refuses a missing required one). `failure` and `recover`
   * are always required, `verified` and `register` unless `verification` is "none". `recover` receives the recovery
   * link as `?token=...` (the page then calls Auth.Password.Recover). `confirm` (default `failure`) receives a
   * verification link opened without the matching session, with `?reason=LOGIN_REQUIRED&token=...`: log in then call
   * Auth.Email.Verify with the token
   * @default {}
   */
  redirects: { verified?: string; failure?: string; register?: string; confirm?: string; recover?: string };
  /**
   * Path of the routes of this provider, relative to the API root
   * @default "/auth/email"
   */
  url: string;
  /**
   * Public address of the API root (e.g. "https://api.example.com", with the API prefix when there is one): emailed
   * links are `<baseUrl><url>/...`. Required to send any mail: a link is never built from the request
   */
  baseUrl?: string;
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
    this.password = { ...this.password, policy: this.password?.policy ?? ".{8,}" };
    this.throttle = {
      ...this.throttle,
      resendDelay: this.throttle?.resendDelay ?? 14400000,
      failedBeforeDelay: this.throttle?.failedBeforeDelay ?? 3,
      lockout: this.throttle?.lockout ?? 900000
    };
    this.deviceCookie = { name: "webda-device", maxAge: 7776000, sameSite: "lax", ...this.deviceCookie };
    if (typeof this.baseUrl === "string") {
      this.baseUrl = this.baseUrl.replace(/\/+$/, "");
    }
    return this;
  }
}

/** Sources remembered per account */
const KNOWN_SOURCES = 8;

/** Time (ms) between two removals of the expired counts */
const SWEEP_INTERVAL = 3600000;

/** Audience of the device cookie: no other token of the application is taken for one */
const DEVICE_AUDIENCE = "webda-device";

/**
 * Key of the login attempts on an account: the same for every spelling of an address, so none of them gives new
 * attempts
 * @param email - email sent by the client, or uid of an email ident
 * @returns the address, the trimmed lower-case value when it is not exactly one address
 */
function accountKey(email: string): string {
  return parseEmailAddress(email)?.address ?? email.trim().toLowerCase();
}

/** What a mailed link says of an account that has the address without having proved it */
interface LinkNotes {
  /** It never proved anything: it can be recovered with the address */
  accountExists?: boolean;
  /** It has a proven identity: proving the address only takes the address away from it */
  otherAccount?: boolean;
}

/**
 * Check an address used as the prefix of emailed links
 * @param address - configured address
 * @returns true for an http(s) url without credentials, query or fragment
 */
function isPublicAddress(address: string): boolean {
  // A URL parser reads a backslash as a slash, a mail client may not
  if (address.includes("\\")) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}

/**
 * Profile attributes a client may set: attributes of the user model input schema (so neither `@readOnly` nor
 * `@serverOnly`), minus behaviors, relations and primary key fields
 * @param model - user model
 * @returns the allowed attribute names
 */
function allowedProfileKeys(model: any): Set<string> {
  const meta: any = useModelMetadata(model);
  const relations = meta?.Relations ?? {};
  const denied = new Set<string>([
    ...(model.prototype?.[WEBDA_PRIMARY_KEY] ?? ["uuid"]),
    ...(relations.behaviors ?? []).map((r: any) => r.attribute),
    ...(relations.links ?? []).map((r: any) => r.attribute),
    ...(relations.queries ?? []).map((r: any) => r.attribute),
    ...(relations.maps ?? []).map((r: any) => r.attribute),
    ...(relations.binaries ?? []).map((r: any) => r.attribute),
    ...(relations.parent ? [relations.parent.attribute] : [])
  ]);
  const props = Object.keys(meta?.Schemas?.Input?.properties ?? {});
  return new Set(props.filter(k => !denied.has(k)));
}

/**
 * Sanitize profile
 * @param model - user model
 * @param profile - client supplied profile
 * @returns the profile restricted to the attributes the model allows
 */
function sanitizeProfile(model: any, profile: any): any {
  const safe: any = {};
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return safe;
  const allowed = allowedProfileKeys(model);
  for (const [key, value] of Object.entries(profile)) {
    if (allowed.has(key)) safe[key] = value;
  }
  return safe;
}

/**
 * Email + password login method
 *
 * The password policy, hashing options and password-change throttle are process-wide: resolve() registers the ones
 * of this provider and stop() restores the defaults. With several instances the last one resolved wins.
 *
 * An address is an identity only once proven. An account that never proved its address keeps it, with its data and
 * password, whoever logs in or registers with that address: only a recovery, by whoever receives the mail, takes it
 * over, and then nothing added to it before is kept ({@link Authentication.resetCredentials}).
 *
 * Known residual exposure: Auth.Email.Register answers AccountExists for a proven email (enumeration).
 *
 * Under `allowedEmailDomains` an email must be verified: with `verification` "after" or "none" a new registration is
 * unverified and therefore refused (EMAIL_DOMAIN_NOT_ALLOWED); use "before".
 * @WebdaModda EmailPasswordProvider
 */
export class EmailPasswordProvider<T extends EmailPasswordParameters = EmailPasswordParameters>
  extends Service<T>
  implements AuthProvider
{
  /**
   * Provider name
   */
  readonly providerName = "email";

  /** @override */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.usePasswordRules(params));
    return this;
  }

  /**
   * Set the policy, the hashing and the throttle of the passwords
   * @param params - the parameters
   * @param params.password - the `password` parameter
   * @param params.hashing - the `hashing` parameter
   * @param params.throttle - the `throttle` parameter
   * @throws SyntaxError when the policy is not a regular expression
   */
  protected usePasswordRules({ password, hashing, throttle }: T): void {
    const verifierName = password.verifier;
    const regexp = new RegExp(password.policy);
    registerPasswordPolicy(
      verifierName
        ? { validate: (p, u) => useDynamicService<any>(verifierName).validate(p, u) }
        : {
            validate: async p => {
              if (typeof p !== "string" || Buffer.byteLength(p, "utf8") > MAX_PASSWORD_BYTES) {
                return false;
              }
              return runWithin(
                100,
                () => regexp.test(p),
                () => new WebdaError.BadRequest("Password policy evaluation timed out")
              );
            }
          }
    );
    registerPasswordHashing(hashing);
    registerPasswordThrottle(this.attemptThrottle(throttle));
  }

  /**
   * Check what the mails and the redirections need
   * @param params - the parameters
   * @param params.verification - the `verification` parameter
   * @param params.mailer - the `mailer` parameter
   * @param params.redirects - the `redirects` parameter
   * @param params.baseUrl - the `baseUrl` parameter
   * @throws FatalInitError when a mail could not be sent, or would lead somewhere else than a configured address
   */
  protected checkParameters({ verification, mailer, redirects, baseUrl }: T): void {
    if (verification !== "none" && !useDynamicService(mailer)) {
      throw new WebdaError.FatalInitError(`EmailPasswordProvider requires a Mailer service '${mailer}'`);
    }
    const required: (keyof EmailPasswordParameters["redirects"])[] = [
      "failure",
      "recover",
      ...(verification !== "none" ? (["verified", "register"] as const) : [])
    ];
    for (const key of required) {
      if (!redirects?.[key]) {
        throw new WebdaError.FatalInitError(
          `EmailPasswordProvider '${this.getName()}' requires the 'redirects.${key}' parameter`
        );
      }
    }
    if (baseUrl && !isPublicAddress(baseUrl)) {
      throw new WebdaError.FatalInitError(
        `EmailPasswordProvider '${this.getName()}': 'baseUrl' must be an http(s) address without credentials, query, fragment or backslash`
      );
    }
  }

  /** @override */
  async init(): Promise<this> {
    await super.init();
    this.parameters.with(params => {
      this.checkParameters(params);
      const base = this.linkBase();
      if (base !== undefined && !isPublicAddress(base)) {
        throw new WebdaError.FatalInitError(
          `EmailPasswordProvider '${this.getName()}': 'baseUrl' must be an http(s) address without credentials, query, fragment or backslash`
        );
      }
      // The address in a mail cannot come from the request that triggers it
      if (base === undefined && useDynamicService(this.parameters.mailer)) {
        throw new WebdaError.FatalInitError(
          `EmailPasswordProvider '${this.getName()}' requires the 'baseUrl' parameter: the public address of the API, used in the emailed links`
        );
      }
    });
    const isLocal = (model: any) => Store.storeOf(model) instanceof MemoryStore;
    if (isLocal(LoginAttempts) && !isLocal(useAuthentication().getIdentModel())) {
      this.log(
        "WARN",
        "Failed logins are counted per instance: each one gives as many attempts. Map Webda/LoginAttempts to a shared store"
      );
    }
    const sweep = () =>
      this.logins
        .sweep()
        .catch(err =>
          this.log(
            "WARN",
            "Cannot read Webda/LoginAttempts: every login fails while its table or collection is missing",
            err
          )
        );
    clearInterval(this.sweepTimer);
    // The start does not wait for it: it can read every record
    void sweep();
    this.sweepTimer = setInterval(sweep, SWEEP_INTERVAL);
    this.sweepTimer.unref();
    return this;
  }

  /** @override */
  async stop(): Promise<void> {
    clearInterval(this.sweepTimer);
    registerPasswordPolicy(undefined);
    registerPasswordHashing(undefined);
    registerPasswordThrottle(undefined);
    await super.stop();
  }

  /**
   * Get public info
   * @returns public info
   */
  getPublicInfo(): ProviderInfo {
    return { name: "email", type: "password" };
  }

  /**
   * Get the email ident
   * @param email - normalised email, or the raw value of a login: an ident stored before the emails were validated
   * is found under the value it holds
   * @returns the email ident
   */
  protected async getIdent(email: string): Promise<Ident | undefined> {
    if (!email || email.includes(":")) {
      return undefined;
    }
    return runAsSystem(() => (useAuthentication() as any).findIdent("email", email));
  }

  /**
   * Return the configured address of the routes of this provider
   * @returns `<baseUrl><url>` (or `url` when it is already absolute), undefined when no public address is configured
   */
  protected linkBase(): string | undefined {
    const { url, baseUrl } = this.parameters;
    if (/^\w+:\/\//.test(url)) {
      return url;
    }
    return baseUrl ? `${baseUrl.replace(/\/+$/, "")}/${url.replace(/^\/+/, "")}` : undefined;
  }

  /**
   * Absolute link for an emailed token, built from the configuration only: whoever triggers a mail does not choose
   * where its link leads
   * @param path - path under the provider url
   * @param token - token
   * @returns url
   * @throws Error when no public address is configured
   */
  buildLink(path: string, token: string): string {
    const base = this.linkBase();
    if (base === undefined) {
      throw new WebdaError.CodeError(
        "AUTH_ERROR",
        `EmailPasswordProvider '${this.getName()}' cannot send a link without the 'baseUrl' parameter`
      );
    }
    return `${base}${path}?token=${encodeURIComponent(token)}`;
  }

  /**
   * Send mail
   * @param template - mail template
   * @param to - recipient
   * @param url - link
   * @param token - token
   * @param notes - what to say of another account with the address
   */
  protected async sendMail(
    template: "EMAIL_REGISTER" | "EMAIL_RECOVERY",
    to: string,
    url: string,
    token: string,
    notes: LinkNotes = {}
  ): Promise<void> {
    const ctx = useContext<any>();
    await useDynamicService<AbstractMailer>(this.parameters.mailer).send({
      to,
      locale: ctx?.getLocale?.(),
      template,
      replacements: { url, token, to, accountExists: !!notes.accountExists, otherAccount: !!notes.otherAccount }
    });
  }

  /** Failed logins on each email, with or without account, in the store */
  protected logins = new LoginCounter(() => ({
    attempt: this.attemptThrottle(),
    account: this.accountThrottle(),
    networkShare: this.networkShare(),
    slots: this.parameters.throttle.slots ?? 100000
  }));

  /** Removal of the expired counts */
  protected sweepTimer?: ReturnType<typeof setInterval>;

  /** Failed logins of each source on all the accounts, counted in this process */
  protected sources = new AttemptLedger();

  /** Registrations counted in this process, per source */
  protected registrations = new AttemptLedger();

  /**
   * Return the throttle of the attempts of one source on one account
   * @param throttle - the throttle of the parameters
   * @returns the throttle of the attempts of one source on one account
   */
  protected attemptThrottle(throttle: T["throttle"] = this.parameters.throttle): ThrottleParameters {
    const { failedBeforeDelay, lockout, delay } = throttle;
    return { failedBeforeDelay, lockout, delay };
  }

  /**
   * Return the source a request comes from
   * @param ctx - request context
   * @returns the client IPv4 address or IPv6 /64 network, "" when the request has none
   */
  protected sourceOf(ctx: any): string {
    // One IPv6 subscriber holds a whole /64 at least: its addresses are one source
    return networkPrefix(ctx?.getHttpContext?.()?.getClientIp?.(), 64);
  }

  /**
   * Return the network a request comes from: what shares the capacity of the server and of an account
   * @param ctx - request context
   * @returns the client IPv4 address or IPv6 /48 network, "" when the request has none
   */
  protected networkOf(ctx: any): string {
    return networkPrefix(ctx?.getHttpContext?.()?.getClientIp?.());
  }

  /**
   * Find the tag stored for a source that logged in to an account
   * @param user - user
   * @param source - client address
   * @returns the tag, undefined when the source never logged in
   */
  protected async knownTag(user: User | undefined, source: string): Promise<string | undefined> {
    if (!source) {
      return undefined;
    }
    // As many digests for any user, or none: their time must not tell whether there is one
    const decoy = await useCrypto().hmac("known-source");
    const signed = `known-source\n${user?.getUUID()}\n${source}`;
    let known: string | undefined;
    for (let i = 0; i < KNOWN_SOURCES; i++) {
      const tag = user?.__knownSources?.[i];
      if (await useCrypto().hmacVerify(signed, tag ?? decoy)) known ??= tag;
    }
    return known;
  }

  /**
   * Remember a source on a user, last (does not save the user)
   *
   * The digest is keyed: without the keys of the application, the address cannot be found by trying them all.
   * @param user - user
   * @param source - client address, ignored when unknown
   */
  protected async rememberSource(user: User, source: string): Promise<void> {
    if (!source) {
      return;
    }
    const known = await this.knownTag(user, source);
    const others = (user.__knownSources ?? []).filter(tag => tag !== known);
    const tag = known ?? (await useCrypto().hmac(`known-source\n${user.getUUID()}\n${source}`));
    user.__knownSources = [...others, tag].slice(-KNOWN_SOURCES);
  }

  /**
   * Read the device cookie
   * @param ctx - request context
   * @returns its claims, empty without a valid cookie
   */
  protected async deviceClaims(ctx: any): Promise<any> {
    return SecureCookie.load(this.parameters.deviceCookie!.name!, {}, ctx, { audience: DEVICE_AUDIENCE });
  }

  /**
   * Return the id of the browser when its device cookie was set by a login to this account with the current password
   * @param claims - claims of the cookie
   * @param user - user, when it exists
   * @returns the id, undefined for any other browser
   */
  protected deviceOf(claims: any, user: User | undefined): string | undefined {
    return user && claims.sub === user.getUUID() && claims.at >= (user.password?.changedAt ?? 0)
      ? claims.jti
      : undefined;
  }

  /**
   * Set the device cookie of a browser whose user just proved the password
   * @param ctx - request context
   * @param user - user
   * @param device - id of the browser, when it has one for this account
   */
  protected async rememberDevice(ctx: any, user: User, device: string = getUuid("base64")): Promise<void> {
    if (!isWebContext(ctx)) {
      return;
    }
    const { deviceCookie } = this.parameters;
    await SecureCookie.save(
      deviceCookie!.name!,
      ctx,
      { sub: user.getUUID(), jti: device, at: Date.now() },
      { audience: DEVICE_AUDIENCE, expiresIn: deviceCookie!.maxAge },
      deviceCookie
    );
  }

  /**
   * Return the counts kept in this process a login attempt is subject to
   * @param attempt - where the attempt comes from
   * @returns name, key and throttle of each
   */
  protected localCounts(attempt: LoginAttempt): [LoginCount, string, ThrottleParameters][] {
    const { source, network, known, device } = attempt;
    if (device || known || !source) {
      return [];
    }
    const throttle = this.attemptThrottle();
    const { sourceFailedBeforeDelay, networkFailedBeforeDelay } = this.parameters.throttle;
    const perSource = sourceFailedBeforeDelay ?? 10 * (throttle.failedBeforeDelay as number);
    const counts: [LoginCount, string, ThrottleParameters][] = [
      ["source", source, { ...throttle, failedBeforeDelay: perSource }]
    ];
    if (network !== source) {
      counts.push(["network", network, { ...throttle, failedBeforeDelay: networkFailedBeforeDelay ?? 10 * perSource }]);
    }
    return counts;
  }

  /**
   * Return the throttle of the attempts of all the unknown sources on one account
   * @returns the throttle of the attempts of all the unknown sources on one account
   */
  protected accountThrottle(): ThrottleParameters {
    const throttle = this.attemptThrottle();
    const { accountFailedBeforeDelay } = this.parameters.throttle;
    return { ...throttle, failedBeforeDelay: accountFailedBeforeDelay ?? 10 * (throttle.failedBeforeDelay as number) };
  }

  /**
   * Return how many failed logins one network may add to the count of an account
   * @returns a third of the free attempts of the account: one network alone never delays the others
   */
  protected networkShare(): number {
    return Math.max(1, Math.floor((this.accountThrottle().failedBeforeDelay as number) / 3));
  }

  /**
   * Count a login attempt before the password is checked and decide whether it must be refused
   *
   * Each count has free attempts then a delay doubling up to `lockout` between two attempts:
   * - this source, and its IPv6 /48 network, on the accounts it never logged in to (`sourceFailedBeforeDelay`,
   *   `networkFailedBeforeDelay`), in the memory of this process;
   * - on this email, in the store, so shared by every instance (see {@link LoginCounter}): this source
   *   (`failedBeforeDelay`), its IPv6 network, and all the sources that never logged in to this account
   *   (`accountFailedBeforeDelay`, one network only adds a third of it);
   * - a browser that already logged in to this account (device cookie) only has its own (`failedBeforeDelay`).
   *
   * A source that already logged in to the account is only subject to its count on this account: failed logins from
   * elsewhere, or on other accounts from an address shared with others, never keep the owner out. A refused attempt
   * is not counted anywhere.
   * @param attempt - where the attempt comes from
   * @param opened - record of the email
   * @returns the count that refuses this attempt without checking the password, undefined when it goes on
   */
  protected async countLogin(attempt: LoginAttempt, opened: OpenedLogin): Promise<LoginCount | undefined> {
    const counts = this.localCounts(attempt);
    const refusing = counts.find(([, key, throttle]) => this.sources.isDelayed(key, throttle));
    if (refusing) {
      return refusing[0];
    }
    // Taken before the store answers: parallel attempts of one source do not all pass
    counts.forEach(([, key, throttle]) => this.sources.count(key, throttle));
    const refused = await this.logins.count(attempt, opened);
    if (refused) {
      this.uncountSource(attempt);
    }
    return refused;
  }

  /**
   * Take back what {@link countLogin} counted in this process
   * @param attempt - the value given to countLogin
   */
  protected uncountSource(attempt: LoginAttempt): void {
    this.localCounts(attempt).forEach(([, key]) => this.sources.uncount(key));
  }

  /**
   * Count a registration before its password is hashed
   * @param source - client address
   * @param network - its network
   * @returns a function that takes the count back
   * @throws Throttled when this source, or its network, registers too much
   */
  protected countRegistration(source: string, network: string): () => void {
    const throttle = this.attemptThrottle();
    const perSource = this.parameters.throttle.registrationsBeforeDelay ?? 10 * (throttle.failedBeforeDelay as number);
    const counts: [string, ThrottleParameters][] = [];
    if (source) counts.push([source, { ...throttle, failedBeforeDelay: perSource }]);
    if (network !== source) counts.push([network, { ...throttle, failedBeforeDelay: 10 * perSource }]);
    if (counts.some(([key, params]) => this.registrations.isDelayed(key, params))) {
      throw new Throttled();
    }
    counts.forEach(([key, params]) => this.registrations.count(key, params));
    return () => counts.forEach(([key]) => this.registrations.uncount(key));
  }

  /**
   * Replace the hash of a password that was just verified when its algorithm or cost is outdated. The login goes on
   * whatever happens: the next one tries again
   * @param user - user who logged in
   * @param password - the verified password
   * @param caller - who logged in
   */
  protected async upgradeHash(user: User, password: string, caller: PasswordCaller): Promise<void> {
    const credential = user.password as Password;
    if (!credential.needsUpgrade()) {
      return;
    }
    const verified = credential.fingerprint();
    try {
      await credential.upgrade(password, caller);
      // The password may have been changed while the new hash was computed, or be changed right now: the old one must
      // not come back
      const current = await user.ref().get();
      if ((current.password as Password).fingerprint() === verified) {
        await user
          .ref()
          .patch({ password: credential } as any, "__credentialChangedAt" as any, current.__credentialChangedAt);
      }
    } catch (err) {
      this.log("WARN", "Password hash not upgraded", err);
    }
  }

  /**
   * Check a password sent by somebody who is not logged in: counts the attempt before the check, remembers the address
   * and the browser after a success, and replaces an outdated hash
   *
   * An address that used up its attempts on this email is refused before the user is looked for: `find` is not called.
   * @param value - email, in any of its spellings: they share the same counts
   * @param find - looks for its user, with the same reads whether it exists or not
   * @param password - password to check
   * @throws Throttled when the password was not checked
   * @throws InvalidCredentials when it is not the one of the user, or there is no user
   */
  protected async checkPassword(value: string, find: () => Promise<User | undefined>, password: string): Promise<void> {
    const ctx = useContext<any>();
    const auth = useAuthentication();
    const email = accountKey(value);
    const source = this.sourceOf(ctx);
    const network = this.networkOf(ctx);
    const claims = await this.deviceClaims(ctx);
    const opened = await this.logins.open({ email, source, network, known: false });
    // A browser that logged in to an account has a count of its own
    if (opened.delayed && !claims.sub) {
      if (source) {
        await auth.emit("Authentication.LoginFailed", { context: ctx, throttled: true } as any);
      }
      throw new Throttled();
    }
    const user = await find();
    const device = this.deviceOf(claims, user);
    const known = !!(await this.knownTag(user, source));
    const attempt: LoginAttempt = { email, source, network, known, device };
    // Counted before verifying: parallel guesses each take their turn, they cannot all be checked
    const refusing = await this.countLogin(attempt, opened);
    if (refusing) {
      // Only what this address did itself is reported: others can fill the other counts
      if (source && (refusing === "source" || refusing === "pair")) {
        await auth.emit("Authentication.LoginFailed", { context: ctx, user, throttled: true } as any);
      }
      throw new Throttled();
    }
    const stored = user?.password;
    const caller: PasswordCaller = { network, known: known || !!device };
    let verified: boolean;
    try {
      verified = stored?.hasPassword()
        ? await stored.verify(password, caller)
        : await verifyDummyPassword(password, caller);
    } catch (err) {
      // Nothing was checked (the server is busy): this attempt is held against nobody
      this.uncountSource(attempt);
      await this.logins.uncount(attempt);
      throw err;
    }
    if (!verified) {
      await auth.emit("Authentication.LoginFailed", { context: ctx, user } as any);
      throw new InvalidCredentials();
    }
    // A verified password is the one of a user
    const account = user as User;
    this.uncountSource(attempt);
    await this.logins.clear(attempt);
    await runAsSystem(async () => {
      if (source && !known) {
        await this.rememberSource(account, source);
        await account.ref().patch({ __knownSources: account.__knownSources } as any);
      }
      await this.upgradeHash(account, password, { ...caller, known: true });
    });
    await this.rememberDevice(ctx, account, device);
  }

  /**
   * Login with email and password
   *
   * The answer and its cost are the same for an email without account as for a wrong password: the store gets the same
   * reads and writes and, unless the attempt is refused, a password hash is computed in both cases.
   * @param email - email
   * @param password - password
   * @returns the auth result
   */
  // Schemas are compiled per class: name them explicitly so any service instance name works
  @Operation({
    id: "Auth.Email.Login",
    input: "EmailPasswordProvider.login.input",
    output: "EmailPasswordProvider.login.output",
    rest: { method: "post", path: "auth/email/login" }
  })
  async login(email: string, password: string): Promise<AuthResult> {
    const ctx = useContext<any>();
    const auth = useAuthentication();
    let ident: Ident | undefined;
    let user: User | undefined;
    const find = async () => {
      ident = await this.getIdent(email.trim().toLowerCase());
      // Without account, a user that does not exist is read: the time of an answer does not tell it
      const userId = ident?.getUser()?.toString() ?? randomUUID();
      user = await runAsSystem(() => auth.getUserModel().ref(userId).getForUpdate()).catch(() => undefined);
      return user;
    };
    await this.checkPassword(email, find, password);
    // A verified password is the one of a user, found through its ident
    const [account, emailIdent] = [user as User, ident as Ident];
    return auth.complete({
      provider: "email",
      providerUid: emailIdent.providerUid,
      email: emailIdent.providerUid,
      emailVerified: emailIdent.isVerified(),
      amr: ["pwd"],
      user: account
    });
  }

  /**
   * Register with email and password
   * @param email - email
   * @param password - password
   * @param token - register token from the emailed link (verification "before")
   * @param profile - extra user fields
   * @returns the auth result, or verification_sent
   */
  // Schemas are compiled per class: name them explicitly so any service instance name works
  @Operation({
    id: "Auth.Email.Register",
    input: "EmailPasswordProvider.register.input",
    output: "EmailPasswordProvider.register.output",
    rest: { method: "post", path: "auth/email/register" }
  })
  async register(email: string, password: string, token?: string, profile?: any): Promise<any> {
    const ctx = useContext<any>();
    if (ctx.getSession()?.isLogged()) {
      throw new WebdaError.Gone("Already logged in");
    }
    const normalized = Ident.normalizeEmail(email);
    const mode = this.parameters.verification;
    const auth = useAuthentication();
    // Closed registration is closed for every provider, not only for those registering through complete()
    if (!auth.getParameters().registration) {
      throw new RegistrationDisabled();
    }
    const existing = await this.getIdent(normalized);
    const held = existing?.getUser() ? existing : undefined;
    // A proven address refuses: logging in as its owner here would skip the password check
    if (held?.isVerified()) {
      throw new AccountExists();
    }
    let verified = false;
    if (token) {
      // The proof is honoured in every mode
      const claims = await verifyEmailToken(token, "register");
      if (claims.email !== normalized) {
        throw new TokenInvalid();
      }
      verified = true;
    } else if (mode === "before" || (held && this.canProve())) {
      // An address held without proof is registered like in "before": the proof first
      // Refuse early what the policy would refuse later
      auth.applyPolicy({
        provider: "email",
        providerUid: normalized,
        email: normalized,
        emailVerified: true,
        amr: ["pwd"]
      });
      // Same silent throttle as a logged-out StartVerification: the answer never depends on it
      await this.sendUnownedLink(normalized);
      return { status: "verification_sent" };
    } else if (held) {
      // No way to send a proof link: the owner goes through recovery
      throw new AccountExists();
    }
    const base = {
      provider: "email",
      providerUid: normalized,
      email: normalized,
      emailVerified: verified,
      amr: ["pwd"]
    };
    // Nothing is created when the email policy refuses
    auth.applyPolicy(base);
    if (held) {
      const holder = await runAsSystem(() => auth.holderOf(held));
      if (holder) {
        return this.verifyHolder(held, holder, password);
      }
    }
    const safeProfile = sanitizeProfile(auth.getUserModel(), profile);
    const user: User = await runAsSystem(() =>
      auth.getUserModel().create({ ...safeProfile, email: normalized } as any, false)
    );
    // Hashing is the expensive part: one source cannot ask for it without limit
    const source = this.sourceOf(ctx);
    const network = this.networkOf(ctx);
    const uncount = this.countRegistration(source, network);
    try {
      await (user as any).password.set(password, { network });
    } catch (err) {
      // Nothing was hashed: refused by the policy, or the server is busy
      uncount();
      throw err;
    }
    await this.rememberSource(user, source);
    const identity = { ...base, user };
    await auth.emit("Authentication.PasswordCreate", {
      context: ctx,
      user,
      password: (user as any).password.fingerprint()
    } as any);
    await auth.emit("Authentication.Register", {
      context: ctx,
      user,
      data: safeProfile,
      identId: `${normalized}:email`,
      identity
    } as any);
    await runAsSystem(async () => {
      if (held) {
        // Its account does not exist anymore, or proved another identity and not this address. Taken last: a refused
        // password leaves everything as it was
        if (!(await auth.releaseAddress(held))) throw new AccountExists();
        await held.ref().delete();
      }
      await user.save();
    });
    let result: AuthResult;
    try {
      result = await auth.complete(identity, { newUser: true });
    } catch (err) {
      await runAsSystem(() => user.delete());
      throw err;
    }
    await this.rememberDevice(ctx, user);
    if (mode === "after") {
      const t = await signEmailToken("verify", { email: normalized, sub: user.getUUID() });
      await this.sendMail("EMAIL_REGISTER", normalized, this.buildLink("/verify", t), t);
    }
    return result;
  }

  /**
   * Finish a registration on an address an account already holds: whoever received the link and knows the password of
   * that account is its owner, it becomes proven and he is logged in. The account never changes otherwise. Whoever
   * opened it may know the password too: what was added to it before this proof is removed.
   * @param ident - email ident of the account
   * @param user - user of the account
   * @param password - password given to register
   * @returns the auth result
   * @throws AccountUnverified when the password is not the one of the account: recovery gives it to the receiver of
   * the mails
   */
  protected async verifyHolder(ident: Ident, user: User, password: string): Promise<AuthResult> {
    const auth = useAuthentication();
    try {
      await this.checkPassword(ident.providerUid, async () => user, password);
    } catch (err) {
      throw err instanceof InvalidCredentials ? new AccountUnverified() : err;
    }
    // Read here: the system context has no client address
    const ctx = useContext<any>();
    const source = this.sourceOf(ctx);
    const { account, summary } = await runAsSystem(async () => {
      const userId = user.getUUID();
      const reset = (await auth.isUnproven(userId)) ? await auth.endUnproven(userId, ident, ctx) : undefined;
      const account = reset?.user ?? user;
      await ident.ref().patch({ verifiedAt: new Date() } as any);
      await this.rememberSource(account, source);
      await account.ref().patch({ __knownSources: account.__knownSources } as any);
      return { account, summary: reset?.summary };
    });
    await this.rememberDevice(ctx, account);
    const result = await auth.complete({
      provider: "email",
      providerUid: ident.providerUid,
      email: ident.providerUid,
      emailVerified: true,
      amr: ["pwd"],
      user: account
    });
    return { ...result, ...(summary ? { accountReset: summary } : {}) };
  }

  /**
   * Return true when a registration link can be emailed and followed: a mailer and the `redirects.register` page
   * @returns true when a registration link can be emailed and followed
   */
  protected canProve(): boolean {
    return !!this.parameters.redirects.register && !!useDynamicService(this.parameters.mailer);
  }

  /**
   * Send (or resend) a verification link
   *
   * Logged in: the link proves the email for the current account (`sub` is only in the token, the ident does not
   * change until Auth.Email.Verify is called by the same session); an address another user proved is refused.
   * Logged out: always answers with no content and never reveals anything; a link is only sent for an email nobody
   * proved.
   * @param email - email
   */
  @Operation({
    id: "Auth.Email.StartVerification",
    input: "EmailPasswordProvider.startVerification.input",
    rest: { method: "post", path: "auth/email/verification" }
  })
  async startVerification(email: string): Promise<void> {
    const ctx = useContext<any>();
    const normalized = Ident.normalizeEmail(email);
    const userId: string | undefined = ctx.getSession()?.isLogged() ? ctx.getCurrentUserId() : undefined;
    if (!userId) {
      await this.sendUnownedLink(normalized);
      return;
    }
    const own = (await this.getIdent(normalized))?.getUser()?.toString() === userId;
    // An address more is a way more to log in
    if (!own) useAuthentication().requireRecentLogin(ctx);
    // Only a logged-out request is ignored silently
    const { url, token, release, ...notes } = (await runAsSystem(() => this.prepareLink(normalized, userId)))!;
    await this.sendOrRelease("EMAIL_REGISTER", normalized, url, token, release, notes);
  }

  /**
   * Logged-out link: a register link is emailed, without awaiting the mail, only for an email nobody proved and
   * whose send throttle allows it; anything else is silently ignored, and everything while the registration is closed
   * @param normalized - normalised email
   */
  protected async sendUnownedLink(normalized: string): Promise<void> {
    // The link could only fail; same answer for every email, before reading anything about it
    if (!useAuthentication().getParameters().registration) return;
    const link = await runAsSystem(() => this.prepareLink(normalized, undefined)).catch(err =>
      this.hideUnknownType(err)
    );
    if (!link) return;
    const { url, token, release, ...notes } = link;
    // Not awaited: the answer must not depend on whether a mail was sent
    this.detachMail("EMAIL_REGISTER", this.sendOrRelease("EMAIL_REGISTER", normalized, url, token, release, notes));
  }

  /**
   * Take the right to send a mail: of concurrent requests, only one gets it
   * @param ident - ident of the address, as it was read to check the delay
   * @param slot - which send timestamp
   * @returns what gives the right back when the mail does not leave, undefined when another request took it
   */
  protected async takeSendSlot(ident: Ident, slot: SendSlot): Promise<(() => Promise<void>) | undefined> {
    const last = ident[slot];
    const now = Date.now();
    try {
      await ident.ref().patch({ [slot]: now } as any, slot as any, last as any);
    } catch (err) {
      if (isConditionFailure(err)) return undefined;
      throw err;
    }
    return this.releaseOf(ident, slot, now, last);
  }

  /**
   * Return what gives back the right to send a mail
   * @param ident - ident of the address
   * @param slot - which send timestamp
   * @param taken - the timestamp written to take it
   * @param last - the timestamp before
   * @returns the function to call when the mail did not leave
   */
  protected releaseOf(ident: Ident, slot: SendSlot, taken: number, last: number = 0): () => Promise<void> {
    return () => runAsSystem(() => ident.ref().patch({ [slot]: last } as any, slot as any, taken as any));
  }

  /**
   * Send a link; when the mail does not leave, the next request can send it
   * @param template - mail template
   * @param to - address
   * @param url - link
   * @param token - token of the link
   * @param release - gives back the right to send
   * @param notes - what to say of another account with the address
   */
  protected async sendOrRelease(
    template: "EMAIL_REGISTER" | "EMAIL_RECOVERY",
    to: string,
    url: string,
    token: string,
    release: () => Promise<void>,
    notes?: LinkNotes
  ): Promise<void> {
    try {
      await this.sendMail(template, to, url, token, notes);
    } catch (err) {
      await release();
      throw err;
    }
  }

  /**
   * Answer a logged out caller as for an unknown email when the application cannot read its record
   * @param err - the error of the lookup, thrown again when it is any other one
   * @returns undefined
   */
  protected hideUnknownType(err: any): undefined {
    if (!(err instanceof UnknownStoredTypeError)) throw err;
    this.log("ERROR", `An ident is stored with the type '${err.type}', which the application does not know`);
    return undefined;
  }

  /**
   * Check and mark the send throttle of an email ident, then sign the token to email; runs as system
   * @param normalized - normalised email
   * @param userId - logged user (verify token), undefined for a logged-out register token
   * @returns the token to send and what to say of another account with the address, undefined when nothing must be sent
   * (logged out only)
   * @throws IdentLinkedElsewhere / PreconditionFailed / Throttled (logged in only)
   */
  protected async prepareLink(
    normalized: string,
    userId: string | undefined
  ): Promise<({ url: string; token: string; release: () => Promise<void> } & LinkNotes) | undefined> {
    const { resendDelay } = this.parameters.throttle;
    const auth = useAuthentication();
    let ident = await this.getIdent(normalized);
    const owner = ident?.getUser()?.toString();
    if (!userId && (ident?.isVerified() || (owner && !this.canProve()))) {
      return undefined;
    }
    if (userId && ident?.isVerified()) {
      // Only a proven address belongs to someone
      if (owner && owner !== userId) {
        throw new IdentLinkedElsewhere();
      }
      throw new WebdaError.PreconditionFailed("Email already verified");
    }
    // Counted apart: the mails a logged user asks for never delay the registration link of the address owner
    const slot = userId ? "_lastVerifySentAt" : "_lastSentAt";
    // Nothing that can fail comes between the slot and the mail
    const token = await signEmailToken(userId ? "verify" : "register", { email: normalized, sub: userId });
    const url = this.buildLink("/verify", token);
    const notes = ident && owner && owner !== userId ? await this.notesOf(ident) : {};
    let release: (() => Promise<void>) | undefined;
    if (!ident) {
      // Unowned: only tracks the send throttle
      ident = new (auth.getIdentModel())({ ...Ident.key(normalized, "email"), email: normalized } as any);
      const now = Date.now();
      ident[slot] = now;
      try {
        await ident.getRepository().create(ident);
      } catch (err) {
        // A concurrent request just created it: its own mail may be of the other kind
        if (await this.getIdent(normalized)) return this.prepareLink(normalized, userId);
        if (userId) throw err;
        return undefined;
      }
      release = this.releaseOf(ident, slot, now);
    } else if (canSend(ident, resendDelay, undefined, slot)) {
      release = await this.takeSendSlot(ident, slot);
    }
    if (!release) {
      if (userId) throw new Throttled();
      return undefined;
    }
    return { url, token, release, ...notes };
  }

  /**
   * Return what to say to who receives the mails of an address that an account has without having proved it
   * @param ident - email ident with a user
   * @returns whether that account can be recovered with the address, or only loses it
   */
  protected async notesOf(ident: Ident): Promise<LinkNotes> {
    return runAsSystem(async () => {
      const auth = useAuthentication();
      if (await auth.isStale(ident)) return { otherAccount: true };
      return (await auth.holderOf(ident)) ? { accountExists: true } : {};
    });
  }

  /**
   * Tell the owner of an account that it lost an address somebody else proved; nothing without mailer
   * @param email - address removed from the account
   * @param to - proven address of the owner
   */
  addressReleased(email: string, to: string): void {
    const mailer = useDynamicService<AbstractMailer>(this.parameters.mailer);
    if (!mailer) return;
    this.detachMail(
      "EMAIL_ADDRESS_REMOVED",
      (async () => mailer.send({ to, template: "EMAIL_ADDRESS_REMOVED", replacements: { to, email } }))()
    );
  }

  /**
   * Tell the owner of an account that an identity can now log in to it; nothing without mailer
   * @param ident - linked ident
   * @param to - address of the owner
   */
  identityLinked(ident: Ident, to: string): void {
    const mailer = useDynamicService<AbstractMailer>(this.parameters.mailer);
    if (!mailer) return;
    const replacements = { to, provider: ident.provider, email: ident.email };
    // A mailer that throws, or returns no promise, does not fail the login either
    this.detachMail(
      "EMAIL_IDENTITY_LINKED",
      (async () => mailer.send({ to, template: "EMAIL_IDENTITY_LINKED", replacements }))()
    );
  }

  /**
   * Keep track of a mail that is not awaited; failures are logged without any secret
   * @param template - mail template
   * @param sent - mail being sent
   */
  protected detachMail(template: string, sent: Promise<any>): void {
    const pending: Promise<void> = sent
      .catch(err => this.log("ERROR", `Cannot send ${template} mail`, err?.code ?? err?.name))
      .finally(() => this.pendingMails.delete(pending));
    this.pendingMails.add(pending);
  }

  /** Mails sent without being awaited */
  protected pendingMails = new Set<Promise<void>>();

  /**
   * Wait for the mails sent without being awaited (logged out verification, recovery)
   */
  async flushMails(): Promise<void> {
    while (this.pendingMails.size) {
      await Promise.all([...this.pendingMails]);
    }
  }

  /**
   * Mark an email as verified: only the session of the user named by the token can complete it
   * @param token - verify token
   * @returns status
   */
  @Operation({
    id: "Auth.Email.Verify",
    input: "EmailPasswordProvider.verify.input",
    output: "EmailPasswordProvider.verify.output",
    rest: { method: "post", path: "auth/email/verify" }
  })
  async verify(token: string): Promise<{ status: "verified" } & AccountAccess> {
    return this.verifyWith(token, useContext<any>());
  }

  /**
   * Verify with an explicit context
   * @param token - verify token
   * @param ctx - context whose session must match the token
   * @returns status
   */
  protected async verifyWith(token: string, ctx: any): Promise<{ status: "verified" } & AccountAccess> {
    const claims = await verifyEmailToken(token, "verify");
    return { status: "verified", ...(await this.completeVerify(claims, ctx)) };
  }

  /**
   * Return true when the session is logged as the user of the token
   * @param claims - verified token claims
   * @param claims.sub - user id
   * @param ctx - context
   * @returns true when the session is logged as the user of the token
   */
  protected sessionMatches(claims: { sub?: string }, ctx: any): boolean {
    return !!claims.sub && !!ctx?.getSession?.()?.isLogged() && ctx.getCurrentUserId() === claims.sub;
  }

  /**
   * Complete a verification; nothing changes unless every check passes. The person holds both the mailbox and a session
   * that logged in recently: the address becomes proven and nothing is removed
   * @param claims - verified token claims
   * @param claims.email - email of the token
   * @param claims.sub - user id
   * @param ctx - context
   * @returns what gives access to the account, for the person to recognize
   * @throws ReauthenticationRequired when the login of the session is too old; the link still works after a new login
   */
  protected async completeVerify(claims: { email: string; sub?: string }, ctx: any): Promise<AccountAccess> {
    if (!ctx?.getSession?.()?.isLogged()) {
      throw new WebdaError.Unauthorized("Login required");
    }
    if (!claims.sub || !this.sessionMatches(claims, ctx)) {
      throw new IdentLinkedElsewhere();
    }
    const userId = claims.sub;
    return runAsSystem(async () => {
      // The ident may have been removed since the mail was sent: this proof adds the address again
      const ident = await this.getIdent(claims.email);
      const auth = useAuthentication();
      // A link followed twice changes nothing the second time
      if (!ident?.isVerified()) auth.requireRecentLogin(ctx);
      const claim = await auth.claimEmail(claims.email, userId, ident);
      if (claim !== "claimed") {
        throw claim === "held" ? new AccountUnverified() : new IdentLinkedElsewhere();
      }
      return auth.describeAccess(userId);
    });
  }

  /**
   * Make one of the verified emails of the current user their main email (`User.email`)
   * @param email - a verified email of the current user
   * @throws WebdaError.PreconditionFailed when the email is not a verified email of the current user
   */
  @Operation({
    id: "Auth.Email.Primary",
    input: "EmailPasswordProvider.setPrimary.input",
    rest: { method: "post", path: "auth/email/primary" }
  })
  async setPrimary(email: string): Promise<void> {
    const ctx = useContext<any>();
    if (!ctx.getSession()?.isLogged()) {
      throw new WebdaError.Unauthorized("Login required");
    }
    const userId: string = ctx.getCurrentUserId();
    const normalized = Ident.normalizeEmail(email);
    await runAsSystem(async () => {
      const ident = await this.getIdent(normalized);
      // The same answer whatever the reason: this never tells whose address it is
      if (!ident?.isVerified() || ident.getUser()?.toString() !== userId) {
        throw new WebdaError.PreconditionFailed("Not a verified email of this account");
      }
      await useAuthentication()
        .getUserModel()
        .ref(userId)
        .patch({ email: normalized } as any);
    });
  }

  /**
   * Start password recovery; always succeeds to avoid revealing accounts. For an address never proven, on an account
   * that has a proven identity, the mail has a register link instead: it leads to a new account. The mail only goes
   * to a stored email that is exactly one address
   * @param email - email
   */
  @Operation({
    id: "Auth.Password.StartRecovery",
    input: "EmailPasswordProvider.startRecovery.input",
    rest: { method: "post", path: "auth/password/recovery" }
  })
  async startRecovery(email: string): Promise<void> {
    // Without a public address no link can be sent: the same silent answer for every email
    if (this.linkBase() === undefined) return;
    const auth = useAuthentication();
    // An ident stored before the emails were validated is found under the value it holds
    const stored = email.trim().toLowerCase();
    const found = await runAsSystem(async () => {
      const ident = await this.getIdent(stored);
      return ident?.getUser() ? { ident, stale: await auth.isStale(ident) } : undefined;
    }).catch(err => this.hideUnknownType(err));
    if (!found) return;
    if (found.stale) {
      const recipient = parseEmailAddress(found.ident.providerUid)?.address;
      if (recipient) await this.sendUnownedLink(recipient);
      return;
    }
    await runAsSystem(async () => {
      const ident = await this.getIdent(stored).catch(err => this.hideUnknownType(err));
      // A dead link never holds the next one back
      const resendDelay = Math.min(this.parameters.throttle.resendDelay, EMAIL_TOKEN_TTL.recover * 1000);
      // Counted apart: anybody can have a registration link sent, it must not hold the recovery back
      if (!ident?.getUser() || !canSend(ident, resendDelay, undefined, "_lastRecoverySentAt")) return;
      const recipient = parseEmailAddress(ident.providerUid)?.address;
      if (!recipient) return;
      const user = await useAuthentication()
        .getUserModel()
        .ref(ident.getUser().toString())
        .get()
        .catch(() => undefined);
      if (!user || !(user as any)?.password?.hasPassword()) return;
      const t = await signEmailToken("recover", {
        email: ident.providerUid,
        sub: user.getUUID(),
        pwdAt: (user as any).password.changedAt
      });
      const url = this.buildLink("/recover", t);
      const release = await this.takeSendSlot(ident, "_lastRecoverySentAt");
      if (!release) return;
      this.detachMail("EMAIL_RECOVERY", this.sendOrRelease("EMAIL_RECOVERY", recipient, url, t, release));
    });
  }

  /**
   * Set a new password from a recovery link (does not log in): revokes the refresh tokens and ends every session of
   * the user (see `Session.authAt`), resets the login attempts of the email ident
   * @param token - recover token
   * @param password - new password
   */
  @Operation({
    id: "Auth.Password.Recover",
    input: "EmailPasswordProvider.recover.input",
    rest: { method: "post", path: "auth/password/recover" }
  })
  async recover(token: string, password: string): Promise<void> {
    const claims = await verifyEmailToken(token, "recover");
    const userId = claims.sub;
    if (!userId) throw new TokenInvalid();
    // Read here: the system context has no client address
    const source = this.sourceOf(useContext());
    const network = this.networkOf(useContext());
    await runAsSystem(async () => {
      const auth = useAuthentication();
      const user: User | undefined = await auth
        .getUserModel()
        .ref(userId)
        .getForUpdate()
        .catch(() => undefined);
      if (!user || !(user as any).password || (user as any).password.changedAt !== claims.pwdAt) {
        throw new TokenInvalid();
      }
      // The link only recovers the account that still holds the address it was sent to
      const ident = await this.getIdent(claims.email);
      if (ident?.getUser()?.toString() !== user.getUUID()) {
        throw new TokenInvalid();
      }
      const proven = await auth.isProven(ident);
      if (!proven && !(await auth.isUnproven(userId))) {
        throw new TokenInvalid();
      }
      // Checked before anything changes, as the ident above: a recovery that cannot revoke the sessions must not set
      // the password
      if (!useDynamicService<any>("TokenService")) {
        throw new WebdaError.CodeError("AUTH_ERROR", "Password recovery requires the TokenService to revoke sessions");
      }
      const changedAt = user.__credentialChangedAt;
      await (user as any).password.set(password, { network, known: true });
      // Receiving the mail proves the owner: what was counted against the previous password no longer delays them
      user._passwordAttempts = 0;
      markChanged(user, ["_passwordAttempts"]);
      try {
        // A link is used once, and never replaces a password set since it was sent
        await saveWhen(user, "__credentialChangedAt", changedAt);
      } catch (err) {
        if (isConditionFailure(err)) throw new TokenInvalid();
        throw err;
      }
      if (proven) {
        await auth.revokeSessions(user, "recovery", useContext());
      } else {
        // Receiving the mail is the first proof of the account: nothing added before it is kept
        await auth.resetAccount(user, ident, "recovery", useContext());
      }
      // and their address: failed logins from elsewhere do not delay the login that follows
      await this.rememberSource(user, source);
      await user.ref().patch({ __knownSources: user.__knownSources } as any);
      // Receiving the mail proves possession of the address; the new password also ends any login lock
      await this.logins.clear({ email: accountKey(claims.email), source, network, known: false });
      if (!ident.isVerified()) await ident.ref().patch({ verifiedAt: new Date() } as any);
      await auth.emit("Authentication.PasswordUpdate", {
        context: useContext(),
        user,
        password: (user as any).password.fingerprint()
      } as any);
    });
  }

  /**
   * Change the current user's password: revokes the refresh tokens and ends the other sessions of the user, the
   * calling cookie session is re-stamped and stays logged in.
   *
   * A user with end-to-end encryption keys (`User.keys`) and a password escrow must send the escrow of the new
   * password with the change (412 otherwise): both are stored together, so the escrow always opens with the login
   * password. The client builds it with `KeyVault.createPasswordEscrow` of `@webda/sealed-client`; an escrow made for
   * another key than the active one is refused (412) before the password changes. A user whose keys have no password
   * escrow may send one to create it.
   * @param current - current password
   * @param next - new password
   * @param escrow - password escrow of the keyring key under the new password
   */
  @Operation({
    id: "Auth.Password.Change",
    input: "EmailPasswordProvider.changePassword.input",
    rest: { method: "post", path: "auth/password/change" }
  })
  async changePassword(current: string, next: string, escrow?: EscrowBlob): Promise<void> {
    const ctx = useContext<any>();
    const session = ctx.getSession();
    if (!session?.isLogged() || session.mfa === "pending") {
      throw new WebdaError.Unauthorized("Login required");
    }
    const user: User | undefined = await ctx.getCurrentUser();
    const auth = useAuthentication();
    const keys: UserKeys | undefined = (user as any).keys;
    // Another request may revoke a device or replace the keyring: the keys are only written over the ones read here, and
    // the need of an escrow is only decided from them
    const unchanged = keys ? { "keys.__revision": keys.__revision } : {};
    if (escrow) {
      if (!keys?.isSetup()) {
        throw new WebdaError.BadRequest("No encryption keys to escrow");
      }
      // Validated now, stored with the new password hash by the change below
      keys.replaceEscrow("password", escrow);
      keys.__revision = getUuid();
    } else if (keys?.isSetup() && keys.hasEscrow("password")) {
      throw new WebdaError.PreconditionFailed("The password escrow of the new password is required");
    }
    // Counts the check of the current password on the user before comparing it (see Password.change)
    await runAsSystem(() => (user as any).password.changeFrom(this.networkOf(ctx), current, next, unchanged));
    // The device cookies set with the previous password are no longer recognized
    await this.rememberDevice(ctx, user as User);
    // Every session authenticated before the change ends, except this one (a Bearer caller logs in again)
    session.authAt = Date.now();
    await auth.emit("Authentication.PasswordUpdate", {
      context: ctx,
      user,
      password: (user as any).password.fingerprint()
    } as any);
  }

  /**
   * Browser landing for recovery links: redirects a valid recover token to `redirects.recover` without consuming it,
   * anything else to `redirects.failure`; never throws
   * @param ctx - web context
   */
  @Route("./recover{?token}", ["GET"], { hidden: true })
  async recoverRedirect(ctx: WebContext): Promise<void> {
    const { recover, failure } = this.parameters.redirects;
    const token = ctx.parameter("token");
    try {
      const { email } = await verifyEmailToken(token, "recover");
      const ident = await this.getIdent(email);
      // The page warns that the identities, second factors and encryption keys of the account will be removed
      const auth = useAuthentication();
      const holder = ident?.getUser()?.toString();
      if (holder && (await runAsSystem(() => auth.isStale(ident as Ident)))) throw new TokenInvalid();
      const reset = !!holder && !(await runAsSystem(() => auth.isProven(ident as Ident)));
      ctx.writeHead(302, { Location: `${recover}?token=${encodeURIComponent(token)}${reset ? "&reset=true" : ""}` });
    } catch (err) {
      ctx.writeHead(302, {
        Location: `${failure}?reason=${encodeURIComponent((err as any)?.code ?? "TOKEN_INVALID")}`
      });
    }
  }

  /**
   * Browser landing for emailed links: verifies then redirects, never throws
   * @param ctx - web context
   */
  @Route("./verify{?token}", ["GET"], { hidden: true })
  async verifyRedirect(ctx: WebContext): Promise<void> {
    const { verified, failure, register } = this.parameters.redirects;
    const confirm = this.parameters.redirects.confirm ?? failure;
    const token = ctx.parameter("token");
    const redirect = (url: string) => ctx.writeHead(302, { Location: url });
    try {
      const claims = await verifyEmailToken(token, "verify");
      if (!claims.sub || !this.sessionMatches(claims, ctx)) {
        // Nothing changes: a mail scanner prefetching the link must not verify anything
        redirect(`${confirm}?reason=LOGIN_REQUIRED&token=${encodeURIComponent(token)}`);
        return;
      }
      const { identities, secondFactors } = await this.completeVerify(claims, ctx);
      // Counts only: the address of a page ends up in histories and logs
      redirect(`${verified}?validation=email&identities=${identities.length}&secondFactors=${secondFactors.length}`);
    } catch (err) {
      if (err instanceof ReauthenticationRequired) {
        // Nothing changed: the same link works after a new login
        redirect(`${confirm}?reason=REAUTHENTICATION_REQUIRED&token=${encodeURIComponent(token)}`);
        return;
      }
      try {
        const claims = await verifyEmailToken(token, "register");
        const ident = await this.getIdent(claims.email);
        // The page asks for the password of that account, or proposes to recover it
        const notes: LinkNotes = ident?.getUser() ? await this.notesOf(ident) : {};
        const exists = Object.keys(notes).map(note => `&${note}=true`);
        // The page warns before the password: finishing the registration removes what was added to that account
        if (notes.accountExists) exists.push("&reset=true");
        redirect(
          `${register}?token=${encodeURIComponent(token)}&email=${encodeURIComponent(claims.email)}${exists.join("")}`
        );
      } catch {
        redirect(`${failure}?reason=${encodeURIComponent((err as any)?.code ?? "TOKEN_INVALID")}`);
      }
    }
  }
}
