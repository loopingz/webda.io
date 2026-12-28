import { create as createJdp } from "jsondiffpatch";
import { VersioningError } from "../errors.js";
import type { Path } from "../types.js";

/**
 * Key of an array delta: the index of an item, after `_` when it is an index of the original array
 */
const ARRAY_KEY = /^(_?)(0|[1-9]\d{0,14})$/;

/**
 * Changes of an array, each list sorted by index
 */
export type ArrayChanges = {
  /** Items taken out: their index before the change, and the one after it for a moved item */
  removed: { from: number; to?: number }[];
  /** Items put in: their index after the change, with their value or the index of the moved item */
  inserted: { to: number; value?: unknown; from?: number }[];
  /** Changes inside an item, by its index after the change */
  nested: { index: number; change: unknown }[];
};

/**
 * Refuse a delta
 * @param path - where in the document
 * @param reason - what is wrong
 */
export function badFormat(path: Path, reason: string): never {
  throw new VersioningError("BAD_FORMAT", `delta: ${reason} at ${path || "the root"}`, path);
}

/**
 * Refuse a delta made for another document
 * @param path - where in the document
 * @param reason - what is wrong
 */
export function mismatch(path: Path, reason: string): never {
  throw new VersioningError("STRATEGY_MISMATCH", `delta: ${reason} at ${path || "the root"}`, path);
}

/**
 * Whether a change removes a value
 * @param change - the change
 * @returns true for `[removed, 0, 0]`
 */
function isRemoval(change: unknown): boolean {
  return Array.isArray(change) && change.length === 3 && change[1] === 0 && change[2] === 0;
}

/**
 * Sort the changes of an array delta
 * @param delta - the delta of the array
 * @param path - where in the document
 * @returns the changes
 * @throws VersioningError BAD_FORMAT for a form `diff()` does not produce
 */
export function readArrayDelta(delta: Record<string, unknown>, path: Path = ""): ArrayChanges {
  const changes: ArrayChanges = { removed: [], inserted: [], nested: [] };
  for (const key of Object.keys(delta)) {
    if (key === "_t") continue;
    const [, original, digits] = ARRAY_KEY.exec(key) ?? badFormat(path, "invalid index");
    const index = Number(digits);
    const change = delta[key];
    if (original) {
      if (isRemoval(change)) {
        changes.removed.push({ from: index });
      } else if (
        Array.isArray(change) &&
        change.length === 3 &&
        change[2] === 3 &&
        Number.isSafeInteger(change[1]) &&
        change[1] >= 0
      ) {
        changes.removed.push({ from: index, to: change[1] });
        changes.inserted.push({ to: change[1], from: index });
      } else {
        badFormat(`${path}/${index}`, "expected a removal or a move");
      }
    } else if (Array.isArray(change) && change.length === 1) {
      changes.inserted.push({ to: index, value: change[0] });
    } else if (isRemoval(change)) {
      badFormat(`${path}/${index}`, "removal without its original index");
    } else {
      changes.nested.push({ index, change });
    }
  }
  changes.removed.sort((a, b) => a.from - b.from);
  changes.inserted.sort((a, b) => a.to - b.to);
  changes.nested.sort((a, b) => a.index - b.index);
  changes.inserted.forEach(({ to }, i) => {
    if (i > 0 && changes.inserted[i - 1].to === to) badFormat(`${path}/${to}`, "two items at the same index");
  });
  return changes;
}

/**
 * Take out and put in the items of an array, in one pass
 * @param items - the array, left as it is
 * @param changes - its changes; the ones inside an item are not applied
 * @param path - where in the document
 * @returns the new array
 * @throws VersioningError STRATEGY_MISMATCH for an index outside the array
 */
export function moveItems(items: unknown[], changes: ArrayChanges, path: Path = ""): unknown[] {
  const { removed, inserted, nested } = changes;
  const last = removed[removed.length - 1];
  if (last && last.from >= items.length) mismatch(`${path}/${last.from}`, "no such item");
  const out: unknown[] = [];
  let next = 0;
  let skipped = 0;
  /**
   * Copy the items that stay, until the new array has a length
   * @param length - the length
   */
  const keep = (length: number) => {
    for (; next < items.length && out.length < length; next++) {
      if (removed[skipped]?.from === next) skipped++;
      else out.push(items[next]);
    }
  };
  for (const { to, value, from } of inserted) {
    keep(to);
    if (out.length < to) mismatch(`${path}/${to}`, "index outside the array");
    out.push(from === undefined ? value : items[from]);
  }
  keep(Infinity);
  const deepest = nested[nested.length - 1];
  if (deepest && deepest.index >= out.length) mismatch(`${path}/${deepest.index}`, "no such item");
  return out;
}

/**
 * Find the index each changed item had before the change
 * @param changes - the changes of the array
 * @returns the index before the change by index after it, for the items with a change inside
 */
function originalIndexes(changes: ArrayChanges): Map<number, number> {
  const { removed, inserted, nested } = changes;
  const indexes = new Map<number, number>();
  let before = 0;
  let skipped = 0;
  for (const { index } of nested) {
    while (before < inserted.length && inserted[before].to < index) before++;
    const from = inserted[before]?.to === index ? inserted[before].from : undefined;
    if (from !== undefined) {
      indexes.set(index, from);
      continue;
    }
    // Among the items that stay it has the same rank on both sides
    const rank = index - before;
    while (skipped < removed.length && removed[skipped].from <= rank + skipped) skipped++;
    indexes.set(index, rank + skipped);
  }
  return indexes;
}

/**
 * Create the jsondiffpatch instance that applies and reverses deltas
 *
 * Its own array filters take a time that grows with the square of the number of changes, and lose the place of an item
 * changed next to others added and removed: they are replaced.
 * @returns the instance
 */
export function createPatcher(): ReturnType<typeof createJdp> {
  const jdp = createJdp({});
  const patchArray = (context: any): void => {
    // The filters before this one have settled every other change
    const changes = readArrayDelta(context.delta);
    context.left = moveItems(context.left, changes);
    for (const { index, change } of changes.nested) {
      context.push(new context.constructor(context.left[index], change), index);
    }
    if (changes.nested.length === 0) context.setResult(context.left);
    context.exit();
  };
  patchArray.filterName = "arrays";
  jdp.processor.pipes.patch.replace("arrays", patchArray);
  const collectReversed = (context: any): void => {
    if (!context.children || context.delta._t !== "a") return;
    const indexes = originalIndexes(readArrayDelta(context.delta));
    const delta: Record<string, unknown> = { _t: "a" };
    for (const { newName, childName, result } of context.children) {
      // A move names itself, `_1` is put back at 1, and what is left was added
      const added = () => indexes.get(Number(childName)) ?? `_${childName}`;
      delta[newName ?? (childName[0] === "_" ? childName.slice(1) : added())] = result;
    }
    context.setResult(delta).exit();
  };
  collectReversed.filterName = "arraysCollectChildren";
  jdp.processor.pipes.reverse.replace("arraysCollectChildren", collectReversed);
  return jdp;
}
