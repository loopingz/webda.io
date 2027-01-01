import * as WebdaError from "../errors/errors.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useCore, useDynamicService } from "../core/hooks.js";
import type { Core } from "../core/core.js";
import { Duration } from "@webda/utils";
import { CryptoService } from "../services/cryptoservice.service.js";
import { mergeConfigurations } from "../application/configurationmerge.js";
import { useApplication } from "../application/hooks.js";
import { BOOT_CACHE_FILE, type BootCacheSnapshot, clearBootCache } from "../application/bootcache.js";
import type { LoadedModule } from "../application/iconfiguration.js";
import { Command } from "../services/command.js";
import { useOutput } from "../loggers/hooks.js";

/**
 * Service that can store configuration
 */
interface ConfigurationProvider {
  /**
   * Get the configuration
   * @param id of the configuration to retrieve
   */
  getConfiguration(id: string): Promise<{ [key: string]: any }>;
  /**
   * Return true if the service can detect modification
   *
   * If false, then ConfigurationService will set an interval
   * and check every checkInterval @{ConfigurationServiceParameters.checkInterval}
   *
   * @param id of the source to check
   * @param callback to call if source has changed, registered once even if asked again
   * @param defaultValue if the source is not found
   */
  canTriggerConfiguration(id: string, callback: () => void, defaultValue?: any): boolean;
}

/** Parameters for the ConfigurationService, defining how configuration sources are loaded and refreshed */
export class ConfigurationServiceParameters extends ServiceParameters {
  /**
   * Check configuration every {checkInterval} seconds
   * @default "1h"
   */
  checkInterval: Duration;
  /**
   * Check interval in ms
   * @returns the result
   */
  get checkIntervalMs() {
    return this.checkInterval.toMs();
  }
  /**
   * Format sourceServiceName:sourceId or sourceId if source is this service
   *
   * One of `source` and `sources`, not both
   */
  source?: string;
  /**
   * List of sources to load and merge ( in order )
   * Format sourceServiceName:sourceId or sourceId if source is this service
   */
  sources?: string[];
  /**
   * Default configuration to use
   * @default {"services": {}, "parameters": {}}
   */
  default?: any;
  /**
   * Number of times a configuration that a service refused is applied again before the next check: after 1 second,
   * then twice the former delay each time, the check interval at most
   * @default 5
   */
  retries?: number;

  /**
   * Load and apply defaults to configuration parameters
   * @param params - the service parameters
   * @returns the result
   */
  load(params: any) {
    super.load(params);
    this.default ??= {
      services: {},
      parameters: {}
    };
    if (this.sources && this.source) {
      throw new WebdaError.CodeError(
        "CONFIGURATION_SOURCE_BOTH",
        "Cannot use both source and sources parameters in ConfigurationServiceParameters"
      );
    }
    // After the check above: a default would hide that `sources` was not configured
    this.sources ??= [];
    if (this.source) {
      this.sources.push(this.source);
      delete this.source;
    }
    this.checkInterval =
      params.checkInterval instanceof Duration ? params.checkInterval : new Duration(params.checkInterval ?? "1h");
    this.retries ??= 5;
    return this;
  }
}

/**
 * Configuration events type definition
 */
export type ConfigurationEvents = {
  "Configuration.Applied": Record<string, any>;
  "Configuration.Applying": any;
  "Configuration.Loaded": any;
};

/**
 * Handle sessionSecret ( rolling between two secrets ) expire every hour
 * Handle longTermSecret ( rolling between two longer secret ) expire every month
 *
 * Load configuration from another service
 *
 * If the result contains `webda.services` in his object then webda configuration will
 * be dynamically reloaded
 *
 * @category CoreServices
 * @WebdaModda
 */
class ConfigurationService<
  T extends ConfigurationServiceParameters = ConfigurationServiceParameters,
  E extends ConfigurationEvents = ConfigurationEvents
