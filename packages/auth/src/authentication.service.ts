import {
  type AuthenticationEvents,
  type AccountAccess,
  type AccountReset,
  type AuthResult,
  type StepUpResult,
  Command,
  Counter,
  Ident,
  InvalidMfaCode,
  MFA,
  useBehaviorParameters,
  type MfaAction,
  registerLoginMfa,
  type IAuthenticationService,
  type IssuedTokens,
  isConditionFailure,
  markChanged,
  saveWhen,
  toIssuedTokens,
  Operation,
  parseEmailAddress,
  type ProviderInfo,
  type ResolvedIdentity,
  readMany,
  registerUserResolver,
  runAsSystem,
  Service,
  ServiceParameters,
  useContext,
  useCore,
  useModelInPlaceOf,
  useModelMetadata,
  useService,
  User,
  UserKeys,
  V3_PASSWORD_MAPPED,
  WebdaError
} from "@webda/core";
import { collect, type ModelClass } from "@webda/models";
import { domainToUnicode } from "node:url";
import {
  AccountExists,
  IdentLinkedElsewhere,
  LastLoginMethod,
  ReauthenticationRequired,
  MfaNotEnabled,
  MfaNotPending,
  RegistrationDisabled
} from "./errors.js";
import { isLegacyIdent, legacyIdents, legacyKey, splitLegacyKey, upgradeIdent } from "./compat/upgrade.js";
import { type AuthProvider, applyEmailPolicy, isAuthProvider, type ProviderEmailPolicy } from "./provider.js";

/** Account linking policy for unauthenticated logins matching an existing email */
export type LinkingPolicy = "never" | "verified" | "always";

/** v3 data compatibility options */
export interface AuthenticationCompatibility {
  /**
   * Read and write v3 data layouts
   * @default true
   */
  v3?: boolean;
}

/** Counts of one kind of migrated records */
export interface MigrationCounts {
  /** Records migrated (or that would be, in a dry run) */
  migrated: number;
  /** Records that look like v3 data but are not migrated (unrecognised key, foreign row) */
  skipped: number;
  /** Keys of the records whose migration failed */
  failed: string[];
}

/** Result of `webda auth migrate` */
export interface MigrationReport {
  /** v3 ident records */
  idents: MigrationCounts;
  /** Users whose stored record still has the v3 `__password` */
  users: MigrationCounts;
  /** Nothing was written */
  dryRun: boolean;
  /** Set when the ident passes stopped at the pass limit with records still migrating: run the command again */
  incomplete?: boolean;
}

/** Authentication methods (amr) that are a primary factor: a second factor only counts on top of one of them */
export const PRIMARY_FACTORS: readonly string[] = ["pwd", "oauth"];

/**
 * Return the identity without its provider tokens
 * @param identity - resolved identity
 * @returns the identity without its provider tokens
 */
function withoutTokens(identity: ResolvedIdentity): ResolvedIdentity {
  if (!identity || identity.tokens === undefined) return identity;
  const { tokens, ...rest } = identity;
  return rest as ResolvedIdentity;
}

/** Maximum ident passes of one migration */
const MIGRATION_MAX_PASSES = 100;

/** Authentication parameters */
export class AuthenticationParameters extends ServiceParameters {
  /**
   * User model
   * @default "Webda/User"
   */
  userModel: string;
  /**
   * Ident model
   * @default "Webda/Ident"
   */
  identModel: string;
  /**
   * Linking policy
   * @default "verified"
   */
  linking: LinkingPolicy;
  /**
   * Allow automatic registration of new users
   * @default true
   */
  registration: boolean;
  /**
   * v3 data compatibility
   * @default { "v3": true }
   */
  compatibility: AuthenticationCompatibility;
  /**
   * Age (s) of the login that may still add an identity or an address to the account, or abandon it: an older session
   * logs in again first. 0 to accept any session
   * @default 300
   */
  reauthMaxAge: number;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.userModel ??= "Webda/User";
    this.identModel ??= "Webda/Ident";
    this.linking ??= "verified";
    this.registration ??= true;
    this.compatibility ??= { v3: true };
    this.reauthMaxAge ??= 300;
    return this;
  }
}

/**
 * Shared authentication logic: providers hand a ResolvedIdentity to complete()
 * @WebdaModda Authentication
 */
