import { budgetOf, type VersioningConfig } from "../config.js";
import type { VersioningBudget } from "../limits.js";
import type { Conflict, MergeResult, Path } from "../types.js";
import { chooseStrategy } from "../strings/strategy.js";
import { lineDiff } from "../strings/line-diff.js";
import { lineMerge3 } from "../strings/line-merge.js";

/**
 * Return `true` when `v` is a non-null, non-array plain object.
 * @param v - value to test
 * @returns `true` if `v` is a plain object
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Escape a single path segment for use in a JSON Pointer (RFC 6901).
 * @param k - the raw key to escape
 * @returns the escaped key
 */
function escapeSeg(k: string): string {
  return k.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * Deep structural equality check using `Object.is` for scalar comparisons
 * (handles NaN and -0 correctly).
 * @param a - first value
 * @param b - second value
 * @param budget - what is left to the merge
 * @returns `true` when `a` and `b` are deeply equal
 */
function deepEqual(a: unknown, b: unknown, budget: VersioningBudget): boolean {
  // Run again on the content of an object at each of its levels
  budget.read(typeof a === "string" ? 16 + a.length : 16);
  // Object.is handles NaN (so NaN ≡ NaN) and distinguishes -0 from 0.
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i], budget)) return false;
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    if (ka.length !== Object.keys(b as object).length) return false;
    for (const k of ka) {
      if (!Object.hasOwn(b as object, k)) return false;
      if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], budget)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Look up the configured array identity key for `path` in `cfg.arrayId`.
 * @param path - JSON Pointer path of the array
 * @param cfg - versioning config containing the `arrayId` map
 * @returns the id key string, or `undefined` when not configured
 */
function arrayIdFor(path: Path, cfg: VersioningConfig): string | undefined {
  return cfg.arrayId?.[path];
}

/**
 * Recursively merge three values at `path`, appending any conflicts to `conflicts`.
 * @param base - common ancestor value
 * @param ours - our local value
 * @param theirs - their remote value
 * @param path - JSON Pointer path of the current node (used in conflict records)
 * @param conflicts - mutable array accumulating conflicts found during the merge
 * @param cfg - versioning config (string strategies, arrayId, etc.)
 * @param budget - what is left to the merge
 * @returns the merged value (may be `ours` when a conflict is recorded)
 */
