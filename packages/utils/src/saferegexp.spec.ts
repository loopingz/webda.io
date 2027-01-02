import { suite, test } from "@webda/test";
import * as assert from "assert";
import { SafeRegExp, SafeRegExpBudgetError, SafeRegExpError, type SafeRegExpOptions } from "./index.js";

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
  ["[c-ea-db-fa]+", ["abcdef", "g", "`"]],
  ["[^b-da-c]+", ["efg", "a", "d"]],
  ["[\\u0100-\\u0200\\u0150-\\u0300\\u0400]+", ["\u0100\u0250\u0300\u0400", "\u0301", "\u00ff", "\u0401"]],
  ["[^\\u0100-\\uffff]+", ["a\u00ff", "\u0100", "\uffff"]],
  ["[^\\x00-\\uffff]", ["a", "\uffff", ""]],
  ["[\\x00-\\uffff]", ["a", "\uffff", "\u0000", ""]],
  ["[\\xf0-\\u0110]+", ["\u00f0\u00ff\u0100\u0110", "\u00ef", "\u0111"]],
  ["[\\s\\S]+", ["a \u2028\uffff"]],
  ["[\\u4e00\\u4e02\\u4e04\\u4e06\\u4e08]+", ["\u4e00\u4e04\u4e08", "\u4e01", "\u4e07", "\u4e09", "\u4dff"]],
  ["(\\d{1,3}\\.){3}\\d{1,3}", ["192.168.1.254", "1.2.3", "1.2.3.4.5", "1234.1.1.1"]],
  ["https://([a-z0-9-]+\\.)*example\\.com", ["https://example.com", "https://a.b.example.com", "https://xexample.com"]],
  [
    "/api/v\\d+/users/[^/]+/posts/[^/]+/comments/[^/]+",
    ["/api/v1/users/a/posts/b/comments/c", "/api/v1/users/a/posts/b/comments/c/d", "/api/v1/users//posts/b/comments/c"]
  ]
];

/**
 * Counts what a pattern costs: a duration depends on the machine, and on what else it runs
 */
class CountedRegExp extends SafeRegExp {
  /** Nodes compiled and instructions followed, by every pattern */
  static work = { compiled: 0, followed: 0 };

  /**
   * @returns the number of instructions of the pattern
   */
  get size(): number {
    return this.operations.length;
  }

  /** @override */
  protected emit(node: any): void {
    CountedRegExp.work.compiled++;
    super.emit(node);
  }

