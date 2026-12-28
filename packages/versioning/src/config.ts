import { VersioningBudget, type VersioningLimits } from "./limits.js";
import type { Path, Strategy } from "./types.js";

/**
 * Versioning config type definition
 */
export type VersioningConfig = {
  /**
   * Per-path string strategy override. Keys are exact JSON Pointers in v1
   * (no wildcards). Paths not listed use the default auto-detection rule.
   */
  stringStrategy?: Record<Path, Strategy>;
  /** Per-path array identity key (like jsondiffpatch's objectHash). */
  arrayId?: Record<Path, string>;
  /** Strings longer than this with `\n` → `"line"`. Default: any `\n` triggers `"line"`. */
  multilineThreshold?: number;
  /** Limits of the work of each call, the default ones otherwise. */
  limits?: Partial<VersioningLimits>;
  /** Budget shared with other calls, used in place of `limits`. */
  budget?: VersioningBudget;
};

/**
 * Budget of a call
 * @param cfg - the config of the call
 * @returns the shared budget when the config has one, a new one otherwise
 */
export function budgetOf(cfg: VersioningConfig): VersioningBudget {
  return cfg.budget ?? new VersioningBudget(cfg.limits);
}

/**
 * Budget of a call that applies or reverses a delta
 *
 * A delta can be larger than each of the documents `diff()` accepted: its size has a limit only when the config gives one.
 * @param cfg - the config of the call
 * @returns the shared budget when the config has one, a new one otherwise
 */
export function deltaBudgetOf(cfg: VersioningConfig): VersioningBudget {
  return cfg.budget ?? new VersioningBudget({ maxSize: Infinity, ...cfg.limits });
}

export const DEFAULT_CONFIG: Required<Pick<VersioningConfig, "stringStrategy" | "arrayId">> = {
  stringStrategy: {},
  arrayId: {}
};
