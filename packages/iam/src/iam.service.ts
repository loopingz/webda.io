import {
  authenticatedSession,
  Command,
  getKnownOperations,
  logOperationRules,
  OperationAuthorizer,
  OperationContext,
  OperationRule,
  registerOperationAuthorizer,
  Service,
  ServiceParameters,
  useCore,
  useCoreEvents,
  verifyOperationRules,
  WebContext,
  WebdaError
} from "@webda/core";
import { useRepository } from "@webda/models";
import { useLog } from "@webda/workout";
import { IAM_ALLOWED_OPERATION, IAM_AUTHORIZER } from "./active.js";
import {
  attachmentsFromConfig,
  compileAttachments,
  compilePolicies,
  formerDenies,
  formerPrincipals,
  isFormerPrincipal,
  PolicyAttachment,
  PolicyDocument,
  PolicyRow,
  PolicyStatement,
  validatePolicyDocument,
  validateStatements
} from "./compiler.js";
import { PolicyCompileError } from "./conditions.js";
import { IAMRequestContext, PolicyEngine } from "./engine.js";
import { iamGlobMatch, OPERATION_PATTERN } from "./glob.js";
import { IAMPolicy } from "./iampolicy.model.js";
import { IAMPolicyAttachment } from "./iampolicyattachment.model.js";

/**
 * Operations of the IAM models: always governed by IAM
 */
export const IAM_OPERATIONS = ["IAMPolicy.*", "IAMPolicies.*", "IAMPolicyAttachment.*", "IAMPolicyAttachments.*"];

/**
 * Check whether IAM operation
 * @param operationId - the operation id
 * @returns true for an operation of the IAM models
 */
export function isIAMOperation(operationId: string): boolean {
  return IAM_OPERATIONS.some(pattern => iamGlobMatch(operationId, pattern));
}

/**
 * Drop the IAM decision recorded on a context once its operation ended (success or failure, including a refusal by
 * another authorizer): core leaves the `operation` extension set, so a kept marker would still satisfy the IAM models'
 * canAct after the call. Synchronous: core runs it before callOperation returns
 * @param evt - the operation event
 * @param evt.context - the operation context
 * @param evt.operationId - the operation id
 * @param evt.dryRun - whether call was in dry mode
 */
function clearAllowedOperation(evt: { context: OperationContext; operationId: string; dryRun?: boolean }): void {
  if (evt.dryRun) {
    return;
  }
  if (evt.context?.getExtension?.(IAM_ALLOWED_OPERATION) === evt.operationId) {
    evt.context.setExtension(IAM_ALLOWED_OPERATION, undefined);
  }
}

/**
 * Repository events that trigger a rebuild
 */
const RELOAD_EVENTS = ["Created", "Updated", "Patched", "Deleted"] as const;

/**
 * Configuration parameters for IAMService
 * @inheritdoc
 */
export class IAMServiceParameters extends ServiceParameters {
  /**
   * Operation id globs governed by IAM
   *
   * @default ["*"]
   */
  scope: string[];
  /**
   * Policies defined in configuration (read-only)
   */
  policies: PolicyDocument[];
  /**
   * Principal to policy names
   */
  attachments: Record<string, string[]>;
  /**
   * Debounce of a rebuild after a model change, in ms
   *
   * @default 100
   */
  reloadDelay: number;
  /**
   * Periodic rebuild, in seconds; 0 disables
   *
   * @default 300
   */
  reloadInterval: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.scope ??= ["*"];
    this.policies ??= [];
    this.attachments ??= {};
    this.reloadDelay ??= 100;
    this.reloadInterval ??= 300;
    return this;
  }
}

/**
 * Return a deep-frozen plain clone
 * @param value - a value
 * @returns a deep-frozen plain clone
 * @throws when the value cannot be serialized: the authorizer then refuses (fail closed), an empty substitute could
 * satisfy negative conditions
 */
function frozenClone<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  const clone: any = JSON.parse(JSON.stringify(value));
  const freeze = (o: any) => {
    if (o && typeof o === "object") {
      Object.values(o).forEach(freeze);
      Object.freeze(o);
    }
    return o;
  };
  return freeze(clone);
}

