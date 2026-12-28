import { WorkerLogLevel } from "@webda/workout";
import { mergeConfigurations } from "../application/configurationmerge.js";
import type { Application } from "../application/application.js";
import { UnpackedApplication } from "../application/unpackedapplication.js";
import { Configuration } from "../application/iconfiguration.js";
import { BinaryService } from "../services/binary.service.js";
import { Model, type ModelClass } from "@webda/models";
import * as WebdaError from "../errors/errors.js";
import { Store } from "../stores/store.js";
import PubSubService from "../queues/pubsubservice.js";
import { Logger } from "../loggers/ilogger.js";
import { getUuid, State, StateOptions, CustomConstructor } from "@webda/utils";
import { ICore, AbstractService, OperationDefinitionInfo } from "./icore.js";
import { emitCoreEvent } from "../events/events.js";
import { logOperationRules, verifyOperationRules, type OperationRule } from "./operationrules.js";
import { matchesAnyPattern } from "./operations.js";
import { findSlowPatterns, isValidationCounted } from "../schemas/hooks.js";
import { getFeatureFlagRules } from "../services/featureflags.js";
import { useInstanceStorage } from "./instancestorage.js";
import { useApplication, useModel, useModelId } from "../application/hooks.js";
import { checkModelRestrictions, warnUnbuiltReplacements } from "../models/restrict.js";
import { warnFormerModelHooks } from "../application/formerhooks.js";
import { warnFormerSettings } from "../application/formersettings.js";
import { Modda } from "../services/iservice.js";
import type { Service } from "../services/service.js";
import { InstanceCache } from "../cache/cache.js";
import { AsyncLocalStorage } from "node:async_hooks";
import * as jsondiffpatch from "jsondiffpatch";
import { ConfigurationService } from "../configurations/configuration.service.js";
import { CryptoService, SecretString } from "../services/cryptoservice.service.js";
import { isConfigurationObject } from "../application/configurationobject.js";
import { findMaskedSecrets, getSecretSchemas, MASKED_SECRET } from "../services/secretscheck.js";
import { RelationIntegrity, RelationIntegrityParameters } from "../services/relationintegrity.service.js";
import { installConfigurationFactories } from "../application/application.js";
import { createHmac, randomBytes } from "node:crypto";

/**
 * Per-process key to compare secrets in configuration diffs without exposing them
 */
const SECRET_DIFF_KEY = randomBytes(32);

/**
 * Replace the SecretString of a configuration by a fingerprint, so a diff detects secret changes
 * @param value - the configuration
 * @returns a copy safe to diff
 */
function fingerprintSecrets(value: any): any {
  if (value instanceof SecretString) {
    return { $secret: createHmac("sha256", new Uint8Array(SECRET_DIFF_KEY)).update(value.getValue()).digest("base64") };
  }
  if (Array.isArray(value)) {
    return value.map(fingerprintSecrets);
  }
  if (isConfigurationObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fingerprintSecrets(v)]));
  }
  return value;
}

/**
 * Whether a service computed its parameters
 * @param service - the service
 * @returns false for a service that is only created
 */
function isResolved(service: AbstractService): boolean {
  return service.getState() !== "initial";
}

/**
 * Core states type definition
 */
export type CoreStates =
  | "initial"
  | "loading"
  | "resolving"
  | "resolved"
  | "initializing"
  | "reinitializing"
  | "ready"
  | "stopping"
  | "stopped";

const CoreState = (options: StateOptions<CoreStates>) => State(options);

const depsDetector = new AsyncLocalStorage<Set<string>>();

/**
 * Longest delay between two attempts to initialize the failed services, in milliseconds
 */
const MAX_RETRY_DELAY = 30000;

/**
 * Names of the services whose `init()` failed
 */
export interface FailedServices {
  /** Stores and services that protect the application, see `isCritical()` of the service */
  critical: string[];
  /** The others: the application serves without them */
  accessory: string[];
}

/**
 * Options of a {@link Core}
 */
export interface CoreOptions {
  /**
   * Run in debug mode: {@link Core.isDebug} returns true and services enable their development defaults
   * (OpenAPI and GraphiQL exposed, templates reloaded on every render). Set by the CLI for the commands declared
   * with `debug: true` (`webda debug`) and with `--devMode`; it cannot be changed once the Core is created.
   */
  debug?: boolean;
  /**
   * Log the rules that name no operation and the services that cannot be created instead of refusing to start. Set by
   * the CLI for the commands of the `repair` phase, which correct the rules
   */
  repair?: boolean;
}

/**
 * This is the main class of the framework, it handles the routing, the services initialization and resolution
 *
 * @class Core
 * @category CoreFeatures
 */
