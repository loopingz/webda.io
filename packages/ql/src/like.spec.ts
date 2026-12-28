import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  compileLike,
  LIKE_MAX_PATTERN_LENGTH,
  likeMatch,
  LikePatternError,
  parseLikePattern,
  renderLikePattern
} from "./like.js";
import {
  DEFAULT_QUERY_LIMITS,
  EvaluationBudget,
  evaluationBudget,
  getQueryLimits,
  QueryCostError,
  setEvaluationBudgetProvider,
  setQueryLimits
} from "./limits.js";
import { createParser, PartialValidator, QueryValidator, validateSyntax } from "./query.js";
import { escape, WebdaQLError } from "./webdaql-string.js";

/**
 * Reference LIKE: the textbook table over code points, quadratic and obviously right
 * @param value - the value
 * @param pattern - the LIKE pattern
 * @returns true if the whole value matches
 */
function referenceLike(value: string, pattern: string): boolean {
  const text = Array.from(value);
  const elements: { kind: "any" | "one" | "char"; char?: string }[] = [];
  for (const token of parseLikePattern(pattern)) {
    if (token.type === "literal") {
      elements.push(...Array.from(token.value).map(char => ({ kind: "char" as const, char })));
    } else {
      elements.push({ kind: token.type });
    }
  }
  let row = [true, ...text.map(() => false)];
  for (const element of elements) {
    const next = text.map(() => false);
    next.unshift(element.kind === "any" && row[0]);
    for (let i = 1; i <= text.length; i++) {
      next[i] =
        element.kind === "any"
          ? row[i] || next[i - 1]
          : row[i - 1] && (element.kind === "one" || element.char === text[i - 1]);
    }
    row = next;
  }
  return row[text.length];
}

@suite
class LikeTest {
  @test
  readsWildcardsAndEscapes() {
    assert.deepStrictEqual(parseLikePattern(""), []);
    assert.deepStrictEqual(parseLikePattern("abc"), [{ type: "literal", value: "abc" }]);
    assert.deepStrictEqual(parseLikePattern("a%%%b_"), [
      { type: "literal", value: "a" },
      { type: "any" },
      { type: "literal", value: "b" },
      { type: "one" }
    ]);
    // `\%`, `\_` and `\\` are literal; any other backslash is itself
    assert.deepStrictEqual(parseLikePattern("\\%\\_\\\\%\\x\\"), [
      { type: "literal", value: "%_\\" },
      { type: "any" },
      { type: "literal", value: "\\x\\" }
    ]);
    assert.doesNotThrow(() => parseLikePattern("a".repeat(LIKE_MAX_PATTERN_LENGTH)));
    assert.throws(() => parseLikePattern("a".repeat(LIKE_MAX_PATTERN_LENGTH + 1)), LikePatternError);
    assert.throws(() => compileLike("%".repeat(LIKE_MAX_PATTERN_LENGTH + 1)), /maximum length/);
  }

  @test
  writesThePatternForAnotherEngine() {
    const glob = (pattern: string) =>
      renderLikePattern(pattern, { any: "*", one: "?", literal: char => (char === "*" ? "[*]" : char) });
    assert.strictEqual(glob("a%b_c"), "a*b?c");
    assert.strictEqual(glob("a\\%*\\_"), "a%[*]_");
    assert.strictEqual(glob("%%"), "*");
    assert.strictEqual(glob(""), "");
    // A character outside the BMP is handed over whole
    assert.strictEqual(renderLikePattern("😀_", { any: "%", one: ".", literal: char => `<${char}>` }), "<😀>.");
  }

