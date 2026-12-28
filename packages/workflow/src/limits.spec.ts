// organize-imports-ignore
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { evaluate, MAX_VALUE_DEPTH, ValueSizes } from "./expression.js";
import type { Stmt } from "./graph.js";
import { run, type RunLimits } from "./interpreter.js";

/**
 * Run a body
 * @param body - the statements
 * @param limits - the limits
 * @returns the error code, or the status
 */
function outcome(body: any[], limits?: RunLimits): string {
  const res = run({ id: "Flows.Test", version: "v", params: [], input: {}, body, source: "code" }, {}, {}, limits);
  return res.status === "error" ? res.error.code : res.status;
}

/**
 * Statements making a value twice as large each
 * @param count - number of statements
 * @returns the statements, the value is in x
 */
function doubling(count: number): Stmt[] {
  return [
    { kind: "assign", id: "x", name: "x", value: { lit: ["0123456789"] } },
    ...Array.from({ length: count }, (_, i): Stmt => ({
      kind: "assign",
      id: `x${i}`,
      name: "x",
      value: { arr: [{ var: "x" }, { var: "x" }] }
    }))
  ];
}

@suite
class LimitsTest {
  @test
  sizesAreTheOnesOfTheJson() {
    const sizes = new ValueSizes();
    for (const value of ["abc", 12.5, true, null, [1, [2, "x"]], { a: 1, bc: { d: [null] } }]) {
      const written = JSON.stringify(value).length;
      assert.ok(sizes.of(value) >= written && sizes.of(value) <= written + 6, written.toString());
    }
    let deep: any = [];
    for (let i = 0; i < MAX_VALUE_DEPTH; i++) deep = [deep];
    assert.ok(new ValueSizes().of(deep) < Infinity);
    assert.strictEqual(new ValueSizes().of([deep]), Infinity);
    // Built one level at a time
    assert.strictEqual(sizes.of(deep) < Infinity && sizes.of([deep]), Infinity);
    assert.strictEqual(new ValueSizes().of([[[deep]]]), Infinity);
  }

  @test
  aLargeValueEndsTheFlow() {
    assert.strictEqual(outcome(doubling(10)), "done");
    assert.strictEqual(outcome(doubling(60)), "ContextTooLarge");
    assert.strictEqual(outcome(doubling(10), { maxSize: 1000 }), "ContextTooLarge");
    // The results of the branches together
    const branch: Stmt[] = [{ kind: "return", id: "r", value: { var: "x" } }];
    const parallel = { kind: "parallel", id: "p", branches: Array(20).fill(branch), assign: "all" };
    assert.strictEqual(outcome([...doubling(3), parallel], { maxSize: 1000 }), "ContextTooLarge");
  }

  @test
  noTryCatchesALimit() {
    const forever = { kind: "forOf", id: "f", item: "i", items: { lit: Array(50).fill(0) }, body: [] };
    const caught = { kind: "try", id: "t", body: [forever], catch: [], finally: [] };
    assert.strictEqual(outcome([caught], { maxSteps: 20 }), "StepLimit");
    assert.strictEqual(outcome([caught], { maxSteps: 60 }), "done");
    const branches = { kind: "map", id: "m", items: { lit: Array(50).fill(0) }, item: "i", body: [] };
    assert.strictEqual(outcome([branches], { maxSteps: 20 }), "StepLimit");
    assert.strictEqual(
      outcome([{ kind: "while", id: "w", cond: { lit: true }, body: [] }], { maxSteps: 20 }),
      "StepLimit"
    );
  }

  @test
  largeExpressionsAndInputsTakeMoreSteps() {
    const wide = { arr: Array(5000).fill({ obj: { lit: { not: { lit: Array(9).fill(0) } } } }) };
    const assign = { kind: "assign", id: "a", name: "a", value: wide };
    assert.strictEqual(outcome([assign], { maxSteps: 100 }), "StepLimit");
    assert.strictEqual(outcome([assign]), "done");
    const task = { kind: "task", id: "t", operation: "A.B", input: { lit: "x".repeat(100 * 1024) } };
    assert.strictEqual(outcome([task], { maxSteps: 50 }), "StepLimit");
    assert.strictEqual(outcome([task]), "pending");
  }

  @test
  invalidExpressionsAreErrorsOfTheFlow() {
    for (const value of [null, "x", { obj: null }]) {
      assert.strictEqual(outcome([{ kind: "assign", id: "a", name: "a", value }]), "ExpressionError");
    }
  }

  @test
  stringsTakeSteps() {
    const big = "x".repeat(250_000);
    const x = { var: "x" };
    for (const value of [
      { op: "+", args: [x, { lit: "" }] },
      { op: "===", args: [x, { lit: big }] },
      { op: "-", args: [x, { lit: 1 }] },
      { op: "+", args: [{ lit: [big] }, { lit: "" }] },
      { tpl: [big] },
      { tpl: [x] }
    ]) {
      const body = [
        { kind: "assign", id: "x", name: "x", value: { lit: big } },
        {
          kind: "forOf",
          id: "f",
          item: "i",
          items: { lit: [1, 2, 3] },
          body: [{ kind: "assign", id: "a", name: "a", value }]
        }
      ];
      assert.strictEqual(outcome(body, { maxSteps: 600 }), "StepLimit", JSON.stringify(value).substring(0, 50));
      assert.strictEqual(outcome(body, { maxSteps: 800, maxSize: 300_000 }), "done");
    }
  }

  @test
  aLargeValueIsNotConvertedToAString() {
    const scope: Record<string, any> = { x: ["0123456789"], small: [1] };
    for (let i = 0; i < 60; i++) scope.x = [scope.x, scope.x];
    const x = { var: "x" };
    for (const expr of [
      { tpl: [x] },
      { neg: x },
      { get: [{ lit: {} }, x] },
      { op: "+", args: [x, { lit: "" }] },
      { op: "<", args: [{ lit: 1 }, x] },
      { op: "==", args: [x, { lit: "" }] },
      { op: "!=", args: [{ lit: "" }, x] }
    ] as any[]) {
      assert.throws(() => evaluate(expr, scope), /length limit/, JSON.stringify(expr));
    }
    // Compared without a conversion
    assert.strictEqual(evaluate({ op: "==", args: [x, { lit: null }] }, scope), false);
    assert.strictEqual(evaluate({ op: "!=", args: [{ var: "none" }, x] }, scope), true);
    assert.strictEqual(evaluate({ op: "==", args: [x, x] }, scope), true);
    assert.strictEqual(evaluate({ op: "===", args: [x, { lit: "" }] }, scope), false);
    assert.strictEqual(evaluate({ tpl: [{ var: "small" }] }, scope), "1");
  }

  @test
  branchesHaveTheirOwnVariables() {
    const set = (value: any): Stmt[] => [
      { kind: "assign", id: "s", name: "v", value },
      { kind: "return", id: "r", value: { var: "v" } }
    ];
    const body: Stmt[] = [
      { kind: "assign", id: "v", name: "v", value: { lit: 0 } },
      {
        kind: "parallel",
        id: "p",
        branches: [set({ lit: 1 }), set({ op: "+", args: [{ var: "v" }, { lit: 5 }] })],
        assign: "p"
      },
      { kind: "return", id: "r", value: { arr: [{ var: "v" }, { var: "p" }] } }
    ];
    const res = run({ id: "Flows.Test", version: "v", params: [], input: {}, body, source: "code" }, {}, {});
    assert.deepStrictEqual(res, { status: "done", output: [0, [1, 5]] });
  }
}
