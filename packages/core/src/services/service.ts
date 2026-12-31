import type { WorkerLogLevel } from "@webda/workout";
import { AsyncEventUnknown, EventEmitterUtils } from "../events/asynceventemitter.js";

import type { OpenAPIWebdaDefinition } from "../rest/irest.js";
import type { HttpMethodType } from "../contexts/httpcontext.js";
import { createPropertyDecorator } from "@webda/decorators";
import { CustomConstructor, State } from "@webda/utils";
import { useMetric, type Counter, type Gauge, type Histogram, type MetricConfiguration } from "../metrics/metrics.js";

import type { Logger } from "../loggers/ilogger.js";
import type { OperationContext } from "../contexts/operationcontext.js";
import { ServiceParameters } from "./serviceparameters.js";
import { useDynamicService, useService } from "../core/hooks.js";
import { registerOperation, reportMissingInputSchema } from "../core/operations.js";
import type { ServiceName, ServicesMap } from "../core/hooks.js";
import { mergeConfigurations } from "../application/configurationmerge.js";
import { FatalInitError } from "../errors/errors.js";
import { useApplication } from "../application/hooks.js";
import { AbstractService } from "../core/icore.js";
import { useLogger } from "../loggers/hooks.js";
import { WEBDA_EVENTS } from "@webda/models";
import { ServiceState, ServiceStates } from "./iservice.js";
import { getMetadata } from "@webda/decorators";
import { bindRestInput } from "../rest/binding.js";

/**
 * Represent a Inject annotation
 *
 * @see Inject
 */
class Injector {
  /**
   * Parameter
   */
  parameter: string;
  /**
   * Value
   */
  value: ServiceName;
  /**
   * Property
   */
  property: string;
  /**
   * Whether optional is enabled
   */
  optional: boolean;

  /**
   * Create a new Injector instance
   * @param property annotated
   * @param parameterOrName to inject from
   * @param defaultValue in case of a parameter
   * @param optional if set to true, won't throw an error if not found
   */
  constructor(
    property: string,
    parameterOrName: `params:${string}` | ServiceName,
    defaultValue?: ServiceName,
    optional: boolean = false
  ) {
    this.property = property;
    this.optional = optional;
    if (!defaultValue) {
      if (parameterOrName.startsWith("params:")) {
        this.parameter = parameterOrName.substring(7);
      } else {
        this.value = parameterOrName as ServiceName;
      }
    } else {
      this.value = defaultValue;
      this.parameter = parameterOrName.startsWith("params:") ? parameterOrName.substring(7) : parameterOrName;
    }
  }

  /**
   * Resolve the current Inject annotation inside the service
   *
   * @param service to resolve
   */
  resolve(service: Service): void {
    let name = this.value;
    if (this.parameter) {
      name = (service.getParameters() as Record<string, any>)[this.parameter] || this.value;
    }
    const target = service as Record<string, any>;
    target[this.property] = useService(name);
    if (!target[this.property] && !this.optional) {
      if (this.parameter) {
        throw new Error(
          `Injector did not found bean '${name}'(parameter:${this.parameter}) for '${service.getName()}'`
        );
      }
      throw new Error(`Injector did not found bean '${name}' for '${service.getName()}'`);
    }
  }

  /**
   * Inject all annotated dependencies to the current service
   *
   * @param service to inject to
   */
  static resolveAll(service: Service) {
    getMetadata(service.constructor as any)?.["webda.inject"]?.forEach((injector: any) => {
      injector.resolve(service);
    });
  }
}

/**
 * Inject a Bean inside this attribute
 *
 * If defaultValue is undefined and parameter is not starting with `params:`, it will
 * resolve by calling `this.getService(parameterOrName)`
 *
 * If defaultValue is defined or parameterOrName starts with `params:` then first argument is
 * consider a parameter and it will resolve by calling `this.getService(this.getParameters()[parameterOrName] || defaultValue)`
 *
 * @param parameterOrName of the service to inject
 *
 * Might consider to split into two annotations
 * TODO @webda/compiler could get all interfaces and ancestors classes to find the correct service
 */
export const Inject = createPropertyDecorator(
  (
    context: ClassFieldDecoratorContext<Service, Service>,
    parameterOrName?: string,
    defaultValue?: string | boolean,
    optional?: boolean
  ) => {
    context.metadata!["webda.inject"] ??= [];
    (context.metadata!["webda.inject"] as Injector[]).push(
      new Injector(
        context.name as string,
        (parameterOrName || (context.name as string)) as ServiceName,
        typeof defaultValue === "boolean" ? undefined : (defaultValue as ServiceName),
        typeof defaultValue === "boolean" ? defaultValue : optional
      )
    );
  }
);