export class Core implements ICore {
  /**
   * Webda Services
   * @hidden
   */
  protected services: Record<string, AbstractService> = {};
  /**
   * Modda for services
   * @hidden
   */
  protected moddas: Record<string, Modda> = {};
  /**
   * Application that generates this Core
   */
  protected application: Application;
  /**
   * Configuration loaded from webda.config.json
   * @hidden
   */
  protected configuration: Record<string, any>;
  /**
   * Console logger
   * @hidden
   */
  protected logger: Logger;
  /**
   * Store the instance id
   */
  private instanceId: string;
  /**
   * True once the application started with valid operation rules
   */
  protected operationRulesChecked = false;
  /**
   * Contains all operations defined by services
   */
  protected operations: { [key: string]: OperationDefinitionInfo } = {};
  /**
   * Order of services initialization
   */
  initOrders: string[] = [];
  /**
   * Dependencies for each service
   */
  dependencies: Record<string, Set<string>> = {};
  /**
   * Configuration service name
   */
  configurationService?: string;
  /**
   * Application configuration
   */
  applicationConfiguration: Configuration;
  /**
   * Application parameters with the latest dynamic updates (see updateConfiguration)
   */
  protected applicationParameters?: Configuration["parameters"];
  /**
   * Values that wait for the next start, by service name, see {@link keepStartParameters}
   */
  protected waitingParameters: Record<string, string> = {};
  /**
   * Last error of the services that could not be created, by service name
   */
  protected serviceErrors: Record<string, any> = {};
  /**
   * Error of the services whose `resolve()` failed, by service name
   */
  protected resolveErrors: Record<string, any> = {};
  /**
   * Last error of the services whose `init()` failed, by service name
   */
  protected initErrors: Record<string, any> = {};
  /**
   * Delay before the failed services are initialized again, in milliseconds: doubled after each attempt, up to
   * {@link MAX_RETRY_DELAY}
   */
  protected retryDelay = 1000;
  /**
   * Next attempt to initialize the failed services
   */
  protected retryTimer?: NodeJS.Timeout;
  /**
   * True once the application is asked to stop: no service is initialized afterwards
   */
  protected stopRequested = false;
  /**
   * Debug mode, set at creation only: a private field without setter, so nothing can turn it on once the Core runs
   */
  readonly #debug: boolean;
  /**
   * Whether the Core runs a command correcting the rules, see {@link CoreOptions.repair}
   */
  readonly #repair: boolean;

  /**
   * Create a new Core
   * @param application - the application instance
   * @param options - the Core options, fixed for its whole life
   */
  constructor(application?: Application, options: CoreOptions = {}) {
    this.#debug = options.debug === true;
    this.#repair = options.repair === true;
    useInstanceStorage().core = this;
    this.application = application || new UnpackedApplication(".");
    this.logger = new Logger(this.application.getWorkerOutput(), { class: "@webda/core" });

    // Load the configuration and migrate
    this.applicationConfiguration =
      this.application.getConfiguration() || ({ version: 4, services: {} } as Configuration);
    for (const [key, value] of Object.entries(this.applicationConfiguration.services || {})) {
      try {
        this.moddas[key] = this.application.getModda(value.type || key);
      } catch (err) {
        this.log("ERROR", `Cannot load modda ${value.type || key} for service ${key}`, err);
      }
    }
    this.computeServicesConfiguration();
    if (
      this.applicationConfiguration.application?.configurationService &&
      this.configuration[this.applicationConfiguration.application.configurationService]
    ) {
      this.configurationService = this.applicationConfiguration.application.configurationService;
      // Freeze the configuration service parameters to avoid changes at runtime
      Object.freeze(this.configuration[this.applicationConfiguration.application.configurationService]);
    }
  }

  /**
   * Compute each service configuration from the application configuration
   *
   * The service configuration is the global parameters merged with the service own configuration.
   */
  protected computeServicesConfiguration() {
    this.configuration = {};
    for (const [key, value] of Object.entries(this.applicationConfiguration.services || {})) {
      this.configuration[key] = Object.freeze(
        (this.moddas[key]?.filterParameters || (p => p))({
          ...this.applicationConfiguration.parameters,
          ...(value as object)
        })
      );
    }
  }

  /**
   * Decrypt the encrypted values of the application configuration
   *
   * `crypt:<encrypter>:<data>` values become {@link SecretString} and `scrypt:<encrypter>:<data>`
   * plain strings. It runs before any service is created: the encrypters must be
   * registered by the loaded modules.
   */
  protected async decryptConfiguration() {
    // Runtime configuration may hold secrets; cached module metadata must not.
    const { services, parameters, models } = this.applicationConfiguration;
    const decrypted = await CryptoService.decryptConfiguration({ services, parameters, models }, [], {
      settings: parameters?.configurationEncryption,
      appPath: this.application.getPath()
    });
    // Keep the configuration untouched when nothing was encrypted
    if (JSON.stringify(decrypted) === JSON.stringify({ services, parameters, models })) {
      return;
    }
    this.applicationConfiguration = { ...this.applicationConfiguration, ...decrypted };
    this.computeServicesConfiguration();
  }

  /**
   * Refuse a configuration copied from an output that masks the secrets: anybody knows the mask
   * @throws CodeError MASKED_SECRET if a secret field has the mask as value
   */
  protected refuseMaskedSecrets() {
    const { services, parameters } = this.applicationConfiguration;
    // The mask can also be encrypted, or kept in clear with `crypt:none:`
    const paths = findMaskedSecrets(SecretString.unwrap({ services, parameters }), getSecretSchemas(this.application));
    if (paths.length) {
      throw new WebdaError.CodeError(
        "MASKED_SECRET",
        `The value of ${paths.join(", ")} is ${MASKED_SECRET}, the text shown in place of a secret: ` +
          `set the secret, or write the configuration with 'webda package --config-only -o <file>'`
      );
    }
  }

  /**
   * Get the configuration object
   * @returns {Configuration} the result
   */
  getConfiguration() {
    return this.configuration;
  }

