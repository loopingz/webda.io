import type { VersioningBudget } from "../limits.js";
import type { Path } from "../types.js";
import { VersioningError } from "../errors.js";

/**
 * Key of an array delta: the index of an item, after `_` when it is an index of the original array
 */
const ARRAY_KEY = /^(_?)(0|[1-9]\d{0,14})$/;

/**
 * Items moved by a splice in the time of one step
 */
const SPLICE = 1024;

/**
 * Whether a value is an object with keys
 * @param value - the value
 * @returns false for null and arrays
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Refuse a delta
 * @param path - where in the document
 * @param reason - what is wrong
 */
function badFormat(path: Path, reason: string): never {
  throw new VersioningError("BAD_FORMAT", `delta: ${reason} at ${path || "the root"}`, path);
}

/**
 * Refuse a delta made for another document
 * @param path - where in the document
 * @param reason - what is wrong
 */
function mismatch(path: Path, reason: string): never {
  throw new VersioningError("STRATEGY_MISMATCH", `delta: ${reason} at ${path || "the root"}`, path);
}

/**
 * Check the structural part of a delta before jsondiffpatch applies or reverses it
 *
 * jsondiffpatch trusts its input: it never ends on a text where it expects an object. Only the forms `diff()`
 * produces are accepted.
 * @param delta - the delta
 * @param budget - what is left to the call
 * @param target - the value it applies to; absent, only the form is checked
 * @param target.value - the value
 * @param path - where in the document
 */
export function checkOps(delta: unknown, budget: VersioningBudget, target?: { value: unknown }, path: Path = ""): void {
  if (Array.isArray(delta)) {
    // [added], [before, after] or [removed, 0, 0]
    if (delta.length === 1 || delta.length === 2 || (delta.length === 3 && delta[1] === 0 && delta[2] === 0)) return;
    badFormat(path, "unknown change");
  }
  if (!isObject(delta)) {
    badFormat(path, "expected a change");
  }
  if (Object.hasOwn(delta, "_t")) {
    checkArrayOps(delta, budget, target, path);
    return;
  }
  if (target && !isObject(target.value)) {
    mismatch(path, "expected an object");
  }
  for (const [key, change] of Object.entries(delta)) {
    const object = target?.value as Record<string, unknown> | undefined;
    const child = target && { value: Object.hasOwn(object!, key) ? object![key] : undefined };
    checkOps(change, budget, child, `${path}/${key}`);
  }
}

/**
 * Check the changes of an array: every index within the array it applies to
 * @param delta - the delta of the array
 * @param budget - what is left to the call
 * @param target - the array it applies to; absent, only the form is checked
 * @param path - where in the document
 */
function checkArrayOps(
  delta: Record<string, unknown>,
  budget: VersioningBudget,
  target: { value: unknown } | undefined,
  path: Path
): void {
  if (delta._t !== "a") badFormat(path, "unknown kind of change");
  if (target && !Array.isArray(target.value)) mismatch(path, "expected an array");
  const items = target ? [...(target.value as unknown[])] : undefined;
  const keys = Object.keys(delta).filter(key => key !== "_t");
  // Each change moves the items after it; reversing one reads all the others
  budget.spend((keys.length * (items ? items.length + keys.length : keys.length)) / (items ? SPLICE : 16), path);
  const removed: [number, unknown[]][] = [];
  const inserted: [number, unknown][] = [];
  const nested: [number, unknown][] = [];
  for (const key of keys) {
    const [, original, digits] = ARRAY_KEY.exec(key) ?? badFormat(path, "invalid index");
    const index = Number(digits);
    const change = delta[key];
    if (original) {
      const moved = Array.isArray(change) && change.length === 3 && change[2] === 3;
      if (moved ? !Number.isSafeInteger(change[1]) || change[1] < 0 : !isRemoval(change)) {
        badFormat(`${path}/${index}`, "expected a removal or a move");
      }
      removed.push([index, change as unknown[]]);
    } else if (Array.isArray(change) && change.length === 1) {
      inserted.push([index, change[0]]);
    } else if (isRemoval(change)) {
      badFormat(`${path}/${index}`, "removal without its original index");
    } else {
      nested.push([index, change]);
    }
  }
  if (!items) {
    for (const [index, change] of nested) checkOps(change, budget, undefined, `${path}/${index}`);
    return;
  }
  for (const [index, change] of removed.sort((a, b) => b[0] - a[0])) {
    if (index >= items.length) mismatch(`${path}/${index}`, "no such item");
    const [item] = items.splice(index, 1);
    if (change[2] === 3) inserted.push([change[1] as number, item]);
  }
  for (const [index, item] of inserted.sort((a, b) => a[0] - b[0])) {
    if (index > items.length) mismatch(`${path}/${index}`, "index outside the array");
    items.splice(index, 0, item);
  }
  for (const [index, change] of nested) {
    if (index >= items.length) mismatch(`${path}/${index}`, "no such item");
    checkOps(change, budget, { value: items[index] }, `${path}/${index}`);
  }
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
 * Check the hunks of every text of a delta
 * @param hunks - the hunks by path
 */
export function checkHunkMap(hunks: unknown): void {
  if (!isObject(hunks)) badFormat("", "expected hunks by path");
  for (const [path, patch] of Object.entries(hunks)) {
    if (path !== "" && !path.startsWith("/")) badFormat(path, "invalid path");
    if (!isObject(patch) || !Array.isArray(patch.hunks)) badFormat(path, "expected hunks");
    let next = 0;
    for (const hunk of patch.hunks) {
      checkHunk(hunk, path);
      // jsdiff would patch again the lines a previous hunk wrote
      if (hunk.oldStart < next) badFormat(path, "overlapping hunks");
      next = hunk.oldStart + hunk.oldLines;
    }
  }
}

/**
 * Check a hunk: its counts are the ones of its lines
 * @param hunk - the hunk
 * @param path - where in the document
 */
function checkHunk(hunk: unknown, path: Path): void {
  if (!isObject(hunk) || !Array.isArray(hunk.lines)) badFormat(path, "expected a hunk");
  let before = 0;
  let after = 0;
  for (const line of hunk.lines) {
    if (typeof line !== "string") badFormat(path, "expected the lines of a hunk");
    const kind = line === "" ? " " : line[0];
    if (kind === " ") {
      before++;
      after++;
    } else if (kind === "-") before++;
    else if (kind === "+") after++;
    else if (kind !== "\\") badFormat(path, "unknown line in a hunk");
  }
  for (const start of [hunk.oldStart, hunk.newStart]) {
    if (!Number.isSafeInteger(start) || (start as number) < 0) badFormat(path, "invalid position of a hunk");
  }
  if (hunk.oldLines !== before || hunk.newLines !== after) badFormat(path, "invalid length of a hunk");
}
