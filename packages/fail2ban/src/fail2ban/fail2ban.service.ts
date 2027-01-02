import {
  Bean,
  Command,
  Inject,
  IWebContext,
  Operation,
  OperationAuthorizer,
  OperationContext,
  OperationDefinition,
  OperationRule,
  SafeRegExp,
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  createSubnetChecker,
  useCore,
  useCoreEvents,
  useInstanceStorage,
  useParameters,
  useRouter
} from "@webda/core";
import { useLog, useOutput } from "@webda/workout";
import { isIP } from "node:net";
import { isCaptchaUnavailable } from "../captcha/provider.js";
import { CaptchaService } from "../captcha/captcha.service.js";
import {
  AbuseAnalyzer,
  AbuseAnalyzerMeta,
  AbuseAnalyzerPhase,
  AbuseSignal,
  BanRecord,
  CacheFail2BanStorage,
  Fail2BanAction,
  Fail2BanRule,
  Fail2BanScope,
  Fail2BanStorage,
  KeyExtractor,
  StoreFail2BanStorage,
  groupAddress
} from "./types.js";

/**
 * Default abuse detection rules applied when none are explicitly configured
 *
 * Authentication failures are counted from what the authentication code reports, not from a path or a status. The
 * ban asks for a CAPTCHA when a provider is configured, so the other users of a shared address can lift it
 */
export const DEFAULT_FAIL2BAN_RULES: Fail2BanRule[] = [
  {
    id: "auth-bruteforce",
    scope: "ip",
    match: {
      authenticationFailure: true
    },
    maxAttempts: 10,
    windowMs: 60_000,
    banDurationMs: 900_000,
    action: "captcha"
  }
];

/**
 * Rule banning an address that requests many unknown paths
 *
 * Not a default: anybody able to make a browser or a shared address (NAT, proxy) request unknown paths can get that
 * address banned. Add it to `rules` when the callers are not browsers
 */
export const NOT_FOUND_SCAN_RULE: Fail2BanRule = {
  id: "404-scan",
  scope: "ip",
  match: {
    statusCodes: [404]
  },
  maxAttempts: 30,
  windowMs: 60_000,
  banDurationMs: 600_000,
  action: "captcha"
};

/**
 * Time during which the CAPTCHA attempts on a permanent ban are counted: storages take a finite window
 */
const PERMANENT_BAN_WINDOW_MS = 30 * 86_400_000;

/**
 * Time without a call to the CAPTCHA provider after one that gave no verdict
 */
const CAPTCHA_PAUSE_MS = 2_000;

/**
 * Distinct clients whose tokens got no verdict in a row before the calls pause for everybody: one client can cause
 * its own failures
 */
const CAPTCHA_PAUSE_CLIENTS = 3;

/**
 * Configuration parameters for {@link Fail2BanService}
 */
export class Fail2BanServiceParameters extends ServiceParameters {
  /**
   * Enable or disable Fail2Ban enforcement
   * @default true
   */
  enabled: boolean = true;
  /**
   * Abuse detection and rate-limiting rules
   */
  rules: Fail2BanRule[] = DEFAULT_FAIL2BAN_RULES.map(r => ({ ...r, match: { ...r.match } }));
  /**
   * IP addresses or CIDR ranges, IPv4 or IPv6, exempt from Fail2Ban (e.g. `["127.0.0.1", "10.0.0.0/8", "fd00::/8"]`)
   * @default []
   */
  allowIps: string[] = [];
  /**
   * Authenticated user IDs exempt from Fail2Ban
   * @default []
   */
  allowUsers: string[] = [];
  /**
   * Regular expressions of request paths ignored by Fail2Ban (e.g. `["^/health$"]`)
   * @default []
   */
  ignorePaths: string[] = [];
  /**
   * Regular expressions of operation IDs ignored by Fail2Ban (e.g. `["^Health\\."]`)
   * @default []
   */
  ignoreOperations: string[] = [];
  /**
   * Regular expressions of request paths that always require a valid CAPTCHA token
   * @default []
   */
  requireCaptchaPaths: string[] = [];
  /**
   * Regular expressions of operation IDs that always require a valid CAPTCHA token
   * @default []
   */
  requireCaptchaOperations: string[] = [];
  /**
   * Maximum number of counters, and of bans, kept by the default in-memory storage. Over it, the least recently
   * written one is dropped
   * @default 50000
   */
  maxCacheEntries: number = 50_000;
  /**
   * Length of the IPv6 prefix counted and banned as one client, between 16 and 128. `128` tracks each address
   * @default 64
   */
  ipv6PrefixLength: number = 64;
  /**
   * Events of the other services that report an authentication failure: their `context` is counted by the rules
   * with `match.authenticationFailure`
   * @default ["Authentication.LoginFailed", "Authentication.MfaFailed"]
   */
  authenticationFailureEvents: string[] = ["Authentication.LoginFailed", "Authentication.MfaFailed"];
  /**
   * Number of refused CAPTCHA tokens after which a `captcha` ban is no longer liftable until it expires. Tokens being
   * checked count too
   * @default 5
   */
  maxCaptchaFailures: number = 5;
  /**
   * Where the bans and the strikes are kept: in the memory of each process, for an application with one instance (with
   * N instances, a client has N times more attempts), or in the stores of the `Webda/Fail2BanEntry` and
   * `Webda/Fail2BanCounter` models, shared by the instances and the commands. The rules that also count requests that
   * did not fail (`countAllRequests`) always count in memory
   * @default "memory"
   */
  banStorage: "memory" | "store" = "memory";
  /**
   * WebdaQL query on the session of the callers allowed to list and lift the bans of the running server with the
   * `ListBans` and `Unban` operations. Unset, these operations do not exist
   * @example "roles CONTAINS 'admin'"
   */
  operatorPermission?: string;
  /**
   * Optional name of the {@link CaptchaService} bean to use (auto-injected by default)
   */
  captchaService?: string;

