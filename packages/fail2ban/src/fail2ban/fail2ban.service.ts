import {
  Bean,
  Command,
  Inject,
  IWebContext,
  OperationAuthorizer,
  OperationContext,
  OperationDefinition,
  OperationRule,
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useCoreEvents,
  useInstanceStorage
} from "@webda/core";
import { useLog, useOutput } from "@webda/workout";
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
  KeyExtractor
} from "./types.js";

/**
 * Default abuse detection rules applied when none are explicitly configured
 */
export const DEFAULT_FAIL2BAN_RULES: Fail2BanRule[] = [
  {
    id: "auth-bruteforce",
    scope: "ip",
    match: {
      methods: ["POST"],
      paths: ["^/auth(/|$)"],
      statusCodes: [401, 403]
    },
    maxAttempts: 10,
    windowMs: 60_000,
    banDurationMs: 900_000,
    action: "ban"
  },
  {
    id: "404-scan",
    scope: "ip",
    match: {
      statusCodes: [404]
    },
    maxAttempts: 30,
    windowMs: 60_000,
    banDurationMs: 600_000,
    action: "ban"
  }
];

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
   * IP addresses or IPv4 CIDR ranges exempt from Fail2Ban (e.g. `["127.0.0.1", "10.0.0.0/8"]`)
   */
  allowIps: string[] = [];
  /**
   * Authenticated user IDs exempt from Fail2Ban
   */
  allowUsers: string[] = [];
  /**
   * Regular expressions of request paths ignored by Fail2Ban (e.g. `["^/health$"]`)
   */
  ignorePaths: string[] = [];
  /**
   * Regular expressions of operation IDs ignored by Fail2Ban (e.g. `["^Health\\."]`)
   */
  ignoreOperations: string[] = [];
  /**
   * Regular expressions of request paths that always require a valid CAPTCHA token
   */
  requireCaptchaPaths: string[] = [];
  /**
   * Regular expressions of operation IDs that always require a valid CAPTCHA token
   */
  requireCaptchaOperations: string[] = [];
  /**
   * Maximum number of entries in the default in-memory cache storage
   * @default 50000
   */
  maxCacheEntries: number = 50_000;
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
    this.enabled ??= true;
    this.rules ??= DEFAULT_FAIL2BAN_RULES.map(r => ({ ...r, match: { ...r.match } }));
    this.allowIps ??= [];
    this.allowUsers ??= [];
    this.ignorePaths ??= [];
    this.ignoreOperations ??= [];
    this.requireCaptchaPaths ??= [];
    this.requireCaptchaOperations ??= [];
    this.maxCacheEntries ??= 50_000;
    return this;
  }
}

/**
 * Parse an IPv4 address string into a 32-bit unsigned integer
 * @param ip - IPv4 address
 * @returns 32-bit integer or undefined if invalid
 */
function parseIpv4(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return undefined;
    }
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

/**
 * Check if an IP matches an exact IP or IPv4 CIDR entry
 * @param ip - client IP address
 * @param entry - exact IP or CIDR string (e.g. `"10.0.0.0/8"`)
 * @returns true if matched
 */
