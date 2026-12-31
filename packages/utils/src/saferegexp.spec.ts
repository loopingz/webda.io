import { suite, test } from "@webda/test";
import * as assert from "assert";
import { SafeRegExp, SafeRegExpError } from "./index.js";

/** Patterns that `RegExp` evaluates the same way, with the values they are compared on */
const SAME_AS_REGEXP: [string, string[]][] = [
  ["", ["", "a"]],
  ["abc", ["abc", "ab", "abcd", ""]],
  ["^abc$", ["abc", "xabc", "abcx"]],
  ["a|b", ["a", "b", "ab", ""]],
  ["a|b|", ["a", "b", "", "c"]],
  ["a*", ["", "a", "aaaa", "ab"]],
  ["a+?b", ["ab", "aab", "b"]],
  ["a?b", ["b", "ab", "aab"]],
  ["a{2}", ["a", "aa", "aaa"]],
  ["a{2,}", ["a", "aa", "aaaaa"]],
  ["a{1,3}", ["", "a", "aaa", "aaaa"]],
  ["a{0}b", ["b", "ab"]],
  ["(a*)*b", ["b", "aaab", "aaa"]],
  ["(a|aa)+", ["a", "aaaa", "ab"]],
  ["(){3}a", ["a", ""]],
  ["(){2,}a", ["a", ""]],
  ["(?:ab)+", ["ab", "abab", "aba"]],
  ["(?<name>ab)c", ["abc", "ab"]],
  [".", ["a", "\n", "\r", "\u2028", ""]],
  ["[]", ["", "a"]],
  ["[^]", ["a", "\n", ""]],
  ["[abc]+", ["abcabc", "abd"]],
  ["[^abc]+", ["xyz", "xa"]],
  ["[a-c0-2]+", ["a1c2", "d", "3"]],
  ["[a-]+", ["a-a", "b"]],
  ["[-a]+", ["a-a", "b"]],
  ["[\\d-x]+", ["1-x", "y"]],
  ["[a-\\d]+", ["a-1", "b"]],
  ["[\\D]+", ["abc", "a1"]],
  ["[\\W\\d]+", ["-1", "a"]],
  ["[\\]]", ["]", "a"]],
  ["]}", ["]}", "]"]],
  ["\\d+\\D\\w\\W\\s\\S", ["12a_- x", "12aa- x", "a_- x"]],
  ["\\t\\n\\v\\f\\r", ["\t\n\v\f\r", "tnvfr"]],
  ["\\x41\\u0042", ["AB", "ab"]],
  ["\\.\\/\\-\\$\\^\\(\\)\\{\\*", ["./-$^(){*", "a"]],
  ["a^b", ["ab", "a"]],
  ["a$b", ["ab", "a"]],
  ["^$", ["", "a"]],
  ["(^a|b$)c?", ["a", "b", "ac", "bc"]],
  ["(\\d{1,3}\\.){3}\\d{1,3}", ["192.168.1.254", "1.2.3", "1.2.3.4.5", "1234.1.1.1"]],
  ["https://([a-z0-9-]+\\.)*example\\.com", ["https://example.com", "https://a.b.example.com", "https://xexample.com"]],
  [
    "/api/v\\d+/users/[^/]+/posts/[^/]+/comments/[^/]+",
    ["/api/v1/users/a/posts/b/comments/c", "/api/v1/users/a/posts/b/comments/c/d", "/api/v1/users//posts/b/comments/c"]
  ]
];

@suite
class SafeRegExpTest {
  @test
  matchesLikeRegExp() {
    for (const [source, values] of SAME_AS_REGEXP) {
      const safe = new SafeRegExp(source);
      const native = new RegExp(`^(?:${source})$`);
      for (const value of values) {
        assert.strictEqual(safe.test(value), native.test(value), `/${source}/ on ${JSON.stringify(value)}`);
      }
    }
  }