/** Result of a build of the policies */
interface PolicyBuild {
  /** The engine */
  engine: PolicyEngine;
  /** Its stored policies */
  policies: PolicyDocument[];
  /** What is not valid in the stored policies */
  faults: Error[];
}

/**
 * Return the namespaces of the applications of this instance, given by the services that authenticate them
 * (`getApplicationNamespaces()`, as the `OIDCVerifier` of `@webda/oidc`)
 * @returns the namespaces, empty when no service has any
 */
function getApplicationNamespaces(): Set<string> {
  return new Set(
    Object.values<any>(useCore().getServices()).flatMap(service => service?.getApplicationNamespaces?.() ?? [])
  );
}

/**
 * The current user's IAM view, cached on the context while loading
 */
type IAMUserCache = { uuid: string; user: Promise<IAMRequestContext["user"] | undefined> };

/**
 * Enforce IAM policies on operations, evaluated with Casbin
 *
 * Policies come from the configuration and from the IAMPolicy / IAMPolicyAttachment models
 *
 * @WebdaModda
 */
export class IAMService<T extends IAMServiceParameters = IAMServiceParameters> extends Service<T> {
  /**
   * Current snapshot; undefined until init
   */
  protected engine?: PolicyEngine;
  /**
   * Last snapshot built from valid policies only, while the current one leaves some out: a call must be allowed by both,
   * so that a policy left out never allows more
   */
  protected limit?: PolicyEngine;
  /**
   * Compiled configuration policies
   */
  protected configRows: PolicyRow[] = [];
  /**
   * Stored policies in force
   */
  protected storedPolicies: PolicyDocument[] = [];
  /**
   * Names of the configuration policies
   */
  protected configNames = new Set<string>();
  /**
   * The registered authorizer
   */
  protected authorizer?: OperationAuthorizer;
  /**
   * Debounce timer
   */
  protected reloadTimer?: NodeJS.Timeout;
  /**
   * Periodic timer
   */
  protected intervalTimer?: NodeJS.Timeout;
  /**
   * Repository listener removers
   */
  protected unsubscribers: (() => void)[] = [];
  /**
   * Generation of the latest started rebuild: an older rebuild finishing late never replaces a newer snapshot
   */
  protected generation = 0;
  /**
   * True once stopped: the authorizer stays registered and refuses in-scope operations
   */
  protected stopped = false;

  /**
   * Validate and compile the configuration, register the authorizer
   * @returns this
   */
  resolve(): this {
    super.resolve();
    const invalid = this.parameters.scope.find(
      pattern => typeof pattern !== "string" || !OPERATION_PATTERN.test(pattern)
    );
    if (invalid !== undefined) {
      throw new PolicyCompileError(`Invalid scope pattern ${JSON.stringify(invalid)}`);
    }
    this.configRows = compilePolicies(this.parameters.policies);
    this.configNames = new Set(this.parameters.policies.map(policy => policy.name));
    if (!this.authorizer) {
      this.authorizer = Object.assign(
        (
          context: OperationContext,
          operationId: string,
          _operation: any,
          options: { input?: any; probe: boolean; renewal?: boolean }
        ) => this.authorize(context, operationId, options),
        // Liveness for the IAM models' canAct: false until the policies are loaded, and again once stopped
        { [IAM_AUTHORIZER]: () => this.engine !== undefined }
      );
      registerOperationAuthorizer(this.authorizer);
    }
    return this;
  }

  /**
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Drop the listeners and the timers of the failed `init()` before it runs again, unless a rebuild succeeded meanwhile
   * @override
   */
  async retryInit(): Promise<this> {
    if (this.engine) {
      return this;
    }
    await this.stop();
    return this.init();
  }