  /**
   * Get the store that serves a model: the one that lists it or its closest ancestor, the `Registry` otherwise
   * @param modelOrConstructor - the model or its constructor
   * @returns the result
   */
  getModelStore<T extends Model>(modelOrConstructor: CustomConstructor<T> | T | string): Store {
    let model: ModelClass<T>;
    if (typeof modelOrConstructor === "string") {
      model = useModel<T>(modelOrConstructor);
    } else {
      model = <ModelClass<T>>(
        (<any>(modelOrConstructor instanceof Model ? modelOrConstructor.constructor : modelOrConstructor))
      );
    }
    if (!model) {
      throw new WebdaError.CodeError("MODEL_NOT_FOUND", "Model not found");
    }
    return Store.storeOf(model as unknown as ModelClass) as Store;
  }

  /**
   * Get the service that manage a model
   * @param modelOrConstructor - the model or its constructor
   * @param attribute - the attribute name
   * @returns the result
   */
  getBinaryStore<T extends Model>(modelOrConstructor: ModelClass<T> | T | string, attribute: string): AbstractService {
    return this.getBinaryStoreCached(
      typeof modelOrConstructor === "string" ? modelOrConstructor : useModelId(modelOrConstructor),
      attribute
    );
  }

  /**
   * Find the best matching BinaryService for a given model and attribute, with caching
   * @param model - the model to use
   * @param attribute - the attribute name
   * @returns the result
   */
  @InstanceCache()
  protected getBinaryStoreCached<T extends Model>(model: string, attribute: string): BinaryService {
    // Walk live service INSTANCES (not the modda-class registry). The previous
    // path used `getImplementations(BinaryService)` which compares the
    // BinaryService class against modda constructors via `instanceof` —
    // always false for class-vs-class checks, so the lookup never matched
    // any concrete service. Iterating live instances and checking each with
    // `instanceof BinaryService` is the correct shape for a polymorphic
    // service registry: it picks up FileBinary, S3Binary, GCPStorageService,
    // etc. uniformly.
    const services = this.getServices();
    let actualScore: number = -1;
    let actualService: BinaryService | undefined;
    for (const name in services) {
      const svc = services[name];
      if (!(svc instanceof BinaryService)) continue;
      const score = svc.handleBinary(model, attribute);
      // 2 = explicit (model + attribute) — short-circuit.
      if (score === 2) {
        return svc;
      }
      // For partial matches (1 = model match w/ wildcard attribute, 0 =
      // catch-all): pick the highest score. The original code used the
      // wrong inequality (`actualScore > score`) which preferred lower
      // specificity; flip it to keep the most specific match.
      if (score >= 0 && (actualService === undefined || score > actualScore)) {
        actualScore = score;
        actualService = svc;
      }
    }
    if (!actualService) {
      throw new Error("No binary store found for " + model + " " + attribute);
    }
    return actualService;
  }

  /**
   * Return Core instance id
   *
   * It is a random generated string
   * @returns the result string
   */
  getInstanceId(): string {
    this.instanceId ??= getUuid();
    return this.instanceId;
  }

  /**
   * Get absolute url with subpath
   * @param subpath - the subpath to append
   * @returns the result string
   */
  getApiUrl(subpath: string = ""): string {
    if (subpath.length > 0 && !subpath.startsWith("/")) {
      subpath = "/" + subpath;
    }
    return this.getParameters().apiUrl + subpath;
  }

  /**
   * Application parameters, with the updates of the configuration service
   *
   * The configuration (getConfiguration) is the configuration of each service: the application parameters are merged
   * into every one of them, they are not a key of it.
   * @returns the application parameters
   */
  getParameters(): Configuration["parameters"] {
    return this.applicationParameters ?? this.applicationConfiguration?.parameters ?? {};
  }

  /**
   * Init one service
   * @param service - the service instance
   */
  protected async initService(service: string) {
    if (!this.services[service] && !this.configuration[service]) {
      this.log("DEBUG", `Optional service ${service} is not configured`);
      return;
    }
    try {
      this.log("TRACE", "Initializing service", service);
      const start = Date.now();
      await this.services[service].init();
      const duration = Date.now() - start;
      if (duration > 1000) {
        this.log("WARN", `Service ${service} initialization took ${duration}ms`);
      } else {
        this.log("DEBUG", `Service ${service} initialized in ${duration}ms`);
      }
      delete this.initErrors[service];
    } catch (err) {
      this.initErrors[service] = err;
      this.log("ERROR", "Init service " + service + " failed: " + err.message);
      this.log("TRACE", err.stack);
      // The application must not start without it
      if (err instanceof WebdaError.FatalInitError) throw err;
      if (this.services[service] instanceof Store) {
        // The services using its models must see a store that fails, not models without a store
        try {
          Store.computeStores();
        } catch (storesError) {
          this.log("ERROR", "Cannot register the repositories of the models", storesError);
        }
      }
    }
  }

  /**
   * Services whose `init()` failed and that are still not initialized
   * @returns their names, the critical ones apart
   */
  getFailedServices(): FailedServices {
    const names = Object.keys(this.initErrors);
    const critical = names.filter(name => this.services[name]?.isCritical?.());
    return { critical, accessory: names.filter(name => !critical.includes(name)) };
  }

  /**
   * Initialize again the services whose `init()` failed, in their initialization order, the critical ones first
   */
  async retryFailedServices(): Promise<void> {
    let recovered = false;
    const { critical, accessory } = this.getFailedServices();
    for (const name of [...critical, ...accessory]) {
      if (this.stopRequested) return;
      const service = this.services[name];
      try {
        await service.retryInit();
        this.checkFilters([service]);
        delete this.initErrors[name];
        recovered = true;
        this.log("INFO", `Service ${name} is initialized`);
        // Its subscribers started without it
        if (service instanceof PubSubService) await service.messagesMissed();
      } catch (err) {
        this.initErrors[name] = err;
        this.log("WARN", `Service ${name} still fails: ${err.message}`);
      }
      if (this.stopRequested) {
        // The application stopped while the service was starting
        await service.stop();
        return;
      }
    }
    if (recovered) {
      logOperationRules(this.getOperationRules(), this.services);
    }
  }

