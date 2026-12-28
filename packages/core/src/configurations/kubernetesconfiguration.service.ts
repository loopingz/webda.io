import * as fs from "fs";
import * as path from "path";
import * as WebdaError from "../errors/errors.js";
import { FileUtils } from "@webda/utils";
import { ConfigurationService, ConfigurationServiceParameters } from "./configuration.service.js";
import { useApplication } from "../application/hooks.js";

/**
 * Parameters for KubernetesConfigurationService
 * Throw error if default is set
 */
export class KubernetesConfigurationParameters extends ConfigurationServiceParameters {
  /**
   * Load parameters, rejecting any default configuration since Kubernetes sources are required
   * @param params - the service parameters
   * @returns the result
   */
  load(params: any) {
    super.load(params);
    if (
      Object.keys(params.default?.services || {}).length ||
      Object.keys(params.default?.application || {}).length ||
      Object.keys(params.default?.parameters || {}).length
    ) {
      throw new WebdaError.CodeError(
        "KUBE_CONFIGURATION_NO_DEFAULT",
        `KubernetesConfigurationService does not support default configuration ${params.default}`
      );
    }
    return this;
  }
}
/**
 * Allow for dynamic configuration from ConfigMap or Secrets
 *
 * Read a ConfigMap from Kubernetes and auto-update
 * @WebdaModda
 */
export class KubernetesConfigurationService<
  // TODO Cannot use Omit here because of @webda/compiler neither a Type due to its limitation
  T extends KubernetesConfigurationParameters = KubernetesConfigurationParameters
> extends ConfigurationService<T> {
  /**
   * Source paths
   */
  sourcePaths: Record<string, string> = {};
  /**
   * Watched files and their listeners
   */
  protected watched: { path: string; callback: () => void; listener: () => void }[] = [];

  /**
   * Resolve the Kubernetes-mounted file path for a configuration source
   * @param id - the identifier
   * @returns the result string
   */
  getFilePath(id: string): string {
    this.sourcePaths[id] ??= useApplication().getPath(id);
    if (!fs.existsSync(this.sourcePaths[id])) {
      throw new WebdaError.CodeError(
        "KUBE_CONFIGURATION_SOURCE_MISSING",
        `Kubernetes configuration source not found: ${this.sourcePaths[id]}`
      );
    }
    return this.sourcePaths[id];
  }

  /**
   * Check if the configuration can be triggered
   * @param id - the identifier
   * @param callback - the callback function
   * @returns true if the condition is met
   */
  canTriggerConfiguration(id: string, callback: () => void): boolean {
    this.sourcePaths[id] ??= this.getFilePath(id);
    if (!fs.existsSync(this.sourcePaths[id])) {
      throw new WebdaError.CodeError(
        "KUBE_CONFIGURATION_SOURCE_MISSING",
        `Kubernetes configuration source not found: ${this.sourcePaths[id]}`
      );
    }
    const file = path.join(this.sourcePaths[id], "..data");
    if (!this.watched.some(watched => watched.path === file && watched.callback === callback)) {
      const listener = () => {
        this.log("DEBUG", "Configuration source changed", id, this.sourcePaths[id]);
        callback();
      };
      fs.watchFile(file, { interval: 500 }, listener);
      this.watched.push({ path: file, callback, listener });
    }
    return true;
  }

  /**
   * Stop watching the configuration sources
   * @override
   */
  async stop(): Promise<void> {
    this.watched.forEach(({ path: file, listener }) => fs.unwatchFile(file, listener));
    this.watched = [];
    return super.stop();
  }

  /**
   * Load configuration from a ConfigMap or a Secret
   * @override
   */
  async getConfiguration(id: string): Promise<{ [key: string]: any }> {
    this.sourcePaths[id] ??= this.getFilePath(id);
    const found = fs
      .readdirSync(this.sourcePaths[id])
      .filter(f => !f.startsWith(".") && f.match(/webda\.(jsonc?|ya?ml)$/i))
      .pop();
    if (!found) {
      throw new WebdaError.CodeError(
        "KUBE_CONFIGURATION_SOURCE_INVALID",
        `Kubernetes configuration source not valid: ${this.sourcePaths[id]}`
      );
    }
    return FileUtils.load(path.join(this.sourcePaths[id], found));
  }
}
