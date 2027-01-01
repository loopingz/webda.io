import type { CustomConstructor, DeepPartial, Attributes } from "@webda/utils";
import type { JSONed } from "@webda/models";
import { State, StateOptions } from "@webda/utils";
import { AsyncEventEmitterImpl, AsyncEventUnknown } from "../events/asynceventemitter.js";
import { ServiceParameters } from "./serviceparameters.js";
import type { CheckedOperation, OperationRule } from "../core/operationrules.js";

/**
 * Service states type definition
 */
export type ServiceStates =
  "initial" | "resolving" | "resolved" | "errored" | "initializing" | "running" | "stopping" | "stopped";

/**
 * Define the service state for the application
 * @param options - the options
 * @returns the result
 */
export const ServiceState = (options: StateOptions<ServiceStates>) => State({ error: "errored", ...options });

/**
 * Service partial parameters type definition
 */
export type ServicePartialParameters<T extends ServiceParameters> = DeepPartial<Attributes<T>>;

/**
 * Represent a Webda service
 */
export abstract class AbstractService<
  T extends ServiceParameters = ServiceParameters,
  E extends AsyncEventUnknown = {}
> extends AsyncEventEmitterImpl<E> {
  /**
   * Name
   */
  public readonly name: string;
  /**
   * Parameters
   */
  public readonly parameters: T;

  /**
   * Create configuration set by the application on load
   */
  static createConfiguration?: (params: any) => any;

  /**
   * Create configuration set by the application on load
   */
  static filterConfiguration?: (params: any) => any;

  /**
   * Capabilities detected at compile-time from `@WebdaCapability`-tagged interfaces.
   *
   * Populated during {@link Service.resolve} by reading the service's entry in
   * `webda.module.json`. Each key is a capability name (e.g., `"request-filter"`),
   * and the value is an empty object `{}` by default. Override {@link getCapabilities}
   * to provide capability-specific configuration or to conditionally disable capabilities.
   *
   * @see getCapabilities
   */
  protected _compiledCapabilities: Record<string, any> = {};

  /** Create a new AbstractService
   * @param name - the service name
   * @param params - the service parameters
   */
  constructor(name: string, params: T | JSONed<T>) {
    super();
    this.name = name;
    const parameters = (this.constructor as typeof AbstractService).createConfiguration?.(params) || params;
    // What the service reads before it has started is recorded: see Parameters.getStartReads()
    this.parameters = ServiceParameters.tracked(parameters);
  }

  /**
   * Return the capabilities of this service.
   *
   * By default returns capabilities detected at compile-time from
   * @WebdaCapability-tagged interfaces in webda.module.json.
   *
   * Override to disable capabilities based on configuration:
   * ```typescript
   * getCapabilities() {
   *   const caps = super.getCapabilities();
   *   if (!this.parameters.enabled) delete caps["request-filter"];
   *   return caps;
   * }
   * ```
   * @returns the result
   */
  getCapabilities(): Record<string, any> {
    return structuredClone(this._compiledCapabilities);
  }

  /**
   * Return the capabilities the module of this service declares, those {@link getCapabilities} removes included
   * @returns the capability names
   */
  getDeclaredCapabilities(): string[] {
    return Object.keys({ ...this._compiledCapabilities, ...this.getCapabilities() });
  }

  /**
   * Time the `stop()` of this service gives its own work to end, when it waits for it
   *
   * The application waits for the service that long, and a few seconds more, when it is over its `stopTimeout`
   * parameter: a service is not left behind, and the stores stopped, while it still lets its work end.
   * @returns milliseconds, 0 when `stop()` waits for nothing, `Infinity` when it waits for its work without limit:
   * the application then waits for the service as long as it takes
   */
  getStopTimeout(): number {
    return 0;
  }

  /**
   * Initialize the service
   */
  abstract init(): Promise<this>;

  /**
   * Whether the application must not receive requests while the `init()` of this service has failed: a store, or a
   * service that protects the application
   *
   * The health check answers 503 until it is initialized. The `init()` of every failed service is attempted again, see
   * {@link retryInit}. A service filtering the requests is critical, override it for another service that protects.
   * @returns true for a critical service
   */
  isCritical(): boolean {
    return "request-filter" in this.getCapabilities();
  }

  /**
   * Initialize the service again after its `init()` failed
   *
   * Override it when `init()` leaves something to release before it is called again.
   * @returns this
   */
  async retryInit(): Promise<this> {
    return this.init();
  }

  /**
   * Check the parameters, and compute the attributes that derive from them
   *
   * Called when the service is resolved, as a `this.parameters.with()` callback: it runs again when one of the
   * parameters that it read changes.
   * @deprecated use `this.parameters.with()` in `resolve()` or in `init()`
   */
  computeParameters(): void {
    // Can be overriden by subclasses if needed
  }

  /**
   * Check the parameters against the ones of other services, such as an algorithm that both must share
   *
   * Called by `init()`, then after each change of the configuration, once every service has its new parameters: the
   * change can be the one of another service. When it throws, the application does not start; later, the change that
   * makes it throw is refused and the services keep their former parameters. It must be synchronous and repeatable.
   */
  checkDependencies(): void {
    // Can be overriden by subclasses if needed
  }

  /**
   * All services should be able to resolve themselves
   */
  abstract resolve(): this;
  /**
   * Return the state of initialization
   */
  abstract getState(): string;
  /**
   * Get the name of the service
   *
   * @deprecated use name directly
   */
  abstract getName(): string;
  /**
   * Stop the service
   */
  abstract stop(): Promise<void>;
  /**
   * Get OpenAPI replacements
   */
  abstract getOpenApiReplacements(): { [key: string]: string };

  /**
   * Return the rules of the service that name operations: the application does not start when one names an operation
   * that does not exist
   * @returns the rules, none by default
   */
  getOperationRules(): OperationRule[] {
    return [];
  }

  /**
   * Return the operation ids the service submits itself to the feature flags, the scopes and the authorizers
   * @returns the ids, none by default
   */
  getCheckedOperations(): CheckedOperation[] {
    return [];
  }
}

/**
 * Define a Modda: Service constructor
 */
export type Modda<T extends AbstractService = AbstractService> = CustomConstructor<T, [name: string, params: any]> & {
  /**
   * Create parameters for the service
   */
  createConfiguration: (params: any) => T["parameters"];
  /**
   * Remove parameters that are not for this service
   */
  filterParameters: (params: any) => any;
};
