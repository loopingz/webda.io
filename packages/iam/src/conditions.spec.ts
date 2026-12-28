import { suite, test } from "@webda/test";
import * as assert from "assert";
import { analyzeCondition, compileCondition, evaluateCondition, PolicyCompileError } from "./conditions.js";

@suite
class ConditionsTest {
  @test
  acceptsSupportedExpressions() {
    for (const condition of [
      "r.ctx.input.status != 'archived'",
      "r.ctx.input.amount < 1000 && r.ctx.user.uuid == r.ctx.input.owner",
      "includes(r.ctx.user.groups, 'admins') || !r.ctx.input.draft",
      "globMatch(r.ctx.input.path, '/public/*')",
      "ipMatch(r.ctx.http.ip, '10.0.0.0/8')",
      "r.ctx.input['status'] == 'open' ? true : false",
      "r.ctx.now % 2 == 0",
      "includes(['a', 'b'], r.ctx.input.kind)"
    ]) {
      assert.doesNotThrow(() => analyzeCondition(condition), condition);
    }
  }

  @test
  detectsInputReads() {
    assert.strictEqual(analyzeCondition("r.ctx.input.status == 'x'").readsInput, true);
    assert.strictEqual(analyzeCondition("r.ctx['input'].status == 'x'").readsInput, true);
    assert.strictEqual(analyzeCondition("includes(r.ctx.user.groups, 'a')").readsInput, false);
    assert.strictEqual(analyzeCondition("r.ctx.http.method == 'GET'").readsInput, false);
  }

  @test
  rejectsEscapes() {
    for (const condition of [
      "r.ctx.constructor.constructor('return process')()",
      "r.ctx.input.__proto__",
      "r.ctx.input.prototype",
      "r.ctx.input[r.ctx.input.key]",
      "process.exit()",
      "r.sub",
      "r",
      "this",
      "eval('1')",
      "regexMatch(r.ctx.input.name, '(a+)+$')",
      "r.ctx.input.toString()",
      "a, b",
      "includes.constructor('return process')()",
      "includes(r.ctx.input.a, 1).length",
      "typeof r.ctx.input.a",
      "r.ctx.input.a++"
    ]) {
      assert.throws(() => analyzeCondition(condition), PolicyCompileError, condition);
    }
  }

  @test
  rejectsLiteralKeyEscapes() {
    for (const condition of ["r.ctx['constructor']", "r.ctx.input['__proto__'].x", "r['ctx'].input['prototype']"]) {
      assert.throws(() => analyzeCondition(condition), PolicyCompileError, condition);
    }
  }

  @test
  rejectsOperatorsWithoutSemantics() {
    for (const condition of [
      "~r.ctx.input.x",
      "+r.ctx.input.x",
      "r.ctx.input.x ^ r.ctx.input.y",
      "r.ctx.input.x | r.ctx.input.y",
      "r.ctx.input.x & 1",
      "r.ctx.input.x << 1",
      "r.ctx.input.x >>> 1"
    ]) {
      assert.throws(() => analyzeCondition(condition), /Operator '.+' is not allowed/, condition);
    }
  }

  @test
  acceptsAnySpellingOfAPath() {
    for (const condition of [
      "true?r.ctx.input.x:false",
      "includes([r.ctx.input.x], 'a')",
      "r.ctx.input.x%r.ctx.input.x == 0",
      "(r).ctx.input.x == 1",
      "r['ctx'].input.x == 1",
      "r.ctx.input.s == ' r.ctx'"
    ]) {
      assert.strictEqual(analyzeCondition(condition).readsInput, true, condition);
    }
  }

  @test
  rejectsSyntaxErrors() {
    assert.throws(() => analyzeCondition("r.ctx.input.status =="), PolicyCompileError);
  }

  /**
   * Evaluate a condition
   * @param condition - the expression
   * @param input - the operation input
   * @param extra - other fields of the request context
   * @returns true, false, or undefined when the condition cannot be evaluated
   */
  evaluate(condition: string, input?: any, extra: any = {}): boolean | undefined {
    return evaluateCondition(compileCondition(condition), { input, ...extra });
  }

  /**
   * Check a truth table
   * @param condition - the expression, reading `r.ctx.input.a` and `r.ctx.input.b`
   * @param rows - the input and the expected result of each row
   */
  table(condition: string, rows: [input: any, expected: boolean | undefined][]) {
    for (const [input, expected] of rows) {
      assert.strictEqual(this.evaluate(condition, input), expected, `${condition} with ${JSON.stringify(input)}`);
    }
  }