  /** @override */
  protected follow(list: Int32Array, count: number, from: number, atStart: boolean, atEnd: boolean): number {
    CountedRegExp.work.followed++;
    return super.follow(list, count, from, atStart, atEnd);
  }
}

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
    // What reads nothing is not repeated: the pattern is compiled once, not 4000 times for each of its three levels
    CountedRegExp.work.compiled = 0;
    assert.strictEqual(new CountedRegExp("(((){4000}){4000}){4000}a").test("a"), true);
    assert.ok(CountedRegExp.work.compiled < 20, `${CountedRegExp.work.compiled} nodes compiled`);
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
      const pattern = new CountedRegExp(source);
      CountedRegExp.work.followed = 0;
      assert.strictEqual(pattern.test(value), false, source);
      // Each instruction is followed at most once for each character, and once before the first one
      const { followed } = CountedRegExp.work;
      assert.ok(followed <= pattern.size * (value.length + 1), `${source} followed ${followed} instructions`);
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

  @test
  readsAClassLikeRegExpHoweverItIsWritten() {
    const random = generator(7);
    const codes = [0, 9, 31, 32, 47, 48, 57, 64, 65, 90, 97, 122, 127, 128, 255, 256, 257, 0x2028, 0x4e00, 0xffff];
    for (let i = 0; i < 300; i++) {
      const source = randomClass(random, 1 + (random() % 12));
      const safe = new SafeRegExp(source);
      const native = new RegExp(`^(?:${source})$`);
      for (const code of codes) {
        const value = String.fromCharCode(code);
        assert.strictEqual(safe.test(value), native.test(value), `/${source}/ on \\u${code.toString(16)}`);
      }
    }
  }

  @test
  givesUpATestOverItsSteps() {
    const source = "(a*){600}";
    const value = "a".repeat(2048);
    assert.throws(() => new SafeRegExp(source).test(value), SafeRegExpBudgetError);
    assert.throws(
      () => new SafeRegExp(source).test(value),
      /needs more than 1000000 steps on a value of 2048 characters/
    );
    assert.ok(new SafeRegExpBudgetError("x") instanceof SafeRegExpError);
    assert.strictEqual(new SafeRegExp(source, { maxSteps: 10_000_000 }).test(value), true);
    // The same pattern is tested again after it gave up
    const pattern = new SafeRegExp("(a*){100}", { maxSteps: 5000 });
    assert.throws(() => pattern.test(value), SafeRegExpBudgetError);
    assert.strictEqual(pattern.test("aaa"), true);
    assert.strictEqual(pattern.test("aab"), false);
  }

  @test
  refusesGroupsThatReadNothingRepeated() {
    const source = `(${"()".repeat(100)}){0,4000}`;
    assert.throws(() => new SafeRegExp(source), /repeats groups that read nothing/);
    assert.throws(() => new SafeRegExp(source), SafeRegExpError);
    assert.strictEqual(new SafeRegExp(`(${"()".repeat(100)}){0,40}a`).test("a"), true);
  }

  @test
  costsTheSameWhateverAClassHolds() {
    // A class costs one step for a character, however many items it was written with
    const value = "b".repeat(511) + "c";
    const steps = (source: string, text: string = value) => {
      const pattern = new SafeRegExp(source, { maxStates: 2000, maxSteps: Infinity });
      assert.strictEqual(pattern.test(text), false);
      return (pattern as any).steps as number;
    };
    assert.strictEqual(steps(`([${"a".repeat(498)}b]*){660}`), steps("([ab]*){660}"));
    assert.strictEqual(steps(`([${"ab".repeat(249)}]*){660}`), steps("([ab]*){660}"));
    // Above the bitmap a class is searched by halves: 120 ranges are 7 steps at most
    const high = "\u9000".repeat(511) + "c";
    const items = Array.from({ length: 120 }, (_, i) => String.fromCharCode(0x4e00 + i * 2)).join("");
    assert.ok(steps(`([${items}\u9000]*){660}`, high) < 4 * steps("([\u9000]*){660}", high));
  }

  @test
  boundsEveryPatternOfAKey() {
    assertBounded({ maxPatternLength: 512, maxStates: 2000, maxLength: 2048 });
  }

  @test
  boundsEveryPatternOfAnOrigin() {
    assertBounded({ maxPatternLength: 512, maxStates: 2000, maxLength: 512, maxSteps: 50_000 });
  }

  @test
  boundsEveryPatternOfTheDefaultLimits() {
    assertBounded({});
  }

  @test
  partialMatchesAnywhereUnlessAnchored() {
    const cases: [string, string, boolean][] = [
      ["^/internal/", "/internal/jobs", true],
      ["^/internal/", "/x/internal/jobs", false],
      ["^/metrics$", "/metrics", true],
      ["^/metrics$", "/metrics/extra", false],
      ["/admin", "/v1/admin/users", true],
      ["/admin", "/v1/users", false],
      ["^foo|bar$", "foobar", true],
      ["^foo|bar$", "xxbar", true],
      ["^foo|bar$", "xfooy", false],
      ["", "anything", true],
      ["line2", "line1\nline2\nline3", true],
      ["^/(a+)+$", "/" + "a".repeat(32) + "!", false]
    ];
    for (const [source, value, expected] of cases) {
      assert.strictEqual(new SafeRegExp(source, { partial: true }).test(value), expected, `${source} on ${value}`);
    }
    // Partial wrapping must still reject unbalanced parentheses in source
    assert.throws(() => new SafeRegExp("a)(b", { partial: true }), SafeRegExpError);
    assert.throws(() => new SafeRegExp("(", { partial: true }), SafeRegExpError);
  }
}

/**
 * Test patterns at the limits, written to keep as many states as possible in play, then drawn at random: none takes
 * more than its steps
 * @param options - the limits
 */
function assertBounded(options: SafeRegExpOptions): void {
  const random = generator(42);
  const maxPatternLength = options.maxPatternLength ?? 1024;
  const maxStates = options.maxStates ?? 5000;
  const maxLength = options.maxLength ?? 2048;
  const maxSteps = options.maxSteps ?? 1_000_000;
  const sources = adversarialPatterns(maxPatternLength, maxStates);
  for (let i = 0; i < 25; i++) sources.push(randomPattern(random, maxPatternLength));
  let tests = 0;
  let gaveUp = 0;
  let slowest = 0;
  for (const source of sources) {
    let pattern: SafeRegExp;
    try {
      pattern = new SafeRegExp(source, options);
    } catch (err) {
      assert.ok(err instanceof SafeRegExpError, `${source}: ${err}`);
      continue;
    }
    const states = (pattern as any).operations.length;
    assert.ok(states <= maxStates);
    for (const value of [
      "a".repeat(maxLength),
      "ab".repeat(maxLength / 2 - 1) + "a!",
      "\u9000".repeat(maxLength - 1) + "!"
    ]) {
      const start = performance.now();
      try {
        assert.strictEqual(typeof pattern.test(value), "boolean");
      } catch (err) {
        assert.ok(err instanceof SafeRegExpBudgetError, `${source}: ${err}`);
        gaveUp++;
      }
      slowest = Math.max(slowest, performance.now() - start);
      tests++;
      // What is counted is what is done: a test stops at the character that goes over the steps, and a character
      // costs a pattern its states a few times
      const steps = (pattern as any).steps;
      assert.ok(steps <= maxSteps + 16 * states, `${source} took ${steps} steps`);
    }
  }
  assert.ok(tests > 150, `${tests} tests`);
  assert.ok(gaveUp > 10, `${gaveUp} tests over the steps`);
  // A million steps are 3 ms on a laptop: the bound is for a loaded machine
  assert.ok(slowest < 500, `The slowest test took ${slowest}ms`);
}

