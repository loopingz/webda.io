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
    this.parameters = (this.constructor as typeof AbstractService).createConfiguration?.(params) || params;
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
   * Called when the service is resolved, then each time the configuration service changes its parameters: it must give
   * the same result when it is called again. When it throws, the application does not start; later, the service keeps
   * its former parameters and the error is logged.
   *
   * What depends on another service, or cannot be computed synchronously, is refreshed on the
   * `Webda.Configuration.Applied` core event.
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
   * Names of the parameters that are only read when the service starts, such as the ones of a connection
   *
   * The configuration service does not change them while the application runs: the service keeps the former values, and a
   * warning says that they wait for the next start.
   * @returns the names, none by default
   */
  getStartParameters(): string[] {
    return [];
  }

  /**
   * Names of the parameters whose new value is used as soon as the configuration service changes them: the ones that are
   * read each time they are needed, or by {@link computeParameters}
   *
   * The change of a parameter that is neither here nor in {@link getStartParameters} is applied, with a warning: what the
   * service did with the former value at its start may last until the next one. A name that is forgotten is then
   * reported, not ignored.
   * @returns the names, none by default
   */
  getLiveParameters(): string[] {
    return [];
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