  /**
   * Return the repository of the policies or of their attachments
   * @param model - the model class
   * @returns its repository
   * @throws FatalInitError when no store holds the model: an empty list of policies would allow what a `deny` refuses
   */
  protected getPolicyRepository<T extends typeof IAMPolicy | typeof IAMPolicyAttachment>(model: T) {
    try {
      return useRepository(model);
    } catch (err) {
      throw new WebdaError.FatalInitError(
        `${this.getName()}: no store holds the model ${model.name}, its content cannot be read`,
        { cause: err }
      );
    }
  }

  /**
   * Watch for changes, then load the stored policies and build the engine
   *
   * Listeners and the periodic rebuild start first: when the first build fails, init() throws but a later
   * successful rebuild (after the stored policy is fixed) still recovers; until then in-scope calls are refused
   * @returns this
   * @throws FatalInitError when no store holds the policies or the attachments
   * @throws PolicyCompileError when the first build fails
   * @throws FatalInitError when the configuration denies something to an application named without the namespace of
   * its issuer: the application does not start
   */
  async init(): Promise<this> {
    await super.init();
    this.stopped = false;
    // Nothing is marked before the policies are loaded, nor after stop (the engine is dropped)
    for (const event of ["Webda.OperationSuccess", "Webda.OperationFailure"] as const) {
      this.unsubscribers.push(useCoreEvents(event, clearAllowedOperation));
    }
    for (const model of [IAMPolicy, IAMPolicyAttachment]) {
      const repository: any = this.getPolicyRepository(model);
      for (const event of RELOAD_EVENTS) {
        const listener = () => this.scheduleReload();
        repository.on(event, listener);
        this.unsubscribers.push(() => repository.off(event, listener));
      }
    }
    if (this.parameters.reloadInterval > 0) {
      this.intervalTimer = setInterval(() => this.reload(), this.parameters.reloadInterval * 1000);
      this.intervalTimer.unref?.();
    }
    const generation = ++this.generation;
    let built: PolicyBuild;
    try {
      built = await this.build();
    } catch (err) {
      useLog(
        "ERROR",
        "IAM policies could not be loaded: in-scope operations are refused until a rebuild succeeds",
        err
      );
      throw err;
    }
    // A rebuild started meanwhile wins, unless it has not finished yet
    if (!this.stopped && (generation === this.generation || !this.engine)) {
      this.install(built);
    }
    return this;
  }

  /**
   * Return the statements of policies as operation rules
   * @param policies - the policies
   * @param stored - true for the policies of the store
   * @returns the rules: an `allow` that names nothing refuses, which is only a warning when it is stored
   */
  protected getPolicyRules(policies: PolicyDocument[], stored: boolean): OperationRule[] {
    return policies.flatMap(({ name, statements }) =>
      statements.map(({ sid, effect, operations }, index) => ({
        name: `The ${effect} statement ${sid ?? index} of the ${stored ? "stored " : ""}IAM policy ${name}`,
        patterns: operations,
        matches: iamGlobMatch,
        restricts: effect === "deny" ? `the deny statements of ${this.getName()}` : undefined,
        optional: stored && effect === "allow"
      }))
    );
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    return this.getRulesWith(this.storedPolicies);
  }

  /**
   * Return the operation rules the service would have with other stored policies
   * @param stored - the stored policies
   * @returns the rules of the scope, of the configuration and of these policies
   */
  protected getRulesWith(stored: PolicyDocument[]): OperationRule[] {
    return [
      {
        name: `The scope of ${this.getName()}`,
        patterns: this.parameters.scope,
        matches: iamGlobMatch,
        restricts: `the scope of ${this.getName()}`
      },
      ...this.getPolicyRules(this.parameters.policies, false),
      ...this.getPolicyRules(stored, true)
    ];
  }

