import { suite, test } from "@webda/test";
import * as assert from "assert";
import { findSlowPatterns } from "./hooks.js";
import { isLinearPattern, repeatsGroup } from "./patterncost.js";

@suite
class PatternCostTest {
  /**
   * Check what is said of patterns
   * @param linear - whether they are proven linear
   * @param patterns - the patterns
   */
  check(linear: boolean, patterns: string[]) {
    for (const pattern of patterns) {
      // A pattern has to be valid
      new RegExp(pattern, "u");
      assert.strictEqual(isLinearPattern(pattern), linear, pattern);
    }
  }

  @test
  linearPatterns() {
    this.check(true, [
      "",
      "a",
      "[a-z]",
      "^[a-zA-Z0-9_]+$",
      "^[a-z]+x$",
      "^[^\\]\\s]*?\\.$",
      "^\\d{4}-\\d{2}-\\d{2}$",
      "^\\+?[1-9]\\d{1,14}$",
      "^[A-Z]{1,200}$",
      "^a{0}b{2,}$",
      "^.\\$",
      "é$"
    ]);
  }

  @test
  otherPatterns() {
    this.check(false, [
      // Searched from each character of the text
      "a+",
      "\\s+$",
      "foo.*bar",
      "^a*b*$",
      "^[^@]+@[^@]+$",
      // Too many ways, or a long part to read again
      "^[a-z]{1,40}[0-9]{1,40}$",
      "^a*a{50}$",
      // Not read, whether they are linear or not
      "^a|b$",
      "^(a|b)$",
      "^[a-z]+(-[a-z]+)*$",
      "^(a?){9}$",
      "^(\\p{Script=Cyrillic}|\\p{Lu})*$",
      "^\\p{Lu}$",
      "^[\\p{Lu}]$",
      "^(?i:(a|A)+)$",
      "^(a)\\1$",
      "^a\\b$",
      "^a$b"
    ]);
  }

  /** A pattern that is said to be linear never takes more steps than its limit for each character */
  @test
  provenByCounting() {
    const atoms = ["a", "b", "[ab]", "."];
    const quantifiers = ["", "?", "*", "+", "{2}", "{1,3}", "{2,}"];
    const texts = ["a".repeat(60), "ab".repeat(30), "b".repeat(60)].map(text => `${text}\n`);
    let seed = 1;
    const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
    let linear = 0;
    for (let i = 0; i < 2000; i++) {
      const terms = Array.from({ length: 1 + next(4) }, () => [
        atoms[next(atoms.length)],
        quantifiers[next(quantifiers.length)]
      ]);
      const pattern = `^${terms.map(term => term.join("")).join("")}$`;
      if (!isLinearPattern(pattern)) continue;
      linear++;
      for (const text of texts) {
        let steps = 0;
        /**
         * Match like a regular expression: each way is tried
         * @param term - the current term
         * @param count - the times it matched
         * @param at - the place in the text
         * @returns whether the end is reached
         */
        const match = (term: number, count: number, at: number): boolean => {
          steps++;
          if (term === terms.length) return at === text.length;
          const [atom, quantifier] = terms[term];
          const [min, max] = {
            "": [1, 1],
            "?": [0, 1],
            "*": [0, Infinity],
            "+": [1, Infinity],
            "{2}": [2, 2],
            "{1,3}": [1, 3],
            "{2,}": [2, Infinity]
          }[quantifier]!;
          const matches = atom === "." ? text[at] !== "\n" : atom.includes(text[at]);
          if (count < max && at < text.length && matches && match(term, count + 1, at + 1)) return true;
          return count >= min && match(term + 1, 0, at);
        };
        assert.strictEqual(match(0, 0, 0), false);
        assert.ok(steps <= 40 * text.length, `${pattern} ${steps}`);
      }
    }
    assert.ok(linear > 200, `${linear}`);
  }

  @test
  repeatedGroups() {
    for (const pattern of ["^(a+)+$", "(a|b)*", "^(a?){30}$", "(a){2,}", "^(a)\\1$", "^(?<x>a)\\k<x>$", "(a){0,2}"]) {
      assert.strictEqual(repeatsGroup(pattern), true, pattern);
    }
    for (const pattern of ["^(a|b)$", "^(a+)?b$", "(a){1}", "(a){0,1}", "\\)+", "[)]+", "[\\])]*", "a*b*"]) {
      assert.strictEqual(repeatsGroup(pattern), false, pattern);
    }
  }

  @test
  slowPatternsOfASchema() {
    assert.deepStrictEqual(
      findSlowPatterns({
        type: "object",
        properties: {
          pattern: { type: "string", pattern: "^(a+)+$" },
          name: { type: "string", pattern: "^[a-z]+$" },
          mail: { type: "string", pattern: "^[^@]+@[^@]+\\.[^@]+$" },
          wrong: { type: "string", pattern: "(" },
          none: null
        },
        patternProperties: { "^(b|b)*$": { type: "array", items: [{ pattern: "^(c)\\1$" }] } }
      }).sort(),
      ["^(a+)+$", "^(b|b)*$", "^(c)\\1$"]
    );
  }
}
export { PatternCostTest };