  @test
  matchesTheWholeValue() {
    const cases: [string, string, boolean][] = [
      ["abc", "abc", true],
      ["abc", "xabc", false],
      ["abc", "abcx", false],
      ["abc", "ab", false],
      ["", "", true],
      ["", "a", false],
      ["%", "", true],
      ["%", "anything\nat all", true],
      ["a%", "abc", true],
      ["a%", "xabc", false],
      ["%c", "abc", true],
      ["%c", "abcx", false],
      ["%b%", "abc", true],
      ["%b%", "ac", false],
      ["a%a", "a", false],
      ["a%a", "aa", true],
      ["ab%bc", "abc", false],
      ["ab%bc", "abbc", true],
      ["a%b%c", "a1b2c", true],
      ["a%b%c", "acb", false],
      ["%ab%ab%", "ab", false],
      ["%ab%ab%", "abab", true],
      ["%ab%ab", "abxabxab", true],
      ["/users/42/%", "/users/42/x", true],
      ["/users/42/%", "/evil/users/42/x", false],
      ["admin", "not-admin-at-all", false],
      // Case-sensitive, line breaks are characters
      ["A%", "abc", false],
      ["a%b", "a\nb", true],
      ["a_b", "a\nb", true],
      // One character, whatever its encoding
      ["_", "", false],
      ["_", "a", true],
      ["_", "ab", false],
      ["_", "😀", true],
      ["__", "😀", false],
      ["a_c", "a😀c", true],
      ["%_", "", false],
      ["%_", "😀", true],
      ["_%_", "a", false],
      ["_%_", "ab", true],
      ["%_b_%", "abc", true],
      ["%_b_%", "bc", false],
      ["%_b_%", "ab", false],
      ["%a_c%a_c%", "abcabc", true],
      ["%a_c%a_c%", "abcac", false],
      ["%a_c", "abcaxc", true],
      ["a_%_c", "abc", false],
      ["a_%_c", "abbc", true],
      // Escapes
      ["100\\%", "100%", true],
      ["100\\%", "1000", false],
      ["a\\_b", "a_b", true],
      ["a\\_b", "axb", false],
      ["a\\\\%", "a\\anything", true],
      ["a\\\\%", "a%", false],
      ["a\\b", "a\\b", true],
      ["_\\", "x\\", true]
    ];
    for (const [pattern, value, expected] of cases) {
      assert.strictEqual(
        likeMatch(value, pattern),
        expected,
        `${JSON.stringify(value)} LIKE ${JSON.stringify(pattern)}`
      );
      assert.strictEqual(referenceLike(value, pattern), expected, `reference ${JSON.stringify(pattern)}`);
    }
  }

  @test
  agreesWithTheReferenceOnRandomInput() {
    let seed = 12345;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const pick = (alphabet: string[], length: number) =>
      Array.from({ length }, () => alphabet[random(alphabet.length)]).join("");
    const patternAlphabet = ["a", "b", "%", "_", "a", "\\", "😀"];
    const valueAlphabet = ["a", "b", "a", "\\", "%", "😀"];
    for (let i = 0; i < 20000; i++) {
      const pattern = pick(patternAlphabet, random(9));
      const value = pick(valueAlphabet, random(10));
      assert.strictEqual(
        compileLike(pattern)(value, new EvaluationBudget()),
        referenceLike(value, pattern),
        `${JSON.stringify(value)} LIKE ${JSON.stringify(pattern)}`
      );
    }
  }

  @test
  findsSegmentsLongerThanOneMachineWord() {
    // 70 characters with a `_` in each 32-bit word of the automaton
    const segment = `${"ab".repeat(15)}_x${"cd".repeat(15)}_y${"ef".repeat(3)}`;
    const text = segment.replace(/_/g, "Z");
    assert.strictEqual(segment.length, 70);
    assert.ok(likeMatch(`noise ${text} noise`, `%${segment}%`));
    assert.ok(likeMatch(`${text.slice(0, 40)}${text}`, `%${segment}`));
    assert.ok(!likeMatch(`noise ${text.slice(0, 69)}! noise`, `%${segment}%`));
    assert.ok(!likeMatch(`noise ${text.slice(1)} noise`, `%${segment}%`));
    // Exactly one word
    const word = `${"a".repeat(31)}_`;
    assert.ok(likeMatch(`${"a".repeat(40)}b`, `%${word}%`));
    assert.ok(!likeMatch("a".repeat(31), `%${word}%`));
  }

  @test
  costGrowsWithTheValueNotWithTheWildcards() {
    const steps = (value: string, pattern: string) => {
      const budget = new EvaluationBudget(Number.MAX_SAFE_INTEGER);
      // Compiled once: the steps are the ones of the match
      likeMatch(value, pattern);
      assert.strictEqual(likeMatch(value, pattern, budget), false);
      return budget.used;
    };
    const size = 20000;
    const text = "a".repeat(size);
    // Two steps per character for a literal, whatever the number of wildcards and the length of the segments
    for (const pattern of ["%a%a%b%", `${"%a".repeat(250)}%b%`, `%${"a".repeat(500)}b%`, `%b${"a".repeat(500)}%`]) {
      assert.ok(steps(text, pattern) <= 2 * size + 600, pattern);
    }
    // With `_`, one more step per 32 elements of the segment
    for (const [pattern, perCharacter] of [
      ["%_a%_a%_b%", 9],
      [`${"%_a".repeat(100)}%_b%`, 9],
      [`%${"_a".repeat(250)}b%`, 24],
      [`%${"_".repeat(500)}b%`, 24]
    ] as [string, number][]) {
      assert.ok(steps(text, pattern) <= perCharacter * size + 1000, pattern);
      assert.ok(steps(text + text, pattern) <= 2 * perCharacter * size + 1000, pattern);
    }
    // Refused on its length, or on its ends, without reading it
    assert.ok(steps(text, "_") < 10);
    assert.ok(steps(text, "%a%b") < 10);
  }