function mergeAt(
  base: unknown,
  ours: unknown,
  theirs: unknown,
  path: Path,
  conflicts: Conflict[],
  cfg: VersioningConfig,
  budget: VersioningBudget
): unknown {
  const oursChanged = !deepEqual(base, ours, budget);
  const theirsChanged = !deepEqual(base, theirs, budget);

  if (!oursChanged && !theirsChanged) return base;
  if (oursChanged && !theirsChanged) return ours;
  if (!oursChanged && theirsChanged) return theirs;
  // Both changed.
  if (deepEqual(ours, theirs, budget)) return ours;

  // String-on-string with both sides changed differently: line strategy may apply.
  // Probe `base` for strategy selection so the decision is symmetric — swapping
  // ours/theirs must produce the same strategy. `lineMerge3` uses ours at
  // conflict sites, which is a separate "default resolution" policy.
  if (typeof base === "string" && typeof ours === "string" && typeof theirs === "string") {
    const strategy = chooseStrategy(path, base, cfg);
    if (strategy === "line") {
      const lm = lineMerge3(base, ours, theirs, budget);
      if (lm.clean) return lm.merged;
      conflicts.push({
        path,
        kind: "line",
        base,
        ours,
        theirs,
        hunks: {
          ours: lineDiff(base, ours, budget),
          theirs: lineDiff(base, theirs, budget)
        }
      });
      return lm.merged;
    }
    // "replace" strategy: fall through to the generic scalar-conflict path below.
  }

  if (Array.isArray(base) && Array.isArray(ours) && Array.isArray(theirs)) {
    const idKey = arrayIdFor(path, cfg);
    if (idKey) {
      return mergeArraysById(base, ours, theirs, path, idKey, conflicts, cfg, budget);
    }
    // No arrayId → fall through to whole-value conflict (existing behavior).
    conflicts.push({ path, kind: "value", base, ours, theirs });
    return ours;
  }

  // Both are objects — recurse key-wise.
  if (isPlainObject(base) && isPlainObject(ours) && isPlainObject(theirs)) {
    const out: Record<string, unknown> = {};
    const allKeys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
    for (const k of allKeys) {
      // Never merged, so never a conflict: see `withoutUnsafeKeys`
      if (isUnsafeKey(k)) {
        continue;
      }
      const childPath = `${path}/${escapeSeg(k)}`;
      // Own keys: every object inherits `toString`, `constructor`..., a document holds them only as its own
      const inBase = Object.hasOwn(base, k);
      const inOurs = Object.hasOwn(ours, k);
      const inTheirs = Object.hasOwn(theirs, k);

      if (inBase && !inOurs && inTheirs && !deepEqual(base[k], theirs[k], budget)) {
        conflicts.push({
          path: childPath,
          kind: "delete-modify",
          base: base[k],
          ours: undefined,
          theirs: theirs[k]
        });
        out[k] = theirs[k]; // default: keep theirs' modification
        continue;
      }
      if (inBase && inOurs && !inTheirs && !deepEqual(base[k], ours[k], budget)) {
        conflicts.push({
          path: childPath,
          kind: "delete-modify",
          base: base[k],
          ours: ours[k],
          theirs: undefined
        });
        out[k] = ours[k];
        continue;
      }

      const merged = mergeAt(
        inBase ? base[k] : undefined,
        inOurs ? ours[k] : undefined,
        inTheirs ? theirs[k] : undefined,
        childPath,
        conflicts,
        cfg,
        budget
      );
      if (!inOurs && !inTheirs && merged === undefined) continue;
      out[k] = merged;
    }
    return out;
  }

  // Scalar, array, or type-mismatch conflict. Arrays will be replaced by id-keyed
  // merge in Task 10; for now they produce a whole-value conflict.
  conflicts.push({ path, kind: "value", base, ours, theirs });
  return ours;
}

/**
 * Merge three arrays using per-element identity matching via `idKey`.
 * @param base - common ancestor array
 * @param ours - our local array
 * @param theirs - their remote array
 * @param path - JSON Pointer path of the array (used in conflict records)
 * @param idKey - object property name used as stable element identity
 * @param conflicts - mutable array accumulating conflicts found during the merge
 * @param cfg - versioning config passed through to recursive `mergeAt` calls
 * @param budget - what is left to the merge
 * @returns the merged array
 */