  /**
   * Schedule the next attempt to initialize the failed services, if any
   */
  protected scheduleRetry(): void {
    if (this.stopRequested || Object.keys(this.initErrors).length === 0) return;
    this.retryTimer = setTimeout(async () => {
      try {
        await this.retryFailedServices();
      } catch (err) {
        this.log("ERROR", "Cannot initialize the failed services", err);
      }
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY);
      this.scheduleRetry();
    }, this.retryDelay);
    this.retryTimer.unref();
  }

  /**
   * Resolve services and their dependencies WITHOUT calling service.init().
   *
   * After this completes:
   * - All services declared in configuration are constructed.
   * - Each service's `resolve()` has been called (via createService / bean registration).
   * - `this.initOrders` is finalized (Store services first).
   * - The configuration service (if any) has been fully initialized — it must run
   *   early so other services can read config during construction.
   *
   * No non-configuration service.init() calls — no DB/network I/O is performed.
   * Build-time hooks (`@BuildCommand`) run after this phase.
   *
   * With `configurationSources: false` the configuration service is created like any service but not bootstrapped
   * nor initialized: the configuration stays the one of the application and its deployment. The packaging commands
   * use it, their configuration sources only exist where the application runs. With `"optional"`, used by
   * `webda build`, sources that cannot be read are logged and the configuration stays the same one.
   * @param options - resolution options
   * @param options.configurationSources - bootstrap the configuration service (default true)
   */
  @CoreState({ start: "resolving", end: "resolved" })
  @InstanceCache()
  async resolve(options: { configurationSources?: boolean | "optional" } = {}) {
    // Before any service: an unknown name in a `@Restrict` stops the application, exposed by a DomainService or not
    const models = Object.values(useApplication<Application>().getModels());
    checkModelRestrictions(models);
    warnUnbuiltReplacements(models);
    warnFormerModelHooks(models);
    warnFormerSettings(
      this.applicationConfiguration,
      (name, key) =>
        (this.moddas[name] as any)?.prototype instanceof Store &&
        !this.application.getSchema(this.configuration[name].type)?.properties?.[key]
    );
    // Decrypt the configuration secrets before any service reads them
    await this.decryptConfiguration();
    this.refuseMaskedSecrets();
    // Declare application beans before the configuration service bootstraps,
    // so dynamic configuration applies to them like any configured service
    this.registerBeans();
    this.registerDefaultServices();
    // Create services
    // First create the configuration service if defined
    const initOrders = [];
    if (this.configurationService && options.configurationSources !== false) {
      const service = this.createService(this.configurationService) as ConfigurationService;
      if (!service) {
        const cause = this.serviceErrors[this.configurationService];
        throw new Error(
          `Cannot create configuration service ${this.configurationService}${cause ? `: ${cause.message || cause}` : ""}`,
          { cause }
        );
      }
      // Will update the configuration
      let bootstrapped = true;
      try {
        await service.bootstrap(this);
      } catch (err) {
        if (options.configurationSources !== "optional") {
          this.resolveErrors[this.configurationService] = err;
          throw this.getStartError(err);
        }
        bootstrapped = false;
        this.log("WARN", `The configuration sources are not used: ${err.message}`);
      }
      this.getService(this.configurationService);
      initOrders.push(...this.initOrders);
      if (!initOrders.includes(this.configurationService)) {
        initOrders.push(this.configurationService);
      }
      this.initOrders = [];
      // The configuration service's init() must run now — downstream service
      // construction reads updated config values from it.
      for (const service of bootstrapped ? initOrders : []) {
        await this.initService(service);
      }
    }
    // Create all services defined in configuration, beans included
    let resolveError: Error | undefined;
    for (const service in this.configuration) {
      try {
        this.getService(service);
      } catch (err) {
        // The others are still checked, to report them all at once
        this.resolveErrors[service] ??= err;
        resolveError ??= err;
      }
    }
    if (resolveError) throw this.getStartError(resolveError);
    this.initOrders = this.initOrders.filter(s => !initOrders.includes(s) && this.services[s]);
    // Ensure stores are initialized first
    this.initOrders.sort((a, b) => {
      if (this.services[a] instanceof Store && !(this.services[b] instanceof Store)) {
        return -1;
      } else if (!(this.services[a] instanceof Store) && this.services[b] instanceof Store) {
        return 1;
      }
      return 0;
    });
    this.log("DEBUG", "Services init order", [...initOrders, ...this.initOrders]);
  }

  /**
   * Init Webda
   *
   * It will resolve Services init method and autolink.
   *
   * Delegates to {@link resolve} for service creation + resolve, then calls
   * `init()` on every remaining non-configuration service.
   */
  @CoreState({ start: "initializing", end: "ready" })
  @InstanceCache()
  async init() {
    await this.resolve();
    this.checkServices();
    for (const service of this.initOrders) {
      await this.initService(service);
    }
    this.checkOperationRules();
    this.checkInputPatterns();
    await emitCoreEvent("Webda.Init.Services", this.services);
    // A critical service that failed may register its filter once initialized: the application answers 503 meanwhile
    const { critical } = this.getFailedServices();
    this.checkFilters(
      Object.entries(this.services)
        .filter(([name]) => !critical.includes(name))
        .map(([, service]) => service)
    );
    this.scheduleRetry();
  }

  /**
   * Names of the configured services that cannot be created or resolved
   *
   * A service that no configuration names is optional for the one asking for it: it is not reported.
   * @returns the names
   */
  protected getMissingServices(): string[] {
    return Object.keys(this.configuration).filter(name => this.serviceErrors[name] || this.resolveErrors[name]);
  }

  /**
   * Describe a configured service that cannot be created or resolved
   * @param name - the service name
   * @returns its name, its type and the reason
   */
  protected describeMissingService(name: string): string {
    const type = this.configuration[name].type ?? name;
    const error = this.serviceErrors[name] ?? this.resolveErrors[name];
    let reason: string;
    if (this.moddas[name]) {
      const step = this.serviceErrors[name] ? "created" : "resolved";
      reason = `cannot be ${step}, correct its configuration: ${error.message || error}`;
    } else if (this.application.getModdaMetadata(type)) {
      reason = "its module cannot be loaded: build it, and install its dependencies (the cause is logged above)";
    } else {
      reason = "unknown type: install the package that provides it, or correct the type";
    }
    return `${name} (${type}): ${reason}`;
  }

  /**
   * Error naming every configured service that cannot be created or resolved, those that only miss another one apart
   * @param cause - the first error
   * @returns the error
   */
  protected getStartError(cause?: Error): WebdaError.FatalInitError {
    const missing = this.getMissingServices();
    let dependents = missing.filter(
      name =>
        this.resolveErrors[name] &&
        [...(this.dependencies[name] ?? [])].some(other => other !== name && missing.includes(other))
    );
    // Services that need each other: none is the consequence of the others
    if (dependents.length === missing.length) dependents = [];
    const list = (names: string[]) => names.map(name => `\n - ${this.describeMissingService(name)}`).join("");
    return new WebdaError.FatalInitError(
      `Configured services cannot start:${list(missing.filter(name => !dependents.includes(name)))}\n` +
        `Remove the entry of a service that is not used` +
        (dependents.length > 0 ? `\nThey need the ones above:${list(dependents)}` : ""),
      { cause }
    );
  }

  /**
   * Refuse to start without a configured service: what it protects would be open
   * @throws FatalInitError with every missing service, unless a command corrects the application
   */
  protected checkServices(): void {
    const missing = this.getMissingServices();
    if (missing.length === 0) return;
    if (!this.#repair) throw this.getStartError();
    missing.forEach(name => this.log("ERROR", this.describeMissingService(name)));
  }

  /**
   * Refuse to start with a service whose `checkRequest()` is never called: its author expects it to protect the
   * application
   * @param services - the services to check, initialized
   * @throws FatalInitError with every such service, unless a command corrects the application
   */
  protected checkFilters(services: AbstractService[]): void {
    const ignored = useInstanceStorage()
      .router?.getIgnoredFilters(services as unknown as Service[])
      .map(service => `${service.getName()} (${this.configuration[service.getName()]?.type})`);
    if (!ignored?.length) return;
    const message =
      `The checkRequest() of these services is never called:\n - ${ignored.join("\n - ")}\n` +
      "Add `implements RequestFilter` to their class to filter the requests, or `implements CORSFilter` to accept " +
      "origins, then build again. Rename the method if it is something else";
    if (!this.#repair) throw new WebdaError.FatalInitError(message);
    this.log("ERROR", message);
  }

  /**
   * Return the rules of the services, the feature flags and the dry run that name operations
   * @returns the rules
   */
  protected getOperationRules(): OperationRule[] {
    const { enforce = [], exclude = [] } = this.getParameters().dryRun ?? {};
    const matches = (operationId: string, pattern: string) => matchesAnyPattern([pattern], operationId);
    return [
      { name: "The dryRun.enforce parameter", patterns: enforce, matches },
      { name: "The dryRun.exclude parameter", patterns: exclude, matches, optional: true },
      ...getFeatureFlagRules(),
      ...Object.values(this.services).flatMap(service => service?.getOperationRules() ?? [])
    ];
  }

  /**
   * Refuse to start with a rule that names an operation that does not exist: a policy, a feature flag or an exclusion
   * left on an old id would protect nothing. The services have registered their operations and nothing is served yet
   * @throws FatalInitError with every wrong rule, unless a command corrects them
   */
  protected checkOperationRules(): void {
    const { errors, warnings } = verifyOperationRules(this.getOperationRules(), this.services);
    warnings.forEach(message => this.log("WARN", message));
    if (this.#repair) {
      errors.forEach(message => this.log("ERROR", message));
    } else if (errors.length > 0) {
      const absent = errors.some(message => message.endsWith("not a registered operation"))
        ? "\nIf the module of an operation is absent on purpose, name the operation in parameters.optionalOperations"
        : "";
      throw new WebdaError.FatalInitError(`Operation rules without effect:\n - ${errors.join("\n - ")}${absent}`);
    }
    this.operationRulesChecked = true;
  }

  /**
   * Warn about what makes the clock of the validation the only protection of the server
   * @param counted - whether the work of the validations is counted
   */
  protected checkInputPatterns(counted: boolean = isValidationCounted()): void {
    if (!counted) {
      this.log(
        "WARN",
        "The installed version of ajv is not known: each validation of an input has a clock, is a bit slower, and only gives the first error"
      );
    }
    const application = useApplication();
    const schemas = new Set<string>(Object.values(useInstanceStorage().operations).map(({ input }) => input));
    // Written by other ways than the operations, like a synchronization
    for (const model of Object.keys(application.getModels())) schemas.add(model);
    const patterns = new Map<string, string>();
    for (const name of schemas) {
      const schema = application.getSchema(name);
      for (const pattern of schema ? findSlowPatterns(schema) : []) {
        if (!patterns.has(pattern)) patterns.set(pattern, name);
      }
    }
    if (patterns.size > 0) {
      this.log(
        "WARN",
        "These patterns repeat a group: check that a text can only match them in one way, or a short text can hold the server until the clock of the validation stops it:",
        [...patterns].map(([pattern, name]) => `${pattern} (${name})`).join(", ")
      );
    }
  }

  /**
   * Return webda current version
   *
   * @returns package version
   * @since 0.4.0
   */
  getVersion(): string {
    return useApplication().getWebdaVersion();
  }

  /**
   * To define the locales just add a locales: ['en-GB', 'fr-FR'] in your host global configuration
   *
   * @returns The configured locales or "en-GB" if none are defined
   */
  getLocales(): string[] {
    return this.getParameters().locales ?? ["en-GB"];
  }

  /**
   * Check for a service name and return the wanted singleton or undefined if none found
   *
   * @param {String} name The service name to retrieve
   * @returns the result
   */
  getService<T = AbstractService>(name: string = ""): T {
    depsDetector.getStore()?.add(name);
    if (this.resolveErrors[name]) throw this.resolveErrors[name];
    // If not defined yet, create it and add it to the init order
    if (this.services[name] === undefined) {
      this.dependencies[name] ??= new Set<string>();
      depsDetector.run(this.dependencies[name], () => {
        try {
          this.services[name] = this.createService(name)?.resolve();
        } catch (err) {
          this.resolveErrors[name] = err;
          this.log("TRACE", `Resolve service ${name} failed`, err);
          throw err;
        }
      });
      this.initOrders.push(name);
    }
    return <T>this.services[name];
  }

  /**
   * Return a map of defined services
   * @returns {{}} the map of services
   */
  getServices(): { [key: string]: AbstractService } {
    return this.services;
  }
  /**
   * Return if Webda is in debug mode, see {@link CoreOptions.debug}
   * @returns true when the Core was created in debug mode
   */
  public isDebug(): boolean {
    return this.#debug;
  }

  /**
   * Log a message
   * @param level - the log level
   * @param args - additional arguments
   */
  log(level: WorkerLogLevel, ...args: any[]) {
    this.logger.log(level, ...args);
  }

  /**
   * Update the configuration with new values
   * @param updates - the updates to apply
   */
  updateConfiguration(updates: any) {
    updates.services ??= {};
    updates.parameters ??= {};
    const configuration = this.applicationConfiguration;
    const newConfiguration = {};
    for (const key in updates.services) {
      if (!this.configuration[key]) {
        delete updates.services[key];
        this.log("WARN", `Cannot update configuration for unknown service ${key}`);
        continue;
      }
      if (updates.services[key] === null || typeof updates.services[key] !== "object") {
        this.log("ERROR", `The new configuration of ${key} is ${updates.services[key]} and not an object: ignored`);
        delete updates.services[key];
        continue;
      }
      if (updates.services[key].type && updates.services[key].type !== this.configuration[key].type) {
        delete updates.services[key];
        this.log("WARN", `Cannot update type for service ${key}`);
        continue;
      }
      newConfiguration[key] = (this.moddas[key]?.filterParameters || (p => p))(
        mergeConfigurations(configuration.parameters, updates.parameters, configuration[key], updates.services[key])
      );
    }
    for (const key in this.configuration) {
      newConfiguration[key] = (this.moddas[key]?.filterParameters || (p => p))(
        mergeConfigurations(
          configuration.parameters || {},
          updates.parameters || {},
          configuration.services[key] || {},
          updates.services[key] || {}
        )
      );
      newConfiguration[key].type = this.configuration[key].type;
    }
    this.keepStartParameters(newConfiguration);
    // Kept even when no service changes: an application without services still reads them
    this.applicationParameters = mergeConfigurations(configuration.parameters || {}, updates.parameters);
    // Secrets are compared through a fingerprint: their value is not enumerable
    const delta = jsondiffpatch.diff(fingerprintSecrets(this.configuration), fingerprintSecrets(newConfiguration));
    if (!delta) {
      this.log("DEBUG", "No configuration changes");
      return;
    }
    emitCoreEvent("Webda.Configuration.Applying", { configuration: newConfiguration, delta });
    // A service that already fails does not refuse the change
    const failing = this.getFailedDependencies();
    const applied = new Map<string, () => void>();
    const refused: string[] = [];
    for (const service in this.services) {
      if (delta[service]) {
        this.log("DEBUG", `Updating ${service} due to configuration change`);
        const restore = this.applyParameters(service, newConfiguration[service]);
        if (restore) {
          applied.set(service, restore);
        } else {
          refused.push(service);
        }
      }
    }
    refused.push(...this.restoreDependencies(applied, newConfiguration, failing));
    for (const service of refused) {
      newConfiguration[service] = this.configuration[service];
      delete delta[service];
    }
    for (const service of applied.keys()) {
      this.warnUndeclaredParameters(service, Object.keys(delta[service]));
    }
    Object.freeze(newConfiguration);
    // Update the configuration
    this.configuration = newConfiguration;
    emitCoreEvent("Webda.Configuration.Applied", { configuration: newConfiguration, delta });
    if (this.operationRulesChecked) {
      logOperationRules(this.getOperationRules(), this.services);
    }
  }

  /**
   * Create a specific service
   * @param service - the service instance
   * @returns the result
   * @throws FatalInitError when the service refuses its configuration with it
   */
  protected createService(service: string) {
    delete this.serviceErrors[service];
    const serviceConstructor = this.moddas[service];
    if (!serviceConstructor) {
      this.serviceErrors[service] = new Error(`unknown type ${this.configuration[service]?.type}`);
      this.log("ERROR", `Create service ${service}(${this.configuration[service]?.type}) failed: unknown type`);
      return;
    }
    try {
      this.log("TRACE", "Constructing service", service);
      const params = serviceConstructor.createConfiguration
        ? serviceConstructor.createConfiguration(this.configuration[service])
        : this.configuration[service];
      this.services[service] = new serviceConstructor(service, params);
    } catch (err) {
      this.serviceErrors[service] = err;
      this.log("ERROR", "Cannot create service", service, err.message || err);
      // The application must not start without it
      if (err instanceof WebdaError.FatalInitError) throw err;
    }
    return this.services[service];
  }

  /**
   * Keep the former value of the parameters that the services only read when they start
   * @param newConfiguration - the new configuration of the services, updated
   */
  protected keepStartParameters(newConfiguration: Record<string, any>): void {
    for (const [name, service] of Object.entries(this.services)) {
      const former = this.configuration[name];
      if (!former || !service || !isResolved(service)) continue;
      const kept = service.getStartParameters().filter(parameter => {
        const [before, after] = [former, newConfiguration[name]].map(values => fingerprintSecrets(values[parameter]));
        return jsondiffpatch.diff(before, after) !== undefined;
      });
      const waiting = JSON.stringify(fingerprintSecrets(kept.map(key => [key, newConfiguration[name][key]])));
      // Said once for a value, not at each change of the configuration
      if (kept.length > 0 && this.waitingParameters[name] !== waiting) {
        const exposed = kept.includes("operations") ? ": an operation that it excludes is still served until then" : "";
        this.log(
          "WARN",
          `The new value of ${kept.join(", ")} of ${name} is only used once the application restarts${exposed}`
        );
      }
      this.waitingParameters[name] = waiting;
      for (const parameter of kept) {
        if (former[parameter] === undefined) {
          delete newConfiguration[name][parameter];
        } else {
          newConfiguration[name][parameter] = former[parameter];
        }
      }
    }
  }

  /**
   * Warn about the parameters that changed and that their service does not declare as followed
   * @param name - the service name
   * @param changed - the names of its parameters that changed
   */
  protected warnUndeclaredParameters(name: string, changed: string[]): void {
    const service = this.services[name];
    if (!service || !isResolved(service)) return;
    const live = service.getLiveParameters();
    const undeclared = changed.filter(parameter => !live.includes(parameter));
    if (undeclared.length > 0) {
      this.log(
        "WARN",
        `${name} may only use the new value of ${undeclared.join(", ")} once the application restarts: ` +
          "its getLiveParameters() does not name what it follows"
      );
    }
  }

  /**
   * Give a service its new parameters, and have it compute what derives from them
   * @param name - the service name
   * @param values - its new configuration
   * @returns what gives it back the former ones, undefined when the service refuses the new ones: it keeps the former
   */
  protected applyParameters(name: string, values: Record<string, any>): (() => void) | undefined {
    const service = this.services[name];
    if (!service) return () => {};
    const parameters = service.parameters;
    // A class of parameters that does not extend Parameters only has load()
    const restore = parameters.snapshot?.() ?? (() => parameters.load(this.configuration[name]));
    const compute = () => {
      if (isResolved(service)) service.computeParameters();
    };
    const giveBack = () => {
      restore();
      try {
        // What was computed derives from the new ones
        compute();
      } catch (err) {
        this.log("ERROR", `${name} cannot use its former parameters`, err);
      }
    };
    try {
      parameters.unset?.(Object.keys(this.configuration[name]).filter(key => !(key in values)));
      parameters.load(values);
      compute();
      return giveBack;
    } catch (err) {
      this.log("ERROR", `${name} refuses its new parameters and keeps the former ones: ${err.message}`);
      giveBack();
      return undefined;
    }
  }

  /**
   * Services whose parameters do not agree with the ones of the others
   * @returns why, by service name
   */
  protected getFailedDependencies(): Map<string, string> {
    const failed = new Map<string, string>();
    for (const [name, service] of Object.entries(this.services)) {
      if (!service || !isResolved(service)) continue;
      try {
        service.checkDependencies();
      } catch (err) {
        failed.set(name, err.message);
      }
    }
    return failed;
  }

  /**
   * Give back their former parameters to the services whose change makes another one fail: to the one that is enough
   * when there is one, to all of them otherwise
   * @param applied - the services that changed, with what restores each one; the ones restored are removed
   * @param newConfiguration - the new configuration of the services
   * @param failing - the services that failed before the change
   * @returns the names of the services restored
   */
  protected restoreDependencies(
    applied: Map<string, () => void>,
    newConfiguration: Record<string, any>,
    failing: Map<string, string>
  ): string[] {
    const getReasons = () => [...this.getFailedDependencies()].filter(([name]) => !failing.has(name));
    const reasons = getReasons();
    if (!reasons.length) return [];
    const changed = [...applied.keys()];
    const enough = changed.find(name => {
      applied.get(name)!();
      if (!getReasons().length) return true;
      const restore = this.applyParameters(name, newConfiguration[name]);
      if (restore) applied.set(name, restore);
      return false;
    });
    if (!enough) changed.forEach(name => applied.get(name)!());
    const restored = enough ? [enough] : changed;
    restored.forEach(name => applied.delete(name));
    this.log(
      "ERROR",
      `The new parameters of ${restored.join(", ")} are refused, the former ones are kept: ` +
        reasons.map(([, message]) => message).join(", ")
    );
    return restored;
  }

  /**
   * Declare application beans as services if not already configured.
   * The services themselves are created along with the configured ones.
   * The ones of `ignoreBeans` are not declared: `true` for all of them, or a list of names, with their namespace or not.
   * Tests can disable by overriding registerBeans().
   */
  registerBeans() {
    const appBeans = (this.application as any).beans || {};
    const { parameters, application } = this.applicationConfiguration;
    const ignoreBeans: unknown = parameters?.ignoreBeans ?? application?.ignoreBeans ?? false;
    const isList = Array.isArray(ignoreBeans) && ignoreBeans.every(name => typeof name === "string");
    if (typeof ignoreBeans !== "boolean" && !isList) {
      // Starting the beans that it wanted to keep out would be silent
      throw new WebdaError.CodeError(
        "IGNORE_BEANS_INVALID",
        `ignoreBeans must be a boolean or a list of names, not ${JSON.stringify(ignoreBeans)}`
      );
    }
    const names: string[] = isList ? ignoreBeans : [];
    const isNamed = (name: string, bean: string) => name === bean || name === bean.split("/").pop();
    const unknown = names.filter(name => !Object.keys(appBeans).some(bean => isNamed(name, bean)));
    if (unknown.length) {
      this.log("WARN", `ignoreBeans names no bean of the application: ${unknown.join(", ")}`);
    }
    const ignored: string[] = [];
    for (const beanName in appBeans) {
      const beanClass = appBeans[beanName];
      if (!beanClass) continue;
      // Skip if a configured service already uses this bean
      if (Object.values(this.moddas).includes(beanClass)) continue;
      const serviceName = beanName.split("/").pop();
      if (this.configuration[serviceName]) continue;
      if (ignoreBeans === true || names.some(name => isNamed(name, beanName))) {
        ignored.push(beanName);
        continue;
      }
      this.moddas[serviceName] = beanClass;
      const filtered = (beanClass.filterParameters || (p => p))({
        ...this.applicationConfiguration.parameters
      });
      filtered.type = beanName;
      // Configuration can be frozen once updated by the configuration service
      this.configuration = { ...this.configuration, [serviceName]: Object.freeze(filtered) };
    }
    if (ignored.length) {
      this.log("INFO", `Beans not started because of ignoreBeans: ${ignored.join(", ")}`);
    }
  }

  /**
   * Declare the services every application runs, when the configuration does not declare one of their type
   *
   * - `RelationIntegrity`: applies the delete policies of the relations; configure it with
   *   `{"type": "Webda/RelationIntegrity", "enabled": false}` to disable it
   */
  registerDefaultServices() {
    const defaults: Record<string, { type: string; service: any; parameters: new () => any }> = {
      RelationIntegrity: {
        type: "Webda/RelationIntegrity",
        service: RelationIntegrity,
        parameters: RelationIntegrityParameters
      }
    };
    for (const [serviceName, { type, service, parameters }] of Object.entries(defaults)) {
      let modda: any = this.application.getModdas()[type];
      if (!modda) {
        // The module of @webda/core is not loaded (a test application): the class itself
        modda = service;
        installConfigurationFactories(modda, parameters);
      }
      const configured = Object.values(this.moddas).some(m => m === modda || (m as any)?.prototype instanceof modda);
      if (configured || this.configuration[serviceName]) continue;
      this.moddas[serviceName] = modda;
      const filtered = modda.filterParameters({ ...this.applicationConfiguration.parameters });
      filtered.type = type;
      this.configuration = { ...this.configuration, [serviceName]: Object.freeze(filtered) };
    }
  }

  /**
   * Get application beans
   * @returns the result
   */
  getBeans() {
    // @ts-ignore
    return process.webdaBeans || {};
  }

  /**
   * Stop all services
   */
  @CoreState({ start: "stopping", end: "stopped" })
  async stop() {
    this.stopRequested = true;
    clearTimeout(this.retryTimer);
    const services = this.getServices();
    await Promise.all([
      // Stop all interuptables
      ...[...useInstanceStorage().interruptables.values()].map(i => i.cancel()),
      // Stop all services
      ...Object.keys(services).map(async s => {
        try {
          await services[s]?.stop();
        } catch (err) {
          this.log("ERROR", `Cannot stop service ${s}`, err);
        }
      })
    ]);
  }

  /**
   * Allow serialization
   * @returns the result
   */
  toJSON() {
    return {
      configuration: this.configuration,
      application: this.application
    };
  }

  /* v8 ignore start */
  /**
   * Deserialize a Core instance from a plain JSON object
   * @param json - the JSON data
   * @returns the result
   */
  static deserialize(json: any): Core {
    const core = new Core();
    if (json.configuration) {
      core.configuration = json.configuration;
    }
    return core;
  }
  /* v8 ignore stop */
}