  /**
   * Load and apply defaults to parameters
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.rules ??= DEFAULT_FAIL2BAN_RULES.map(r => ({ ...r, match: { ...r.match } }));
    if (!Number.isInteger(this.ipv6PrefixLength) || this.ipv6PrefixLength < 16 || this.ipv6PrefixLength > 128) {
      throw new WebdaError.CodeError("FAIL2BAN_IPV6_PREFIX", "ipv6PrefixLength must be an integer between 16 and 128");
    }
    return this;
  }
}

/**
 * Fail2Ban service that analyzes API abuse per IP, per user, or via custom analyzers,
 * enforces temporary or permanent bans, and supports CAPTCHA challenges via {@link CaptchaService}.
 *
 * Registers an {@link OperationAuthorizer} to enforce IP/user bans and CAPTCHA challenges
 * on every operation regardless of entry media (REST, GraphQL, gRPC, MCP, WebSocket, CLI),
 * and listens to `Webda.OperationSuccess`, `Webda.OperationFailure`, and `Webda.Result`
 * (for HTTP 404 scanning).
 *
 * @WebdaModda
 */
@Bean
export class Fail2BanService<T extends Fail2BanServiceParameters = Fail2BanServiceParameters> extends Service<T> {
  /** Optional injected CAPTCHA service */
  @Inject("captchaService", "CaptchaService", true)
  protected captcha: CaptchaService;

  /** Storage backend for strike counters and bans */
  protected storage: Fail2BanStorage;
  /** Custom abuse analyzers */
  protected analyzers: AbuseAnalyzer[] = [];
  /** Custom key extractors per scope */
  protected keyExtractors: Map<string, KeyExtractor> = new Map();
  /** Compiled path regexes per rule ID */
  protected rulePaths: Map<string, SafeRegExp[]> = new Map();
  /** Compiled operation regexes per rule ID */
  protected ruleOperations: Map<string, SafeRegExp[]> = new Map();
  /** Compiled ignorePaths regexes */
  protected ignorePatterns: SafeRegExp[] = [];
  /** Compiled ignoreOperations regexes */
  protected ignoreOperationPatterns: SafeRegExp[] = [];
  /** Compiled requireCaptchaPaths regexes */
  protected captchaPatterns: SafeRegExp[] = [];
  /** Compiled requireCaptchaOperations regexes */
  protected captchaOperationPatterns: SafeRegExp[] = [];
  /** Matcher of the `allowIps` addresses and networks */
  protected allowedIp: (ip: string) => boolean = createSubnetChecker([]);
  /** Time (ms) until which the CAPTCHA provider is not called to lift a ban, for any client */
  protected captchaPausedUntil = 0;
  /** Time (ms) until which it is not called for a client, after a failure of its own */
  protected captchaClientPauses: Map<string, number> = new Map();
  /** Clients that got no verdict since the last verdict or shared pause */
  protected captchaFailedClients: Set<string> = new Set();
  /** Unsubscribe callbacks for core events */
  protected unsubscribers: Array<() => void> = [];
  /** Removes the listeners of the authentication failures */
  protected stopListening?: () => void;
  /** Whether a change of `authenticationFailureEvents` is followed: init() can run again */
  protected followsAuthenticationFailures = false;
  /** Registered OperationAuthorizer callback */
  protected operationAuthorizer?: OperationAuthorizer;
  /** Operations already evaluated or stopped by a ban, per context: a call counts once, whatever refuses it */
  private counted = new WeakMap<object, Set<string>>();
  /** Registered OperationAuthorizer callback for the bans that no input can lift */
  protected banAuthorizer?: OperationAuthorizer;

  /** @override */
  static createConfiguration(params: any): Fail2BanServiceParameters {
    return new Fail2BanServiceParameters().load(params);
  }

  /**
   * Resolve dependencies, storage, and compiled regex patterns
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.storage ??= new (this.parameters.banStorage === "store" ? StoreFail2BanStorage : CacheFail2BanStorage)(
      this.parameters.maxCacheEntries
    );
    this.parameters.with(params => this.compilePatterns(params));
    return this;
  }

  /**
   * Register the OperationAuthorizer and subscribe to operation and HTTP result events
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    this.destroy();
    if (this.parameters.banStorage === "store" && this.storage.isProcessLocal?.()) {
      useLog(
        "WARN",
        "Fail2Ban bans are lost on restart and not shared: map Webda/Fail2BanEntry and Webda/Fail2BanCounter to a persistent store"
      );
    } else if (this.storage instanceof StoreFail2BanStorage && this.storage.countsAlone()) {
      useLog("WARN", "Fail2Ban counts the failures per instance: map Webda/Fail2BanCounter to a shared store");
    }
    this.banAuthorizer = Object.assign(
      (context: OperationContext, operationId: string, _operation: OperationDefinition, options: { probe: boolean }) =>
        this.guardBans(context, operationId, options),
      { needsInput: false }
    );
    registerOperationAuthorizer(this.banAuthorizer);
    this.operationAuthorizer = (context, operationId, operation, options) =>
      this.guardOperation(context, operationId, operation, options);
    registerOperationAuthorizer(this.operationAuthorizer);
    this.unsubscribers.push(
      useCoreEvents("Webda.Result", ({ context }) => this.onResult(context)),
      useCoreEvents("Webda.OperationRefused", ({ context, operationId }) =>
        this.onOperationRefused(context, operationId)
      ),
      useCoreEvents("Webda.OperationSuccess", ({ context, operationId }) =>
        this.onOperationSuccess(context, operationId)
      ),
      useCoreEvents("Webda.OperationFailure", ({ context, operationId, error }) =>
        this.onOperationFailure(context, operationId, error)
      )
    );
    if (this.followsAuthenticationFailures) {
      this.listenToAuthenticationFailures(this.parameters);
    } else {
      this.parameters.with(params => this.listenToAuthenticationFailures(params));
      this.followsAuthenticationFailures = true;
    }
    return this;
  }

  /**
   * Count the failures that the other services emit under the configured event names, in place of the former names
   * @param params - the parameters
   * @param params.authenticationFailureEvents - the `authenticationFailureEvents` parameter
   */
  protected listenToAuthenticationFailures({ authenticationFailureEvents }: T): void {
    this.stopListening?.();
    // Destroyed: a change of the configuration does not make it count again
    if (!this.operationAuthorizer) return;
    const listeners: Array<() => void> = [];
    this.stopListening = () => listeners.splice(0).forEach(off => off());
    const onAuthenticationFailure = (event: { context?: OperationContext }) =>
      this.reportAuthenticationFailure(event?.context);
    for (const service of Object.values(useCore().getServices()) as any[]) {
      if (service === this || typeof service?.on !== "function") {
        continue;
      }
      for (const name of authenticationFailureEvents) {
        service.on(name, onAuthenticationFailure);
        listeners.push(() => service.off(name, onAuthenticationFailure));
      }
    }
  }

