import { suite, test } from "@webda/test";
import * as assert from "assert";
import { excerpt } from "./excerpt.js";

/** What an error repeats of an input */
@suite
class ExcerptTest {
  /** A short string is kept, a long one keeps its start and its end */
  @test
  cutsTheMiddle() {
    assert.strictEqual(excerpt("a".repeat(256)), "a".repeat(256));
    assert.strictEqual(excerpt("0123456789", 8), "012345...(2 characters omitted)...89");
  }

  /** Half a character cannot be encoded in UTF-8: neither side of the cut has one */
  @test
  cutsBetweenCharacters() {
    const emoji = "\u{1f600}";
    for (const max of [8, 9, 10, 11, 12, 256]) {
      for (const before of ["", "a", "ab", "abc"]) {
        for (const after of ["", "z"]) {
          const value = before + emoji.repeat(200) + after;
          const cut = excerpt(value, max);
          const label = `${max} ${before} ${after}`;
          assert.doesNotThrow(() => encodeURIComponent(cut), label);
          const [, start, omitted, end] = /^(.*)\.\.\.\((\d+) characters omitted\)\.\.\.(.*)$/u.exec(cut);
          assert.ok(value.startsWith(start) && value.endsWith(end), label);
          assert.strictEqual(start.length + Number(omitted) + end.length, value.length, label);
          assert.ok(start.length + end.length <= max && start.length + end.length >= max - 2, label);
        }
      }
    }
  }
}
export { ExcerptTest };