/**
 * Use this object for representing a service in the application
 * A Service is a singleton in the application, that is init after all others services are created
 *
 * You can use a Service to create Listeners or implement shared behavior between others services
 *
 * @exports
 * @abstract
 * @class Service
 */
abstract class Service<
  T extends ServiceParameters = ServiceParameters,
  E extends AsyncEventUnknown = {}
> extends AbstractService<T, E> {
  /**
   * Set the Webda events here
   */
  [WEBDA_EVENTS]: E;

  /**
   * Get the current state
   * @returns the result
   */
  getState(): ServiceStates {
    return State.getCurrentState(this) as ServiceStates;
  }

  /**
   * Logger with class context
   */
  protected logger: Logger;
  /**
   * Get metrics
   */
  protected metrics?: {};
  /**
   * Create a new Service instance
   *
   * @class Service
   * @param {Webda} webda - The main instance of Webda
   * @param {String} name - The name of the service
   * @param {Object} params - The parameters block define in the configuration file
   */
  constructor(name: string, params: T) {
    super(name, params);
    this.logger = useLogger(this);
  }

  /**
   * Get the service parameters
   * @returns the result
   */
  getParameters(): T {
    return this.parameters;
  }

  /**
   * Shutdown the current service if action need to be taken
   */
  @ServiceState({ start: "stopping", end: "stopped" })
  async stop(): Promise<void> {
    // Nothing to do
  }

  /**
   * Return service representation
   * @returns the result
   */
  toString() {
    return this.parameters.type + "[" + this.name + "]";
  }

  /**
   * Resolve parameters and load metadata. `@Route`-declared routes are scanned
   * and registered by `Router.discoverRoutes(services)` from `Core.init()`
   * once every service has resolved — nothing to do per-service here.
   * @returns the result
   */
  @ServiceState({ start: "resolving", end: "resolved" })
  resolve(): this {
    this.initMetrics();
    // Inject dependencies
    Injector.resolveAll(this);

    // We wait for all services to be created before calling computeParameters
    const parameters: unknown = this.parameters;
    if (ServiceParameters.is(parameters)) {
      parameters.with(() => this.computeParameters(), true);
    } else {
      this.computeParameters();
    }

    this.loadCapabilities();
    this.initOperations();
    return this;
  }

  /**
   * Load capabilities from webda.module.json metadata into {@link _compiledCapabilities}.
   *
   * Called during {@link resolve} after dependency injection. Reads the service's
   * type name from parameters, resolves it like service creation does (a short type
   * gets the application or `Webda` namespace) and looks it up in the application's module
   * metadata (moddas or beans section), and populates `_compiledCapabilities` with an
   * empty object for each declared capability name.
   *
   * Fails silently if the application is not available (e.g., in unit tests
   * where services are instantiated without a full application context).
   *
   * @example
   * ```typescript
   * // If webda.module.json contains:
   * // { "moddas": { "MyApp/HawkService": { "capabilities": ["request-filter", "cors-filter"] } } }
   * // Then after resolve(), this.getCapabilities() returns:
   * // { "request-filter": {}, "cors-filter": {} }
   * ```
   *
   * @see getCapabilities
   */
  protected loadCapabilities() {
    try {
      // Resolve the type as service creation does: a short type ("Hawk") is the namespaced modda ("Webda/Hawk")
      const metadata = useApplication().getModdaMetadata(this.parameters.type);
      if (metadata?.capabilities) {
        this._compiledCapabilities = {};
        for (const cap of metadata.capabilities) {
          this._compiledCapabilities[cap] = {};
        }
      }
    } catch {
      // Application may not be available in tests
    }
  }

  /**
   * Init the metrics
   */
  initMetrics() {
    this.metrics = {};
  }

  /**
   * Get a service by name
   * @param name - the name to use
   * @returns the result map
   * @deprecated Use useService, might reconsider
   */
  getService<T extends ServiceName>(name: T): ServicesMap[T] {
    return useService(name);
  }

  /**
   * Add service name label
   * @param type - the type to look up
   * @param configuration - the configuration
   * @returns the result
   */
  getMetric<T = Gauge | Counter | Histogram>(
    type: CustomConstructor<T, [MetricConfiguration<T>]>,
    configuration: MetricConfiguration<T>
  ): T {
    // On a copy: the configuration can be a constant used for several services, or several times
    return useMetric(type, {
      ...configuration,
      labelNames: [...(configuration.labelNames ?? []), "service"],
      // Prometheus names only allow [a-zA-Z0-9_:]: a service named after its type (`Webda/Authentication`) is valid too
      name: `${this.getName()
        .toLowerCase()
        .replace(/[^a-z0-9_:]/g, "_")}_${configuration.name}`
    });
  }

  /**
   * Return the events that an external system can subscribe to
   *
   * @returns the list of results
   */
  getClientEvents(): string[] {
    return [];
  }

  /**
   * Return the events that the `ClusterService` shares with the other instances, without offering them to the clients
   *
   * The events of {@link getClientEvents} are shared as well
   * @returns the event names
   */
  getClusterEvents(): string[] {
    return [];
  }

  /**
   * Called by the `ClusterService` when the events of the other instances may be lost, after an interruption: a service
   * that keeps something that {@link getClusterEvents} keeps up to date reads it again
   */
  async clusterEventsMissed(): Promise<void> {}

  /**
   * Return the named leases this service takes with `whenLeader(fn, stop, { lease })` when its leader-only work runs
   *
   * The cluster service lists them without starting that work: the export of the Kubernetes rights reads them.
   * @returns the lease names
   */
  getLeaderLeases(): string[] {
    return [];
  }

  /**
   * Whether the service runs in a reduced state that an operator should look at, such as with data that it cannot
   * refresh. The health check of the `HttpServer` tells it without its name, and still answers 200
   * @returns true when it does
   */
  isDegraded(): boolean {
    return false;
  }

  /**
   * Authorize a public event subscription
   * @param event - the event name
   * @param context - the execution context
   * @param _event - the event name
   * @param _context - the execution context
   * @returns true if the condition is met
   */
  authorizeClientEvent(_event: string, _context: OperationContext): boolean {
    return false;
  }

  /**
   * Return the full path url based on parameters
   *
   * @param url relative url to service
   * @param _methods in case we need filtering (like Store)
   * @returns absolute url or undefined if need to skip the Route
   */
  getUrl(url: string, _methods: HttpMethodType[]) {
    const { url: ServiceUrl } = <T & { url: string }>this.parameters;
    // If url is absolute
    if (url.startsWith("/")) {
      return url;
    }
    if (!ServiceUrl) {
      return undefined;
    }
    if (url.startsWith(".")) {
      if (ServiceUrl.endsWith("/") && url.startsWith("./")) {
        return ServiceUrl + url.substring(2);
      }
      return ServiceUrl + url.substring(1);
    }
    return url;
  }

  /**
   * If undefined is returned it cancel the operation registration
   * @param id - the identifier
   * @returns the result
   */
  getOperationId(id: string): string | undefined {
    return id;
  }

  /**
   * Add a route dynamicaly
   *
   * @param {String} url of the route can contains dynamic part like {uuid}
   * @param {Array[]} methods - the HTTP methods
   * @param {Function} executer Method to execute for this route
   * @param openapi - the OpenAPI specification
   * @param override - whether to override existing
   */
  protected addRoute(
    url: string,
    methods: HttpMethodType[],
    executer: Function,
    openapi: OpenAPIWebdaDefinition = {},
    override: boolean = false
  ) {
    const finalUrl = this.getUrl(url, methods);
    if (!finalUrl) {
      return;
    }
    const router = useDynamicService<any>("Router");
    if (!router) {
      this.log("WARN", `No Router service available, skipping route ${finalUrl}`);
      return;
    }
    router.addRouteToRouter(finalUrl, {
      _method: executer.bind(this),
      executor: this.getName(),
      openapi: mergeConfigurations(openapi, (<any>this.parameters).openapi || {}),
      methods,
      override
    });
  }

  /**
   * Return variables for replacement in openapi
   * @returns the result
   */
  getOpenApiReplacements(): any {
    return {};
  }

  /**
   * Schema of an operation side: \`<service name>.<method>.<side>\` when the application knows it, else the one the
   * build writes, \`<class>.<method>.<side>\`, for the class or its nearest ancestor that has it (a service configured
   * under another name than its class)
   * @param method - the method name
   * @param side - input or output
   * @returns the schema name
   */
  protected operationSchemaName(method: string, side: "input" | "output"): string {
    const named = `${this.getName()}.${method}.${side}`;
    const app = useApplication();
    if (!app || app.getSchema(named)) return named;
    for (
      let proto = Object.getPrototypeOf(this);
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      const name = `${proto.constructor?.name}.${method}.${side}`;
      if (proto.constructor?.name && app.getSchema(name)) return name;
    }
    return named;
  }

  /**
   * Tell whether the class of this service is one the compiler read: a service type whose module entry imports it
   * @returns false for a class the application was given without its module, a test class for example
   */
  protected isCompiledClass(): boolean {
    const app = useApplication();
    const moddas = app.getModdas();
    return Object.keys(moddas).some(
      type =>
        moddas[type] === this.constructor &&
        app.getModdaMetadata(type)?.Import?.endsWith(`:${this.constructor.name}`) === true
    );
  }

  /**
   * Init the operations from @Operation decorators on this service
   */
  initOperations() {
    // Read @Operation decorator metadata from Symbol.metadata
    const metadata = getMetadata(this.constructor as any);
    const operations: any[] = metadata?.["webda.operations"] || [];
    if (operations.length === 0) return;
    let serviceName = this.getName();
    serviceName = serviceName.substring(0, 1).toUpperCase() + serviceName.substring(1);
    for (const op of operations) {
      // The decorator stores context.name first, then spreads options which may override id
      // We need the actual method name (context.name) for execution
      const actualMethod = op._methodName as string;
      const opName = op.id as string;
      const opId = opName.includes(".")
        ? opName
        : `${serviceName}.${opName.substring(0, 1).toUpperCase() + opName.substring(1)}`;
      if (!this.getOperationId(opId)) continue;
      this.log("TRACE", "Adding operation", opId, "for service", this.getName());
      // A schema the decorator names has to exist. The compiler writes the input of every method, and its output only
      // when the method returns something
      const compiled = (side: "input" | "output") => {
        const name = this.operationSchemaName(actualMethod, side);
        if (useApplication()?.getSchema(name)) return name;
        if (side === "input") reportMissingInputSchema(opId, (this as any)[actualMethod], name, this.isCompiledClass());
        return "void";
      };
      const input = op.input || compiled("input");
      const rest = op.rest
        ? {
            ...op.rest,
            path: bindRestInput(op.rest.path, op.rest.method, useApplication().getSchema(input), op.rest.body).path
          }
        : op.rest;
      registerOperation(opId, {
        ...op,
        rest,
        service: this.getName(),
        method: actualMethod,
        input,
        output: op.output || compiled("output"),
        id: opId
      });
    }
  }

  /**
   * Prevent service to be serialized
   * @returns the result
   */
  toJSON() {
    return this.toString();
  }

  /**
   * Will be called after all the Services are created
   *
   * @param config for the host so you can add your own route here
   * @abstract
   */
  @ServiceState({ start: "initializing", end: "running" })
  async init(): Promise<this> {
    try {
      // It runs again at each change: what it reads is not only read at the start
      ServiceParameters.untracked(() => this.checkDependencies());
    } catch (err: any) {
      if (err instanceof FatalInitError) throw err;
      throw new FatalInitError(err.message, { cause: err, code: err.code });
    }
    return this;
  }

  /**
   * Emit the event with data and wait for Promise to finish if listener returned a Promise
   * @param event - the event name
   * @param data - the data to process
   */
  async emit<Key extends keyof E>(event: Key, data: E[Key]): Promise<void> {
    await EventEmitterUtils.emit(this, event, data, (level: WorkerLogLevel, ...args: any[]) =>
      this.log(level, ...args)
    );
  }

  /**
   * Get service name
   * @returns the result string
   */
  getName(): string {
    return this.name;
  }

  /**
   * Clean the service data, can only be used in test mode
   *
   * @abstract
   */
  __clean(): Promise<void> {
    if (typeof (globalThis as Record<string, unknown>).it !== "function") {
      throw Error("Only for test purpose");
    }
    return this.___cleanData();
  }

  /**
   * Clean up internal test data
   * @private
   * @returns the result
   */
  ___cleanData(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Log operation
   * @param level to log
   * @param args - additional arguments
   */
  log(level: WorkerLogLevel, ...args: any[]) {
    // Add the service name to avoid confusion
    this.logger.log(level, `[${this.name}]`, ...args);
  }
}

export { Service };