  @test
  compilesAPatternInLinearSteps() {
    const budget = new EvaluationBudget();
    likeMatch("", "z".repeat(LIKE_MAX_PATTERN_LENGTH), budget);
    assert.ok(budget.used <= 20 * LIKE_MAX_PATTERN_LENGTH);
  }

  @test
  boundsTheSumOfTheTermsAndOfTheRows() {
    const text = "a".repeat(100000);
    const query = (terms: number) =>
      new QueryValidator(Array.from({ length: terms }, (_, i) => `text LIKE '%b${i}%'`).join(" OR "));
    // One evaluation: each term is cheap, their sum is not
    assert.strictEqual(query(100).eval({ text }), false);
    assert.throws(() => query(1000).eval({ text }), QueryCostError);
    // The rows of one query share its budget
    const filter = query(100).getExpression();
    const budget = new EvaluationBudget();
    let rows = 0;
    assert.throws(() => {
      for (; rows < 1000; rows++) filter.eval({ text }, budget);
    }, QueryCostError);
    assert.ok(rows >= 1 && rows <= 3, `${rows} rows`);
    assert.ok(budget.used <= budget.max);
    // Spent once, spent for good
    assert.throws(() => new QueryValidator("a = 1").getExpression().eval({ a: 1 }, budget), QueryCostError);
  }

  @test
  countsEveryOperator() {
    const steps = (query: string, row: any, expected: boolean) => {
      const budget = new EvaluationBudget();
      assert.strictEqual(new QueryValidator(query).getExpression().eval(row, budget), expected, query);
      return budget.used;
    };
    const list = Array.from({ length: 1000 }, (_, i) => i);
    assert.ok(steps("a = 1 AND b.c.d = 2", { a: 1, b: { c: { d: 2 } } }, true) < 30);
    assert.ok(steps(`a IN [${list.join(", ")}]`, { a: -1 }, false) >= 1000);
    assert.ok(steps("a CONTAINS 'x'", { a: list }, false) >= 1000);
    assert.strictEqual(steps("a CONTAINS 'x'", { a: 1 }, false) < 30, true);
    // A stored list compares as its text, written again for each term
    for (const operator of ["=", "<", "LIKE"]) {
      assert.ok(steps(`a ${operator} 'x'`, { a: list }, operator === "<") >= list.toString().length, operator);
    }
    assert.ok(steps("a = '1,,2,3,x'", { a: [1, null, [2, [3]], "x"] }, true) < 200);
    for (const value of [[], [undefined], [[]], [[], []], [1, [], [null, 2]], [["a", ["b"]], "c"], [true, {}]]) {
      assert.ok(steps(escape(["a = ", ""], [value.toString()]), { a: value }, true) < 200, JSON.stringify(value));
    }
    // The steps of a nested list grow with its depth, not with its square
    let nested: any = [];
    for (let i = 0; i < 50000; i++) nested = [nested];
    assert.ok(steps("a = 'x'", { a: nested }, false) <= 5 * 50000);
    // Objects compare as JavaScript does
    assert.ok(steps("a = '[object Object]'", { a: {} }, true) < 200);
    assert.ok(steps("a > 4", { a: { valueOf: () => 5 } }, true) < 200);
    const date = new Date("2020-06-15T12:00:00.000Z");
    assert.ok(steps("a >= 1000 AND a = '2020-06-15T12:00:00.000Z'", { a: date }, true) < 200);
    assert.ok(steps("a LIKE '% 2020 %'", { a: date }, true) < 2000);
  }

  @test
  sharesTheBudgetOfARequest() {
    const request = new EvaluationBudget(1000);
    try {
      setEvaluationBudgetProvider(() => request);
      assert.strictEqual(evaluationBudget(), request);
      assert.ok(new QueryValidator("a = 1").eval({ a: 1 }));
      assert.ok(request.used > 0);
      assert.throws(
        () => {
          for (let i = 0; i < 1000; i++) new QueryValidator("a = 1 OR a = 2").eval({ a: 3 });
        },
        (err: any) => err instanceof QueryCostError && err.getResponseCode() === 400 && /1000 steps/.test(err.message)
      );
      // Outside of a request, each query has its own
      setEvaluationBudgetProvider(() => undefined);
      assert.ok(new QueryValidator("a = 1").eval({ a: 1 }));
    } finally {
      setEvaluationBudgetProvider();
    }
    assert.notStrictEqual(evaluationBudget(), evaluationBudget());
    assert.strictEqual(evaluationBudget().max, DEFAULT_QUERY_LIMITS.maxSteps);
  }

