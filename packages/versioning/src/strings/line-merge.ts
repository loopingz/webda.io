import { diff3Merge } from "node-diff3";

import { VersioningError } from "../errors.js";
import { VersioningBudget } from "../limits.js";
import { commonEnds, COMPARED_LINES, numberLines } from "./line-diff.js";

/**
 * Line conflict region type definition
 */
export type LineConflictRegion = {
  base: string;
  ours: string;
  theirs: string;
};

/**
 * Line merge result type definition
 */
export type LineMergeResult = {
  merged: string;
  conflicts: LineConflictRegion[];
  clean: boolean;
};

/**
 * Perform a 3-way line-level merge of three strings.
 *
 * Matching the lines takes a time that grows with the product of their numbers. Past the budget, only the lines
 * between the common start and end of the three texts are matched, then not at all: they are one conflict.
 * @param base - the common ancestor string
 * @param ours - our local version of the string
 * @param theirs - their remote version of the string
 * @param budget - what is left to the call
 * @returns a `LineMergeResult` with the merged string, any conflict regions, and a `clean` flag
 */
export function lineMerge3(
  base: string,
  ours: string,
  theirs: string,
  budget: VersioningBudget = new VersioningBudget()
): LineMergeResult {
  // Lines hold their line ending: joining them gives back the text. CRLF and LF are distinct endings
  const { numbers, lines } = numberLines(base, ours, theirs);
  const join = (side: number[]) => side.map(number => lines[number]).join("");
  const affordable = ([o, a, b]: number[][]) => budget.take((o.length * (a.length + b.length)) / COMPARED_LINES);
  if (affordable(numbers)) {
    return mergeLines(numbers, join);
  }
  const { start, end } = commonEnds(...numbers);
  const middle = numbers.map(side => side.slice(start, side.length - end));
  const [o, a, b] = middle.map(join);
  const inner: LineMergeResult = affordable(middle)
    ? mergeLines(middle, join)
    : { merged: a, conflicts: [{ base: o, ours: a, theirs: b }], clean: false };
  const [first] = numbers;
  return { ...inner, merged: join(first.slice(0, start)) + inner.merged + join(first.slice(first.length - end)) };
}

/**
 * Merge the lines of three texts
 * @param texts - the numbers of the lines of base, ours and theirs
 * @param joinLines - gives the text of lines
 * @returns the merge
 */
function mergeLines(texts: number[][], joinLines: (lines: number[]) => string): LineMergeResult {
  const [base, ours, theirs] = texts;
  const chunks = diff3Merge(ours, base, theirs, {
    // excludeFalseConflicts prevents the "both sides made same change" case from surfacing.
    excludeFalseConflicts: true
  });

  const mergedParts: string[] = [];
  const conflicts: LineConflictRegion[] = [];

  for (const chunk of chunks) {
    if (chunk.ok) {
      mergedParts.push(joinLines(chunk.ok));
    } else if (chunk.conflict) {
      // Default: keep ours in the merged string; caller resolves via Conflict API.
      mergedParts.push(joinLines(chunk.conflict.a));
      conflicts.push({
        base: joinLines(chunk.conflict.o),
        ours: joinLines(chunk.conflict.a),
        theirs: joinLines(chunk.conflict.b)
      });
      /* v8 ignore start -- defensive guard against unexpected node-diff3 chunk shape */
    } else {
      throw new VersioningError(
        "BAD_FORMAT",
        `lineMerge3: unexpected chunk shape from node-diff3: ${JSON.stringify(chunk)}`
      );
    }
    /* v8 ignore stop */
  }

  return {
    merged: mergedParts.join(""),
    conflicts,
    clean: conflicts.length === 0
  };
}
