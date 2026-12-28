import { suite, test } from "@webda/test";
import * as assert from "assert";
import { findSlowPatterns } from "./hooks.js";
import { measurePattern } from "./patterncost.js";

@suite
class PatternCostTest {
  /**
   * Check the degree of patterns
   * @param degree - the expected one
   * @param patterns - the patterns
   */
  check(degree: number, patterns: string[]) {
    for (const pattern of patterns) {
      // A pattern has to be valid to be measured
      new RegExp(pattern, "u");
      assert.strictEqual(measurePattern(pattern).degree, degree, pattern);
    }
  }

  @test
  linearPatterns() {
    this.check(1, [
      "",
      "a",
      "[a-z]",
      "^[a-zA-Z0-9_]+$",
      "^[a-z]+(-[a-z]+)*$",
      "^[a-z]+x$",
      "^\\d{4}-\\d{2}-\\d{2}$",
      "^\\+?[1-9]\\d{1,14}$",
      "^[A-Z]{1,200}$",
      "^a{0}b{2,}$",
      "^(?=.*\\d)(?=.*[a-z]).{8,}$",
      "^(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$",
      "^(?:(?<name>a|b)\\b|c)*$",
      "^(?:\\u{1F600}|\\uD83D\\uDE01|\\x41|\\u0042|\\cA|\\p{Lu}[\\]a])$",
      "^https?://[^\\s/]+(/[^\\s]*)?$",
      "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$"
    ]);
  }

  @test
  polynomialPatterns() {
    // Searched from each character of the text
    this.check(2, ["a+", "\\s+$", "foo.*bar", "^a+|b"]);
    this.check(2, ["^a*b*a*$", "^[^@]+@[^@]+\\.[^@]+$", "^(?:(?!x.*y).)*$"]);
    this.check(3, ["^\\s*(.*?)\\s*$"]);
  }

  @test
  exponentialPatterns() {
    this.check(Infinity, [
      "^([a-z]+)*$",
      "^(a*)*$",
      "^(a|a)*$",
      "^(a|ab|b)*c",
      "^(\\w+\\s?)*$",
      "^(a?){30}$",
      "^(a{1,3})*$",
      "^(?:a|[^b])+$",
      "^(?:\\u00e9|\\w|é)*$",
      "^([^@\\s]+\\.)+[a-z]+$"
    ]);
    // Not analyzed: a reference to a group, too many characters
    this.check(Infinity, ["^(a)\\1$", "^(?<x>a)\\k<x>$", `^${"a".repeat(1100)}$`]);
    // The analysis itself is limited
    const many = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x4e00 + 3 * i));
    this.check(Infinity, [`^(?:${many.join("|")})*$`]);
    const long = "a".repeat(240);
    this.check(1, ["^(?:aaab)*(?:aaac)*$"]);
    this.check(2, [`^(?:${long}b)*(?:${long}c)*$`]);
  }

  @test
  flags() {
    assert.strictEqual(measurePattern("^(a|A)*$").degree, 1);
    assert.strictEqual(measurePattern("^(a|A)*$", "gi").degree, Infinity);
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
        patternProperties: { "^(b|b)*$": { type: "array", items: [{ pattern: "^\\s*(.*?)\\s*$" }] } }
      }).sort(),
      ["^(a+)+$", "^(b|b)*$", "^\\s*(.*?)\\s*$"]
    );
  }
}
export { PatternCostTest };