function mergeArraysById(
  base: unknown[],
  ours: unknown[],
  theirs: unknown[],
  path: Path,
  idKey: string,
  conflicts: Conflict[],
  cfg: VersioningConfig,
  budget: VersioningBudget
): unknown[] {
  const byId = (arr: unknown[]): Map<string, unknown> => {
    const m = new Map<string, unknown>();
    for (const item of arr) {
      if (item != null && typeof item === "object" && Object.hasOwn(item, idKey)) {
        const idVal = (item as Record<string, unknown>)[idKey];
        m.set(String(idVal), item);
      }
    }
    return m;
  };

  const mB = byId(base);
  const mO = byId(ours);
  const mT = byId(theirs);

  // Callers guarantee one item per id within an array; within this function
  // that means `byId` may silently overwrite duplicates. Items lacking the
  // idKey or non-object primitives are skipped by byId — same caller contract.

  // Preserve ours' order, then theirs' new ids, then base-only ids.
  // Base-only ids surface "deleted by both" cases so the corresponding
  // branch below is reachable and documentable.
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };
  for (const id of mO.keys()) push(id);
  for (const id of mT.keys()) push(id);
  for (const id of mB.keys()) push(id);

  const out: unknown[] = [];
  for (const id of orderedIds) {
    const childPath = `${path}/${escapeSeg(id)}`;
    const inB = mB.has(id);
    const inO = mO.has(id);
    const inT = mT.has(id);

    if (inB && !inO && inT && !deepEqual(mB.get(id), mT.get(id), budget)) {
      conflicts.push({
        path: childPath,
        kind: "delete-modify",
        base: mB.get(id),
        ours: undefined,
        theirs: mT.get(id)
      });
      out.push(mT.get(id));
      continue;
    }
    if (inB && inO && !inT && !deepEqual(mB.get(id), mO.get(id), budget)) {
      conflicts.push({
        path: childPath,
        kind: "delete-modify",
        base: mB.get(id),
        ours: mO.get(id),
        theirs: undefined
      });
      out.push(mO.get(id));
      continue;
    }
    if (inB && !inO && !inT) continue; // deleted by both
    if (inB && !inO && inT && deepEqual(mB.get(id), mT.get(id), budget)) continue; // theirs kept unchanged, ours deleted → apply ours' deletion
    if (inB && inO && !inT && deepEqual(mB.get(id), mO.get(id), budget)) continue; // ours kept unchanged, theirs deleted → apply theirs' deletion
    if (!inO && inT) {
      out.push(mT.get(id));
      continue;
    }
    if (inO && !inT) {
      out.push(mO.get(id));
      continue;
    }
    if (inO && inT) {
      const merged = mergeAt(inB ? mB.get(id) : undefined, mO.get(id), mT.get(id), childPath, conflicts, cfg, budget);
      out.push(merged);
    }
  }
  return out;
}

/**
 * Whether a merged document may not hold this key: it shadows a member of `Object.prototype` (`__proto__`,
 * `constructor`, `toString`, `valueOf`, `hasOwnProperty`...) or is `prototype`. An object holding one no longer
 * converts to a string or answers `hasOwnProperty()` for whoever reads the merged document, and no document
 * should hold one: the framework refuses them in client input.
 * @param key - the key
 * @returns true when the key is left out
 */
function isUnsafeKey(key: string): boolean {
  return key === "prototype" || key in Object.prototype;
}

/**
 * Remove the unsafe keys of a merged value, at any depth: a side taken as a whole (only one side changed) is not
 * walked key by key by the merge.
 * @param value - the merged value
 * @returns the value itself when it holds no such key, a copy without them otherwise
 */
function withoutUnsafeKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(withoutUnsafeKeys);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  // Only the objects of a document: a Date or any other instance is kept as it is
  const proto = isPlainObject(value) ? Object.getPrototypeOf(value) : undefined;
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isUnsafeKey(key)) {
      changed = true;
      continue;
    }
    const cleaned = withoutUnsafeKeys(item);
    changed ||= cleaned !== item;
    entries.push([key, cleaned]);
  }
  return changed ? Object.fromEntries(entries) : value;
}

/**
 * Perform a 3-way merge of `base`, `ours`, and `theirs`.
 *
 * The work is bounded (see `VersioningLimits`): past the limit, a text changed on both sides is one conflict, from its
 * first changed line to its last one.
 * @param base - common ancestor value
 * @param ours - our local value
 * @param theirs - their remote value
 * @param cfg - optional versioning config (string strategies, arrayId, etc.)
 * @returns a `MergeResult` with the merged value, any conflicts, and a `clean` flag
 * @throws VersioningError LIMIT_EXCEEDED for documents over the limits
 */
export function merge3<T>(base: T, ours: T, theirs: T, cfg: VersioningConfig = {}): MergeResult<T> {
  const conflicts: Conflict[] = [];
  const budget = budgetOf(cfg);
  for (const value of [base, ours, theirs]) budget.measure(value);
  const merged = withoutUnsafeKeys(mergeAt(base, ours, theirs, "", conflicts, cfg, budget)) as T;
  return {
    merged,
    conflicts,
    clean: conflicts.length === 0
  };
}
