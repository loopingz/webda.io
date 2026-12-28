import { existsSync, unwatchFile, watchFile } from "fs";
import * as WebdaError from "../errors/errors.js";
import { FileUtils } from "@webda/utils";
import { ConfigurationService, ConfigurationServiceParameters } from "./configuration.service.js";
import { useApplication } from "../application/hooks.js";

/**
 * Allow for dynamic configuration from a file
 * @WebdaModda Webda/FileConfiguration
 */
export class FileConfigurationService<
  T extends ConfigurationServiceParameters = ConfigurationServiceParameters
> extends ConfigurationService<T> {
  /**
   * Source paths
   */
  sourcePaths: Record<string, string> = {};
  /**
   * Files watched for changes, with their listener
   */
  protected watched: { path: string; callback: () => void }[] = [];

  /**
   * Resolve the file path for a given configuration source id, creating it from the configured `default` if missing
   * @param id - the identifier
   * @returns the result string
   */
  getFilePath(id: string): string {
    // Allow .jsonc, .yaml, .yml, .json
    if (/\.(jsonc?|ya?ml)$/.test(id)) {
      this.sourcePaths[id] = useApplication().getPath(id);
    } else {
      try {
        this.sourcePaths[id] = FileUtils.getConfigurationFile(useApplication().getPath(id));
        this.log("DEBUG", `Using configuration file ${this.sourcePaths[id]}`);
      } catch (error) {
        // Default to yaml in case we create based on default value
        this.sourcePaths[id] = useApplication().getPath(id + ".yaml");
        this.log("DEBUG", `Using configuration file ${this.sourcePaths[id]} (defaulted to .yaml extension)`);
      }
    }
    if (!existsSync(this.sourcePaths[id])) {
      const { services, parameters } = this.parameters.default ?? {};
      if (!Object.keys(services ?? {}).length && !Object.keys(parameters ?? {}).length) {
        throw new WebdaError.CodeError(
          "FILE_CONFIGURATION_SOURCE_MISSING",
          `Configuration file not found: ${this.sourcePaths[id]}. Create it, or set the 'default' it is created from`
        );
      } else {
        this.log("WARN", `Configuration file not found: ${this.sourcePaths[id]} is created from the 'default'`);
        FileUtils.save(this.parameters.default, this.sourcePaths[id]);
      }
    }
    return this.sourcePaths[id];
  }

  /**
   * Watch the configuration file for changes and trigger the callback when modified
   * @param id - the identifier
   * @param callback - the callback function
   * @param defaultValue - the default value
   * @returns the result
   */
  canTriggerConfiguration(id: string, callback: () => void, defaultValue?: any): boolean {
    this.sourcePaths[id] ??= this.getFilePath(id);
    const path = this.sourcePaths[id];
    if (!this.watched.some(watched => watched.path === path && watched.callback === callback)) {
      watchFile(path, callback);
      this.watched.push({ path, callback });
    }
    return true;
  }

  /**
   * Stop watching the configuration files
   * @override
   */
  async stop(): Promise<void> {
    this.watched.forEach(({ path, callback }) => unwatchFile(path, callback));
    this.watched = [];
    return super.stop();
  }

  /**
   * Load the JSON from source defined file
   * @override
   */
  getConfiguration(id: string): Promise<{ [key: string]: any }> {
    this.sourcePaths[id] ??= this.getFilePath(id);
    return FileUtils.load(this.sourcePaths[id]);
  }
}