function matchIpEntry(ip: string, entry: string): boolean {
  if (ip === entry) {
    return true;
  }
  const slash = entry.indexOf("/");
  if (slash === -1) {
    return false;
  }
  const baseIp = parseIpv4(entry.slice(0, slash));
  const clientIp = parseIpv4(ip);
  const prefix = Number(entry.slice(slash + 1));
  if (baseIp === undefined || clientIp === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (baseIp & mask) === (clientIp & mask);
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
  /** Service parameters class */
  static Parameters = Fail2BanServiceParameters;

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
  protected rulePaths: Map<string, RegExp[]> = new Map();
  /** Compiled operation regexes per rule ID */
  protected ruleOperations: Map<string, RegExp[]> = new Map();
  /** Compiled ignorePaths regexes */
  protected ignorePatterns: RegExp[] = [];
  /** Compiled ignoreOperations regexes */
  protected ignoreOperationPatterns: RegExp[] = [];
  /** Compiled requireCaptchaPaths regexes */
  protected captchaPatterns: RegExp[] = [];
  /** Compiled requireCaptchaOperations regexes */
  protected captchaOperationPatterns: RegExp[] = [];
  /** Unsubscribe callbacks for core events */
  protected unsubscribers: Array<() => void> = [];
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
    this.storage ??= new CacheFail2BanStorage(this.parameters.maxCacheEntries);
    this.compilePatterns();
    return this;
  }

  /**
   * Register the OperationAuthorizer and subscribe to operation and HTTP result events
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    this.destroy();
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
    return this;
  }

  /**
   * Nobody is banned until it is initialized
   * @override
   */
  isCritical(): boolean {
    return true;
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
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    if (!this.parameters.enabled) return [];
    const matches = (operationId: string, pattern: string) => new RegExp(pattern).test(operationId);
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
   * Compile configured path and operation regular expressions
   */
  protected compilePatterns(): void {
    this.rulePaths.clear();
    this.ruleOperations.clear();
    for (const rule of this.parameters.rules) {
      if (rule.match.paths?.length) {
        this.rulePaths.set(
          rule.id,
          rule.match.paths.map(p => new RegExp(p))
        );
      }
      if (rule.match.operations?.length) {
        this.ruleOperations.set(
          rule.id,
          rule.match.operations.map(o => new RegExp(o))
        );
      }
    }
    this.ignorePatterns = this.parameters.ignorePaths.map(p => new RegExp(p));
    this.ignoreOperationPatterns = this.parameters.ignoreOperations.map(o => new RegExp(o));
    this.captchaPatterns = this.parameters.requireCaptchaPaths.map(p => new RegExp(p));
    this.captchaOperationPatterns = this.parameters.requireCaptchaOperations.map(o => new RegExp(o));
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
        const ip = this.extractIp(context);
        return ip ? `ip:${ip}` : undefined;
      }
      case "user": {
        const userId = this.extractUserId(context);
        return userId ? `user:${userId}` : undefined;
      }
      case "ip+user": {
        const ip = this.extractIp(context);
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
   * Check whether the current request or operation is exempt via allowlists, ignored paths, or ignored operations
   * @param context - request or operation context
   * @param operationId - optional operation identifier
   * @returns true if exempt
   */
  protected isExempt(context: OperationContext | IWebContext, operationId?: string): boolean {
    if (operationId && this.ignoreOperationPatterns.some(re => re.test(operationId))) {
      return true;
    }
    const path = this.getRequestPath(context);
    if (path && this.ignorePatterns.some(re => re.test(path))) {
      return true;
    }
    const ip = this.extractIp(context);
    if (ip && this.parameters.allowIps.some(entry => matchIpEntry(ip, entry))) {
      return true;
    }
    const userId = this.extractUserId(context);
    if (userId && this.parameters.allowUsers.includes(userId)) {
      return true;
    }
    return false;
  }

  /**
   * Extract normalized request path without query string
   * @param context - request or operation context
   * @returns request path
   */
  protected getRequestPath(context: OperationContext | IWebContext): string {
    const uri = (context as IWebContext).getHttpContext?.()?.getRelativeUri?.() ?? "";
    return uri.split("?")[0];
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
      if (ban.action === "captcha" && this.captcha?.hasProvider()) {
        const result = await this.captcha.verifyContext(context, {}, undefined, input);
        if (result.success) {
          await this.unban(key);
          continue;
        }
        this.rejectWithBan(context, ban, true);
      }
      this.rejectWithBan(context, ban, false);
    }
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
      if (ban && !(ban.action === "captcha" && this.captcha?.hasProvider())) {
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

    const path = this.getRequestPath(context);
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
      this.captchaOperationPatterns.some(re => re.test(operationId)) ||
      (path && this.captchaPatterns.some(re => re.test(path)))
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
      const retryAfterSec = Math.max(1, Math.ceil((ban.expiresAt - Date.now()) / 1000));
      try {
        (context as IWebContext).setHeader?.("Retry-After", String(retryAfterSec));
      } catch {
        // Non-HTTP contexts may not support response headers
      }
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
    const path = this.getRequestPath(context);
    const operationId = meta.operationId ?? (context.getExtension?.("operation") as string | undefined);
    const statusCode = meta.error
      ? ((meta.error as any).getResponseCode?.() ?? 500)
      : ((context as WebContext).statusCode ?? 200);
    const errorCode = (meta.error as any)?.code as string | undefined;

    for (const rule of this.parameters.rules) {
      const isCountAll = Boolean(rule.match.countAllRequests);
      const opPatterns = this.ruleOperations.get(rule.id);
      const pathPatterns = this.rulePaths.get(rule.id);
      const isOpRule = Boolean(opPatterns?.length || rule.match.errorCodes?.length);
      const isPathRule = Boolean(pathPatterns?.length);

      // Route each rule to the appropriate phase without double-counting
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
      } else {
        // operationFailure
        if (isCountAll || isPathRule) continue;
        if (!operationId) continue;
      }

      if (rule.match.methods?.length && (!method || !rule.match.methods.includes(method))) {
        continue;
      }
      if (pathPatterns?.length && !pathPatterns.some(re => re.test(path))) {
        continue;
      }
      if (opPatterns?.length && (!operationId || !opPatterns.some(re => re.test(operationId)))) {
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
        action: rule.action ?? "ban"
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
    }
  ): Promise<BanRecord | undefined> {
    const counterKey = `${options.reason}:${key}`;
    const count = await this.storage.increment(counterKey, options.weight ?? 1, options.windowMs);
    if (count >= options.maxAttempts) {
      await this.storage.resetCounter(counterKey);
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
      key,
      reason,
      action,
      bannedAt: now,
      expiresAt: durationMs > 0 ? now + durationMs : undefined,
      strikes
    };
    await this.storage.setBan(record);
    useLog("WARN", `Fail2Ban banned ${key} (${reason}, action=${action}, durationMs=${durationMs})`);
    return record;
  }

  /**
   * Remove a ban for a tracking key
   * @param key - tracking key
   */
  async unban(key: string): Promise<void> {
    await this.storage.removeBan(key);
    useLog("INFO", `Fail2Ban unbanned ${key}`);
  }

  /**
   * Check whether a tracking key is currently banned
   * @param key - tracking key
   * @returns true if banned
   */
  async isBanned(key: string): Promise<boolean> {
    return (await this.storage.getBan(key)) !== undefined;
  }

  /**
   * Retrieve an active ban record for a key
   * @param key - tracking key
   * @returns ban record or undefined
   */
  async getBan(key: string): Promise<BanRecord | undefined> {
    return this.storage.getBan(key);
  }

  /**
   * List all active bans
   * @returns array of active ban records
   */
  async listBans(): Promise<BanRecord[]> {
    return this.storage.listBans();
  }

  /**
   * CLI command: display active Fail2Ban bans
   * @returns exit code 0
   */
  @Command("fail2ban status", { description: "List active Fail2Ban bans" })
  async statusCommand(): Promise<number> {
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
   * @returns exit code 0
   */
  @Command("fail2ban ban", { description: "Ban an IP or user key" })
  async banCommand(key: string, durationMs: number = 900_000, reason: string = "manual"): Promise<number> {
    await this.ban(key, durationMs, reason);
    useOutput(`Banned ${key} (${reason})`);
    return 0;
  }

  /**
   * CLI command: unban an IP or user key
   * @param key - tracking key
   * @returns exit code 0
   */
  @Command("fail2ban unban", { description: "Unban an IP or user key" })
  async unbanCommand(key: string): Promise<number> {
    await this.unban(key);
    useOutput(`Unbanned ${key}`);
    return 0;
  }
}
