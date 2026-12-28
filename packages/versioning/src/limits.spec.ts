import { suite, test } from "@webda/test";
import { structuredPatch } from "diff";
import { expect } from "vitest";
import { diff } from "./engine/diff.js";
import { merge3 } from "./engine/merge.js";
import { patch } from "./engine/patch.js";
import { reverse } from "./engine/reverse.js";
import { VersioningError } from "./errors.js";
import { DEFAULT_LIMITS, VersioningBudget } from "./limits.js";
import { coarseDiff, commonEnds, lineApply, lineDiff, lineReverse, numberLines } from "./strings/line-diff.js";
import { lineMerge3 } from "./strings/line-merge.js";

/**
 * Text of numbered lines
 * @param n - number of lines
 * @param prefix - start of each line
 * @returns the text
 */
const text = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}\n`).join("");

/**
 * Error code of a call
 * @param run - the call
 * @returns the code of the VersioningError it throws, "none" when it returns
 */
function code(run: () => unknown): string {
  try {
    run();
    return "none";
  } catch (err) {
    expect(err).toBeInstanceOf(VersioningError);
    return (err as VersioningError).code;
  }
}

/**
 * Small deterministic generator
 * @param seed - the seed
 * @returns a function giving an integer below its argument
 */
function random(seed: number): (max: number) => number {
  return max => (seed = (seed * 48271) % 2147483647) % max;
}

@suite
class VersioningLimitsTest {
  @test
  malformedDeltasAreRefused() {
    const document = { title: "t", items: ["a", "b"], sub: { x: 1 } };
    const ops = (value: unknown) =>
      code(() => patch(document, JSON.parse(JSON.stringify({ __versioning: 1, ops: value }))));
    for (const value of [
      "x",
      5,
      true,
      null,
      [],
      [1, 2, 3],
      ["a", 0, 2],
      { title: "x" },
      { title: 5 },
      { title: [1, 2, 3, 4] },
      { items: { _t: "b" } },
      { items: { _t: "a", x: [1] } },
      { items: { _t: "a", "01": [1] } },
      { items: { _t: "a", _0: [1] } },
      { items: { _t: "a", _0: ["", -1, 3] } },
      { items: { _t: "a", _0: ["", "1", 3] } },
      { items: { _t: "a", 0: ["a", 0, 0] } }
    ]) {
      expect(ops(value), JSON.stringify(value)).toBe("BAD_FORMAT");
    }
    for (const value of [
      { title: { x: [1] } },
      { missing: { x: [1] } },
      { items: { x: [1] } },
      { sub: { _t: "a", 0: [1] } },
      { items: { _t: "a", 3: ["x"] } },
      { items: { _t: "a", 4000000000: ["x"] } },
      { items: { _t: "a", _2: ["x", 0, 0] } },
      { items: { _t: "a", _0: ["", 4000000000, 3] } },
      { items: { _t: "a", 2: { x: [1] } } }
    ]) {
      expect(ops(value), JSON.stringify(value)).toBe("STRATEGY_MISMATCH");
    }
    expect(ops({ items: { _t: "a", 2: ["x"], _0: ["", 1, 3] } })).toBe("none");
    expect(code(() => patch(document, undefined as any))).toBe("BAD_FORMAT");
    expect(code(() => reverse({ __versioning: 1, ops: "x" as any }))).toBe("BAD_FORMAT");
    expect(document.items).toEqual(["a", "b"]);
  }

  @test
  malformedHunksAreRefused() {
    const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] };
    const hunks = (value: unknown) =>
      code(() => patch({ s: "a" }, JSON.parse(JSON.stringify({ __versioning: 1, stringHunks: value }))));
    for (const value of [
      "x",
      [],
      null,
      { s: { hunks: [] } },
      { "/s": null },
      { "/s": { hunks: "x" } },
      { "/s": { hunks: ["x"] } },
      { "/s": { hunks: [{ ...hunk, lines: "x" }] } },
      { "/s": { hunks: [{ ...hunk, lines: ["-a", 5] }] } },
      { "/s": { hunks: [{ ...hunk, lines: ["-a", "*b"] }] } },
      { "/s": { hunks: [{ ...hunk, oldStart: -1 }] } },
      { "/s": { hunks: [{ ...hunk, newStart: "1" }] } },
      { "/s": { hunks: [{ ...hunk, oldLines: 1000000000 }] } },
      { "/s": { hunks: [{ ...hunk, newLines: 0 }] } }
    ]) {
      expect(hunks(value), JSON.stringify(value)).toBe("BAD_FORMAT");
    }
    expect(hunks({ "/s": { hunks: [hunk] } })).toBe("none");
    expect(hunks({ "/missing": { hunks: [hunk] } })).toBe("STRATEGY_MISMATCH");
    expect(code(() => reverse({ __versioning: 1, stringHunks: { "/s": { hunks: [{}] } } } as any))).toBe("BAD_FORMAT");
  }

  @test
  sizesAndDepthsAreBounded() {
    const limits = { maxSize: 200, maxDepth: 4 };
    const large = { s: "x".repeat(300) };
    const deep = { a: { a: { a: { a: { a: 1 } } } } };
    for (const value of [large, deep]) {
      expect(code(() => diff({}, value, { limits }))).toBe("LIMIT_EXCEEDED");
      expect(code(() => diff(value, {}, { limits }))).toBe("LIMIT_EXCEEDED");
      expect(code(() => patch(value, { __versioning: 1 }, { limits }))).toBe("LIMIT_EXCEEDED");
      expect(code(() => patch({}, { __versioning: 1, ops: [value] } as any, { limits }))).toBe("LIMIT_EXCEEDED");
      expect(code(() => reverse({ __versioning: 1, ops: [value] } as any, { limits }))).toBe("LIMIT_EXCEEDED");
      expect(code(() => merge3({}, {}, value, { limits }))).toBe("LIMIT_EXCEEDED");
    }
    expect(code(() => diff([], new Array(300), { limits }))).toBe("LIMIT_EXCEEDED");
    // The default depth, well below what the stack of a small thread holds
    let nested: any = {};
    for (let i = 0; i < 5000; i++) nested = { n: nested };
    expect(code(() => patch(nested, { __versioning: 1 }))).toBe("LIMIT_EXCEEDED");
  }

  @test
  aDiffOverTheBudgetIsCoarseAndExact() {
    for (const [a, b] of [
      [{ s: text(5000, "a") }, { s: text(5000, "b") }],
      [{ s: text(20000, "a") }, { s: "first\n" + text(20000, "b") }],
      [
        { list: Array.from({ length: 3000 }, (_, i) => ({ v: `a${i}` })) },
        { list: Array.from({ length: 3000 }, (_, i) => ({ v: `b${i}` })) }
      ],
      [{ in: [[...Array(2000).keys()]] }, { in: [[...Array(2000).keys()].map(i => -i - 1)] }]
    ] as any[]) {
      const budget = new VersioningBudget();
      const delta = diff(a, b, { budget });
      expect(budget.used).toBeLessThanOrEqual(DEFAULT_LIMITS.maxSteps);
      expect(patch(a, JSON.parse(JSON.stringify(delta)))).toEqual(b);
      expect(patch(b, reverse(delta))).toEqual(a);
    }
    // Without the budget these are the small ones
    const small = diff({ list: [{ v: 1 }, { v: 2 }] }, { list: [{ v: 2 }, { v: 3 }] });
    expect(Object.keys(small.ops as any)).toEqual(["list"]);
    expect((small.ops as any).list._t).toBe("a");
  }

  @test
  theBudgetIsSharedByTheTextsAndTheCalls() {
    const a = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, text(1500, "a")]));
    const b = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, text(1500, "b")]));
    const budget = new VersioningBudget();
    const delta = diff(a, b, { budget });
    expect(budget.used).toBeLessThanOrEqual(DEFAULT_LIMITS.maxSteps);
    expect(patch(a, delta)).toEqual(b);
    // What is left is what the next call has
    const shared = new VersioningBudget({ maxSteps: 100 });
    patch({ s: "x".repeat(20000) }, { __versioning: 1 }, { budget: shared });
    expect(shared.used).toBeGreaterThan(30);
    expect(
      code(() => {
        for (let i = 0; i < 5; i++) patch({ s: "x".repeat(20000) }, { __versioning: 1 }, { budget: shared });
      })
    ).toBe("LIMIT_EXCEEDED");
    expect(shared.used).toBeLessThanOrEqual(100);
  }

  @test
  theCoarseDiffIsTheExactOneForASingleBlock() {
    const next = random(7);
    for (let round = 0; round < 300; round++) {
      const lines = (n: number, prefix: string) =>
        Array.from({ length: n }, (_, i) => `${prefix}${i}${next(9) ? "" : "\r"}\n`).join("");
      const head = lines(next(6), "h");
      const tail = lines(next(6), "t");
      const chop = (s: string) => (next(3) ? s : s.replace(/\r?\n$/, ""));
      const a = chop(head + lines(next(4), "a") + tail);
      const b = chop(head + lines(next(4), "b") + tail);
      const { numbers, lines: known } = numberLines(a, b);
      const { start, end } = commonEnds(numbers[0], numbers[1]);
      const coarse = coarseDiff(numbers[0], numbers[1], known, start, end, 3);
      if (a !== b) {
        expect(lineApply(a, coarse)).toBe(b);
        expect(lineApply(b, lineReverse(coarse))).toBe(a);
      }
      const exact = structuredPatch("a", "b", a, b, "", "", { context: 3 });
      // Numbering the lines changes nothing to the diff
      expect(JSON.parse(JSON.stringify(lineDiff(a, b)))).toEqual(JSON.parse(JSON.stringify(exact)));
    }
  }

  @test
  hunksAreSearchedWithinTheBudget() {
    const a = text(200, "l");
    const delta = lineDiff(a, a.replace("l100\n", "changed\n"));
    // Moved lines: found
    expect(lineApply("new\n" + a, delta)).toBe("new\n" + a.replace("l100\n", "changed\n"));
    // The text lost its first lines: the hunk says a place after the end
    const end = lineDiff(a, a.replace("l199\n", "changed\n"));
    expect(lineApply(a.slice(a.indexOf("l150\n")), end)).toBe(
      a.slice(a.indexOf("l150\n")).replace("l199\n", "changed\n")
    );
    // A long hunk that fits nowhere in a long text is not searched
    const lines = [...Array(5000).fill(" a"), "-b", "+c"];
    const hunks: any = { hunks: [{ oldStart: 1, oldLines: 5001, newStart: 1, newLines: 5001, lines }] };
    const budget = new VersioningBudget();
    expect(code(() => lineApply("a\n".repeat(50000), hunks, budget))).toBe("STRATEGY_MISMATCH");
    expect(budget.used).toBe(0);
    // A position far outside the text is a search too
    const far: any = { hunks: [{ oldStart: 4e12, oldLines: 1, newStart: 1, newLines: 1, lines: ["-b", "+c"] }] };
    expect(code(() => lineApply("a\n", far))).toBe("STRATEGY_MISMATCH");
    far.hunks[0].oldStart = 100_000_000;
    const refused = new VersioningBudget();
    expect(code(() => lineApply("a\n", far, refused))).toBe("STRATEGY_MISMATCH");
    expect(refused.used).toBe(0);
    // Applied where it says, whatever its size
    const large = text(50000, "l");
    const spent = new VersioningBudget();
    expect(lineApply(large, coarseWhole(large), spent)).toBe("x\n");
    expect(spent.used).toBe(0);
  }

  @test
  largePatchesOfArraysAreAccepted() {
    const items = Array.from({ length: 100000 }, (_, i) => i);
    const ops: any = { _t: "a" };
    for (let i = 0; i < 5000; i++) {
      ops[`_${i}`] = [i, 0, 0];
      ops[i] = [-i];
    }
    expect((patch(items, { __versioning: 1, ops }) as number[]).slice(4998, 5002)).toEqual([-4998, -4999, 5000, 5001]);
    // An object against a plain value
    expect(patch([{ x: 1 }, 2], diff([{ x: 1 }, 2], [5, { x: 1 }]))).toEqual([5, { x: 1 }]);
    // An array replaced by an object
    expect(patch({ v: [1] }, diff({ v: [1] }, { v: { x: 1 } }))).toEqual({ v: { x: 1 } });
  }

  @test
  rootAndUnendedLinesAreHandled() {
    expect(code(() => patch("text", { __versioning: 1, ops: { a: [1] } } as any))).toBe("STRATEGY_MISMATCH");
    // Texts without a last line feed, and an empty context line written without its space
    expect(patch({ s: "a\nb" }, diff({ s: "a\nb" }, { s: "a\nc" }))).toEqual({ s: "a\nc" });
    const hunk = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ["", "-a", "+b"] };
    expect(patch({ s: "\na\n" }, { __versioning: 1, stringHunks: { "/s": { hunks: [hunk] } } } as any)).toEqual({
      s: "\nb\n"
    });
    expect(patch({ f: "x\ny" }, diff({ f: "x\ny" }, { f: 3 }))).toEqual({ f: 3 });
  }

  @test
  overlappingHunksAreRefused() {
    const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] };
    const apply = (...hunks: any[]) =>
      patch({ s: "a\na\n" }, { __versioning: 1, stringHunks: { "/s": { hunks } } } as any);
    expect(code(() => apply(hunk, hunk))).toBe("BAD_FORMAT");
    expect(apply(hunk, { ...hunk, oldStart: 2, newStart: 2 })).toEqual({ s: "b\nb\n" });
  }

  @test
  aMergeOverTheBudgetIsOneConflict() {
    const base = text(20000, "o");
    const ours = "same\n" + text(20000, "a") + "end\n";
    const theirs = "same\n" + text(20000, "b") + "end\n";
    const budget = new VersioningBudget();
    const merged = merge3({ s: base }, { s: ours }, { s: theirs }, { budget });
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.merged.s).toBe(ours);
    expect(budget.used).toBeLessThanOrEqual(DEFAULT_LIMITS.maxSteps);
    // Changes far from the ends of a long text: only what is between them is matched
    const lines = text(20000, "l");
    const near = lineMerge3(lines, lines.replace("l9000\n", "A\n"), lines.replace("l9010\n", "B\n"));
    expect(near.clean).toBe(true);
    expect(near.merged).toBe(lines.replace("l9000\n", "A\n").replace("l9010\n", "B\n"));
    // Nothing left: still a conflict holding the changed lines only
    const none = lineMerge3("s\n1\ne\n", "s\n2\ne\n", "s\n3\ne\n", new VersioningBudget({ maxSteps: 0 }));
    expect(none).toEqual({
      merged: "s\n2\ne\n",
      conflicts: [{ base: "1\n", ours: "2\n", theirs: "3\n" }],
      clean: false
    });
    // A line named like a member of an object
    expect(lineMerge3("a\nconstructor", "b\nconstructor", "a\nconstructor").merged).toBe("b\nconstructor");
  }

  @test
  comparingNestedDocumentsIsBounded() {
    const nest = (leaf: unknown) => {
      let value: any = { pad: "x".repeat(100000), leaf };
      for (let i = 0; i < 200; i++) value = { n: value };
      return value;
    };
    const budget = new VersioningBudget({ maxSteps: 20000 });
    expect(code(() => merge3(nest(0), nest(1), nest(2), { budget }))).toBe("LIMIT_EXCEEDED");
    expect(budget.used).toBeLessThanOrEqual(20000);
  }

  @test
  hunksOutsideTheTextAreRefused() {
    const insertion = (oldStart: unknown, newStart: unknown = oldStart) => ({
      oldStart,
      oldLines: 0,
      newStart,
      newLines: 1,
      lines: ["+x"]
    });
    const apply = (s: string, ...hunks: any[]) =>
      patch({ s }, { __versioning: 1, stringHunks: { "/s": { hunks } } } as any).s;
    // After the last line at most, whether or not the text ends with a line feed
    expect(apply("a\nb\n", insertion(1))).toBe("x\na\nb\n");
    expect(apply("a\nb\n", insertion(3))).toBe("a\nb\nx\n");
    expect(apply("a\nb", insertion(3))).toBe("a\nb\nx");
    expect(apply("", insertion(1))).toBe("x\n");
    for (const [s, start] of [
      ["", 2],
      ["a\nb\n", 4],
      ["a\nb", 4],
      ["a\n", 5_000_000],
      ["a\n", Number.MAX_SAFE_INTEGER]
    ] as [string, number][]) {
      expect(
        code(() => apply(s, insertion(start))),
        `${start}`
      ).toBe("STRATEGY_MISMATCH");
      // Undone, the position after the change is the one it applies to
      const undo = reverse({ __versioning: 1, stringHunks: { "/s": { hunks: [insertion(1, start)] } } } as any);
      expect(code(() => patch({ s }, undo))).toBe("STRATEGY_MISMATCH");
    }
    for (const start of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "1", null, undefined]) {
      expect(
        code(() => apply("a\n", insertion(start, 1))),
        `${start}`
      ).toBe("BAD_FORMAT");
      expect(
        code(() => apply("a\n", insertion(1, start === undefined ? null : start))),
        `${start}`
      ).toBe("BAD_FORMAT");
    }
    // The place of a hunk that reads nothing is unknown once the text has changed
    const moved = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-b", "+c"] };
    expect(apply("a\nb\n", moved)).toBe("a\nc\n");
    expect(code(() => apply("a\nb\n", moved, insertion(3)))).toBe("STRATEGY_MISMATCH");
  }

  @test({ timeout: 60000 })
  noNumberOfADeltaMakesTheResultLarger() {
    const document = {
      s: "a\nb\nc\nd\ne\nf\ng\nh\n",
      unended: "a\nb",
      empty: "",
      list: [1, 2, { v: "x\ny\n" }, [3, 4, 5]],
      sub: { list: [{ id: 1 }, { id: 2 }] }
    };
    const after = {
      s: "a\nb\nC\nd\ne\nf\ng\nh\ni\n",
      unended: "a\nb\nc\n",
      empty: "x\ny\n",
      list: [[3, 5, 6], 2, 7, { v: "x\nz\n" }],
      sub: { list: [{ id: 2 }, { id: 3 }, { id: 1 }] }
    };
    const delta = JSON.stringify(diff(document, after));
    const undo = JSON.stringify(reverse(JSON.parse(delta)));
    const numbers = [-1, 0, 1, 3, 1.5, 100, 300_000, 2 ** 32, 2 ** 53, NaN, Infinity, "2", null];
    /**
     * List every number and every numeric key of a delta
     * @param node - the delta
     * @returns functions replacing one of them
     */
    const places = (node: any): ((value: any) => void)[] =>
      Object.keys(node).flatMap(key => {
        const change = (value: any) => (node[key] = value);
        const digits = /^(_?)\d+$/.exec(key);
        const rename = (value: any) => {
          const child = node[key];
          delete node[key];
          node[`${digits![1]}${value}`] = child;
        };
        return [
          ...(typeof node[key] === "number" ? [change] : []),
          ...(digits && !Array.isArray(node) ? [rename] : []),
          ...(node[key] && typeof node[key] === "object" ? places(node[key]) : [])
        ];
      });
    let applied = 0;
    for (const [target, source] of [
      [document, delta],
      [after, undo]
    ] as [any, string][]) {
      const bound = JSON.stringify(target).length + source.length + 100;
      const count = places(JSON.parse(source)).length;
      expect(count).toBeGreaterThan(30);
      for (let i = 0; i < count; i++) {
        for (const value of numbers) {
          const changed = JSON.parse(source);
          places(changed)[i](value);
          for (const run of [() => patch(target, changed), () => patch(target, reverse(reverse(changed)))]) {
            let result: unknown;
            const outcome = code(() => (result = run()));
            if (outcome !== "none") continue;
            applied++;
            expect(JSON.stringify(result).length, `${value} in ${JSON.stringify(changed)}`).toBeLessThan(bound);
          }
        }
      }
    }
    expect(applied).toBeGreaterThan(0);
  }

  @test({ timeout: 60000 })
  whateverDiffGivesIsAccepted() {
    const check = (a: unknown, b: unknown) => {
      const delta = diff(a, b);
      expect(isEqual(patch(a, delta), b)).toBe(true);
      expect(isEqual(patch(b, reverse(delta)), a)).toBe(true);
      expect(isEqual(patch(a, reverse(reverse(delta))), b)).toBe(true);
    };
    const items = Array.from({ length: 60000 }, (_, i) => i);
    check([], items);
    check([-1, -2], [-1, ...items, -2]);
    // Every item changed
    const list = (n: number, v: number) => ({ list: Array.from({ length: n }, (_, id) => ({ id, v })) });
    const delta = diff(list(20000, 1), list(20000, 2), { arrayId: { "/list": "id" } });
    expect(Object.keys((delta.ops as any).list)).toHaveLength(20001);
    expect(isEqual(patch(list(20000, 1), delta), list(20000, 2))).toBe(true);
    expect(isEqual(patch(list(20000, 2), reverse(delta)), list(20000, 1))).toBe(true);
    // The delta holds both documents: larger and deeper than each
    const large = (letter: string) => ({ s: `${letter.repeat(6_000_000)}` });
    check(large("a"), large("b"));
    let [deep, other]: any[] = [[1], { x: 1 }];
    for (let i = 0; i < 254; i++) [deep, other] = [{ n: deep }, { n: other }];
    check(deep, other);
    // A delta from a client has the limits it is given
    const budget = () => new VersioningBudget({ maxSize: 1000 });
    expect(code(() => patch({}, diff({}, { s: "x".repeat(2000) }), { budget: budget() }))).toBe("LIMIT_EXCEEDED");
  }

  @test
  arrayChangesAreUndone() {
    const next = random(11);
    for (let round = 0; round < 1500; round++) {
      const pool = Array.from({ length: 9 }, (_, id) => id);
      const pick = () =>
        [...pool]
          .sort(() => next(3) - 1)
          .slice(0, next(9))
          .map(id => (id < 6 ? { id, v: next(3) } : id));
      const [a, b] = [{ list: pick() }, { list: pick() }];
      const delta = diff(a, b, { arrayId: { "/list": "id" } });
      expect(patch(a, delta)).toEqual(b);
      expect(patch(b, reverse(delta)), JSON.stringify([a, b])).toEqual(a);
    }
    // Two items cannot be moved to the same place
    const twice = { _t: "a", _0: ["", 1, 3], _1: ["", 1, 3] };
    expect(code(() => patch([1, 2, 3], { __versioning: 1, ops: twice } as any))).toBe("BAD_FORMAT");
    expect(code(() => reverse({ __versioning: 1, ops: twice } as any))).toBe("BAD_FORMAT");
  }
}

/**
 * Compare two JSON documents without listing their differences
 * @param a - a document
 * @param b - the other one
 * @returns true when they are the same
 */
function isEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Diff replacing a whole text by one line
 * @param a - the text
 * @returns the diff
 */
function coarseWhole(a: string) {
  const { numbers, lines } = numberLines(a, "x\n");
  return coarseDiff(numbers[0], numbers[1], lines, 0, 0, 3);
}
