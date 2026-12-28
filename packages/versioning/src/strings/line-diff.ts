import { applyPatch, reversePatch, structuredPatch } from "diff";
import type { StructuredPatch } from "diff";

import { VersioningError } from "../errors.js";
import { VersioningBudget } from "../limits.js";
import type { Path, UnifiedDiff } from "../types.js";

const NO_NEWLINE = "\\ No newline at end of file";

/**
 * Lines compared in the time of one step
 */
export const COMPARED_LINES = 64;

/**
 * Give a number to each distinct line, so that comparing two lines costs the same whatever their length
 * @param texts - the texts
 * @returns the numbers of the lines of each text, and the lines by number. A line holds its line ending
 */
export function numberLines(...texts: string[]): { numbers: number[][]; lines: string[] } {
  const known = new Map<string, number>();
  const lines: string[] = [];
  const numbers = texts.map(text =>
    text === ""
      ? []
      : text.split(/(?<=\n)/).map(line => {
          let number = known.get(line);
          if (number === undefined) {
            number = lines.push(line) - 1;
            known.set(line, number);
          }
          return number;
        })
  );
  return { numbers, lines };
}

/**
 * Count the lines at the start and at the end that are the same in every text
 * @param texts - the numbers of the lines of each text
 * @returns the two counts, which do not overlap
 */
export function commonEnds(...texts: number[][]): { start: number; end: number } {
  const [first, ...others] = texts;
  const shortest = Math.min(...texts.map(text => text.length));
  let start = 0;
  let end = 0;
  while (start < shortest && others.every(text => text[start] === first[start])) start++;
  while (
    end < shortest - start &&
    others.every(text => text[text.length - 1 - end] === first[first.length - 1 - end])
  ) {
    end++;
  }
  return { start, end };
}

/**
 * Compute a structured unified diff between two strings at line granularity.
 *
 * Finding the smallest diff takes a time that grows with the square of its size. Past the budget, the diff is one hunk
 * replacing everything between the first and the last changed lines: larger, and it gives the same text.
 * @param a - the "before" string
 * @param b - the "after" string
 * @param budget - what is left to the call
 * @param context - unchanged lines kept around the changes
 * @returns a `UnifiedDiff` (structured patch) describing the line-level changes
 */
export function lineDiff(
  a: string,
  b: string,
  budget: VersioningBudget = new VersioningBudget(),
  context: number = 3
): UnifiedDiff {
  const { numbers, lines } = numberLines(a, b);
  const [before, after] = numbers;
  const { start, end } = commonEnds(before, after);
  // An edit of length n costs n²/2 steps, and reads again up to all the lines between the common ends
  const pass = (before.length + after.length - 2 * (start + end)) / COMPARED_LINES;
  const maxEditLength = Math.floor(Math.sqrt(pass * pass + 2 * budget.remaining) - pass);
  const cost = (length: number) => (length * length) / 2 + length * pass;
  // jsdiff reads texts: the number of a line stands for it
  const text = (side: number[]) => side.map(n => (lines[n].endsWith("\n") ? `${n}\n` : `${n}`)).join("");
  const numbered: StructuredPatch | undefined = structuredPatch("a", "b", text(before), text(after), "", "", {
    context,
    maxEditLength
  });
  if (!numbered) {
    budget.take(cost(maxEditLength));
    return coarseDiff(before, after, lines, start, end, context);
  }
  let edits = 0;
  for (const hunk of numbered.hunks) {
    hunk.lines = hunk.lines.map(line => {
      if (line[0] === "\\") return line;
      if (line[0] !== " ") edits++;
      return line[0] + withoutNewline(lines[Number(line.slice(1))]);
    });
  }
  budget.take(Math.min(budget.remaining, cost(edits)));
  return numbered;
}

/**
 * Remove the line feed ending a line
 * @param line - the line
 * @returns the line without it
 */