  /**
   * Nobody is banned until it is initialized
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Register the operations of the operators, only with an `operatorPermission`
   * @override
   */
  initOperations(): void {
    const permission = this.parameters.operatorPermission?.trim();
    if (!permission) {
      return;
    }
    super.initOperations();
    for (const operation of Object.values(useInstanceStorage().operations!)) {
      if (operation.service === this.getName() && ["listBansOperation", "unban"].includes(operation.method)) {
        operation.permission = permission as typeof operation.permission;
      }
    }
  }

  /**
   * Unregister the OperationAuthorizer and unsubscribe from core events on service teardown
   */
  destroy(): void {
    if (this.banAuthorizer) {
      unregisterOperationAuthorizer(this.banAuthorizer);
      this.banAuthorizer = undefined;
    }
    if (this.operationAuthorizer) {
      unregisterOperationAuthorizer(this.operationAuthorizer);
      this.operationAuthorizer = undefined;
    }
    for (const off of this.unsubscribers) {
      off();
    }
    this.unsubscribers = [];
    this.stopListening?.();
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    if (!this.parameters.enabled) return [];
    const matches = (operationId: string, pattern: string) =>
      this.testPattern(new SafeRegExp(pattern, { partial: true }), operationId, false);
    return [
      ...this.parameters.rules.map(rule => ({
        name: `The rule ${rule.id} of ${this.getName()}`,
        patterns: rule.match.operations ?? [],
        matches,
        restricts: `the rules of ${this.getName()}`
      })),
      {
        name: `The requireCaptchaOperations of ${this.getName()}`,
        patterns: this.parameters.requireCaptchaOperations,
        matches,
        restricts: `the captcha of ${this.getName()}`
      },
      { name: `The ignoreOperations of ${this.getName()}`, patterns: this.parameters.ignoreOperations, matches }
    ];
  }

