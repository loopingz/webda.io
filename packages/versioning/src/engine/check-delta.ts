import type { VersioningBudget } from "../limits.js";
import type { Delta, Path } from "../types.js";
import { badFormat, mismatch, moveItems, readArrayDelta } from "./arrays.js";

/**
 * Whether a value is an object with keys
 * @param value - the value
 * @returns false for null and arrays
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Changes of an array read in the time of one step
 */
const CHANGES = 8;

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
  budget.spend(Object.keys(delta).length / CHANGES, path);
  const changes = readArrayDelta(delta, path);
  const items = target && moveItems(target.value as unknown[], changes, path);
  for (const { index, change } of changes.nested) {
    checkOps(change, budget, items && { value: items[index] }, `${path}/${index}`);
  }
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
    if (!Number.isSafeInteger(start) || (start as number) < 1) badFormat(path, "invalid position of a hunk");
  }
  if (hunk.oldLines !== before || hunk.newLines !== after) badFormat(path, "invalid length of a hunk");
}

/**
 * Check the order in which a delta applies
 * @param delta - the delta
 * @returns true when its texts change before the rest
 * @throws VersioningError BAD_FORMAT for a value `reverse()` does not produce
 */
export function isTextsFirst(delta: Delta): boolean {
  if (delta.textsFirst !== undefined && delta.textsFirst !== true) badFormat("", "textsFirst can only be true");
  return delta.textsFirst === true;
}