/**
 * Numbers that are the same at each run
 * @param seed - where to start
 * @returns the next number, a positive integer
 */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state >>> 8;
  };
}

/**
 * A character class drawn at random: characters, ranges and escapes that overlap
 * @param random - the numbers
 * @param items - how many items it has
 * @returns the class
 */
function randomClass(random: () => number, items: number): string {
  const characters = [
    "a",
    "b",
    "z",
    "0",
    "9",
    "A",
    "_",
    " ",
    "\\x7f",
    "\\xff",
    "\\u0100",
    "\\u2028",
    "\\u4e00",
    "\\uffff"
  ];
  const escapes = ["\\d", "\\D", "\\w", "\\W", "\\s", "\\S", "\\t", "\\n"];
  const ranges = [
    "a-z",
    "0-9",
    "b-y",
    "A-Z",
    "\\x00-\\x20",
    "\\x80-\\u0101",
    "\\u0100-\\u4e00",
    "\\u2000-\\uffff",
    "9-a"
  ];
  let source = random() % 3 === 0 ? "[^" : "[";
  for (let i = 0; i < items; i++) {
    const list = [characters, escapes, ranges][random() % 3];
    source += list[random() % list.length];
  }
  return source + "]";
}

/**
 * A pattern drawn at random, of the syntax that is supported
 * @param random - the numbers
 * @param maxLength - the length it has at most
 * @returns the pattern
 */
function randomPattern(random: () => number, maxLength: number): string {
  const atoms = [
    "a",
    "b",
    ".",
    "\\w",
    "\\S",
    "[ab]",
    "[^!]",
    "[a-z0-9-]",
    "[\\u4e00-\\u9fff]",
    "(a|ab|b)",
    "(a*)",
    "(.|a)",
    "()"
  ];
  const quantifiers = ["", "", "*", "+", "?", "*?", "{2}", "{0,9}", "{3,}", "{1,40}", "{50}", "{0,300}"];
  const length = 10 + (random() % (maxLength - 10));
  let source = "";
  let depth = 0;
  for (;;) {
    let piece: string;
    const draw = random() % 10;
    if (draw === 0 && depth < 4) {
      piece = "(";
      depth++;
    } else if (draw === 1 && depth > 0) {
      piece = ")" + quantifiers[random() % quantifiers.length];
      depth--;
    } else if (draw === 2) {
      piece = randomClass(random, 1 + (random() % 30)) + quantifiers[random() % quantifiers.length];
    } else if (draw === 3) {
      piece = "|";
    } else {
      piece = atoms[random() % atoms.length] + quantifiers[random() % quantifiers.length];
    }
    if (source.length + piece.length + depth * 7 > length) break;
    source += piece;
  }
  while (depth-- > 0) source += ")" + quantifiers[random() % quantifiers.length];
  return source;
}

/**
 * Patterns that keep most of their states in play at each character, as large as the limits accept
 * @param maxPatternLength - the longest pattern
 * @param maxStates - the most states
 * @returns the patterns
 */
function adversarialPatterns(maxPatternLength: number, maxStates: number): string[] {
  const sources: string[] = [];
  const room = maxPatternLength - 12;
  const wide = Array.from({ length: Math.floor(room / 2) }, (_, i) => String.fromCharCode(0x4e00 + i * 2)).join("");
  const classes = [
    "a",
    ".",
    "[ab]",
    `[${"a".repeat(room - 1)}b]`,
    `[${"ab".repeat(room / 2)}]`,
    `[^${"!".repeat(room - 1)}]`,
    `[${"\\S".repeat(room / 2)}]`,
    `[${wide}\u9000a]`
  ];
  for (const set of classes) {
    // Each repetition of a starred class is three states, of a bounded one two
    const starred = Math.floor((maxStates - 1) / 3);
    const bounded = Math.floor((maxStates - 1) / 2);
    sources.push(`(${set}*){${starred}}`, `(${set}*){${starred - 1}}!`);
    sources.push(`${set}{0,${bounded}}`, `(${set}{0,${Math.floor(bounded / 4) - 1}}){4}!`);
    sources.push(`((${set}*)*)*!`, `(${set}|${set}${set})+!`);
  }
  // Alternatives of one character, as many as the pattern holds, repeated
  const alternatives = Array.from({ length: Math.floor(room / 2) }, () => "a").join("|");
  sources.push(`(${alternatives})*`, `(${alternatives})*!`, `(${alternatives}){2,}!`);
  sources.push(`(${"a?".repeat(room / 2)})*!`, `(${".*".repeat(room / 2)})!`, `(${"(a*)".repeat(room / 4)})*!`);
  return sources;
}