  /**
   * Compile configured path and operation regular expressions using linear-time {@link SafeRegExp}
   * @param params - the parameters
   * @throws SafeRegExpError when a pattern is invalid or unsupported: nothing is replaced
   */
  protected compilePatterns(params: T): void {
    const compile = (pattern: string) => new SafeRegExp(pattern, { partial: true });
    const rulePaths = new Map<string, SafeRegExp[]>();
    const ruleOperations = new Map<string, SafeRegExp[]>();
    for (const rule of params.rules) {
      if (rule.match.paths?.length) {
        rulePaths.set(rule.id, rule.match.paths.map(compile));
      }
      if (rule.match.operations?.length) {
        ruleOperations.set(rule.id, rule.match.operations.map(compile));
      }
    }
    const ignorePatterns = params.ignorePaths.map(compile);
    const ignoreOperationPatterns = params.ignoreOperations.map(compile);
    const captchaPatterns = params.requireCaptchaPaths.map(compile);
    if (captchaPatterns.length) {
      useLog(
        "WARN",
        `${this.getName()}: requireCaptchaPaths only covers the HTTP routes. The same operation called through ` +
          "GraphQL, gRPC, MCP or a WebSocket is not asked for a CAPTCHA: use requireCaptchaOperations"
      );
    }
    const captchaOperationPatterns = params.requireCaptchaOperations.map(compile);
    const networks = params.allowIps.filter(entry => {
      const [address, prefix, ...rest] = entry.trim().split("/");
      const family = isIP(address);
      const valid =
        family !== 0 &&
        rest.length === 0 &&
        (prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)));
      if (!valid) {
        useLog("WARN", `Fail2Ban ignores the allowIps entry ${JSON.stringify(entry)}: not an address or a network`);
      }
      return valid;
    });
    this.allowedIp = createSubnetChecker(networks);
    Object.assign(this, {
      rulePaths,
      ruleOperations,
      ignorePatterns,
      ignoreOperationPatterns,
      captchaPatterns,
      captchaOperationPatterns
    });
  }

  /**
   * Replace the storage backend (e.g. with a Redis- or Store-backed implementation)
   * @param storage - custom storage implementation
   * @returns this
   */
  setStorage(storage: Fail2BanStorage): this {
    this.storage = storage;
    return this;
  }

  /**
   * Register a custom abuse analyzer callback
   * @param analyzer - analyzer function invoked on `"request"` and `"result"` phases
   * @returns this
   */
  registerAnalyzer(analyzer: AbuseAnalyzer): this {
    this.analyzers.push(analyzer);
    return this;
  }

  /**
   * Register a custom key extractor for a scope (e.g. `"ip"`, `"user"`, `"custom"`, or any custom scope name)
   * @param scope - scope identifier
   * @param extractor - function returning the tracking key value (without scope prefix)
   * @returns this
   */
  setKeyExtractor(scope: string, extractor: KeyExtractor): this {
    this.keyExtractors.set(scope, extractor);
    return this;
  }

  /**
   * Set or override the {@link CaptchaService} instance used for CAPTCHA challenges
   * @param captcha - captcha service instance
   * @returns this
   */
  setCaptchaService(captcha: CaptchaService): this {
    this.captcha = captcha;
    return this;
  }

  /**
   * Extract client IP from the request or operation context
   * @param context - request or operation context
   * @returns client IP or undefined
   */
  protected extractIp(context: OperationContext | IWebContext): string | undefined {
    const custom = this.keyExtractors.get("ip");
    if (custom) {
      return custom(context);
    }
    return (context as IWebContext).getHttpContext?.()?.getClientIp?.();
  }

  /**
   * Client under which an address is counted and banned: IPv6 addresses are grouped by `ipv6PrefixLength`
   * @param context - request or operation context
   * @returns the address or network, undefined when the context has no client address
   */
  protected extractClient(context: OperationContext | IWebContext): string | undefined {
    const ip = this.extractIp(context);
    return ip ? groupAddress(ip, this.parameters.ipv6PrefixLength) : undefined;
  }

  /**
   * Tracking key as it is stored: the address of an `ip:` key is grouped like the one of a caller
   * @param key - tracking key (e.g. `"ip:2001:db8::1"`)
   * @returns the stored key (e.g. `"ip:2001:db8::/64"`)
   */
  protected storageKey(key: string): string {
    return key.startsWith("ip:") ? `ip:${groupAddress(key.slice(3), this.parameters.ipv6PrefixLength)}` : key;
  }

  /**
   * Extract authenticated user ID from the request or operation context
   * @param context - request or operation context
   * @returns user ID or undefined
   */
  protected extractUserId(context: OperationContext | IWebContext): string | undefined {
    const custom = this.keyExtractors.get("user");
    if (custom) {
      return custom(context);
    }
    const session = context.getSession();
    return session?.isLogged?.() ? session.getUserId?.() : undefined;
  }

  /**
   * Build the storage tracking key for a given scope
   * @param scope - tracking scope
   * @param context - request or operation context
   * @returns formatted key (e.g. `"ip:1.2.3.4"`) or undefined if unavailable
   */
  protected resolveKey(scope: Fail2BanScope, context: OperationContext | IWebContext): string | undefined {
    const custom = this.keyExtractors.get(scope);
    if (custom && scope !== "ip" && scope !== "user") {
      const val = custom(context);
      return val ? `${scope}:${val}` : undefined;
    }
    switch (scope) {
      case "ip": {
        const ip = this.extractClient(context);
        return ip ? `ip:${ip}` : undefined;
      }
      case "user": {
        const userId = this.extractUserId(context);
        return userId ? `user:${userId}` : undefined;
      }
      case "ip+user": {
        const ip = this.extractClient(context);
        const userId = this.extractUserId(context);
        if (!ip && !userId) {
          return undefined;
        }
        return `ip+user:${ip ?? "unknown"}:${userId ?? "anon"}`;
      }
      case "custom":
      default:
        return undefined;
    }
  }

  /**
   * Collect all candidate tracking keys for the current context
   * @param context - request or operation context
   * @returns array of candidate keys
   */
  protected collectCandidateKeys(context: OperationContext | IWebContext): string[] {
    const keys = new Set<string>();
    const scopes = new Set<string>(["ip", "user", "ip+user", "custom", ...this.keyExtractors.keys()]);
    for (const scope of scopes) {
      const key = this.resolveKey(scope as Fail2BanScope, context);
      if (key) {
        keys.add(key);
      }
    }
    return [...keys];
  }

  /**
   * Evaluate a compiled {@link SafeRegExp} safely, falling back to `onBudgetExceeded` when the step budget is exceeded
   * @param pattern - compiled safe pattern
   * @param value - candidate path or operation identifier
   * @param onBudgetExceeded - fail-closed fallback value when the pattern step budget is exceeded
   * @returns true when matched (or fallback on budget exceeded)
   */
  protected testPattern(pattern: SafeRegExp, value: string, onBudgetExceeded: boolean): boolean {
    try {
      return pattern.test(value);
    } catch (err: any) {
      useLog("WARN", `Fail2Ban pattern '${pattern.source}' exceeded step budget: ${err.message}`);
      return onBudgetExceeded;
    }
  }

  /**
   * Check whether the current request or operation is exempt via allowlists, ignored paths, or ignored operations
   * @param context - request or operation context
   * @param operationId - optional operation identifier
   * @returns true if exempt
   */
  protected isExempt(context: OperationContext | IWebContext, operationId?: string): boolean {
    if (operationId && this.ignoreOperationPatterns.some(re => this.testPattern(re, operationId, false))) {
      return true;
    }
    if (this.matchesPath(context, this.ignorePatterns, false)) {
      return true;
    }
    const ip = this.extractIp(context);
    if (ip && this.allowedIp(ip)) {
      return true;
    }
    const userId = this.extractUserId(context);
    if (userId && this.parameters.allowUsers.includes(userId)) {
      return true;
    }
    return false;
  }

  /**
   * The paths of a request, without query string: the one that was sent, the one the router matched its routes with
   * (`//auth/register` runs the route `/auth/register`), and the target of the alias the request went through
   * @param context - request or operation context
   * @returns the paths, none for a call that is not an HTTP request
   */
  protected getRequestPaths(context: OperationContext | IWebContext): string[] {
    const uri = (context as IWebContext).getHttpContext?.()?.getRelativeUri?.();
    if (!uri) {
      return [];
    }
    const router = useRouter();
    const prefix: string = useParameters()?.routePrefix || "";
    const alias = context.getExtension?.("routeAlias") as { target?: string } | undefined;
    const paths = new Set<string>();
    for (const url of [uri, alias?.target]) {
      if (!url) continue;
      paths.add(url.split("?")[0]);
      const matched = router.getFinalUrl(url).split("?")[0];
      // The patterns are written without the prefix of the routes
      paths.add(prefix && matched.startsWith(prefix) ? matched.substring(prefix.length) : matched);
    }
    return [...paths];
  }

  /**
   * Whether one of the paths of a request matches a pattern
   * @param context - request or operation context
   * @param patterns - the patterns
   * @param onBudgetExceeded - fail-closed fallback value when a pattern exceeds its step budget
   * @returns true when one path matches one pattern
   */
  protected matchesPath(
    context: OperationContext | IWebContext,
    patterns: SafeRegExp[] | undefined,
    onBudgetExceeded: boolean = false
  ): boolean {
    if (!patterns?.length) {
      return false;
    }
    return this.getRequestPaths(context).some(path =>
      patterns.some(re => this.testPattern(re, path, onBudgetExceeded))
    );
  }

  /**
   * Check active bans for all candidate keys in the context, supporting CAPTCHA unban challenges
   * @param context - request or operation context
   * @param input - optional operation input payload
   */
  protected async checkActiveBans(
    context: OperationContext | IWebContext,
    input?: Record<string, unknown>
  ): Promise<void> {
    const keys = this.collectCandidateKeys(context);
    for (const key of keys) {
      const ban = await this.storage.getBan(key);
      if (!ban) {
        continue;
      }
      if (!(await this.isLiftable(ban))) {
        this.rejectWithBan(context, ban, false);
      }
      const token = await this.captcha.extractToken(context, input);
      if (token === undefined) {
        this.rejectWithBan(context, ban, true);
      }
      const acceptable = this.captcha.isTokenAcceptable(token);
      const client = this.extractClient(context) ?? key;
      if (acceptable && Date.now() < Math.max(this.captchaPausedUntil, this.captchaClientPauses.get(client) ?? 0)) {
        this.rejectUnverified(context);
      }
      // Reserved before the provider is called, so parallel tokens cannot exceed the limit
      if ((await this.countCaptchaAttempt(ban, 1)) > this.parameters.maxCaptchaFailures) {
        this.rejectWithBan(context, ban, false);
      }
      const verdict = acceptable && (await this.verifyCaptcha(context, client, input));
      if (verdict === false) {
        this.rejectWithBan(context, ban, true);
      }
      await this.countCaptchaAttempt(ban, -1);
      if (verdict === undefined) {
        this.rejectUnverified(context);
      }
      const current = await this.storage.getBan(key);
      if (current && (current.bannedAt !== ban.bannedAt || current.reason !== ban.reason)) {
        this.rejectWithBan(context, current, false);
      }
      await this.unban(key);
    }
  }

  /**
   * Ask the CAPTCHA provider about the token of a banned caller, and pause the calls when it gives no verdict
   * @param context - request or operation context
   * @param client - client the call is from
   * @param input - optional operation input payload
   * @returns whether the token is valid, undefined without a verdict
   */
  protected async verifyCaptcha(
    context: OperationContext | IWebContext,
    client: string,
    input?: Record<string, unknown>
  ): Promise<boolean | undefined> {
    let reason: unknown;
    try {
      const result = await this.captcha.verifyContext(context, {}, undefined, input);
      if (!isCaptchaUnavailable(result)) {
        this.captchaPausedUntil = 0;
        this.captchaFailedClients.clear();
        return result.success;
      }
      reason = result.errorCodes;
    } catch (err) {
      reason = err;
    }
    this.pauseCaptcha(client);
    useLog("WARN", "Fail2Ban cannot verify a CAPTCHA token, the provider gave no verdict", reason);
    return undefined;
  }

  /**
   * Pause the calls to the CAPTCHA provider for a client that got no verdict, and for all after several of them
   * @param client - client the call was from
   */
  protected pauseCaptcha(client: string): void {
    const now = Date.now();
    for (const [other, until] of this.captchaClientPauses) {
      // In the order of their end: past the first one still running, only the size matters
      if (until > now && this.captchaClientPauses.size < this.parameters.maxCacheEntries) {
        break;
      }
      this.captchaClientPauses.delete(other);
    }
    this.captchaClientPauses.delete(client);
    this.captchaClientPauses.set(client, now + CAPTCHA_PAUSE_MS);
    if (this.captchaFailedClients.add(client).size >= CAPTCHA_PAUSE_CLIENTS) {
      this.captchaPausedUntil = now + CAPTCHA_PAUSE_MS;
      this.captchaFailedClients.clear();
    }
  }

  /**
   * Refuse a banned caller whose token could not be verified: it can be sent again
   * @param context - request or operation context
   */
  protected rejectUnverified(context: OperationContext | IWebContext): never {
    this.setRetryAfter(context, CAPTCHA_PAUSE_MS);
    throw new WebdaError.TooManyRequests("CAPTCHA verification unavailable, try again later");
  }

  /**
   * Tell the caller when to try again, on the transports that have response headers
   * @param context - request or operation context
   * @param delayMs - delay in ms
   */
  protected setRetryAfter(context: OperationContext | IWebContext, delayMs: number): void {
    try {
      (context as IWebContext).setHeader?.("Retry-After", String(Math.max(1, Math.ceil(delayMs / 1000))));
    } catch {
      // Non-HTTP contexts may not support response headers
    }
  }

  /**
   * Add to the CAPTCHA attempts used on a ban
   *
   * They are apart from the ban record, which is never written back: it may have been lifted in the meantime
   * @param ban - active ban record
   * @param weight - `1` to reserve an attempt, `-1` to give it back, `0` to read
   * @returns the attempts used
   */
  protected countCaptchaAttempt(ban: BanRecord, weight: number): Promise<number> {
    return this.storage.increment(
      `captcha:${ban.bannedAt}:${ban.key}`,
      weight,
      ban.expiresAt === undefined ? PERMANENT_BAN_WINDOW_MS : Math.max(1, ban.expiresAt - Date.now())
    );
  }

  /**
   * Whether a CAPTCHA can lift a ban
   * @param ban - active ban record
   * @returns true for a `captcha` ban, with a provider configured, that has not used its attempts
   */
  protected async isLiftable(ban: BanRecord): Promise<boolean> {
    return (
      ban.action === "captcha" &&
      Boolean(this.captcha?.hasProvider()) &&
      (await this.countCaptchaAttempt(ban, 0)) < this.parameters.maxCaptchaFailures
    );
  }

  /**
   * Refuse a banned caller before the input of the operation is read, unless a CAPTCHA token in it can lift the ban
   * @param context - operation context
   * @param operationId - operation identifier
   * @param options - authorizer options
   * @param options.probe - true when probing/listing operations
   * @returns `true` when allowed
   */
  async guardBans(context: OperationContext, operationId: string, options: { probe: boolean }): Promise<true> {
    if (options.probe || !this.parameters.enabled || this.isExempt(context, operationId)) {
      return true;
    }
    for (const key of this.collectCandidateKeys(context)) {
      const ban = await this.storage.getBan(key);
      if (ban && !(await this.isLiftable(ban))) {
        this.markCounted(context, operationId);
        this.rejectWithBan(context, ban, false);
      }
    }
    return true;
  }

  /**
   * Guard an operation call regardless of entry media (REST, GraphQL, gRPC, MCP, CLI, WebSocket).
   * Registered as an {@link OperationAuthorizer} during `init()`.
   * @param context - operation context
   * @param operationId - operation identifier
   * @param operation - operation definition
   * @param options - authorizer options (`probe`, `input`)
   * @param options.input - operation input payload
   * @param options.probe - true when probing/listing operations
   * @param options.renewal - true to ask again for a call still delivering: only the bans are checked
   * @returns `true` when allowed
   */
  async guardOperation(
    context: OperationContext,
    operationId: string,
    operation: OperationDefinition,
    options: { input?: any; probe: boolean; renewal?: boolean }
  ): Promise<true | string | false> {
    if (options.probe || !this.parameters.enabled || this.isExempt(context, operationId)) {
      return true;
    }

    const input =
      options.input && typeof options.input === "object" ? (options.input as Record<string, unknown>) : undefined;

    // 1. Check active bans across all candidate keys (IP, user, ip+user, custom)
    // A call stopped by a ban does not count
    this.markCounted(context, operationId);
    await this.checkActiveBans(context, input);
    this.takeCounted(context, operationId);
    // The call was counted, and its CAPTCHA solved, when it was authorized
    if (options.renewal) {
      return true;
    }

    // 2. Enforce mandatory CAPTCHA on configured operations or paths
    if (
      this.captchaOperationPatterns.some(re => this.testPattern(re, operationId, true)) ||
      this.matchesPath(context, this.captchaPatterns, true)
    ) {
      if (!this.captcha) {
        throw new WebdaError.HttpError(
          `CAPTCHA required for operation "${operationId}", but CaptchaService is not configured`,
          500
        );
      }
      await this.captcha.assertValid(context, {}, undefined, input);
    }

    // 3. Evaluate operation-phase rules (countAllRequests) and custom analyzers
    this.markCounted(context, operationId);
    await this.evaluatePhase(context, "operation", { operationId, operation, input });
    return true;
  }

  /**
   * Throw an HTTP error for an active ban and set `Retry-After` when applicable
   * @param context - request or operation context
   * @param ban - active ban record
   * @param captchaRequired - whether solving a CAPTCHA can clear the ban
   */
  protected rejectWithBan(context: OperationContext | IWebContext, ban: BanRecord, captchaRequired: boolean): never {
    if (ban.expiresAt !== undefined) {
      this.setRetryAfter(context, ban.expiresAt - Date.now());
    }
    if (captchaRequired) {
      throw new WebdaError.TooManyRequests(
        `CAPTCHA verification required due to ${ban.reason} (provider: ${this.captcha!.getParameters().provider})`
      );
    }
    throw new WebdaError.TooManyRequests(`Access temporarily blocked (${ban.reason})`);
  }

  /**
   * Handle completed HTTP requests (`Webda.Result`) to analyze response status codes and custom analyzers
   * @param context - web context
   */
  protected async onResult(context: IWebContext): Promise<void> {
    if (!this.parameters.enabled || this.isExempt(context)) {
      return;
    }
    await this.evaluatePhase(context, "result");
  }

  /**
   * Remember that a call is not to be counted when it is refused
   * @param context - operation context
   * @param operationId - operation identifier
   */
  private markCounted(context: OperationContext, operationId: string): void {
    const operations = this.counted.get(context) ?? new Set();
    this.counted.set(context, operations.add(operationId));
  }

  /**
   * Forget what {@link markCounted} remembers of a call
   * @param context - operation context
   * @param operationId - operation identifier
   * @returns true if the call was marked
   */
  private takeCounted(context: OperationContext, operationId: string): boolean {
    return this.counted.get(context)?.delete(operationId) ?? false;
  }

  /**
   * Handle calls refused before they reached the rules (`Webda.OperationRefused`): a permission, the MFA, another
   * authorizer or a static `canAct`. They count like the others, without their input
   * @param context - operation context
   * @param operationId - operation identifier
   */
  protected async onOperationRefused(context: OperationContext, operationId: string): Promise<void> {
    if (this.takeCounted(context, operationId) || !this.parameters.enabled || this.isExempt(context, operationId)) {
      return;
    }
    const operation = useInstanceStorage().operations?.[operationId] as OperationDefinition | undefined;
    await this.evaluatePhase(context, "operation", { operationId, operation });
  }

  /**
   * Handle successful operation executions (`Webda.OperationSuccess`) regardless of entry media
   * @param context - operation context
   * @param operationId - operation identifier
   */
  protected async onOperationSuccess(context: OperationContext, operationId: string): Promise<void> {
    this.takeCounted(context, operationId);
    if (!this.parameters.enabled || this.isExempt(context, operationId)) {
      return;
    }
    await this.evaluatePhase(context, "operationSuccess", { operationId });
  }

  /**
   * Handle failed operation executions (`Webda.OperationFailure`) regardless of entry media
   * @param context - operation context
   * @param operationId - operation identifier
   * @param error - thrown error
   */
  protected async onOperationFailure(context: OperationContext, operationId: string, error: Error): Promise<void> {
    this.takeCounted(context, operationId);
    if (!this.parameters.enabled || this.isExempt(context, operationId)) {
      return;
    }
    await this.evaluatePhase(context, "operationFailure", { operationId, error });
  }

  /**
   * Count an authentication failure against the caller of a context, for the rules with
   * `match.authenticationFailure`
   *
   * Called for the events of `authenticationFailureEvents`. Code that refuses a credential without sending one of
   * them (an API key, a signature, a token) can call it directly. The caller is the one of the context: the
   * account that was tried is never counted, so nobody can get it locked from another address
   * @param context - context of the call whose credentials were refused
   */
  async reportAuthenticationFailure(context?: OperationContext | IWebContext): Promise<void> {
    if (!context || !this.parameters.enabled) {
      return;
    }
    const operationId = context.getExtension?.("operation") as string | undefined;
    if (this.isExempt(context, operationId)) {
      return;
    }
    await this.evaluatePhase(context, "authenticationFailure", { operationId });
  }

  /**
   * Evaluate matching rules and custom analyzers for a given phase
   * @param context - request or operation context
   * @param phase - lifecycle phase
   * @param meta - optional operation metadata
   */
  protected async evaluatePhase(
    context: OperationContext | IWebContext,
    phase: AbuseAnalyzerPhase,
    meta: AbuseAnalyzerMeta = {}
  ): Promise<void> {
    const http = (context as IWebContext).getHttpContext?.();
    const method = http?.getMethod?.();
    const operationId = meta.operationId ?? (context.getExtension?.("operation") as string | undefined);
    const statusCode = meta.error
      ? (WebdaError.getErrorStatus(meta.error) ?? 500)
      : ((context as WebContext).statusCode ?? 200);
    const errorCode = (meta.error as any)?.code as string | undefined;

    for (const rule of this.parameters.rules) {
      const isCountAll = Boolean(rule.match.countAllRequests);
      const opPatterns = this.ruleOperations.get(rule.id);
      const pathPatterns = this.rulePaths.get(rule.id);
      const isOpRule = Boolean(opPatterns?.length || rule.match.errorCodes?.length);
      const isPathRule = Boolean(pathPatterns?.length);

      // Route each rule to the appropriate phase without double-counting
      if (Boolean(rule.match.authenticationFailure) !== (phase === "authenticationFailure")) {
        continue;
      }
      if (phase === "operation") {
        if (!isCountAll) continue;
      } else if (phase === "result") {
        if (isCountAll || isOpRule) continue;
        // If this HTTP request already ran an operation, skip path-less statusCode rules already evaluated in operationFailure/Success
        if (operationId && !isPathRule) continue;
      } else if (phase === "operationSuccess") {
        if (isCountAll || isPathRule || !isOpRule || rule.match.statusCodes?.length || rule.match.errorCodes?.length) {
          continue;
        }
      } else if (phase === "operationFailure") {
        if (isCountAll || isPathRule) continue;
        if (!operationId) continue;
      }

      if (rule.match.methods?.length && (!method || !rule.match.methods.includes(method))) {
        continue;
      }
      if (pathPatterns?.length && !this.matchesPath(context, pathPatterns)) {
        continue;
      }
      if (opPatterns?.length && (!operationId || !opPatterns.some(re => this.testPattern(re, operationId, false)))) {
        continue;
      }
      if ((phase === "result" || phase === "operationFailure") && rule.match.statusCodes?.length) {
        if (!rule.match.statusCodes.includes(statusCode)) {
          continue;
        }
      }
      if (phase === "operationFailure" && rule.match.errorCodes?.length) {
        if (!errorCode || !rule.match.errorCodes.includes(errorCode)) {
          continue;
        }
      }

      const key = this.resolveKey(rule.scope, context);
      if (!key) {
        continue;
      }
      await this.recordStrike(key, {
        reason: rule.id,
        weight: rule.weight ?? 1,
        windowMs: rule.windowMs,
        maxAttempts: rule.maxAttempts,
        banDurationMs: rule.banDurationMs,
        action: rule.action ?? "ban",
        local: !this.countsFailures(rule)
      });
    }

    for (const analyzer of this.analyzers) {
      const emitted = await analyzer(context, phase, meta);
      if (!emitted) {
        continue;
      }
      const signals = Array.isArray(emitted) ? emitted : [emitted];
      for (const signal of signals) {
        await this.applySignal(context, signal);
      }
    }
  }

  /**
   * Whether a rule only counts requests that failed: only its counter is worth a write in a shared store
   * @param rule - rule
   * @returns false for a rule that also counts normal requests
   */
  protected countsFailures(rule: Fail2BanRule): boolean {
    const { countAllRequests, authenticationFailure, errorCodes, statusCodes } = rule.match;
    return Boolean(
      !countAllRequests &&
      (authenticationFailure || errorCodes?.length || (statusCodes?.length && statusCodes.every(code => code >= 400)))
    );
  }

  /**
   * Apply an {@link AbuseSignal} emitted by a custom analyzer
   * @param context - request or operation context
   * @param signal - abuse signal
   * @returns the created {@link BanRecord} if banned, otherwise undefined
   */
  async applySignal(context: OperationContext | IWebContext, signal: AbuseSignal): Promise<BanRecord | undefined> {
    const key = signal.key ?? this.resolveKey(signal.scope ?? "ip", context);
    if (!key) {
      return undefined;
    }
    return this.recordStrike(key, {
      reason: signal.reason,
      weight: signal.weight ?? 1,
      windowMs: signal.windowMs ?? 60_000,
      maxAttempts: signal.maxAttempts ?? 10,
      banDurationMs: signal.banDurationMs ?? 900_000,
      action: signal.action ?? "ban"
    });
  }

  /**
   * Record a strike against a tracking key and ban it if the threshold is reached
   * @param key - tracking key (e.g. `"ip:1.2.3.4"`)
   * @param options - strike and ban parameters
   * @param options.reason - rule or reason identifier
   * @param options.weight - strike weight (default 1)
   * @param options.windowMs - rolling window duration in ms
   * @param options.maxAttempts - strike threshold before banning
   * @param options.banDurationMs - ban duration in ms (`0` = permanent)
   * @param options.action - action to take when banned (`"ban"` or `"captcha"`)
   * @param options.local - the strike does not come from a failure, see {@link Fail2BanStorage.increment}
   * @returns the created {@link BanRecord} if banned, otherwise undefined
   */
  async recordStrike(
    key: string,
    options: {
      reason: string;
      weight?: number;
      windowMs: number;
      maxAttempts: number;
      banDurationMs: number;
      action?: Fail2BanAction;
      local?: boolean;
    }
  ): Promise<BanRecord | undefined> {
    const counterKey = `${options.reason}:${key}`;
    const count = await this.storage.increment(counterKey, options.weight ?? 1, options.windowMs, options.local);
    if (count >= options.maxAttempts) {
      await this.storage.resetCounter(counterKey, options.local);
      return this.ban(key, options.banDurationMs, options.reason, options.action ?? "ban", count);
    }
    return undefined;
  }

  /**
   * Ban a tracking key for a given duration
   * @param key - tracking key (e.g. `"ip:1.2.3.4"` or `"user:u1"`)
   * @param durationMs - ban duration in ms (`0` = permanent)
   * @param reason - ban reason
   * @param action - `"ban"` or `"captcha"`
   * @param strikes - strike count
   * @returns the persisted {@link BanRecord}
   */
  async ban(
    key: string,
    durationMs: number = 900_000,
    reason: string = "manual",
    action: Fail2BanAction = "ban",
    strikes: number = 0
  ): Promise<BanRecord> {
    const now = Date.now();
    const record: BanRecord = {
      key: this.storageKey(key),
      reason,
      action,
      bannedAt: now,
      expiresAt: durationMs > 0 ? now + durationMs : undefined,
      strikes
    };
    await this.storage.setBan(record);
    useLog("WARN", `Fail2Ban banned ${record.key} (${reason}, action=${action}, durationMs=${durationMs})`);
    return record;
  }

  /**
   * Remove a ban for a tracking key
   * @param key - tracking key
   */
  @Operation({ permission: "FALSE", summary: "Lift a ban", tags: ["Fail2Ban"] })
  async unban(key: string): Promise<void> {
    await this.storage.removeBan(this.storageKey(key));
    useLog("INFO", `Fail2Ban unbanned ${key}`);
  }

  /**
   * Check whether a tracking key is currently banned
   * @param key - tracking key
   * @returns true if banned
   */
  async isBanned(key: string): Promise<boolean> {
    return (await this.getBan(key)) !== undefined;
  }

  /**
   * Retrieve an active ban record for a key
   * @param key - tracking key
   * @returns ban record or undefined
   */
  async getBan(key: string): Promise<BanRecord | undefined> {
    return this.storage.getBan(this.storageKey(key));
  }

  /**
   * List all active bans
   * @returns array of active ban records
   */
  async listBans(): Promise<BanRecord[]> {
    return this.storage.listBans();
  }

  /**
   * List all active bans for an operator, in an object: gRPC has no message for a bare array
   * @returns the active bans
   */
  @Operation({
    id: "ListBans",
    permission: "FALSE",
    summary: "List the active bans",
    tags: ["Fail2Ban"],
    dryRun: "execute"
  })
  async listBansOperation(): Promise<{ bans: BanRecord[] }> {
    return { bans: await this.listBans() };
  }

  /**
   * Tell the operator when a command cannot act on the bans of the running server
   * @returns true when the bans are in the memory of another process
   */
  protected refuseCommand(): boolean {
    if (!this.storage.isProcessLocal?.()) {
      return false;
    }
    useOutput(
      "The bans are in the memory of each server process: this command can neither read nor change them. " +
        'Set "banStorage": "store" with a persistent store, or "operatorPermission" to call the ListBans and Unban ' +
        "operations of the server."
    );
    return true;
  }

  /**
   * CLI command: display active Fail2Ban bans
   * @returns exit code 0, or 1 when the bans are in the memory of another process
   */
  @Command("fail2ban status", { description: "List active Fail2Ban bans" })
  async statusCommand(): Promise<number> {
    if (this.refuseCommand()) {
      return 1;
    }
    const bans = await this.listBans();
    if (bans.length === 0) {
      useOutput("No active bans.");
      return 0;
    }
    for (const b of bans) {
      const exp = b.expiresAt ? new Date(b.expiresAt).toISOString() : "permanent";
      useOutput(`${b.key}\treason=${b.reason}\taction=${b.action}\texpires=${exp}`);
    }
    return 0;
  }

  /**
   * CLI command: ban an IP or user key
   * @param key - tracking key (e.g. `ip:1.2.3.4` or `user:alice`)
   * @param durationMs - ban duration in ms (`0` = permanent)
   * @param reason - ban reason
   * @returns exit code 0, or 1 when the bans are in the memory of another process
   */
  @Command("fail2ban ban", { description: "Ban an IP or user key" })
  async banCommand(key: string, durationMs: number = 900_000, reason: string = "manual"): Promise<number> {
    if (this.refuseCommand()) {
      return 1;
    }
    await this.ban(key, durationMs, reason);
    useOutput(`Banned ${key} (${reason})`);
    return 0;
  }

  /**
   * CLI command: unban an IP or user key
   * @param key - tracking key
   * @returns exit code 0, or 1 when the bans are in the memory of another process
   */
  @Command("fail2ban unban", { description: "Unban an IP or user key" })
  async unbanCommand(key: string): Promise<number> {
    if (this.refuseCommand()) {
      return 1;
    }
    if (!(await this.isBanned(key))) {
      useOutput(`No active ban for ${key}`);
      return 0;
    }
    await this.unban(key);
    useOutput(`Unbanned ${key}`);
    return 0;
  }
}
