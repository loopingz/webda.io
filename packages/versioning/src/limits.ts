import { VersioningError } from "./errors.js";
import type { Path } from "./types.js";

/**
 * Limits of the work done by one call, or by the calls sharing a {@link VersioningBudget}
 */
export type VersioningLimits = {
  /**
   * Largest document or delta, in characters of its JSON form (approximate). Default: 10,000,000, and none for `patch`
   * and `reverse` called without a budget.
   */
  maxSize: number;
  /** Deepest document or delta. Default: 256. */
  maxDepth: number;
  /**
   * Most steps of the comparisons that are not linear: line diffs, array matching, merges, search of the place of a
   * hunk. Past it a diff or a merge gives a coarse result. Default: 2,000,000, about half a second.
   */
  maxSteps: number;
};

export const DEFAULT_LIMITS: Readonly<VersioningLimits> = Object.freeze({
  maxSize: 10_000_000,
  maxDepth: 256,
  maxSteps: 2_000_000
});

/**
 * Levels a delta has above the values of the document it changes
 */
export const DELTA_LEVELS = 2;

/**
 * Characters copied or compared in the time of one step
 */
const LINEAR = 512;

/**
 * Steps left to a call. Give the same one to several calls to bound them together, for instance the deltas of one
 * request.
 */
export class VersioningBudget {
  /**
   * Limits
   */
  readonly limits: Readonly<VersioningLimits>;
  /**
   * Steps spent
   */
  private spent = 0;

  /**
   * Create a new VersioningBudget
   * @param limits - the limits to change, the others keep their default
   */
  constructor(limits: Partial<VersioningLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /**
   * Steps spent so far
   * @returns the count
   */
  get used(): number {
    return this.spent;
  }

  /**
   * Steps left
   * @returns the count, never negative
   */
  get remaining(): number {
    return Math.max(0, this.limits.maxSteps - this.spent);
  }

  /**
   * Take steps when there are enough left, before doing the work
   * @param steps - the steps
   * @returns false, and nothing is taken, when there are not
   */
  take(steps: number): boolean {
    if (steps > this.remaining) return false;
    this.spent += steps;
    return true;
  }

  /**
   * Take the steps of a work that has no coarse result
   * @param steps - the steps
   * @param path - where in the document
   * @throws VersioningError LIMIT_EXCEEDED when there are not enough left
   */
  spend(steps: number, path?: Path): void {
    if (!this.take(steps)) {
      throw new VersioningError("LIMIT_EXCEEDED", `more than ${this.limits.maxSteps} steps`, path);
    }
  }

  /**
   * Take the steps of reading characters once
   * @param characters - how many
   * @param path - where in the document
   */
  read(characters: number, path?: Path): void {
    this.spend(characters / LINEAR, path);
  }

  /**
   * Check the size and the depth of a document or a delta, before anything else walks it
   * @param value - the document or delta
   * @param levels - levels allowed above `maxDepth`
   * @returns its size
   * @throws VersioningError LIMIT_EXCEEDED
   */
  measure(value: unknown, levels: number = 0): number {
    const { maxSize, maxDepth } = this.limits;
    let size = 0;
    const add = (characters: number) => {
      size += characters;
      if (size > maxSize) {
        throw new VersioningError("LIMIT_EXCEEDED", `document or delta larger than ${maxSize} characters`);
      }
    };
    const walk = (node: unknown, depth: number): void => {
      add(typeof node === "string" ? node.length + 2 : 2);
      if (node === null || typeof node !== "object") return;
      if (depth >= maxDepth + levels) {
        throw new VersioningError("LIMIT_EXCEEDED", `document or delta deeper than ${maxDepth} levels`);
      }
      if (Array.isArray(node)) {
        // By index: the holes of a sparse array count too
        add(node.length);
        for (const item of node) walk(item, depth + 1);
        return;
      }
      for (const key of Object.keys(node)) {
        add(key.length);
        walk((node as Record<string, unknown>)[key], depth + 1);
      }
    };
    walk(value, 0);
    this.read(size);
    return size;
  }
}
