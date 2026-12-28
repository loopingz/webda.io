import { expect } from "vitest";
import { suite, test } from "@webda/test";
import { diff } from "./diff.js";
import { patch } from "./patch.js";
import { reverse } from "./reverse.js";

@suite("reverse")
class ReverseTest {
  @test({ name: "reverses a structural delta" })
  reversesAStructuralDelta() {
    const a = { a: 1 };
    const b = { a: 2 };
    const d = diff(a, b);
    expect(patch(b, reverse(d))).toEqual(a);
  }

  @test({ name: "reverses a line-strategy delta" })
  reversesALineStrategyDelta() {
    const a = { body: "one\ntwo\n" };
    const b = { body: "one\nTWO\n" };
    const d = diff(a, b);
    expect(patch(b, reverse(d))).toEqual(a);
  }

  @test({ name: "reverses a text inside an array item that is replaced" })
  reversesATextInsideAReplacedItem() {
    const a = { items: [{ n: 1, body: "one\ntwo\n" }] };
    const b = { items: [{ n: 2, body: "one\nTWO\n" }] };
    const d = diff(a, b);
    expect(patch(a, d)).toEqual(b);
    expect(patch(b, reverse(d))).toEqual(a);
    expect(patch(a, reverse(reverse(d)))).toEqual(b);
    // Only a delta with both kinds of changes has an order
    expect(reverse(diff({ a: 1 }, { a: 2 }))).not.toHaveProperty("textsFirst");
    expect(reverse(diff("a\nb", "a\nc"))).not.toHaveProperty("textsFirst");
    for (const textsFirst of [false, 1, "true"]) {
      expect(() => patch(a, { ...d, textsFirst } as any)).toThrow(/textsFirst/);
      expect(() => reverse({ ...d, textsFirst } as any)).toThrow(/textsFirst/);
    }
  }

  @test({ name: "is its own inverse: reverse(reverse(d)) === d semantically" })
  isItsOwnInverse() {
    const a = { a: 1 };
    const b = { a: 2 };
    const d = diff(a, b);
    const rr = reverse(reverse(d));
    expect(patch(a, rr)).toEqual(b);
  }
}