  @test
  equalityIsStrictAndTyped() {
    this.table("r.ctx.input.a == 'x'", [
      [{ a: "x" }, true],
      [{ a: "X" }, false],
      [{ a: "y" }, false],
      [{}, undefined],
      [{ a: null }, undefined],
      [{ a: ["x"] }, undefined],
      [{ a: { toString: "x" } }, undefined],
      [{ a: 1 }, undefined],
      [undefined, undefined]
    ]);
    this.table("r.ctx.input.a != 'x'", [
      [{ a: "y" }, true],
      [{ a: "x" }, false],
      [{}, undefined],
      [{ a: 0 }, undefined]
    ]);
    this.table("r.ctx.input.a === 1 || r.ctx.input.a !== 1", [
      [{ a: 1 }, true],
      [{ a: 2 }, true],
      [{ a: "1" }, undefined],
      [{ a: true }, undefined]
    ]);
    this.table("r.ctx.input.a == r.ctx.input.b", [
      [{ a: 1, b: 1 }, true],
      [{ a: true, b: true }, true],
      [{ a: 1, b: 2 }, false],
      [{}, undefined],
      [{ a: null, b: null }, undefined],
      [{ a: 1, b: "1" }, undefined],
      [{ a: [], b: [] }, undefined]
    ]);
  }

  @test
  nullTestsAreDefinite() {
    this.table("r.ctx.input.a == null", [
      [{}, true],
      [{ a: null }, true],
      [undefined, true],
      [{ a: 0 }, false],
      [{ a: "" }, false],
      [{ a: [] }, false]
    ]);
    this.table("null !== r.ctx.input.a.b", [
      [{ a: { b: 1 } }, true],
      [{ a: {} }, false],
      [{}, false],
      [{ a: "text" }, false]
    ]);
    this.table("(r.ctx.input.a + 1) != null", [
      [{ a: 1 }, true],
      [{}, undefined]
    ]);
    this.table("r.ctx.input.a != null && r.ctx.input.a > 10", [
      [{}, false],
      [{ a: null }, false],
      [{ a: 5 }, false],
      [{ a: 50 }, true],
      [{ a: "50" }, undefined]
    ]);
  }

  @test
  orderingNeedsTwoNumbersOrTwoStrings() {
    this.table("r.ctx.input.a < 10", [
      [{ a: 5 }, true],
      [{ a: 10 }, false],
      [{ a: null }, undefined],
      [{}, undefined],
      [{ a: "5" }, undefined],
      [{ a: "" }, undefined],
      [{ a: true }, undefined],
      [{ a: [5] }, undefined]
    ]);
    this.table("r.ctx.input.a <= r.ctx.input.b", [
      [{ a: 1, b: 1 }, true],
      [{ a: "a", b: "b" }, true],
      [{ a: "b", b: "a" }, false],
      [{ a: true, b: true }, undefined],
      [{ a: 1, b: "1" }, undefined]
    ]);
    this.table("r.ctx.input.a > r.ctx.input.b", [
      [{ a: 2, b: 1 }, true],
      [{ a: 1, b: 2 }, false]
    ]);
    this.table("r.ctx.input.a >= r.ctx.input.b", [
      [{ a: 2, b: 2 }, true],
      [{ a: 1, b: 2 }, false],
      [{ a: 1 }, undefined]
    ]);
  }

  @test
  arithmeticNeedsNumbers() {
    this.table("r.ctx.input.a + r.ctx.input.b == 3", [
      [{ a: 1, b: 2 }, true],
      [{ a: "1", b: 2 }, undefined],
      [{ a: 1 }, undefined]
    ]);
    this.table("r.ctx.input.a + r.ctx.input.b == 'ab'", [
      [{ a: "a", b: "b" }, true],
      [{ a: "a", b: 1 }, undefined]
    ]);
    this.table("r.ctx.input.a - r.ctx.input.b == 1", [
      [{ a: 3, b: 2 }, true],
      [{ a: "3", b: "2" }, undefined],
      [{ a: true, b: false }, undefined]
    ]);
    this.table("r.ctx.input.a * r.ctx.input.b == 6", [[{ a: 3, b: 2 }, true]]);
    this.table("r.ctx.input.a / r.ctx.input.b == 2", [
      [{ a: 4, b: 2 }, true],
      [{ a: 4, b: 0 }, undefined]
    ]);
    this.table("r.ctx.input.a % r.ctx.input.b == 1", [
      [{ a: 5, b: 2 }, true],
      [{ a: 5, b: 0 }, undefined]
    ]);
    this.table("-r.ctx.input.a == -1", [
      [{ a: 1 }, true],
      [{ a: "1" }, undefined],
      [{}, undefined]
    ]);
    assert.strictEqual(this.evaluate("r.ctx.input.a == 1", { a: NaN }), undefined);
    assert.strictEqual(this.evaluate("-r.ctx.input.a < 1", { a: NaN }), undefined);
  }