export class Authentication<T extends AuthenticationParameters = AuthenticationParameters>
  extends Service<T, AuthenticationEvents>
  implements IAuthenticationService
{
  /**
   * Parameters
   */
  static Parameters = AuthenticationParameters;

  /**
   * Metrics
   */
  declare protected metrics?: {
    login?: Counter;
    logout?: Counter;
    registration?: Counter;
  };

  /**
   * Provider map
   */
  protected providerMap = new Map<string, AuthProvider>();
  /**
   * Login MFA attribute
   */
  protected loginMfaAttribute?: string;

  /** Stop listening to the deletions of the users */
  protected unwatchUsers?: () => void;

  /**
   * Get the configured user model
   * @returns the configured user model
   */
  getUserModel(): ModelClass<User> {
    return useModelInPlaceOf(this.parameters.userModel, User);
  }

  /**
   * Get the configured ident model
   * @returns the configured ident model
   */
  getIdentModel(): ModelClass<Ident> {
    return useModelInPlaceOf(this.parameters.identModel, Ident);
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "compatibility", "linking", "reauthMaxAge", "registration"];
  }

  /** @override */
  resolve(): this {
    super.resolve();
    this.discoverProviders();
    const userModel = this.getUserModel();
    this.getIdentModel();
    const metadata = useModelMetadata(userModel);
    const loginAttributes = (metadata.Relations?.behaviors ?? []).filter(
      relation =>
        relation.behavior === "Webda/MFA" &&
        useBehaviorParameters(userModel, relation.attribute, MFA).purpose === "login"
    );
    if (loginAttributes.length > 1) {
      throw new WebdaError.CodeError(
        "MULTIPLE_LOGIN_MFA",
        `${metadata.Identifier} declares more than one login MFA attribute`
      );
    }
    this.loginMfaAttribute = loginAttributes[0]?.attribute;
    registerLoginMfa(
      this.loginMfaAttribute
        ? {
            model: metadata.Identifier,
            attribute: this.loginMfaAttribute,
            run: (mfa, action, method, next) => this.runLoginMfa(mfa, action, method, next)
          }
        : undefined
    );
    registerUserResolver({
      resolve: async (id: string) => {
        return (await (this.getUserModel() as any).ref(id).getOrNull()) ?? undefined;
      },
      resolveMany: (ids: string[]) => readMany((this.getUserModel() as any).getRepository(), ids)
    });
    return this;
  }

  /**
   * @override
   * @throws FatalInitError when two providers share the same name
   */
  async init(): Promise<this> {
    await super.init();
    // Providers may be created after this service was resolved
    this.discoverProviders();
    this.unwatchUsers?.();
    const users = (this.getUserModel() as any).getRepository();
    const onDeleted = (evt: any) => this.forgetUser(String(evt.object_id));
    users.on("Deleted", onDeleted);
    this.unwatchUsers = () => users.off("Deleted", onDeleted);
    return this;
  }

  /**
   * Remove what logs a deleted user in: its idents, tokens and sessions. The deletion is done: a failure is logged,
   * and a session, a refresh token or a certificate is still refused for lack of user
   * @param userId - deleted user
   */
  protected async forgetUser(userId: string): Promise<void> {
    try {
      await runAsSystem(async () => {
        for (const ident of await this.listIdents(userId)) {
          await ident.ref().delete();
        }
        await useService("TokenService").revokeUser(userId);
      });
    } catch (err) {
      this.log("ERROR", `Cannot remove the idents and tokens of the deleted user ${userId}`, err);
    }
  }

  /**
   * Collect every service implementing {@link AuthProvider}
   * @throws FatalInitError when two providers share the same name
   */
  protected discoverProviders(): void {
    // The resolve() pass is best-effort (later services may not exist yet), the init() pass is authoritative
    const providers = new Map<string, AuthProvider>();
    for (const service of Object.values(useCore().getServices())) {
      if (!isAuthProvider(service)) continue;
      if (providers.has(service.providerName)) {
        throw new WebdaError.FatalInitError(`Duplicate auth provider '${service.providerName}'`);
      }
      providers.set(service.providerName, service);
    }
    this.providerMap = providers;
  }

  /** @override */
  async stop(): Promise<void> {
    registerUserResolver(undefined);
    this.unwatchUsers?.();
    this.unwatchUsers = undefined;
    await super.stop();
  }

  /**
   * Get the provider
   * @param name - provider name
   * @returns the provider
   */
  getProvider(name: string): AuthProvider | undefined {
    return this.providerMap.get(name);
  }

  /**
   * Return the email policy of that provider, undefined for unknown providers or without policy
   * @param name - provider name
   * @returns the email policy of that provider, undefined for unknown providers or without policy
   */
  protected emailPolicyFor(name: string): ProviderEmailPolicy | undefined {
    const provider = this.getProvider(name);
    if (!provider) return undefined;
    if (typeof provider.getEmailPolicy === "function") return provider.getEmailPolicy();
    const params: any = provider.getParameters?.();
    if (!params) return undefined;
    const { allowedEmailDomains, trustEmailVerification } = params;
    const strings = (v: unknown) => Array.isArray(v) && v.every(d => typeof d === "string");
    if (allowedEmailDomains !== undefined && !strings(allowedEmailDomains)) {
      throw new Error(`Invalid email policy for provider '${name}': allowedEmailDomains must be a string[]`);
    }
    if (
      trustEmailVerification !== undefined &&
      typeof trustEmailVerification !== "boolean" &&
      !strings(trustEmailVerification)
    ) {
      throw new Error(
        `Invalid email policy for provider '${name}': trustEmailVerification must be a boolean or string[]`
      );
    }
    return allowedEmailDomains === undefined && trustEmailVerification === undefined
      ? undefined
      : { allowedEmailDomains, trustEmailVerification };
  }

  /**
   * Get public info of every provider
   * @returns public info of every provider
   */
  getProviders(): ProviderInfo[] {
    return [...this.providerMap.values()].map(p => p.getPublicInfo());
  }

  /**
   * List available login methods
   * @returns providers
   */
  @Operation({ id: "Auth.Providers", rest: { method: "get", path: "auth/providers" } })
  providers(): ProviderInfo[] {
    return this.getProviders();
  }

  /**
   * Current user
   * @returns public entry of the logged user
   */
  @Operation({ id: "Auth.Me", rest: { method: "get", path: "auth/me" } })
  async me(): Promise<any> {
    const ctx = useContext();
    const user: User = ctx.getSession()?.isLogged() ? await ctx.getCurrentUser() : undefined;
    if (!user) {
      throw new WebdaError.NotFound("No user found");
    }
    await this.emit("Authentication.GetMe", { context: ctx, user } as any);
    return user.toPublicEntry();
  }

  /** @override */
  initMetrics(): void {
    super.initMetrics();
    this.metrics ??= {};
    this.metrics.login = this.getMetric<Counter>(Counter, {
      name: "auth_login",
      help: "Counter number of login per provider",
      labelNames: ["provider"]
    });
    this.metrics.logout = this.getMetric<Counter>(Counter, {
      name: "auth_logout",
      help: "Counter number of logout"
    });
    this.metrics.registration = this.getMetric<Counter>(Counter, {
      name: "auth_registration",
      help: "Counter number of registration per provider",
      labelNames: ["provider"]
    });
  }

  /**
   * Find an ident
   *
   * An email is looked up under each form it can be stored in: as given, then normalised, then with its domain in
   * Unicode form (idents stored before the domains were normalised).
   * @param provider - provider
   * @param providerUid - uid
   * @returns the ident when it exists
   */
  protected async findIdent(provider: string, providerUid: string): Promise<Ident | undefined> {
    const keys = new Set([providerUid]);
    const address = provider === "email" ? parseEmailAddress(providerUid) : undefined;
    if (address) {
      keys.add(address.address);
      keys.add(`${address.local}@${domainToUnicode(address.domain)}`);
    }
    for (const key of keys) {
      const ident = await this.findStoredIdent(provider, key);
      if (ident) return ident;
    }
    return undefined;
  }

  /**
   * Find an ident by its exact key; with `compatibility.v3`, a miss falls back to the v3 record `"<uid>_<provider>"`, upgraded on
   * the fly
   * @param provider - provider
   * @param providerUid - uid
   * @returns the ident when it exists
   */
  protected async findStoredIdent(provider: string, providerUid: string): Promise<Ident | undefined> {
    const IdentModel = this.getIdentModel();
    // The same reads whether the ident exists or not: their time must not tell it
    const current = await IdentModel.ref(Ident.key(providerUid, provider)).getOrNull();
    const legacy = this.parameters.compatibility?.v3 && IdentModel.ref(legacyKey(providerUid, provider) as any);
    const hasLegacy = legacy && (await legacy.exists());
    if (current || !hasLegacy) {
      return current ?? undefined;
    }
    // The v3-looking key of a shared store may hold another model's row: only a v3 ident is upgraded
    const v3 = await legacy.get().catch(() => undefined);
    if (!isLegacyIdent(v3, IdentModel)) {
      this.log("WARN", `Ignoring a non-ident row stored under a v3 '${provider}' ident key`);
      return undefined;
    }
    const ident = await runAsSystem(() => upgradeIdent(v3, IdentModel));
    if (ident.provider !== provider || ident.providerUid !== providerUid) {
      this.log("WARN", `v3 '${provider}' ident upgraded under another key: ignored`);
      return undefined;
    }
    return ident;
  }

  /**
   * MFA methods enabled for a user
   * @param user - user
   * @returns enabled methods, empty when MFA is off
   */
  protected mfaMethods(user: User): string[] {
    const mfa: MFA | undefined = this.loginMfaAttribute ? (user as any)?.[this.loginMfaAttribute] : undefined;
    return mfa?.isEnabled?.() ? mfa.methods() : [];
  }

  /**
   * Create and save a user for an identity
   * @param identity - resolved identity
   * @param data - extra profile data
   * @param ctx - request context (complete() runs as system, so it passes the real one)
   * @param emailHeld - another account holds the email of the identity: it is not recorded as the user's
   * @returns the user
   */
  async registerUser(
    identity: ResolvedIdentity,
    data: any = {},
    ctx: any = useContext<any>(),
    emailHeld: boolean = false
  ): Promise<User> {
    const user: User = await this.getUserModel().create(
      {
        ...data,
        // An address the provider does not vouch for is not recorded as the user's
        email:
          identity.emailVerified && identity.email && !emailHeld ? Ident.normalizeEmail(identity.email) : undefined,
        displayName: data.displayName ?? identity.profile?.name,
        locale: ctx?.getLocale?.()
      } as any,
      false
    );
    await this.emit("Authentication.Register", {
      context: ctx,
      user,
      data,
      identId: `${identity.providerUid}:${identity.provider}`,
      identity: withoutTokens(identity)
    } as any);
    await user.save();
    this.metrics?.registration?.inc({ provider: identity.provider });
    return user;
  }

  /**
   * Complete a login for an identity proven by a provider: a session of another user is replaced
   *
   * An identity added to an account that has a second factor is only linked once that factor is verified
   * @param identity - resolved identity
   * @param options - complete options
   * @param options.newUser - identity.user was just created by the provider: its first ident is not a "link"
   * @param options.startedAt - when the request to log in or link was made (ms), if earlier
   * @param options.link - add the identity to the logged user instead of logging its own user in: only when the client
   * asked for it
   * @returns the result
   * @throws ReauthenticationRequired when it links an identity to a session whose login is too old
   * @throws WebdaError.Unauthorized when nobody is logged to link the identity to
   * @throws IdentLinkedElsewhere when the ident to link belongs to another user than the logged one
   * @throws AccountExists when the email matches an account the linking policy does not allow
   * @throws RegistrationDisabled when a new user is needed but registration is off
   * @throws WebdaError.BadRequest when `identity.provider` is not a registered AuthProvider
   */
  async complete(
    identity: ResolvedIdentity,
    options: { newUser?: boolean; startedAt?: number; link?: boolean } = {}
  ): Promise<AuthResult> {
    identity = this.applyPolicy(identity);
    const ctx = useContext<any>();
    const linkTo = options.link ? this.requireUser() : undefined;
    return runAsSystem(() => this.completeAs(identity, ctx, false, !!options.newUser, options.startedAt, linkTo));
  }

  /**
   * Refuse to change what gives access to an account from an old login
   * @param ctx - request context
   * @param at - when the change was asked (ms)
   * @throws ReauthenticationRequired when the login of the session is older than `reauthMaxAge`
   */
  requireRecentLogin(ctx: any, at: number = Date.now()): void {
    const { reauthMaxAge } = this.parameters;
    const { authAt } = ctx.getSession();
    if (reauthMaxAge && !(at - authAt <= reauthMaxAge * 1000)) throw new ReauthenticationRequired();
  }

  /**
   * Save an ident with a new owner, only if it still has the one it was read with, or none
   * @param ident - the ident
   * @param userId - its new owner, `undefined` to leave it as it is
   * @returns false when another request gave it to somebody meanwhile
   */
  protected async giveIdent(ident: Ident, userId: string | undefined): Promise<boolean> {
    const holder = ident.getUser()?.toString() || undefined;
    if (userId) ident.setUser(userId);
    try {
      await saveWhen(ident, "_user", holder);
      return true;
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      return false;
    }
  }

  /**
   * Link an identity to the logged user without replacing their session or issuing credentials.
   * @param identity - identity proved by a provider
   * @returns a link acknowledgement
   * @throws ReauthenticationRequired when the login of the session is too old, or without the second factor of the user
   */
  async linkIdentity(identity: ResolvedIdentity): Promise<{ status: "linked" }> {
    identity = this.applyPolicy(identity);
    const ctx = useContext<any>();
    const userId: string | undefined = ctx.getSession()?.isLogged() ? ctx.getCurrentUserId() : undefined;
    if (!userId) throw new WebdaError.Unauthorized("Login required");
    return runAsSystem(async () => {
      let ident = await this.findIdent(identity.provider, identity.providerUid);
      if (ident?.getUser()) {
        if (ident.getUser().toString() !== userId) throw new IdentLinkedElsewhere();
        return { status: "linked" };
      }
      this.requireRecentLogin(ctx);
      const user = await this.loadUser(userId);
      if (this.mfaMethods(user).length && ctx.getSession().mfa !== "verified") throw new ReauthenticationRequired();
      const to = await this.ownerAddress(user);
      const vouched = identity.email && identity.emailVerified ? Ident.normalizeEmail(identity.email) : undefined;
      const emailIdent = vouched ? await this.findIdent("email", vouched) : undefined;
      if (ident) {
        if (!(await this.giveIdent(ident, userId))) throw new IdentLinkedElsewhere();
      } else {
        ident = new (this.getIdentModel())({
          ...Ident.key(identity.providerUid, identity.provider),
          email: identity.email ? Ident.normalizeEmail(identity.email) : undefined,
          __profile: identity.profile,
          verifiedAt: identity.emailVerified ? new Date() : undefined
        } as any);
        ident.setUser(userId);
        try {
          await ident.getRepository().create(ident);
        } catch (err) {
          if (!/Already exists/.test(`${err instanceof Error ? err.message : err}`)) throw err;
          const winner = await this.findIdent(identity.provider, identity.providerUid);
          if (winner?.getUser()?.toString() !== userId) throw new IdentLinkedElsewhere();
          return { status: "linked" };
        }
      }
      if (vouched && emailIdent?.getUser()?.toString() === userId) {
        await this.claimEmail(vouched, userId, emailIdent);
      }
      await this.emitLinked(user, ident, ctx, to);
      return { status: "linked" };
    });
  }

  /**
   * Apply the email policy of the identity provider (complete() does it too, idempotently)
   * Lets a provider refuse an identity before creating anything
   * @param identity - resolved identity
   * @returns the identity to use
   * @throws EmailDomainNotAllowed when the policy refuses it
   * @throws WebdaError.BadRequest when `identity.provider` is not a registered AuthProvider: an unknown name would
   * escape the email policy of the provider it impersonates
   */
  applyPolicy(identity: ResolvedIdentity): ResolvedIdentity {
    if (!this.getProvider(identity?.provider)) {
      throw new WebdaError.BadRequest(`Unknown auth provider '${identity?.provider}'`);
    }
    return applyEmailPolicy(identity, this.emailPolicyFor(identity.provider));
  }

  /**
   * Body of {@link complete}, running as system with the request context passed explicitly
   * @param identity - resolved identity
   * @param ctx - request context
   * @param retried - already retried after a concurrent creation
   * @param newUser - identity.user was just created by the provider: its first ident is not a "link"
   * @param startedAt - when the login or link was asked (ms)
   * @param currentUserId - logged user the identity is linked to, none for a login
   * @returns the result
   */
  protected async completeAs(
    identity: ResolvedIdentity,
    ctx: any,
    retried: boolean,
    newUser: boolean = false,
    startedAt?: number,
    currentUserId?: string
  ): Promise<AuthResult> {
    let ident = await this.findIdent(identity.provider, identity.providerUid);
    // Address the provider vouches for: the email provider proves its own address itself
    const vouched =
      identity.email && identity.emailVerified && identity.provider !== "email"
        ? Ident.normalizeEmail(identity.email)
        : undefined;
    if (ident?.getUser()) {
      if (currentUserId && ident.getUser().toString() !== currentUserId) {
        throw new IdentLinkedElsewhere();
      }
      // A provider handing another user than the owner (a registration that lost a race) must not become the owner
      if (identity.user && identity.user.getUUID() !== ident.getUser().toString()) {
        throw new AccountExists();
      }
      const owner = ident.getUser().toString();
      // The address may have been left unproven, or held by another account, when this ident was created. An address
      // without ident is left alone: the user may have unlinked it
      const known = vouched ? await this.findIdent("email", vouched) : undefined;
      const claim = known && (await this.claimEmail(vouched as string, owner, known));
      return this.tell(await this.establish(owner, ident, identity, ctx), claim === "held");
    }
    // Only the person who just logged in adds a way to log in
    if (currentUserId) this.requireRecentLogin(ctx, startedAt);
    // An existing ident without owner is adopted by the resolved, current or newly registered user
    const adopting = !!ident;
    let user: User | undefined = identity.user;
    let userId: string | undefined = currentUserId ?? user?.getUUID();
    const email = identity.email ? Ident.normalizeEmail(identity.email) : undefined;
    const emailIdent = email ? await this.findIdent("email", email) : undefined;
    let linked = !!userId && !(newUser && !currentUserId);
    let registered: User | undefined;
    const policy = this.parameters.linking;
    // Only a verified email ident is an owner, whatever the policy: an unverified one keeps its account and address,
    // this login gets another account
    const owner = emailIdent?.getUser() && emailIdent.isVerified() ? emailIdent.getUser() : undefined;
    if (!userId && owner) {
      if (policy === "never" || (policy === "verified" && !identity.emailVerified)) {
        throw new AccountExists();
      }
      userId = owner.toString();
      linked = true;
    }
    if (!userId) {
      if (!this.parameters.registration) {
        throw new RegistrationDisabled();
      }
      // Narrow the window of a phantom Register event when a concurrent login just created the ident
      if (!adopting && (await this.findIdent(identity.provider, identity.providerUid))) {
        return this.completeAs(identity, ctx, retried, newUser, startedAt, currentUserId);
      }
      user = registered = await this.registerUser(identity, {}, ctx, !!(await this.holderOf(emailIdent)));
      userId = user.getUUID();
    }
    user ??= await this.loadUser(userId);
    const to = linked ? await this.ownerAddress(user) : undefined;
    // Without the second factor, nothing proves that the owner of the account adds the identity: the ident waits for it
    // without owner (see linkWaiting)
    const passed = !!currentUserId && ctx.getSession().mfa === "verified";
    const waiting = linked && !passed && this.mfaState(user, identity) === "pending";
    if (ident) {
      // Verification is only kept when this identity proves it
      if (identity.emailVerified) {
        ident.verifiedAt ??= new Date();
      } else {
        // `null`: a store keeps an attribute written as undefined
        Reflect.set(ident, "verifiedAt", null);
      }
      if (!(await this.giveIdent(ident, waiting ? undefined : userId))) {
        // Another login adopted it: drop the user created for nothing, the retry finds its owner
        await registered?.delete();
        return this.completeAs(identity, ctx, retried, newUser, startedAt, currentUserId);
      }
    } else {
      ident = new (this.getIdentModel())({
        ...Ident.key(identity.providerUid, identity.provider),
        email,
        __profile: identity.profile,
        verifiedAt: identity.emailVerified ? new Date() : undefined
      } as any);
      if (!waiting) ident.setUser(userId);
      try {
        await ident.getRepository().create(ident);
      } catch (err) {
        if (!retried && /Already exists/.test(`${err instanceof Error ? err.message : err}`)) {
          // Lost a concurrent first login: drop the user created for nothing, the retry finds the winner's ident
          await registered?.delete();
          return this.completeAs(identity, ctx, true, newUser, startedAt, currentUserId);
        }
        throw err;
      }
    }
    if (waiting) {
      return this.establish(user, ident, identity, ctx);
    }
    const claim = vouched && (await this.claimEmail(vouched, userId, emailIdent));
    if (linked) {
      await this.emitLinked(user, ident, ctx, to);
    }
    return this.tell(await this.establish(user, ident, identity, ctx, passed), claim === "held");
  }

  /**
   * Link the identity of a login that waited for the second factor
   * @param user - user who verified it
   * @param ident - ident of the login
   * @param ctx - request context
   * @returns whether another account holds, unproven, the address its provider vouches for
   * @throws IdentLinkedElsewhere when another user got the identity meanwhile
   */
  protected async linkWaiting(user: User, ident: Ident, ctx: any): Promise<boolean> {
    const userId = user.getUUID();
    const owner = ident.getUser()?.toString();
    if (owner) {
      if (owner !== userId) throw new IdentLinkedElsewhere();
      return false;
    }
    const to = await this.ownerAddress(user);
    ident.setUser(userId);
    await ident.save();
    const vouched = ident.isVerified() ? ident.email : undefined;
    const claim = vouched && (await this.claimEmail(vouched, userId, await this.findIdent("email", vouched)));
    await this.emitLinked(user, ident, ctx, to);
    return claim === "held";
  }

  /**
   * Return where to tell the owner of an account what is added to it. To be read before the identity is linked: the
   * address it brings may be the one of somebody else
   * @param user - owner
   * @returns the main address when it is proven, else another proven one, else the main one; undefined without any
   */
  protected async ownerAddress(user: User): Promise<string | undefined> {
    const proven = (await this.listIdents(user.getUUID())).map(i => this.provenAddress(i)).filter(Boolean);
    return user.email && proven.includes(user.email) ? user.email : (proven[0] ?? user.email);
  }

  /**
   * Publish a new identity of an account, and tell its owner
   * @param user - owner
   * @param ident - linked ident
   * @param ctx - request context
   * @param to - address of the owner, see {@link ownerAddress}
   */
  protected async emitLinked(user: User, ident: Ident, ctx: any, to: string | undefined): Promise<void> {
    await this.emit("Authentication.Linked", { context: ctx, user, ident } as any);
    if (to) {
      this.getProvider("email")?.identityLinked?.(ident, to);
    } else {
      this.log("INFO", `User ${user.getUUID()} has no address to be told of a linked identity at`);
    }
  }

  /**
   * Tell the client what a login revealed
   * @param result - result of the login
   * @param held - whether another account holds, unproven, the address its provider vouches for
   * @returns the result, with `unverifiedAccount` when it applies
   */
  protected tell(result: AuthResult, held: boolean): AuthResult {
    return held ? { ...result, unverifiedAccount: true } : result;
  }

  /**
   * Return true when an account never proved anything: it only has email idents, none of them verified. Whoever proves
   * its address may not be who opened it (see {@link endUnproven})
   * @param userId - user
   * @returns false for an account without ident
   */
  async isUnproven(userId: string): Promise<boolean> {
    const idents = await this.listIdents(userId);
    return idents.length > 0 && idents.every(i => i.provider === "email" && !i.isVerified());
  }

  /**
   * Return true for an address left unproven on an account that has a proven identity. It logs in with the password,
   * which only the owner of the account knows, but receiving its mails gives no access to that account: whoever proves
   * the address takes it, and nothing else
   * @param ident - email ident with a user
   * @returns true when a proof of the address, without session, does not lead to its account
   */
  async isStale(ident: Ident): Promise<boolean> {
    return !(await this.isProven(ident)) && !(await this.isUnproven((ident.getUser() as any).toString()));
  }

  /**
   * End what was added to an account before the first proof of its address, by somebody who may not have opened it: a
   * right password proves nothing, the one who opened it may know it too
   * @param userId - user, see {@link isUnproven}
   * @param ident - email ident proven
   * @param ctx - request context
   * @returns the saved user and what was removed, if anything
   */
  async endUnproven(userId: string, ident: Ident, ctx: any): Promise<{ user: User; summary?: AccountReset }> {
    const user = await this.loadUser(userId);
    const summary = await this.resetAccount(user, ident, "verification", ctx);
    // Nothing to tell when nothing was there
    return summary.unlinked.length || summary.mfaRemoved || summary.keysArchived ? { user, summary } : { user };
  }

  /**
   * Return what gives access to an account
   * @param userId - user
   * @returns its identities and login second factors
   */
  async describeAccess(userId: string): Promise<AccountAccess> {
    return {
      identities: (await this.listIdents(userId)).map(({ provider, providerUid, email, verifiedAt }) => ({
        provider,
        providerUid,
        email,
        verifiedAt
      })),
      secondFactors: this.mfaMethods(await this.loadUser(userId))
    };
  }

  /**
   * Return the user holding an address without having proved it
   * @param ident - email ident
   * @returns undefined when the address is free, proven or stale (see {@link isStale}), or when its user does not
   * exist anymore
   */
  async holderOf(ident: Ident | undefined): Promise<User | undefined> {
    const holder = ident?.getUser()?.toString();
    if (!holder || ident?.isVerified() || (await this.isStale(ident as Ident))) return undefined;
    return (await (this.getUserModel() as any).ref(holder).getOrNull()) ?? undefined;
  }

  /**
   * Give a proven address to the user who proved it, unless another account has it
   *
   * An account that never proved anything does not lose its address here: only a password recovery, by whoever receives
   * the mail, takes it over (see {@link resetAccount}). One that has a proven identity only loses that address.
   * @param email - normalised address
   * @param userId - user who proved the address
   * @param existing - email ident of the address when it exists
   * @returns "claimed" when the address is a proven one of the user, "owned" when another user proved it, "held" when
   * another user has it without having proved it
   */
  async claimEmail(email: string, userId: string, existing?: Ident): Promise<"claimed" | "owned" | "held"> {
    const holder = existing?.getUser()?.toString();
    if (existing) {
      if (holder && holder !== userId) {
        if (existing.isVerified()) return "owned";
        if (await this.holderOf(existing)) return "held";
        if (!(await this.releaseAddress(existing))) return "owned";
      }
      if (holder !== userId || !existing.isVerified()) {
        existing.verifiedAt ??= new Date();
        if (!(await this.giveIdent(existing, userId))) {
          return this.claimEmail(email, userId, await this.findIdent("email", email));
        }
      }
      return "claimed";
    }
    const ident = new (this.getIdentModel())({ ...Ident.key(email, "email"), email, verifiedAt: new Date() } as any);
    ident.setUser(userId);
    try {
      await ident.getRepository().create(ident);
    } catch (err) {
      if (!/Already exists/.test(`${err instanceof Error ? err.message : err}`)) throw err;
      // A concurrent request took the address: its ident decides
      return this.claimEmail(email, userId, await this.findIdent("email", email));
    }
    return "claimed";
  }

  /**
   * Tell an account that an address it never proved goes to whoever just proved it. The ident is changed or deleted by
   * the caller
   * @param ident - email ident of the address
   * @returns false when the account proved the address meanwhile: it keeps it
   */
  async releaseAddress(ident: Ident): Promise<boolean> {
    if ((await this.findIdent(ident.provider, ident.providerUid))?.isVerified()) return false;
    const userId = (ident.getUser() as any).toString();
    const user: User | undefined = await (this.getUserModel() as any).ref(userId).getOrNull();
    if (!user) return true;
    const others = (await this.listIdents(userId)).filter(i => i.getUUID() !== ident.getUUID());
    await this.replaceMainEmail(user, ident.providerUid, others);
    await this.emit("Authentication.Unlinked", {
      context: useContext(),
      user,
      ident: this.removedIdent(ident, userId)
    } as any);
    const to = others.map(i => this.provenAddress(i)).find(Boolean);
    // Its owner may have used the address with the password
    if (!to) {
      this.log("INFO", `User ${userId} lost an address it never proved and has no proven one to be told at`);
    } else if ((user as any).password?.hasPassword()) {
      this.getProvider("email")?.addressReleased?.(ident.providerUid, to);
    }
    return true;
  }

  /**
   * Replace the main email of a user when it is an address they lose: it is always a proven one
   * @param user - user
   * @param email - address removed
   * @param remaining - the idents left
   */
  protected async replaceMainEmail(user: User, email: string, remaining: Ident[]): Promise<void> {
    if (user.email !== email) return;
    const next = remaining.find(i => i.provider === "email" && i.isVerified())?.providerUid;
    await runAsSystem(() => (next ? user.ref().patch({ email: next } as any) : user.ref().removeAttribute("email")));
  }

  /**
   * Return true when the address of an account was proven: by its email ident, or by another identity of the account
   * whose provider vouched for the same address, and is still trusted for it
   * @param ident - email ident of the account
   * @returns true when the address of the account was proven
   */
  async isProven(ident: Ident): Promise<boolean> {
    if (ident.isVerified()) return true;
    const idents = await this.listIdents((ident.getUser() as any).toString());
    return idents.some(i => this.provenAddress(i) === ident.providerUid);
  }

  /**
   * Return the address an ident proves
   * @param ident - ident
   * @returns its address once verified, or the one its provider vouched for while it is trusted for it
   */
  protected provenAddress(ident: Ident): string | undefined {
    const { provider, providerUid, email } = ident;
    if (!ident.isVerified()) return undefined;
    if (provider === "email") return providerUid;
    const trustEmailVerification = this.emailPolicyFor(provider)?.trustEmailVerification;
    const claim = { provider, providerUid, email, emailVerified: true, amr: [] };
    return applyEmailPolicy(claim, { trustEmailVerification }).emailVerified ? email : undefined;
  }

  /**
   * Delete the idents of a user except one (`Authentication.Unlinked` for each)
   * @param user - user
   * @param keep - the ident to keep
   * @param ctx - request context
   * @returns the providers of the deleted idents
   */
  protected async removeOtherIdents(user: User, keep: Ident, ctx: any): Promise<string[]> {
    const userId = user.getUUID();
    const removed: string[] = [];
    for (const ident of await this.listIdents(userId)) {
      if (ident.getUUID() === keep.getUUID()) continue;
      await ident.ref().delete();
      removed.push(ident.provider);
      await this.emit("Authentication.Unlinked", {
        context: ctx,
        user,
        ident: this.removedIdent(ident, userId)
      } as any);
    }
    return removed;
  }

  /**
   * End what is older than now on an account, without writing over a password that another request changes
   * @param user - user
   */
  protected async stampPassword(user: User): Promise<void> {
    for (let stamped = user; ; stamped = await this.loadUser(user.getUUID())) {
      const changedAt = stamped.__credentialChangedAt;
      stamped.password!.stamp(Date.now());
      try {
        await saveWhen(stamped, "__credentialChangedAt", changedAt);
        return;
      } catch (err) {
        if (!isConditionFailure(err) || !(await stamped.ref().exists())) throw err;
      }
    }
  }

  /**
   * Leave an account with nothing but its password and what its owner just proved: the other idents are
   * deleted, the second factors and recovery codes forgotten, the encryption keys archived, every session, token and
   * pending code ended. Saves the user and emits `Authentication.AccountReset`.
   * @param user - user
   * @param keep - email ident proven, the only address that receives the mails of the account
   * @param reason - why the sessions end
   * @param ctx - request context
   * @returns what was removed
   */
  async resetAccount(user: User, keep: Ident, reason: "recovery" | "verification", ctx: any): Promise<AccountReset> {
    const unlinked = await this.removeOtherIdents(user, keep, ctx);
    let keysArchived = false;
    const mfaRemoved = this.mfaMethods(user).length > 0;
    for (const credential of Object.values(user)) {
      if (credential instanceof MFA) {
        credential.reset();
      } else if (credential instanceof UserKeys) {
        keysArchived = credential.archive() || keysArchived;
      }
    }
    // Written even when they hold what was read: whoever had the account may be changing them
    markChanged(user, [
      "password",
      "mfa",
      "keys",
      "__credentialChangedAt",
      "email",
      "_mfaAttempts",
      "_escrowAttempts",
      "_passwordAttempts",
      "__knownSources"
    ]);
    user._mfaAttempts = 0;
    user._escrowAttempts = 0;
    user._passwordAttempts = 0;
    // The addresses the previous holder logged in from are strangers again
    user.__knownSources = [];
    user.email = keep.providerUid;
    user.password!.stamp(Date.now());
    await user.save();
    await this.revokeSessions(user, reason, ctx);
    // An ident linked by a session of the previous holder while it was being ended
    unlinked.push(...(await this.removeOtherIdents(user, keep, ctx)));
    const summary: AccountReset = { unlinked: [...new Set(unlinked)], mfaRemoved, keysArchived };
    await this.emit("Authentication.AccountReset", { context: ctx, user, userId: user.getUUID(), ...summary });
    return summary;
  }

  /**
   * End what a user authenticated before now: revokes the refresh and access tokens and emits
   * `Authentication.SessionsRevoked`. A cookie session ends when the password stamp of the user is newer than it:
   * the caller changes the password (or its stamp) first.
   * @param user - user
   * @param reason - why the sessions end
   * @param ctx - request context
   */
  async revokeSessions(user: User, reason: "recovery" | "verification" | "abandon", ctx: any): Promise<void> {
    await useService("TokenService").revokeUser(user.getUUID());
    await this.emit("Authentication.SessionsRevoked", { context: ctx, user, userId: user.getUUID(), reason });
  }

  /**
   * Return what listeners are told of a removed ident
   * @param ident - removed ident
   * @param userId - user it belonged to
   * @returns a projection: the provider tokens and profile of the ident never leave this service
   */
  protected removedIdent(ident: Ident, userId: string): any {
    return {
      uuid: ident.getUUID(),
      provider: ident.provider,
      providerUid: ident.providerUid,
      email: ident.email,
      verifiedAt: ident.verifiedAt,
      lastUsedAt: ident.lastUsedAt,
      userId
    };
  }

  /**
   * Load user
   * @param userId - uuid
   * @returns the user
   */
  protected loadUser(userId: string): Promise<User> {
    return this.getUserModel().ref(userId).get();
  }

  /**
   * Return the state of the second factor of a login: satisfied by one of the user's enabled methods on top of a
   * primary factor
   * @param user - user who logs in
   * @param identity - resolved identity
   * @returns "none" for a user without second factor
   */
  protected mfaState(user: User, identity: ResolvedIdentity): "none" | "pending" | "verified" {
    const methods = this.mfaMethods(user);
    const amr = identity.amr ?? [];
    if (!methods.length) return "none";
    return amr.some(m => methods.includes(m)) && amr.some(m => PRIMARY_FACTORS.includes(m)) ? "verified" : "pending";
  }

  /**
   * Write the session, issue tokens, emit Login
   * @param user - user or uuid
   * @param ident - ident used
   * @param identity - resolved identity
   * @param ctx - request context (complete() runs as system, so it passes the real one)
   * @param keepFactor - an identity is linked from a session whose second factor is verified: it stays, with its date
   * @returns the result
   */
  protected async establish(
    user: User | string,
    ident: Ident,
    identity: ResolvedIdentity,
    ctx: any = useContext<any>(),
    keepFactor: boolean = false
  ): Promise<AuthResult> {
    const userObj: User = typeof user === "string" ? await this.loadUser(user) : user;
    const userId = userObj.getUUID();
    let session = ctx.getSession();
    if (session.userId !== undefined && session.userId !== userId) {
      // Nothing of the session of somebody else goes on in this one
      const { stateless } = session;
      session = ctx.newSession();
      if (stateless) session.stateless = true;
    }
    const { mfaAt, mfaVerifications } = session;
    const mfa = keepFactor ? "verified" : this.mfaState(userObj, identity);
    session.login(userId, ident.getUUID(), {
      provider: identity.provider,
      amr: keepFactor ? [...new Set([...session.getPersistentAmr(), ...(identity.amr ?? [])])] : identity.amr,
      mfa,
      // The provider verified the second factor with this login
      ...(mfa === "verified" ? { mfaAt: Date.now() } : {}),
      ...(keepFactor ? { mfaAt, mfaVerifications } : {})
    });
    // A later password change of the user ends this session (checked by the session manager on load)
    session.authAt = Date.now();
    session.hadUser = true;
    // Provider profile and tokens are kept even when MFA is pending
    const update: any = {
      ...(identity.profile ? { __profile: identity.profile } : {}),
      ...(await this.tokensUpdate(ident, identity.tokens))
    };
    if (mfa === "pending") {
      if (Object.keys(update).length) {
        await ident.ref().patch(update);
      }
      return { status: "mfa_required", methods: this.mfaMethods(userObj) };
    }
    return this.finish(userObj, ident, session, ctx, identity.provider, identity, update);
  }

  /**
   * Finalise login after factors are verified: patch ident lastUsedAt, issue tokens, emit events, inc metric
   * @param userObj - user instance
   * @param ident - ident instance
   * @param session - session
   * @param ctx - operation context
   * @param provider - provider name
   * @param identity - optional resolved identity
   * @param update - extra ident attributes to patch
   * @returns auth result
   */
  protected async finish(
    userObj: User,
    ident: Ident,
    session: any,
    ctx: any,
    provider: string,
    identity?: ResolvedIdentity,
    update: any = {}
  ): Promise<AuthResult> {
    const userId = userObj.getUUID();
    await ident.ref().patch({ lastUsedAt: new Date(), ...update });
    const tokens = await useService("TokenService").issue(session);
    await this.emit("Authentication.Login", {
      context: ctx,
      userId,
      user: userObj,
      identId: ident.getUUID(),
      ident,
      provider,
      // Provider tokens never travel in Authentication events (providers emit their own)
      identity: identity ? withoutTokens(identity) : { provider, providerUid: ident.providerUid, amr: session.amr }
    } as any);
    if (session.mfa === "verified") {
      await this.emit("Authentication.MfaVerified", {
        context: ctx,
        user: userObj,
        userId,
        method: session.amr?.find((m: string) => !PRIMARY_FACTORS.includes(m))
      } as any);
    }
    this.metrics?.login?.inc({ provider });
    return { status: "ok", user: userObj.toPublicEntry(), ...toIssuedTokens(tokens) };
  }

  /**
   * Preserve login safeguards around the configured model attribute's actions.
   * @param mfa - attached login MFA
   * @param action - model behavior action
   * @param method - requested factor method
   * @param next - factor operation
   * @returns model result, including tokens when authentication changes
   */
  protected async runLoginMfa(
    mfa: MFA,
    action: MfaAction,
    method: string | undefined,
    next: () => Promise<any>
  ): Promise<any> {
    const ctx = useContext();
    const session = ctx.getSession();
    const user: User = mfa.getScope().owner;
    const verification = action === "verify" || action === "recover";
    // A pending session completes login: it can ask for a code (challenge) then verify it
    const pendingAllowed = verification || action === "challenge";
    if ((!session.isLogged() && !(pendingAllowed && session.isPending())) || session.userId !== user.getUUID()) {
      throw new WebdaError.Unauthorized("Own login MFA required");
    }
    if (action === "challenge" && !session.isLogged() && !mfa.isEnabled(method)) {
      // Codes are only sent to a confirmed factor before login completes
      throw new MfaNotEnabled();
    }
    if ((action === "disable" || action === "recoveryCodes") && session.mfa !== "verified") {
      throw new WebdaError.Unauthorized("Verified login required");
    }
    if (
      action === "enroll" &&
      mfa.getParameters().reauthMaxAge &&
      (!session.authAt || Date.now() - session.authAt > mfa.getParameters().reauthMaxAge * 1000)
    ) {
      throw new ReauthenticationRequired();
    }
    let result: any;
    try {
      result = await next();
    } catch (err) {
      if (err instanceof InvalidMfaCode) {
        await this.emit("Authentication.MfaFailed", { context: ctx, user, userId: user.getUUID(), method });
      }
      throw err;
    }
    if (action === "confirm") {
      await this.emit("Authentication.MfaEnabled", { context: ctx, user, userId: user.getUUID(), method });
      const tokens = useService("TokenService");
      await runAsSystem(() => tokens.revokeUser(user.getUUID()));
      // Confirming a factor proves it
      session.markMfaVerified([method!]);
      return { ...result, ...toIssuedTokens(await runAsSystem(() => tokens.issue(session))) };
    }
    if (verification) {
      // Completes a pending login, or steps up a logged session
      return { ...result, ...(await this.completeSecondFactor([result.method])) };
    }
    if (action === "disable") {
      await this.emit("Authentication.MfaDisabled", { context: ctx, user, userId: user.getUUID(), method });
    }
    return result;
  }

  /**
   * Record a second factor the caller verified: completes a pending login, or steps up a logged session
   *
   * A step-up stamps `mfaAt` and keeps the login (`authAt`, ident, refresh family). A Bearer session gets new tokens
   * in its refresh family carrying the new `mfaAt`; a cookie session is saved with the request. Delegated OAuth
   * tokens (issued to a client) are not re-issued.
   * @param amr - second factor method(s) used (e.g. ["totp"], ["recovery"])
   * @returns auth result, with issued tokens unless a cookie session or delegated token stepped up
   */
  async completeSecondFactor(amr: string[]): Promise<AuthResult | StepUpResult> {
    const ctx = useContext<any>();
    const session = ctx.getSession();
    if (!session?.isPending() && !session?.isLogged()) {
      throw new MfaNotPending();
    }
    const userId = session.userId;
    const user = await runAsSystem(() => this.loadUser(userId));
    const enabledMethods = this.mfaMethods(user);
    const isRecovery = amr.includes("recovery");
    if (isRecovery) {
      if (enabledMethods.length === 0) {
        throw new MfaNotEnabled();
      }
    } else if (!amr.some(m => enabledMethods.includes(m))) {
      throw new MfaNotEnabled();
    }
    if (session.isLogged()) {
      return this.stepUp(user, session, ctx, amr);
    }
    const provider = session.provider;
    const ident = await runAsSystem(() => this.getIdentModel().ref(session.identUsed).get());
    const held = await runAsSystem(() => this.linkWaiting(user, ident, ctx));
    const authAt = session.authAt;
    session.login(userId, session.identUsed, {
      provider,
      amr: [...(session.amr ?? []), ...amr],
      mfa: "verified",
      mfaAt: Date.now(),
      mfaVerifications: session.mfaVerifications
    });
    session.authAt = authAt;
    session.hadUser = true;
    return this.tell(await this.finish(user, ident, session, ctx, provider), held);
  }

  /**
   * Second factor verified again on a logged session
   * @param user - the session user
   * @param session - logged session
   * @param ctx - operation context
   * @param amr - second factor method(s) used
   * @returns auth result, with tokens for a first-party Bearer session
   */
  protected async stepUp(user: User, session: any, ctx: any, amr: string[]): Promise<StepUpResult> {
    session.markMfaVerified(amr);
    // A stateless session comes from an access token: rotate it inside its family so the client holds the new mfaAt.
    // Delegated tokens keep their client restrictions, they are not re-issued here
    const tokens =
      session.stateless && session.refreshFamily && !session.clientId
        ? toIssuedTokens(await runAsSystem(() => useService("TokenService").issue(session, session.refreshFamily)))
        : {};
    await this.emit("Authentication.MfaVerified", {
      context: ctx,
      user,
      userId: user.getUUID(),
      method: amr[0],
      stepUp: true
    } as any);
    return { status: "ok", user: user.toPublicEntry(), stepUp: true, ...tokens };
  }

  /**
   * Patch storing new provider tokens encrypted; also drops plaintext tokens left by an earlier v4 beta (`__tokens`).
   * A login does not depend on it: tokens that cannot be encrypted are not stored, and the next login stores them
   * @param ident - the ident
   * @param tokens - tokens from the provider, if any
   * @returns the attributes to patch
   */
  protected async tokensUpdate(ident: Ident, tokens: any): Promise<any> {
    if (!tokens) return {};
    try {
      await ident.tokens.set(tokens);
    } catch (err) {
      // The message of another error may contain a part of the tokens
      const reason = err instanceof WebdaError.ServiceUnavailable ? err.message : (err as Error)?.name;
      this.log("WARN", `Provider tokens not stored, the next login will store them: ${reason}`);
      return {};
    }
    return {
      tokens: { __ciphertext: ident.tokens.__ciphertext },
      ...((ident as any).__tokens !== undefined ? { __tokens: null } : {})
    };
  }

  /**
   * Return the logged user id
   * @returns the logged user id
   * @throws WebdaError.Unauthorized when no fully logged session exists
   */
  protected requireUser(): string {
    const ctx = useContext<any>();
    if (!ctx.getSession()?.isLogged()) {
      throw new WebdaError.Unauthorized("Login required");
    }
    return ctx.getCurrentUserId();
  }

  /**
   * Logout and revoke the current refresh family; also abandons a pending MFA session
   */
  @Operation({ id: "Auth.Logout", rest: { method: "post", path: "auth/logout" } })
  async logout(): Promise<void> {
    const ctx = useContext<any>();
    const session = ctx.getSession();
    if (!session?.isLogged() && !session?.isPending()) {
      throw new WebdaError.Unauthorized("Login required");
    }
    const family = session.refreshFamily;
    try {
      if (family) {
        await runAsSystem(() => useService("TokenService").revokeFamily(family));
      }
      await this.emit("Authentication.Logout", { context: ctx } as any);
      this.metrics?.logout?.inc();
    } finally {
      // The browser forgets the session even when the caller gets an error
      ctx.newSession();
    }
  }

  /**
   * Logout everywhere: revoke every refresh token, access token and cookie session of the user, this one included
   */
  @Operation({ id: "Auth.LogoutAll", rest: { method: "post", path: "auth/logout/all" } })
  async logoutAll(): Promise<void> {
    const ctx = useContext<any>();
    const userId = this.requireUser();
    try {
      await runAsSystem(() => useService("TokenService").revokeUser(userId));
      await this.emit("Authentication.Logout", { context: ctx, everywhere: true } as any);
      this.metrics?.logout?.inc();
    } finally {
      ctx.newSession();
    }
  }

  /**
   * Exchange a refresh token
   * @param refreshToken - refresh token
   * @returns new tokens
   */
  @Operation({ id: "Auth.Refresh", rest: { method: "post", path: "auth/refresh" } })
  async refresh(refreshToken: string): Promise<IssuedTokens> {
    return toIssuedTokens(await runAsSystem(() => useService("TokenService").refresh(refreshToken)));
  }

  /**
   * List the current user's idents; with `compatibility.v3`, listing upgrades the user's v3 ident records first
   * @returns idents of the current user
   */
  @Operation({ id: "Auth.Idents", rest: { method: "get", path: "auth/idents" } })
  async idents(): Promise<
    { provider: string; providerUid: string; email?: string; verifiedAt?: Date; lastUsedAt?: Date }[]
  > {
    const userId = this.requireUser();
    return (await this.listIdents(userId)).map(i => ({
      provider: i.provider,
      providerUid: i.providerUid,
      email: i.email,
      verifiedAt: i.verifiedAt,
      lastUsedAt: i.lastUsedAt
    }));
  }

  /**
   * List idents
   * @param userId - user
   * @returns all idents owned by the user
   */
  protected async listIdents(userId: string): Promise<Ident[]> {
    return runAsSystem(async () => {
      const IdentModel = this.getIdentModel();
      const idents = await collect(IdentModel.iterate("_user = ?", [userId]));
      if (!idents.some(i => i.getLegacyUID())) {
        return idents;
      }
      // v3 records are upgraded before use, or ignored without v3 compatibility
      const result = new Map<string, Ident>();
      for (const ident of idents) {
        if (!ident.getLegacyUID()) {
          result.set(ident.getUUID(), ident);
        } else if (this.parameters.compatibility?.v3) {
          if (!isLegacyIdent(ident, IdentModel)) continue;
          let upgraded: Ident;
          try {
            upgraded = await upgradeIdent(ident, IdentModel);
          } catch (err) {
            // A refused record (conflict, invalid key) must not hide the others; a store failure is not a refusal
            if (!WebdaError.isHttpError(err) || err.getResponseCode() >= 500) throw err;
            // Kept for the operator (`webda auth migrate` reports it): the account stays usable meanwhile
            this.log("WARN", `v3 ident ${ident.getLegacyUID()} cannot be upgraded: skipped (${err.message})`);
            continue;
          }
          // A crash-left duplicate resolves to the record already listed
          if (!result.has(upgraded.getUUID())) result.set(upgraded.getUUID(), upgraded);
        }
      }
      return [...result.values()];
    });
  }

  /**
   * Remove one of the current user's idents
   * @param provider - provider
   * @param providerUid - uid
   * @throws LastLoginMethod when no usable login method would remain (non-email idents, plus email idents when the
   * user has a password), or when it would remove the last email ident of a user with a password
   * @param abandon - leave this account without login method, to link the identity to another one: only when the
   * address the identity vouches for belongs to another account that can be logged in to, the one the user keeps, and
   * with a recent login (second factor included). The user stays stored, its sessions end
   * @throws ReauthenticationRequired when `abandon` needs a more recent login
   * @throws WebdaError.Unauthorized when `abandon` needs the second factor
   */
  @Operation({ id: "Auth.Unlink", rest: { method: "post", path: "auth/idents/unlink" } })
  async unlink(provider: string, providerUid: string, abandon?: boolean): Promise<void> {
    const userId = this.requireUser();
    const idents = await this.listIdents(userId);
    const target = idents.find(i => i.provider === provider && i.providerUid === providerUid);
    if (!target) {
      throw new WebdaError.NotFound("Ident not found");
    }
    const remaining = idents.filter(i => i !== target);
    const user: User = await this.loadUser(userId);
    const usesPassword = !!(user as any).password?.hasPassword?.();
    // An email ident is only a login method (and a recovery path) when the user has a password
    const usable = remaining.filter(i => i.provider !== "email" || usesPassword);
    const lastEmail = provider === "email" && !remaining.some(i => i.provider === "email");
    const last = usable.length === 0 || (usesPassword && lastEmail);
    if (last && !(abandon === true && (await this.belongsElsewhere(target, userId)))) {
      throw new LastLoginMethod();
    }
    const ctx = useContext<any>();
    if (last) {
      // Cannot be undone
      this.requireRecentLogin(ctx);
      const { mfa } = ctx.getSession();
      if (this.mfaMethods(user).length && mfa !== "verified") {
        throw new WebdaError.Unauthorized("Verified login required");
      }
    }
    await runAsSystem(() => target.ref().delete());
    if (provider === "email") await this.replaceMainEmail(user, providerUid, remaining);
    const ident = this.removedIdent(target, userId);
    if (last) {
      await runAsSystem(async () => {
        await this.stampPassword(user);
        await this.revokeSessions(user, "abandon", ctx);
      });
      ctx.newSession();
    }
    await this.emit("Authentication.Unlinked", { context: ctx, user, ident } as any);
  }

  /**
   * Check whether the address an identity vouches for is the one of another account that can be logged in to
   * @param ident - identity
   * @param userId - user it belongs to
   * @returns true when another account has the address, and a password or an identity of a provider
   */
  protected async belongsElsewhere(ident: Ident, userId: string): Promise<boolean> {
    if (ident.provider === "email" || !ident.isVerified() || !ident.email) return false;
    const holder = (await this.findIdent("email", ident.email))?.getUser()?.toString();
    if (!holder || holder === userId) return false;
    const other: any = await runAsSystem(() => (this.getUserModel() as any).ref(holder).getOrNull());
    // An account deleted since cannot be logged in to, whatever idents it left
    return (
      !!other && (other.password?.hasPassword() || (await this.listIdents(holder)).some(i => i.provider !== "email"))
    );
  }

  /**
   * Migrate v3 authentication data to the v4 layout
   *
   * Idents: every v3 record (`"<providerUid>_<provider>"` key) is upgraded to its `"<providerUid>:<provider>"`
   * record (emails normalised) then deleted; with a custom ident model, the v3 rows typed as the core
   * `Webda/Ident` are found through its repository too. Upgrading shifts position-based paging, so passes run
   * until one upgrades nothing. Users: a user whose stored record still has the v3 `__password` is saved again in
   * the v4 `password` shape. Idempotent: a second run migrates nothing. Failures are reported by key and logged,
   * the migration goes on.
   *
   * Operator notes:
   * - A v3 ident whose upgraded key another user already holds (e.g. two v3 email keys differing only by case) is
   *   reported in `idents.failed` (IDENT_CONFLICT) and kept: decide which user keeps the email, then delete or
   *   rename the other v3 row and run the command again.
   * - A malformed ident key in the store stops the scan: remove that row manually.
   * - Re-running is always safe: migrated records are not touched again.
   * @param dryRun - only count, write nothing
   * @param batch - page size of the scans
   * @returns the report
   */
  @Command("auth migrate", {
    description: "Migrate v3 authentication data (idents, users) to v4",
    phase: "initialized"
  })
  async migrate(
    /** @description Only count the records to migrate, write nothing */
    dryRun: boolean = false,
    /** @description Page size of the store scans */
    batch: number = 100
  ): Promise<MigrationReport> {
    const pageSize = Math.max(1, Math.floor(Number(batch)) || 100);
    const report: MigrationReport = {
      dryRun: !!dryRun,
      idents: { migrated: 0, skipped: 0, failed: [] },
      users: { migrated: 0, skipped: 0, failed: [] }
    };
    await runAsSystem(async () => {
      await this.migrateIdents(report, pageSize);
      await this.migrateUsers(report, pageSize);
    });
    this.log("INFO", "Authentication migration", report);
    return report;
  }

  /**
   * Enumerate the v3 ident rows: through the ident model, and through the core `Ident` repository when the
   * ident model is a subclass (its queries only see rows typed as itself or its subclasses)
   * @param pageSize - page size
   * @returns the v3 keys found, each once per pass
   */
  protected async *legacyIdentKeys(pageSize: number): AsyncGenerator<string> {
    const IdentModel = this.getIdentModel();
    const models: ModelClass<Ident>[] = [IdentModel];
    if ((IdentModel as any) !== Ident) {
      try {
        if (Ident.getRepository()) models.push(Ident as any);
      } catch {
        // The core Ident model has no repository: no ancestor-typed rows to look for
      }
    }
    const seen = new Set<string>();
    for (const model of models) {
      const scan = legacyIdents(model, `LIMIT ${pageSize}`);
      while (true) {
        let next: IteratorResult<Ident>;
        try {
          next = await scan.next();
        } catch (err) {
          const identifier = (model as any).Metadata?.Identifier ?? model.name;
          const error: any = new Error(
            `Cannot scan the ${identifier} records of the store: ${err instanceof Error ? err.message : err}. ` +
              "A malformed ident key must be removed from the store manually; the migration is safe to re-run."
          );
          error.cause = err;
          throw error;
        }
        if (next.done) break;
        const uid = next.value.getLegacyUID();
        if (uid === undefined || seen.has(uid)) continue;
        seen.add(uid);
        yield uid;
      }
    }
  }

  /**
   * Upgrade the v3 idents
   * @param report - report to fill
   * @param pageSize - page size
   */
  protected async migrateIdents(report: MigrationReport, pageSize: number): Promise<void> {
    const IdentModel = this.getIdentModel();
    const status = new Map<string, "migrated" | "skipped" | "failed">();
    let pass = 0;
    let upgraded: number;
    do {
      upgraded = 0;
      for await (const uid of this.legacyIdentKeys(pageSize)) {
        if (status.get(uid) === "migrated" || status.get(uid) === "skipped") continue;
        if (!splitLegacyKey(uid)) {
          status.set(uid, "skipped");
          continue;
        }
        // Load through the ident model: a row found via the core repository hydrates as the ident model, a row
        // its store cannot reach or refuses (another model's row) is not this application's v3 ident
        const ref = IdentModel.ref(uid as any);
        const row = await ref
          .get()
          .catch(err => this.log("WARN", `v3 ident ${uid} not readable through the ident model: ${err?.message}`));
        if (!isLegacyIdent(row, IdentModel)) {
          status.set(uid, "skipped");
          continue;
        }
        try {
          await upgradeIdent(row, IdentModel, { dryRun: report.dryRun });
          status.set(uid, "migrated");
          upgraded++;
        } catch (err) {
          status.set(uid, "failed");
          this.log("WARN", `v3 ident ${uid} not migrated: ${err instanceof Error ? err.message : err}`);
        }
      }
      pass++;
      // A dry run changes nothing: one pass sees every record
    } while (!report.dryRun && upgraded > 0 && pass < MIGRATION_MAX_PASSES);
    if (upgraded > 0 && pass >= MIGRATION_MAX_PASSES) {
      report.incomplete = true;
      this.log("WARN", `Ident migration stopped after ${pass} passes: run it again`);
    }
    for (const [uid, state] of status) {
      if (state === "failed") report.idents.failed.push(uid);
      else report.idents[state]++;
    }
  }

  /**
   * Save again the users whose stored record still has the v3 `__password`
   * @param report - report to fill
   * @param pageSize - page size
   */
  protected async migrateUsers(report: MigrationReport, pageSize: number): Promise<void> {
    for await (const user of this.getUserModel().iterate(`LIMIT ${pageSize}`)) {
      if (!(user as any)[V3_PASSWORD_MAPPED]) continue;
      try {
        if (!report.dryRun) {
          // Nothing changed but the layout
          markChanged(user, ["password"]);
          await saveWhen(user, "__credentialChangedAt", (user as User).__credentialChangedAt).catch(err => {
            // A password changed meanwhile was written with the new layout
            if (!isConditionFailure(err)) throw err;
          });
        }
        report.users.migrated++;
      } catch (err) {
        report.users.failed.push(user.getUUID());
        this.log("WARN", `v3 user ${user.getUUID()} not migrated: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
}
