import { deltaBudgetOf, type VersioningConfig } from "../config.js";
import { DELTA_LEVELS, type VersioningBudget } from "../limits.js";
import type { Delta, Path } from "../types.js";
import { lineApply } from "../strings/line-diff.js";
import { VersioningError } from "../errors.js";
import { createPatcher } from "./arrays.js";
import { checkHunkMap, checkOps, isTextsFirst } from "./check-delta.js";
import { escapeReservedKeys, unescapeReservedKeys } from "./reserved-keys.js";

/**
 * Unescape a JSON Pointer path segment per RFC 6901 (`~1` → `/`, `~0` → `~`).
 * @param segment - the escaped path segment to unescape
 * @returns the raw key string
 */
function unescapePointer(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Set a value at a JSON Pointer `path` inside `root`, mutating `root` in place.
 * @param root - the root object to mutate
 * @param path - JSON Pointer path (e.g. `/foo/bar`)
 * @param value - the value to write at the path
 * @returns `root` after mutation
 */
function setAtPointerMut(root: unknown, path: Path, value: unknown): unknown {
  if (path === "") return value;
  const parts = path.slice(1).split("/").map(unescapePointer);
  let cursor: any = root;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cursor === null || typeof cursor !== "object" || !Object.hasOwn(cursor, parts[i])) {
      throw new VersioningError("BAD_FORMAT", "patch: path must traverse own object properties", path);
    }
    cursor = cursor[parts[i]];
  }
  if (cursor === null || typeof cursor !== "object") {
    throw new VersioningError("BAD_FORMAT", "patch: path parent must be an object", path);
  }
  // Define an own data property: assigning `__proto__` would invoke its inherited setter.
  Object.defineProperty(cursor, parts[parts.length - 1], {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
  return root;
}

/**
 * Return a deep clone of `root` with `value` written at the JSON Pointer `path`.
 * @param root - the root object to clone and write into
 * @param path - JSON Pointer path (e.g. `/foo/bar`); empty string replaces root
 * @param value - the value to write at the path
 * @returns a new deep clone of `root` with the value set
 */
export function setAtPointer(root: unknown, path: Path, value: unknown): unknown {
  if (path === "") return value;
  return setAtPointerMut(structuredClone(root), path, value);
}

/**
 * Read the value at the JSON Pointer `path` inside `root`.
 * @param root - the root object to traverse
 * @param path - JSON Pointer path (e.g. `/foo/bar`); empty string returns `root`
 * @returns the value at the path, or `undefined` if any segment is missing
 */
export function getAtPointer(root: unknown, path: Path): unknown {
  if (path === "") return root;
  const parts = path.slice(1).split("/").map(unescapePointer);
  let cursor: any = root;
  for (const p of parts) {
    if (cursor == null || !Object.hasOwn(cursor, p)) return undefined;
    cursor = cursor[p];
  }
  return cursor;
}

/**
 * Apply the changes of the texts of a document
 * @param document - the document, left as it is
 * @param stringHunks - the hunks of each text, by path
 * @param budget - bounds the work
 * @returns the changed document
 */
function applyHunks(document: unknown, stringHunks: Delta["stringHunks"], budget: VersioningBudget): unknown {
  if (stringHunks === undefined) return document;
  checkHunkMap(stringHunks);
  // Clone once before the loop; subsequent per-hunk writes mutate in place.
  let result = structuredClone(document);
  for (const [path, hunks] of Object.entries(stringHunks)) {
    const base = getAtPointer(result, path);
    if (typeof base !== "string") {
      throw new VersioningError("STRATEGY_MISMATCH", `patch: expected string at ${path}, got ${typeof base}`, path);
    }
    result = setAtPointerMut(result, path, lineApply(base, hunks, budget, path));
  }
  return result;
}

/**
 * Apply a `Delta` to a value, producing the patched result.
 *
 * Its shape and its ranges are checked against the value before it is applied: the result is never larger than the value
 * and the delta together. For a delta sent by a client, give `limits` or a `budget` to bound its size too: without them
 * whatever `diff()` produced is accepted.
 * @param a - the base value to patch
 * @param delta - the delta produced by `diff(a, b)`
 * @param cfg - optional versioning config, for its limits
 * @returns the patched value equivalent to the original `b`
 * @throws VersioningError BAD_FORMAT for a delta `diff()` cannot have produced, STRATEGY_MISMATCH for one made for
 * another value, LIMIT_EXCEEDED for a value or a delta over the limits
 */
export function patch<T>(a: T, delta: Delta, cfg: VersioningConfig = {}): T {
  if (delta?.__versioning !== 1) {
    throw new VersioningError("BAD_FORMAT", `unsupported delta format version`);
  }
  const budget = deltaBudgetOf(cfg);
  budget.measure(a);
  budget.measure(delta, DELTA_LEVELS);
  const { ops, stringHunks } = delta;
  let result: unknown = a;
  const textsFirst = isTextsFirst(delta);
  if (textsFirst) result = applyHunks(result, stringHunks, budget);
  if (ops !== undefined) {
    // escapeReservedKeys returns a copy, so `a` is not mutated
    const target = escapeReservedKeys(result);
    checkOps(ops, budget, { value: target });
    result = unescapeReservedKeys(createPatcher().patch(target, ops));
  }
  if (!textsFirst) result = applyHunks(result, stringHunks, budget);
  return result as T;
}
