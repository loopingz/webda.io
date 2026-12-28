import { deepmerge, deepmergeCustom } from "deepmerge-ts";
import { copyConfiguration } from "./configurationobject.js";

const replaceArrays = deepmergeCustom({ mergeArrays: false });

/**
 * Deep merge configurations, the last one wins: objects are merged and arrays concatenated
 *
 * The result is the same for a JSON and a YAML file: `deepmerge` alone replaces the maps of a YAML file.
 *
 * @param layers - the configurations, from the base to the most specific
 * @returns the merged configuration
 */
export function mergeConfigurations(...layers: any[]): any {
  return deepmerge(...layers.map(copyConfiguration));
}

/**
 * Deep merge configurations as {@link mergeConfigurations}, with arrays replaced instead of concatenated
 *
 * @param layers - the configurations, from the base to the most specific
 * @returns the merged configuration
 */
export function overrideConfiguration(...layers: any[]): any {
  return replaceArrays(...layers.map(copyConfiguration));
}