  @test
  refusesWhatItDoesNotEvaluate() {
    for (const [source, reason] of [
      ["(a)\\1", /'\\1' is not supported/],
      ["\\bword", /'\\b' is not supported/],
      ["\\p{L}", /'\\p' is not supported/],
      ["a(?=b)", /Lookahead and lookbehind/],
      ["a(?<!b)", /Lookahead and lookbehind/],
      ["(a", /Missing '\)'/],
      ["a)", /Unmatched '\)'/],
      ["[a", /Missing '\]'/],
      ["[a-", /Missing '\]'/],
      ["[z-a]", /Range out of order/],
      ["a\\", /Nothing after/],
      ["\\x4", /2 hexadecimal digits/],
      ["\\u00g0", /4 hexadecimal digits/],
      ["*a", /Nothing to repeat with '\*'/],
      ["^*", /Nothing to repeat/],
      ["a**", /Nothing to repeat/],
      ["a{2}{3}", /Nothing to repeat/],
      ["a{", /'\{' must start a repetition/],
      ["a{3,2}", /Repetition out of order/],
      ["a".repeat(1025), /at most 1024 characters/],
      [".{0,512}.{0,512}.{0,512}.{0,512}.{0,512}x", /too large/],
      ["(){0,1000000}", /too large/],
      ["a{1000000}", /too large/]
    ] as [string, RegExp][]) {
      assert.throws(() => new SafeRegExp(source), reason, source);
      assert.throws(() => new SafeRegExp(source), SafeRegExpError, source);
      assert.match(SafeRegExp.check(source)!, reason);
    }
    assert.throws(() => new SafeRegExp(<any>12), /must be a string/);
    assert.strictEqual(SafeRegExp.check("a+"), undefined);
    assert.strictEqual(SafeRegExp.check("a{1,50}", { maxStates: 50 })?.includes("more than 50 states"), true);
    assert.strictEqual(SafeRegExp.check("abcd", { maxPatternLength: 3 })?.includes("at most 3"), true);
    // What reads nothing is not repeated: the pattern is compiled at once
    const start = Date.now();
    assert.strictEqual(new SafeRegExp("(((){4000}){4000}){4000}a").test("a"), true);
    assert.ok(Date.now() - start < 1000);
  }

  @test
  refusesLongValues() {
    assert.strictEqual(new SafeRegExp("a+").test("a".repeat(2048)), true);
    assert.strictEqual(new SafeRegExp("a+").test("a".repeat(2049)), false);
    assert.strictEqual(new SafeRegExp("a+", { maxLength: 3 }).test("aaaa"), false);
    assert.strictEqual(new SafeRegExp("a+").test(<any>undefined), false);
  }

  @test
  staysFastOnThePatternsThatBacktrack() {
    // Each of them takes seconds to years with RegExp on these values
    for (const [source, value] of [
      ["(a+)+", "a".repeat(2000) + "!"],
      ["(a|aa)+", "a".repeat(2000) + "!"],
      ["(a*)*b", "a".repeat(2000)],
      ["([a-z0-9-]+\\.?)+example\\.com", "a".repeat(2000)],
      [".*.*.*.*.*x", "a".repeat(2000)],
      [".{0,200}.{0,200}.{0,200}.{0,200}x", "a".repeat(800)]
    ]) {
      const pattern = new SafeRegExp(source);
      const start = Date.now();
      assert.strictEqual(pattern.test(value), false, source);
      assert.ok(Date.now() - start < 1000, `${source} took ${Date.now() - start}ms`);
    }
  }

  @test
  countsThePositionsAcrossTheTests() {
    const pattern = new SafeRegExp("(a|b)+c");
    (pattern as any).generation = 0xfffffffd;
    assert.strictEqual(pattern.test("abc"), true);
    assert.strictEqual(pattern.test("abab"), false);
    assert.ok((pattern as any).generation < 10);
  }
}