  @test
  keepsTheLastCompiledPatterns() {
    for (let i = 0; i < 600; i++) {
      assert.ok(likeMatch(`v${i}`, `v${i}`));
      assert.ok(!likeMatch(`v${i}`, `v${i + 1}`));
    }
    // Evicted and compiled again
    assert.ok(likeMatch("v0", "v0"));
  }

  @test
  evaluatorsAnchorAndCheckThePattern() {
    for (const Validator of [QueryValidator, PartialValidator]) {
      assert.ok(!new Validator("role LIKE 'admin'").eval({ role: "not-admin-at-all" }));
      assert.ok(new Validator("role LIKE 'admin'").eval({ role: "admin" }));
      assert.ok(!new Validator("path LIKE '/users/42/%'").eval({ path: "/evil/users/42/x" }));
      assert.ok(!new Validator("s LIKE ''").eval({ s: "anything" }));
      assert.ok(new Validator("s LIKE 'a%b'").eval({ s: "a\nb" }));
      assert.ok(new Validator("n LIKE '1_'").eval({ n: 13 }));
      assert.ok(!new Validator("n LIKE '1'").eval({ n: 13 }));
      assert.throws(() => new Validator(`s LIKE '${"a".repeat(513)}'`), SyntaxError);
    }
  }

  @test
  boundsLengthDepthAndTerms() {
    try {
      assert.deepStrictEqual(getQueryLimits(), DEFAULT_QUERY_LIMITS);
      const atLimit = `a = '${"x".repeat(DEFAULT_QUERY_LIMITS.maxLength - 6)}'`;
      assert.strictEqual(atLimit.length, DEFAULT_QUERY_LIMITS.maxLength);
      assert.doesNotThrow(() => new QueryValidator(atLimit));
      assert.throws(() => new QueryValidator(`${atLimit} `), /longer than 65536 characters/);
      assert.throws(() => validateSyntax(`${atLimit} `), SyntaxError);
      assert.throws(() => createParser(`${atLimit} `, { tolerant: true }), SyntaxError);

      const nested = (depth: number) => `${"(".repeat(depth)}a = 1${")".repeat(depth)}`;
      assert.ok(new QueryValidator(nested(64)).eval({ a: 1 }));
      assert.throws(() => new QueryValidator(nested(65)), /nests deeper than 64 levels/);
      // Parentheses side by side are not nesting
      assert.doesNotThrow(() => new QueryValidator(Array.from({ length: 100 }, () => "(a = 1)").join(" OR ")));

      const chain = (terms: number) => Array.from({ length: terms }, (_, i) => `a = ${i}`).join(" OR ");
      assert.ok(new QueryValidator(chain(1024)).eval({ a: 1023 }));
      assert.throws(() => new QueryValidator(chain(1025)), /more than 1024 terms/);
      const list = (values: number) => `a IN [${Array.from({ length: values }, (_, i) => i).join(", ")}]`;
      assert.ok(new QueryValidator(list(1024)).eval({ a: 1023 }));
      assert.throws(() => new QueryValidator(list(1025)), /more than 1024 terms/);
      assert.throws(() => new QueryValidator(`${chain(600)} AND a IS NOT NULL AND ${list(425)}`), /terms/);
      // A tolerant parser, used for completion, reads whatever it is given
      assert.doesNotThrow(() => createParser(nested(65), { tolerant: true }));

      assert.deepStrictEqual(setQueryLimits({ maxDepth: 2 }), { ...DEFAULT_QUERY_LIMITS, maxDepth: 2 });
      assert.doesNotThrow(() => new QueryValidator(nested(2)));
      assert.throws(() => new QueryValidator(nested(3)), /nests deeper than 2 levels/);
      setQueryLimits({ maxTerms: 2, maxLength: 20 });
      assert.doesNotThrow(() => new QueryValidator("a = 1 AND b = 2"));
      assert.throws(() => new QueryValidator("a=1 AND b=2 AND c=3"), /more than 2 terms/);
      assert.throws(() => new QueryValidator("a = 1 AND b = 2 AND c = 3"), /longer than 20 characters/);
      for (const value of [0, -1, 1.5, NaN, Infinity, "10" as any]) {
        assert.throws(() => setQueryLimits({ maxTerms: value }), WebdaQLError);
      }
      assert.deepStrictEqual(getQueryLimits(), { ...DEFAULT_QUERY_LIMITS, maxLength: 20, maxDepth: 2, maxTerms: 2 });
      assert.deepStrictEqual(setQueryLimits(), DEFAULT_QUERY_LIMITS);
    } finally {
      setQueryLimits();
    }
  }
}
