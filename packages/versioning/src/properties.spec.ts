import { expect } from "vitest";
import { suite, test } from "@webda/test";
import * as fc from "fast-check";

import { diff } from "./engine/diff.js";
import { patch } from "./engine/patch.js";
import { reverse } from "./engine/reverse.js";
import { merge3 } from "./engine/merge.js";
import { resolve } from "./conflicts/resolve.js";

// Arbitrary JSON value: objects/arrays of primitives + nested objects, bounded depth.
const jsonValue = fc.letrec(tie => ({
  leaf: fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)),
  value: fc.oneof(
    { maxDepth: 3 },
    tie("leaf"),
    fc.array(tie("value"), { maxLength: 5 }),
    // Include the keys jsondiffpatch reserves for its own markers
    fc.dictionary(fc.oneof(fc.string({ minLength: 1, maxLength: 5 }), fc.constantFrom("_t", "~_t")), tie("value"), {
      maxKeys: 5
    })
  )
})).value;

// Documents of nested arrays with texts of several lines: few different lines, so that texts and items look alike
const text = fc
  .tuple(fc.array(fc.constantFrom("a", "b", "c", ""), { minLength: 1, maxLength: 6 }), fc.boolean())
  .map(([lines, end]) => lines.join("\n") + (end ? "\n" : ""));
const textDocument = fc.letrec(tie => ({
  item: fc.oneof(
    { maxDepth: 4 },
    text,
    fc.constantFrom(1, 2, null),
    fc.array(tie("item"), { maxLength: 5 }),
    fc.record({ id: fc.constantFrom("x", "y", "z"), body: text, items: tie("item") }, { requiredKeys: ["body"] })
  )
})).item;

@suite("properties")
class PropertiesTest {
  @test({ name: "patch(a, diff(a, b)) ≡ b" })
  async patchDiffEqualsB() {
    await fc.assert(
      fc.property(jsonValue, jsonValue, (a, b) => {
        const result = patch(a, diff(a, b));
        expect(result).toEqual(b);
      }),
      { numRuns: 100 }
    );
  }

  @test({ name: "patch(b, reverse(diff(a, b))) ≡ a" })
  async patchReverseEqualsA() {
    await fc.assert(
      fc.property(jsonValue, jsonValue, (a, b) => {
        const result = patch(b, reverse(diff(a, b)));
        expect(result).toEqual(a);
      }),
      { numRuns: 100 }
    );
  }

  @test({ name: "patch(patch(a, d), reverse(d)) ≡ a with texts in nested arrays", timeout: 60000 })
  async reverseGivesBackTextsOfNestedArrays() {
    for (const cfg of [{}, { arrayId: { "/items": "id" } }]) {
      await fc.assert(
        fc.property(textDocument, textDocument, (a, b) => {
          // As stored in a history
          const delta = JSON.parse(JSON.stringify(diff(a, b, cfg)));
          const back = JSON.parse(JSON.stringify(reverse(delta)));
          const after = patch(a, delta);
          expect(after).toEqual(b);
          expect(patch(after, back)).toEqual(a);
          expect(patch(a, reverse(back))).toEqual(b);
        }),
        { numRuns: 1000 }
      );
    }
  }
}

@suite("properties — merge3")
class PropertiesMerge3Test {
  @test({ name: "identity: merge3(x, x, x) is clean and equal to x" })
  async identityMerge3IsCleanAndEqualToX() {
    await fc.assert(
      fc.property(jsonValue, x => {
        const r = merge3(x, x, x);
        expect(r.clean).toEqual(true);
        expect(r.merged).toEqual(x);
      }),
      { numRuns: 100 }
    );
  }

  @test({ name: "symmetry: swapping ours/theirs yields the same merged value when clean" })
  async symmetrySwappingOursTheirsYieldsSameMergedValueWhenClean() {
    await fc.assert(
      fc.property(jsonValue, jsonValue, jsonValue, (base, ours, theirs) => {
        const a = merge3(base, ours, theirs);
        const b = merge3(base, theirs, ours);
        if (a.clean && b.clean) {
          expect(a.merged).toEqual(b.merged);
        }
      }),
      { numRuns: 100 }
    );
  }

  @test({ name: "determinism: identical inputs produce identical outputs" })
  async determinismIdenticalInputsProduceIdenticalOutputs() {
    await fc.assert(
      fc.property(jsonValue, jsonValue, jsonValue, (base, ours, theirs) => {
        const a = JSON.stringify(merge3(base, ours, theirs));
        const b = JSON.stringify(merge3(base, ours, theirs));
        expect(a).toEqual(b);
      }),
      { numRuns: 100 }
    );
  }
}

@suite("properties — resolve")
class PropertiesResolveTest {
  @test({ name: "idempotent: resolve(resolve(r, m), m) === resolve(r, m)" })
  async idempotentResolveIsStable() {
    await fc.assert(
      fc.property(jsonValue, jsonValue, jsonValue, (base, ours, theirs) => {
        const r = merge3(base, ours, theirs);
        const resolutions = new Map(r.conflicts.map(c => [c.path, { choose: "ours" } as const]));
        const once = resolve(r, resolutions);
        const twice = resolve(once, resolutions);
        expect(JSON.stringify(twice)).toEqual(JSON.stringify(once));
      }),
      { numRuns: 100 }
    );
  }
}
