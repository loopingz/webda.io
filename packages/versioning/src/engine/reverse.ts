import { deltaBudgetOf, type VersioningConfig } from "../config.js";
import { DELTA_LEVELS } from "../limits.js";
import { lineReverse } from "../strings/line-diff.js";
import type { Delta, Path, UnifiedDiff } from "../types.js";
import { createPatcher } from "./arrays.js";
import { checkHunkMap, checkOps, isTextsFirst } from "./check-delta.js";

/**
 * Reverse a delta so it can be applied to `b` to recover `a` (i.e., undo the patch).
 * @param delta - the delta produced by `diff(a, b)`
 * @param cfg - optional versioning config, for its limits
 * @returns a new `Delta` that, when applied to `b`, produces `a`
 */
export function reverse(delta: Delta, cfg: VersioningConfig = {}): Delta {
  const budget = deltaBudgetOf(cfg);
  budget.measure(delta, DELTA_LEVELS);
  const textsFirst = isTextsFirst(delta);
  if (delta.ops !== undefined) checkOps(delta.ops, budget);
  const reversedOps = delta.ops ? createPatcher().reverse(delta.ops) : undefined;
  let reversedHunks: Record<Path, UnifiedDiff> | undefined;
  if (delta.stringHunks !== undefined) {
    checkHunkMap(delta.stringHunks);
    reversedHunks = {};
    for (const [path, hunks] of Object.entries(delta.stringHunks)) {
      reversedHunks[path] = lineReverse(hunks);
    }
  }
  return {
    __versioning: 1,
    ...(reversedOps !== undefined ? { ops: reversedOps } : {}),
    ...(reversedHunks ? { stringHunks: reversedHunks } : {}),
    // The last changes are undone first: an item put back as a whole already has its former texts
    ...(reversedOps !== undefined && reversedHunks && !textsFirst ? { textsFirst: true as const } : {})
  };
}