  @test
  logicIsThreeValued() {
    this.table("r.ctx.input.a && r.ctx.input.b", [
      [{ a: true, b: true }, true],
      [{ a: true, b: false }, false],
      [{ a: false }, false],
      [{ b: false }, false],
      [{ a: true }, undefined],
      [{ b: true }, undefined],
      [{}, undefined],
      [{ a: 1, b: true }, undefined]
    ]);
    this.table("r.ctx.input.a || r.ctx.input.b", [
      [{ a: false, b: false }, false],
      [{ a: false, b: true }, true],
      [{ a: true }, true],
      [{ b: true }, true],
      [{ a: false }, undefined],
      [{ b: false }, undefined],
      [{}, undefined],
      [{ a: "yes", b: false }, undefined]
    ]);
    this.table("!r.ctx.input.a", [
      [{ a: false }, true],
      [{ a: true }, false],
      [{}, undefined],
      [{ a: 0 }, undefined],
      [{ a: "" }, undefined]
    ]);
    this.table("r.ctx.input.a ? r.ctx.input.b : false", [
      [{ a: true, b: true }, true],
      [{ a: true }, undefined],
      [{ a: false }, false],
      [{}, undefined],
      [{ a: 1, b: true }, undefined]
    ]);
  }

  @test
  theResultMustBeABoolean() {
    this.table("r.ctx.input.a", [
      [{ a: true }, true],
      [{ a: false }, false],
      [{ a: 1 }, undefined],
      [{ a: "true" }, undefined],
      [{ a: {} }, undefined],
      [{}, undefined]
    ]);
    assert.strictEqual(this.evaluate("true"), true);
    assert.strictEqual(this.evaluate("null"), undefined);
    assert.strictEqual(this.evaluate("[true]"), undefined);
  }

  @test
  pathsReadOwnDataOnly() {
    this.table("r.ctx.input.a.length == 2", [
      [{ a: ["x", "y"] }, true],
      [{ a: "xy" }, undefined],
      [{ a: { length: 2 } }, true],
      [{ a: 12 }, undefined]
    ]);
    this.table("r.ctx.input.a[1] == 'y'", [
      [{ a: ["x", "y"] }, true],
      [{ a: "xy" }, undefined],
      [{ a: ["x"] }, undefined]
    ]);
    for (const member of ["toString", "valueOf", "hasOwnProperty", "a.includes", "a.concat", "a.at"]) {
      assert.strictEqual(this.evaluate(`r.ctx.input.${member} != null`, { a: [] }), false, member);
      assert.strictEqual(this.evaluate(`r.ctx.input.${member}`, { a: [] }), undefined, member);
    }
  }

  @test
  functionsNeedTypedArguments() {
    this.table("includes(r.ctx.input.a, r.ctx.input.b)", [
      [{ a: ["x", "y"], b: "x" }, true],
      [{ a: ["x", "y"], b: "z" }, false],
      [{ a: [1], b: "1" }, undefined],
      [{ a: "xyz", b: "x" }, undefined],
      [{ a: ["x"] }, undefined],
      [{ a: [null], b: null }, undefined],
      [{ a: [["x"]], b: ["x"] }, undefined],
      [{ b: "x" }, undefined]
    ]);
    this.table("includes(['5', '7'], r.ctx.input.a)", [
      [{ a: "5" }, true],
      [{ a: "6" }, false],
      [{ a: 5 }, undefined]
    ]);
    this.table("includes(r.ctx.input.a, 'x')", [
      [{ a: [] }, false],
      [{ a: ["y"] }, false],
      [{ a: [1, "x"] }, true],
      [{ a: [1, "y"] }, undefined],
      [{ a: [null] }, undefined],
      [{ a: [["x"]] }, undefined]
    ]);
    this.table("includes(['a', r.ctx.input.b], 'a')", [
      [{ b: "b" }, true],
      [{}, true]
    ]);
    this.table("includes([r.ctx.input.a + 1], 2)", [
      [{ a: 1 }, true],
      [{ a: "1" }, undefined]
    ]);
    this.table("globMatch(r.ctx.input.a, '/public/*')", [
      [{ a: "/public/x" }, true],
      [{ a: "/private/x" }, false],
      [{ a: ["/public/x"] }, undefined],
      [{}, undefined],
      [{ a: "a".repeat(9000) }, undefined]
    ]);
    this.table("globMatch('/public/x', r.ctx.input.a)", [
      [{ a: "/public/*" }, true],
      [{ a: 1 }, undefined]
    ]);
    this.table("keyMatch(r.ctx.input.a, '/files/*')", [
      [{ a: "/files/1" }, true],
      [{ a: "/other" }, false],
      [{ a: null }, undefined]
    ]);
    this.table("ipMatch(r.ctx.input.a, '10.0.0.0/8')", [
      [{ a: "10.1.2.3" }, true],
      [{ a: "8.8.8.8" }, false],
      [{ a: "not an address" }, undefined],
      [{ a: 10 }, undefined],
      [{}, undefined]
    ]);
    assert.strictEqual(this.evaluate("globMatch(r.ctx.input.a)", { a: "x" }), undefined);
  }
}