>
  extends Service<T, E>
  implements ConfigurationProvider
{
  /**
   * Serialized configuration
   */
  protected serializedConfiguration: any;
  /**
   * The check being done, and the ones waiting for it: one at a time, so an older configuration is never applied
   * after a newer one
   */
  protected checking: Promise<void> = Promise.resolve();
  /**
   * Whether a check waits for the one being done: the checks asked meanwhile are this one
   */
  protected queued: boolean = false;
  /**
   * List of sources (service and id) to load and merge ( in order )
   */
  protected sources: { service: ConfigurationProvider; id: string }[] = [];
  /**
   * Interval between two checks
   */
  private interval: NodeJS.Timer | number;
  /**
   * Current configuration
   */
  protected configuration: any;
  /**
   * The configuration that services refused, and how often it was applied
   */
  protected refusal?: { serialized: string; services: string[]; attempts: number };
  /**
   * The next time the refused configuration is applied
   */
  private retryTimer?: NodeJS.Timeout;
  /**
   * Listener of the sources: the same one for each `init()`, so a source knows it is already watched
   *
   * A check that fails (a source that cannot be read, a configuration that cannot be decrypted or applied) is logged:
   * the current configuration is kept, and the next check tries again, with the same configuration too. A
   * configuration that a service refused is applied again, see {@link checkUpdate}. The checks
   * asked while one waits are done as one: a source that does not answer does not pile them up.
   * @returns once the check is done
   */
  protected onSourceChange = (): Promise<void> => {
    if (this.queued) {
      return this.checking;
    }
    this.queued = true;
    this.checking = this.checking
      .then(() => {
        this.queued = false;
        return this.checkUpdate();
      })
      .catch(err => this.log("ERROR", "Configuration refresh failed, the current configuration is kept", err));
    return this.checking;
  };

  /**
   * Resolve the service
   * @returns the result
   */
  resolve() {
    super.resolve();
    this.sources = this.parameters.sources.map(source => this.resolveSource(source, useDynamicService));
    return this;
  }

  /**
   * Find the service that provides a source: `service:id`, or an id of this service
   *
   * Only the first `:` separates them, the one after the drive of a Windows path (`C:\app\config.json`) does not.
   * @param source - the source, as configured
   * @param find - find a service by its name
   * @returns the service and the id of the source
   * @throws CodeError when the service does not exist or provides no configuration
   */
  protected resolveSource(source: string, find: (name: string) => any): { service: ConfigurationProvider; id: string } {
    const separator = /^[a-z]:[\\/]/i.test(source) ? -1 : source.indexOf(":");
    if (separator < 0) return { service: this, id: source };
    const name = source.substring(0, separator);
    const service = find(name);
    if (!service?.getConfiguration) {
      throw new WebdaError.CodeError(
        "CONFIGURATION_SOURCE_INVALID",
        `${this.getName()}: cannot read the configuration source '${source}': service '${name}' ` +
          (service ? "is not implementing ConfigurationProvider interface" : "does not exist")
      );
    }
    return { service, id: source.substring(separator + 1) };
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    // Check interval by default every hour
    // Initialize sources
    this.sources = this.parameters.sources.map(source => this.resolveSource(source, useDynamicService));
    this.serializedConfiguration ??= JSON.stringify(this.parameters.default);
    let allDynamic = true;
    for (const source of this.sources) {
      // Try to trigger configuration update
      allDynamic &&= source.service.canTriggerConfiguration(source.id, this.onSourceChange, this.parameters.default);
    }
    clearInterval(this.interval as NodeJS.Timeout);
    if (!allDynamic) {
      this.interval = setInterval(this.onSourceChange, this.parameters.checkIntervalMs);
    }

    return this;
  }

  /**
   * Check if the configuration can be triggered
   * @param _id - the identifier
   * @param _callback - the callback function
   * @returns true if the condition is met
   */
  canTriggerConfiguration(_id: string, _callback: () => void): boolean {
    return false;
  }

  /**
   * Clear the check interval if exist
   * @returns the result
   */
  async stop() {
    if (this.interval !== undefined) {
      // @ts-ignore
      clearInterval(this.interval);
    }
    clearTimeout(this.retryTimer);
    return super.stop();
  }

  /**
   * Get current configuration
   * @param _id - the identifier
   * @returns current configuration
   */
  async getConfiguration(_id: string): Promise<{ [key: string]: any }> {
    throw new Error("ConfigurationService cannot be used as ConfigurationProvider");
  }

  /**
   * Load the configuration by calling the source service with the source id
   * @returns the result
   */
  protected async loadConfiguration(): Promise<{ [key: string]: any }> {
    let finalConfig: any = this.parameters.default || { services: {}, parameters: {} };
    for (const source of this.sources) {
      finalConfig = mergeConfigurations(finalConfig, await source.service.getConfiguration(source.id));
    }
    // Prevent reconfiguring ourself
    if (finalConfig.services[this.getName()]) {
      delete finalConfig.services[this.getName()];
    }
    return finalConfig;
  }

  /**
   * Get the services that refused the last configuration of the sources and still run with their former parameters
   * @returns their names, none once the configuration is applied
   */
  getRefusedServices(): string[] {
    return [...(this.refusal?.services ?? [])];
  }

  /**
   * Checking for configuration updates
   *
   * A configuration that a service refuses is not the applied one: the services that accepted it run with it, the
   * others keep their former parameters. It is applied again `retries` times, with a growing delay, then at each
   * check, until every service accepts it or the sources change. When the sources go back to the last configuration
   * that every service accepted, it is applied again too: the services that accepted the refused one leave it.
   */
  protected async checkUpdate() {
    this.log("DEBUG", "Refreshing configuration");
    clearTimeout(this.retryTimer);
    const newConfig = await this.loadConfiguration();
    await this.emit("Configuration.Loaded", newConfig);
    const serializedConfig = JSON.stringify(newConfig);
    // After a refusal, the services that accepted the refused configuration run with it: when the sources go back to
    // the last one every service accepted, it is applied again
    if (serializedConfig === this.serializedConfiguration && !this.refusal) {
      return;
    }
    this.log("DEBUG", "Apply new configuration");
    const { refused } = await useCore().updateConfiguration(await this.decryptConfiguration(newConfig, useCore()));
    if (refused.length === 0) {
      if (this.refusal) {
        this.log("INFO", "The configuration is now applied by every service");
      }
      this.refusal = undefined;
      // Remembered once applied: a configuration that failed is tried again at the next check
      this.serializedConfiguration = serializedConfig;
      this.configuration = newConfig;
      return;
    }
    const attempts = this.refusal?.serialized === serializedConfig ? this.refusal.attempts + 1 : 1;
    this.refusal = { serialized: serializedConfig, services: refused, attempts };
    const names = refused.join(", ");
    if (attempts > this.parameters.retries) {
      this.log(
        "ERROR",
        `The configuration is still refused by ${names} after ${attempts} attempts: they keep their former ` +
          "parameters. It is applied again at the next check, or when its source changes"
      );
      return;
    }
    const delay = Math.min(1000 * 2 ** (attempts - 1), this.parameters.checkIntervalMs);
    this.log(
      "ERROR",
      `The configuration is refused by ${names}: they keep their former parameters. ` +
        `It is applied again in ${delay}ms (attempt ${attempts} of ${this.parameters.retries})`
    );
    this.retryTimer = setTimeout(this.onSourceChange, delay);
    this.retryTimer.unref();
  }

  /**
   * Decrypt a configuration with the application encryption settings, overridden by its own
   * @param configuration - the configuration to decrypt
   * @param core - the Core instance
   * @returns the decrypted copy
   */
  protected decryptConfiguration(configuration: any, core: Core): Promise<any> {
    return CryptoService.decryptConfiguration(configuration, [], {
      settings: mergeConfigurations(
        core.applicationConfiguration?.parameters?.configurationEncryption ?? {},
        configuration?.parameters?.configurationEncryption ?? {}
      ),
      appPath: useApplication().getPath()
    });
  }

  /**
   * Bootstrap operation
   * @param core - the Core instance
   */
  async bootstrap(core: Core): Promise<void> {
    this.log("DEBUG", "Bootstrapping configuration service");
    let configuration: any;
    for (const source of this.parameters.sources) {
      const { service, id } = this.resolveSource(source, name => core.getService(name));
      if (service !== this) {
        // We apply configuration if already existing
        // So you can have a configuration that is from file, then from a service
        // and the service configuration will be read from file too
        if (configuration) {
          await core.updateConfiguration(await this.decryptConfiguration(configuration, core));
        }
      }
      configuration = mergeConfigurations(configuration || {}, await service.getConfiguration(id));
    }
    // Store the configuration
    this.serializedConfiguration = JSON.stringify(configuration);
    // Encrypted values (crypt:/scrypt:) are decrypted like in the application configuration
    await core.updateConfiguration(await this.decryptConfiguration(configuration, core));
  }

  /**
   * List the modules the application loads, with the dependencies that admitted each of them
   *
   * A module is loaded when its package is a dependency the application declares, or a dependency declared by a
   * module already loaded. A packaged application lists the modules it was built with.
   *
   * @returns the modules, the closest to the application first
   */
  @Command("config modules", {
    description: "List the modules the application loads and the dependencies declaring them",
    // No Core: the modules are known without starting the services
    phase: "application"
  })
  static async listModules(): Promise<LoadedModule[]> {
    const modules = useApplication().getLoadedModules();
    if (!useApplication().getConfiguration().cachedModules?.modules) {
      useOutput("The modules are unknown: the application was packaged without their list, package it again");
      return modules;
    }
    useOutput(
      [
        `${modules.length} module(s) loaded:`,
        ...modules.map(
          ({ name, version, via, dev }) =>
            `  ${name}@${version}: ${via.join(" > ")}${dev ? " (development dependency, not packaged)" : ""}`
        )
      ].join("\n")
    );
    return modules;
  }

  /**
   * Precompute `.webda/boot-cache.json` for the current application and deployment so cold boots skip
   * module discovery, manifest merging, and unused-modda imports.
   *
   * @param clear - remove any existing boot cache instead of writing one
   * @returns summary of active moddas cached, or undefined when cleared
   */
  @Command("config boot-cache", {
    description: "Precompute .webda/boot-cache.json to accelerate application cold boot",
    phase: "application"
  })
  static async precomputeBootCache(
    clear?: boolean
  ): Promise<{ activeModdas: number; totalModdas: number } | undefined> {
    const app = useApplication() as {
      applicationPath: string;
      buildBootCache?: () => Promise<BootCacheSnapshot>;
    };
    if (clear) {
      clearBootCache(app.applicationPath);
      useOutput(`Removed ${BOOT_CACHE_FILE}`);
      return undefined;
    }
    if (typeof app.buildBootCache !== "function") {
      useOutput("Application is already packaged with precomputed boot metadata.");
      return undefined;
    }
    const snapshot = await app.buildBootCache();
    const activeModdas = snapshot.meta.activeModdas?.length ?? 0;
    const totalModdas = Object.keys(snapshot.configuration.cachedModules.moddas).length;
    useOutput(
      `Wrote ${BOOT_CACHE_FILE} (${activeModdas}/${totalModdas} active moddas, ${snapshot.inputs.length} watched inputs)`
    );
    return { activeModdas, totalModdas };
  }
}

export { ConfigurationService };
export type { ConfigurationProvider };