  /**
   * List the rules of the IAM service that name no operation, or correct one id of a stored policy
   *
   * Such a `deny` stops the start of the application, so this command runs without this check. The rules of the
   * configuration are corrected in the configuration.
   * @param policy - the stored policy to correct, none to list the rules
   * @param from - the id to correct
   * @param to - the ids to write instead, separated by commas
   * @param remove - true to remove the id
   * @param apply - true to write the correction, which is only printed otherwise
   * @returns 0 when every rule names an operation, 1 when some are left to correct
   */
  @Command("iam repair-policies", {
    description: "List the IAM rules that name no operation, or correct a stored policy with --policy",
    phase: "repair"
  })
  async repairPolicies(
    /** @description Name of the stored policy to correct */
    policy?: string,
    /** @description Operation id or pattern to correct, as reported for the policy */
    from?: string,
    /** @description Operation ids or patterns to write instead, separated by commas */
    to?: string,
    /** @description Remove an id that names no operation, instead of replacing it */
    remove: boolean = false,
    /** @description Write the correction: it is only printed without this option */
    apply: boolean = false
  ): Promise<number> {
    if (policy !== undefined || from !== undefined || to !== undefined || remove || apply) {
      // Another instance, or an operation, may have written since the start
      this.storedPolicies = (await this.build()).policies;
      const statements = this.correctStatements(policy, from, remove ? undefined : to, remove);
      if (apply) {
        await useRepository(IAMPolicy).patch(policy as any, { statements } as any);
        this.log("INFO", `Policy ${policy} corrected`);
        this.storedPolicies = (await this.build()).policies;
      } else {
        this.log("INFO", "Nothing is written without --apply");
      }
    }
    const { errors, warnings } = verifyOperationRules(this.getOperationRules(), useCore().getServices());
    errors.forEach(message => this.log("ERROR", message));
    warnings.forEach(message => this.log("WARN", message));
    this.log("INFO", `${errors.length} IAM rules to correct`);
    return errors.length > 0 ? 1 : 0;
  }

  /**
   * Correct an id in the statements of a stored policy that are reported for it, and print each change. The others are
   * kept as they are, even when they have the same id
   * @param name - the policy
   * @param from - the id or pattern to replace
   * @param to - the ids or patterns to write instead, separated by commas
   * @param remove - true to write none
   * @returns the statements of the corrected policy
   * @throws an Error when the options are incomplete, when no statement is reported for the id, when an id to write
   * names no operation, or when a `deny` would leave an operation that it covered or that the report asks for
   */
  protected correctStatements(name?: string, from?: string, to?: string, remove?: boolean): PolicyStatement[] {
    if (!name || !from || (!to && !remove)) {
      throw new Error("Use --policy <name> --from <id> with --to <ids> or --remove");
    }
    const services = useCore().getServices();
    const stored = this.storedPolicies.filter(policy => policy.name === name);
    const rules = this.getPolicyRules(stored, true);
    const others = this.getRulesWith(this.storedPolicies.filter(policy => policy.name !== name));
    const { findings } = verifyOperationRules([...others, ...rules], services);
    const reported = rules.map(rule =>
      findings.filter(finding => finding.rule === rule && finding.patterns.includes(from))
    );
    if (!reported.some(({ length }) => length > 0)) {
      throw new Error(`${from} is not reported as wrong in a stored policy ${name}`);
    }
    const ids = remove ? [] : to!.split(",").map(id => id.trim());
    const known = [...getKnownOperations(services)];
    const wrong = ids.filter(id => !known.some(operation => iamGlobMatch(operation, id)));
    if (wrong.length > 0) throw new Error(`${wrong.join(", ")} names no operation`);
    const named = known.filter(id => iamGlobMatch(id, from));
    if (remove && named.length > 0) {
      throw new Error(`${from} names operations, it cannot be removed: ${named.join(", ")}`);
    }
    return stored[0].statements.flatMap((statement, index) => {
      if (reported[index].length === 0) return [statement];
      const label = rules[index].name;
      const expected = [...named, ...reported[index].flatMap(finding => finding.operations)];
      // What an `allow` gives is only moved to the new id of the same operation
      if (statement.effect === "allow" && ids.some(id => !expected.includes(id))) {
        this.log("WARN", `${label} is kept: it would allow more`);
        return [statement];
      }
      const operations = [...new Set(statement.operations.flatMap(id => (id === from ? ids : [id])))];
      const left = expected.filter(id => !operations.some(pattern => iamGlobMatch(id, pattern)));
      if (statement.effect === "deny" && left.length > 0) {
        throw new Error(`${label} would leave ${left.join(", ")}: name it in --to${remove ? ", not --remove" : ""}`);
      }
      this.log("INFO", `${label}: ${statement.operations.join(", ")} becomes ${operations.join(", ") || "nothing"}`);
      if (statement.effect === "deny" && remove) {
        this.log(
          "WARN",
          `${label} no longer refuses ${from}: this application has no such operation, but another one that shares the ` +
            `store, or a module that is not loaded, may have it`
        );
      }
      return operations.length > 0 ? [{ ...statement, operations }] : [];
    });
  }