function withoutNewline(line: string): string {
  return line.endsWith("\n") ? line.slice(0, -1) : line;
}

/**
 * Diff of one hunk, from the first changed line to the last one
 * @param before - the numbers of the lines before
 * @param after - the numbers of the lines after
 * @param lines - the lines by number
 * @param start - lines in common at the start
 * @param end - lines in common at the end
 * @param context - unchanged lines kept around the changes
 * @returns the diff
 */
export function coarseDiff(
  before: number[],
  after: number[],
  lines: string[],
  start: number,
  end: number,
  context: number
): UnifiedDiff {
  const from = Math.max(0, start - context);
  const kept = Math.min(end, context);
  const out: string[] = [];
  const push = (kind: string, side: number[]) => {
    for (const number of side) {
      out.push(kind + withoutNewline(lines[number]));
      if (!lines[number].endsWith("\n")) out.push(NO_NEWLINE);
    }
  };
  push(" ", before.slice(from, start));
  push("-", before.slice(start, before.length - end));
  push("+", after.slice(start, after.length - end));
  push(" ", before.slice(before.length - end, before.length - end + kept));
  return {
    oldFileName: "a",
    newFileName: "b",
    oldHeader: "",
    newHeader: "",
    hunks: [
      {
        oldStart: from + 1,
        oldLines: before.length - end + kept - from,
        newStart: from + 1,
        newLines: after.length - end + kept - from,
        lines: out
      }
    ]
  } as UnifiedDiff;
}

/**
 * Whether every hunk applies where it says: it is then applied without searching
 * @param lines - the lines of the text
 * @param patch - the hunks
 * @returns false when one has to be searched
 */
function fits(lines: string[], patch: UnifiedDiff): boolean {
  for (const hunk of patch.hunks) {
    let position = hunk.oldStart - 1;
    for (const line of hunk.lines) {
      if (line[0] === "+" || line[0] === "\\") continue;
      if (lines[position++] !== line.slice(1)) return false;
    }
  }
  return true;
}

/**
 * Apply a `UnifiedDiff` to a string, returning the patched result.
 *
 * A hunk that does not apply where it says is searched in the rest of the text, when the budget allows it.
 * @param source - the base string to patch
 * @param hunks - the unified diff produced by `lineDiff`
 * @param budget - what is left to the call
 * @param path - where the string is in the document
 * @returns the patched string
 */
export function lineApply(
  source: string,
  hunks: UnifiedDiff,
  budget: VersioningBudget = new VersioningBudget(),
  path?: Path
): string {
  // Identity patch: applyPatch also returns source unchanged, but this skips the parse round-trip.
  if (hunks.hunks.length === 0) return source;
  const lines = source.split("\n");
  if (!fits(lines, hunks)) {
    let cost = 0;
    for (const hunk of hunks.hunks) {
      const characters = hunk.lines.reduce((total, line) => total + line.length, 0);
      cost += (Math.max(lines.length, hunk.oldStart) * (hunk.lines.length + characters / 16)) / COMPARED_LINES;
    }
    if (!budget.take(cost)) {
      throw new VersioningError(
        "STRATEGY_MISMATCH",
        "line hunks do not apply where they say, and are too large to be searched in the base string",
        path
      );
    }
  }
  // Strict context match — no fuzzFactor. Drift produces an error rather than silently misapplying.
  const result = applyPatch(source, hunks);
  if (result === false) {
    throw new VersioningError(
      "STRATEGY_MISMATCH",
      "line hunks do not apply — base string has drifted (context mismatch)",
      path
    );
  }
  return result;
}

/**
 * Reverse a `UnifiedDiff` so it can be applied to the "after" string to recover the "before".
 * @param hunks - the unified diff to reverse
 * @returns a new `UnifiedDiff` that undoes the original diff
 */
export function lineReverse(hunks: UnifiedDiff): UnifiedDiff {
  return reversePatch(hunks) as StructuredPatch;
}