  /**
   * Stop watching and drop the policies
   *
   * The authorizer stays registered: in-scope operations are refused during and after a graceful shutdown
   */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reloadTimer);
    clearInterval(this.intervalTimer);
    this.unsubscribers.forEach(unsubscribe => unsubscribe());
    this.unsubscribers = [];
    // Drop the snapshot: a stopped service refuses, and an in-flight rebuild is discarded
    this.generation++;
    this.engine = undefined;
    this.limit = undefined;
    await super.stop();
  }

  /**
   * Check whether in scope
   * @param operationId - the operation id
   * @returns true when IAM governs the operation
   */
  isInScope(operationId: string): boolean {
    return [...IAM_OPERATIONS, ...this.parameters.scope].some(pattern => iamGlobMatch(operationId, pattern));
  }

  /**
   * Authorize an operation call; an allowed (non-probe) IAM model operation is recorded on the context
   * ({@link IAM_ALLOWED_OPERATION}) for the IAM models' canAct
   * @param context - the caller context
   * @param operationId - the operation id
   * @param options - input and probe mode
   * @param options.input - the resolved operation input
   * @param options.probe - true for a listing probe (no input)
   * @param options.renewal - true to ask again for a call still delivering: the user is loaded again
   * @returns true or the refusal reason
   * @throws WebdaError.BadRequest for an invalid IAMPolicy input
   */
  async authorize(
    context: OperationContext,
    operationId: string,
    options: { input?: any; probe: boolean; renewal?: boolean }
  ): Promise<true | string> {
    // The IAM models' canAct only allows an operation recorded here: a probe neither records nor clears
    const record = !options.probe && isIAMOperation(operationId);
    if (record) {
      context.setExtension?.(IAM_ALLOWED_OPERATION, undefined);
    }
    const allowed = await this.decide(context, operationId, options);
    if (record && allowed === true) {
      context.setExtension?.(IAM_ALLOWED_OPERATION, operationId);
    }
    return allowed;
  }

  /**
   * Decide on an operation call
   * @param context - the caller context
   * @param operationId - the operation id
   * @param options - input and probe mode
   * @param options.input - the resolved operation input
   * @param options.probe - true for a listing probe (no input)
   * @param options.renewal - true to ask again for a call still delivering: the user is loaded again
   * @returns true or the refusal reason
   * @throws WebdaError.BadRequest for an invalid IAMPolicy input
   */
  protected async decide(
    context: OperationContext,
    operationId: string,
    options: { input?: any; probe: boolean; renewal?: boolean }
  ): Promise<true | string> {
    // The system (useSystem(), runAsSystem) has no user to load: allowed, as for the operation permission query
    if (!this.isInScope(operationId) || context.isGlobalContext()) {
      return true;
    }
    if (!this.engine) {
      return "IAM policies are not loaded";
    }
    const request = await this.buildRequest(context, operationId, options);
    if (typeof request === "string") {
      useLog("DEBUG", `IAM refused ${operationId}`, request);
      return request;
    }
    const { ctx } = request;
    const { application } = ctx;
    const { engine, limit } = this;
    // Stopped while the user was loaded
    if (!engine) {
      return "IAM policies are not loaded";
    }
    for (const snapshot of limit ? [engine, limit] : [engine]) {
      const principals =
        application && snapshot.hasFormerApps
          ? [...request.principals, ...formerPrincipals(application.principal, application.subject)]
          : request.principals;
      const decision = await snapshot.decide(principals, operationId, ctx);
      if (decision !== true) {
        useLog("DEBUG", `IAM refused ${operationId} for ${principals.join(", ")}`, decision);
        return decision;
      }
    }
    if (!options.probe) {
      await this.checkPolicyInput(operationId, options.input);
    }
    return true;
  }

  /**
   * Validate the input of an IAMPolicy write: models have no validate hook. A policy naming an operation that does not
   * exist, or leaving another one incomplete, is refused: the application would not start again
   * @param operationId - the operation id
   * @param input - the operation input
   * @returns once the input is accepted
   * @throws WebdaError.BadRequest when invalid
   */
  protected async checkPolicyInput(operationId: string, input: any): Promise<void> {
    if (!/^IAMPolicy\.(Create|Update|Patch|Delete)$/.test(operationId) || !input) {
      return;
    }
    if (operationId === "IAMPolicy.Delete") {
      return this.checkStoredRules(input.name);
    }
    try {
      if (operationId === "IAMPolicy.Create") {
        // The whole document: a stored policy that cannot compile would freeze every rebuild
        validatePolicyDocument(input);
      } else if (operationId === "IAMPolicy.Update" || input.statements !== undefined) {
        validateStatements(input.statements);
      }
      if (operationId === "IAMPolicy.Create" && this.configNames.has(input.name)) {
        throw new PolicyCompileError(`Policy ${input.name} is defined in configuration`);
      }
    } catch (err) {
      if (err instanceof PolicyCompileError) {
        throw new WebdaError.BadRequest(err.message);
      }
      throw err;
    }
    if (input.statements !== undefined) {
      await this.checkStoredRules(input.name, input.statements);
    }
  }

  /**
   * Refuse a write of a policy that adds an error to the rules, or a `deny` that the configuration attaches to an
   * application named without the namespace of its issuer: the next start would stop on it. The errors that the write
   * does not cause are left to the ones who correct them
   * @param name - the policy
   * @param statements - its new statements, undefined when it is deleted
   * @throws WebdaError.BadRequest with the errors
   */
  protected async checkStoredRules(name: string, statements?: PolicyStatement[]): Promise<void> {
    if (statements) {
      try {
        this.checkConfiguredDenies(compilePolicies([{ name, statements }]));
      } catch (err) {
        throw new WebdaError.BadRequest((err as Error).message);
      }
    }
    // Read again: another instance may have written since the last build
    const current: PolicyDocument[] = [];
    for await (const policy of useRepository(IAMPolicy).iterate("")) {
      try {
        current.push(validatePolicyDocument({ name: policy.name, statements: policy.statements }));
      } catch {
        // Not in force, the build reports it
      }
    }
    const others = current.filter(policy => policy.name !== name);
    const getErrors = (policies: PolicyDocument[]) =>
      verifyOperationRules(this.getRulesWith(policies), useCore().getServices()).errors;
    const before = getErrors(current);
    const without = getErrors(others);
    const caused = getErrors(statements ? [...others, { name, statements }] : others).filter(
      error => !before.includes(error) || !without.includes(error)
    );
    if (caused.length > 0) {
      throw new WebdaError.BadRequest(caused.join("\n"));
    }
  }

  /**
   * Build the principals and the `r.ctx` of a request
   * @param context - the caller context
   * @param operationId - the operation id
   * @param options - input and probe mode
   * @param options.input - the resolved operation input
   * @param options.probe - true for a listing probe (no input)
   * @param options.renewal - true to ask again for a call still delivering: the user is loaded again
   * @returns principals and request context, or the refusal reason when the current user cannot be loaded
   */
  protected async buildRequest(
    context: OperationContext,
    operationId: string,
    options: { input?: any; probe: boolean; renewal?: boolean }
  ): Promise<{ principals: string[]; ctx: IAMRequestContext } | string> {
    const userId = context.getCurrentUserId?.();
    let user: IAMRequestContext["user"];
    if (userId) {
      // The in-flight load is shared on the context: a listing asks for many operations at once
      let cached = context.getExtension?.<IAMUserCache>("iamUser");
      if (!cached || cached.uuid !== userId || options.renewal) {
        cached = { uuid: userId, user: this.loadUser(context, userId, options.renewal) };
        context.setExtension?.("iamUser", cached);
      }
      user = await cached.user;
      if (!user) {
        // Without its groups, a deny attached to a group would be skipped: refuse, and do not cache the failure
        if (context.getExtension?.("iamUser") === cached) {
          context.setExtension?.("iamUser", undefined);
        }
        return "current user could not be loaded";
      }
    }
    // An application session (OIDC workload identity) has no user
    const session = context.getSession?.();
    const app = !user && session?.isApplication?.() ? session.application : undefined;
    const application: IAMRequestContext["application"] = app
      ? {
          principal: app.principal,
          issuer: app.issuer,
          subject: app.subject,
          groups: [...(app.groups ?? [])],
          claims: app.claims ?? {}
        }
      : undefined;
    const principals = user
      ? [`user:${user.uuid}`, ...user.groups.map(group => `group:${group}`), "authenticated"]
      : application
        ? [
            `app:${application.principal}`,
            `app-issuer:${application.issuer}`,
            ...application.groups.map(group => `app-group:${group}`),
            "authenticated-app"
          ]
        : ["anonymous"];
    let http: IAMRequestContext["http"];
    if (context instanceof WebContext) {
      const httpContext = context.getHttpContext();
      if (httpContext) {
        http = { method: httpContext.getMethod(), ip: httpContext.getClientIp(), host: httpContext.getHostName() };
      }
    }
    const ctx: IAMRequestContext = Object.freeze({
      operationId,
      probe: options.probe,
      user: frozenClone(user),
      application: frozenClone(application),
      session: frozenClone(authenticatedSession(session)),
      input: options.input === undefined ? (options.probe ? undefined : Object.freeze({})) : frozenClone(options.input),
      http: frozenClone(http),
      now: Date.now()
    });
    return { principals, ctx };
  }

  /**
   * Load the current user's groups and roles
   * @param context - the caller context
   * @param userId - the current user id
   * @param refresh - true to ignore the user cached on the context
   * @returns the user, or undefined when it cannot be loaded
   */
  protected async loadUser(
    context: OperationContext,
    userId: string,
    refresh?: boolean
  ): Promise<IAMRequestContext["user"] | undefined> {
    let model: any;
    try {
      model = await context.getCurrentUser(refresh);
    } catch (err) {
      useLog("WARN", "IAM could not load the current user", err);
    }
    if (!model) {
      return undefined;
    }
    return { uuid: userId, groups: model.getGroups?.() ?? [], roles: model.getRoles?.() ?? [] };
  }

  /**
   * Check that the configuration denies nothing to an application named without the namespace of its issuer: the `deny`
   * may not apply to it any more
   * @param rows - the compiled policies
   * @throws FatalInitError when it does: the application does not start, and a rebuild keeps the previous policies
   */
  protected checkConfiguredDenies(rows: PolicyRow[]): void {
    const namespaces = getApplicationNamespaces();
    const former = attachmentsFromConfig(this.parameters.attachments).find(
      a => isFormerPrincipal(a.principal, namespaces) && formerDenies([a], rows).rows.length > 0
    );
    if (former) {
      throw new WebdaError.FatalInitError(
        `The attachment of ${former.principal} to ${former.policy} denies operations to an application named without ` +
          `the namespace of its issuer: attach app:<namespace>/<name>, or remove it`
      );
    }
  }

  /**
   * Compile configuration and stored policies into a new engine
   * @param partial - true to build without the stored policies that are not valid, reported in `faults`: the last
   * version in force of each one is used, if any
   * @returns the engine, its stored policies and what is not valid
   * @throws PolicyCompileError for an invalid stored policy or one shadowing a configuration policy, unless partial
   * @throws FatalInitError when the configuration attaches a `deny` to an application named without the namespace of its
   * issuer, unless it comes from a stored policy and partial is set
   */
  protected async build(partial: boolean = false): Promise<PolicyBuild> {
    // Before the stores are read: their failure does not stop the start, this does
    this.checkConfiguredDenies(this.configRows);
    const policies: PolicyDocument[] = [];
    const faults: Error[] = [];
    const attachments: PolicyAttachment[] = attachmentsFromConfig(this.parameters.attachments);
    for await (const policy of this.getPolicyRepository(IAMPolicy).iterate("")) {
      const { name, description, statements } = policy;
      let rows: PolicyRow[];
      try {
        if (this.configNames.has(name)) {
          throw new PolicyCompileError(`Policy ${name} shadows a configuration policy`);
        }
        rows = compilePolicies([{ name, description, statements }]);
      } catch (err) {
        faults.push(err as Error);
        policies.push(...this.storedPolicies.filter(previous => previous.name === name));
        continue;
      }
      policies.push({ name, description, statements });
      try {
        this.checkConfiguredDenies(rows);
      } catch (err) {
        // The policy is valid: it applies to its other principals
        faults.push(err as Error);
      }
    }
    if (faults.length && !partial) {
      throw faults.find(err => err instanceof WebdaError.FatalInitError) ?? faults[0];
    }
    for await (const attachment of this.getPolicyRepository(IAMPolicyAttachment).iterate("")) {
      attachments.push({ principal: attachment.principal, policy: attachment.policy });
    }
    const rows = [...this.configRows, ...compilePolicies(policies)];
    const known = new Set([...this.configNames, ...policies.map(policy => policy.name)]);
    const { rows: links, ignored } = compileAttachments(attachments, known);
    ignored.forEach(a => useLog("WARN", `IAM attachment of ${a.principal} to ${a.policy} ignored`));
    const namespaces = getApplicationNamespaces();
    const former = attachments.filter(a => known.has(a.policy) && isFormerPrincipal(a.principal, namespaces));
    const denies = former.filter(a => formerDenies([a], rows).rows.length > 0);
    for (const a of former) {
      if (denies.includes(a)) {
        useLog(
          "ERROR",
          `IAM attachment of ${a.principal} to ${a.policy} has no known namespace: its deny statements only apply to ` +
            `an application whose subject, or name in its namespace, is this name. An application that had it from ` +
            `another "principal" template is NOT denied: attach app:<namespace>/<name> instead`
        );
      } else {
        useLog("WARN", `IAM attachment of ${a.principal} to ${a.policy} has no known namespace: it gives nothing`);
      }
    }
    const kept = formerDenies(denies, rows);
    const engine = await PolicyEngine.build([...rows, ...kept.rows], [...links, ...kept.links]);
    return { engine, policies, faults };
  }

  /**
   * Put the result of a build in force
   * @param built - the build
   * @param built.engine - its engine
   * @param built.policies - its stored policies
   * @param built.faults - what is not valid
   */
  protected install({ engine, policies, faults }: PolicyBuild): void {
    this.limit = faults.length ? (this.limit ?? this.engine) : undefined;
    this.engine = engine;
    this.storedPolicies = policies;
  }

  /**
   * Rebuild the engine; keep the previous one when the rebuild fails (fail closed)
   *
   * A stored policy that is not valid does not prevent the others from applying: until it is corrected, the changes can
   * only refuse more ({@link limit}). Without policies in force, nothing can bound them: the rebuild fails
   */
  async reload(): Promise<void> {
    const generation = ++this.generation;
    try {
      const built = await this.build(this.engine !== undefined);
      // Stopped or replaced meanwhile
      if (generation !== this.generation || this.stopped) {
        return;
      }
      this.install(built);
      for (const { message } of built.faults) {
        useLog(
          "ERROR",
          `IAM stored policy to correct: ${message}. The other policies are applied, but until it is corrected nothing ` +
            `more is allowed than before`
        );
      }
      logOperationRules(this.getPolicyRules(this.storedPolicies, true), useCore().getServices());
    } catch (err) {
      useLog("ERROR", "IAM rebuild failed, keeping the previous policies", err);
    }
  }

  /**
   * Schedule a debounced rebuild
   */
  protected scheduleReload(): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => this.reload(), this.parameters.reloadDelay);
    this.reloadTimer.unref?.();
  }
}
