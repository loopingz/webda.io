import { suite, test } from "@webda/test";
import { Ajv, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import * as assert from "assert";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { runWithContext } from "../contexts/execution.js";
import { getMarkdownBudget } from "../contexts/markdownbudget.js";
import { withValidationClock } from "../test/validation.js";
import { registerSchema, validateSchema, validateSchemaDefinition, ValidationError } from "./hooks.js";
import {
  FREE_VALIDATION_WORK,
  MAX_COLLECTED_ERRORS,
  MAX_VALIDATION_WORK,
  ValidationBudget,
  ValidationTimeout,
  ValidationTooComplex,
  validateWithin
} from "./validationbudget.js";
import { createAjv, findDuplicates } from "./validator.js";

const NODE = {
  type: "object",
  properties: {
    child: { $ref: "#/definitions/Node" },
    name: { type: "string" },
    names: { type: "array", items: { type: "string" } }
  }
};

/**
 * Each branch of the union validates the values below again
 */
const UNION = {
  $ref: "#/definitions/Union",
  definitions: {
    Union: {
      anyOf: [
        { type: "object", properties: { a: { $ref: "#/definitions/Union" }, k: { const: 1 } }, required: ["a", "k"] },
        { type: "object", properties: { a: { $ref: "#/definitions/Union" } }, required: ["a"] },
        { type: "number" }
      ]
    }
  }
};

const NODES = { type: "array", items: { $ref: "#/definitions/Node" }, definitions: { Node: NODE } };

/**
 * A pattern that never ends on the text of {@link ENDLESS}
 */
const BACKTRACKS = { type: "string", pattern: "^([a-z]+)*$" };
const ENDLESS = `${"a".repeat(60)}!`;

/**
 * An input for {@link UNION}
 * @param levels - the number of objects
 * @returns the objects, in each other
 */
function nested(levels: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

/**
 * A budget whose clock is the one of the test
 * @param time - the milliseconds left
 * @returns the budget
 */
function budgetOf(time: number = 2 ** 31 - 1): ValidationBudget {
  const budget = new ValidationBudget();
  budget["time"] = time;
  // Not spent
  (budget as any).maxTime = Math.min(time, budget["maxTime"]);
  return budget;
}

/**
 * The work of a validation
 * @param validate - the compiled schema
 * @param value - the value
 * @returns the work it spends
 */
function workOf(validate: ValidateFunction, value: unknown): number {
  const budget = budgetOf();
  budget.validate(validate, value);
  return MAX_VALIDATION_WORK - budget["work"];
}

@suite
class ValidatorTest {
  /** The instance of the test */
  ajv = createAjv();

  /** The errors, and their order, are the ones of Ajv */
  @test
  sameErrorsAsAjv() {
    const original = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
    addFormats.default(original);
    const union = { anyOf: [{ type: "string", pattern: "^b" }, { $ref: "#/definitions/Node" }, { type: "null" }] };
    const schema = {
      type: "object",
      properties: {
        nodes: { ...NODES, uniqueItems: true, contains: { type: "object" }, minItems: 2 },
        any: { type: "array", uniqueItems: true },
        off: { type: "array", uniqueItems: false },
        numbers: { type: "array", items: { type: ["number", "string"] }, uniqueItems: true },
        map: { type: "object", additionalProperties: union, propertyNames: { maxLength: 80 } },
        one: { oneOf: [{ $ref: "#/definitions/Node" }, { type: "object" }] },
        not: { not: { $ref: "#/definitions/Node" } },
        choice: { if: { type: "string" }, then: { format: "email" }, else: { type: "number" } },
        slow: BACKTRACKS,
        url: { type: "string", format: "url" },
        mail: { type: "string", format: "email", pattern: "^[^@]+@[^@]+\\.[^@]+$" },
        date: { type: "string", format: "date-time" },
        name: { type: "string", default: "x" }
      },
      required: ["name", "mail"],
      additionalProperties: false,
      definitions: { Node: NODE }
    };
    const long = "n/~".repeat(40);
    const expected = original.compile(schema);
    const validate = this.ajv.compile(schema);
    const values = [
      {},
      { name: "a", mail: "a@webda.io" },
      { name: 1, mail: "a", other: 1 },
      { nodes: [{ name: 1, names: [1, "a", 2] }, 1, { child: { child: { name: 1 }, name: 2 }, name: 3 }] },
      { nodes: [{ a: 1, b: [1] }, 2, { b: [1], a: 1 }, 2] },
      { any: [1, "1", null, [1], { a: 1 }, 1, [1]], off: [1, 1], numbers: [1, "1", 2, 1, "1"] },
      { any: [1, "1", null, "null", [], {}], numbers: [1, "1"] },
      { map: { [long]: { names: [1, 2], child: { name: 1 } }, "a/b~c": 1, c: "a", d: "b", e: null, f: { name: "x" } } },
      { map: { a: { child: { name: 1 } }, [`${long}${long}`]: "b" }, one: {}, not: {}, choice: "a" },
      { one: { name: 1 }, not: 1, choice: true, slow: "a!", url: "a b", date: "today" },
      { choice: 1, slow: "aaaa", url: "https://webda.io/a?b#c", date: "2026-01-01T00:00:00Z" },
      { child: 1 },
      1,
      null
    ];
    for (const value of values) {
      const errors = expected(value) ? undefined : expected.errors;
      const before = JSON.stringify(value);
      for (const actual of [
        validateWithin(validate, value, () => budgetOf()),
        budgetOf().validate(validate, value),
        // Without limit
        validate(value) ? undefined : validate.errors
      ]) {
        assert.deepStrictEqual(actual, errors, before);
      }
      assert.strictEqual(JSON.stringify(value), before);
    }
  }

  /** Every place Ajv generates that the limits need is replaced */
  @test
  generatedCode() {
    const process = (this.ajv.opts.code as any).process as (code: string) => string;
    let code = "";
    (this.ajv.opts.code as any).process = (text: string) => {
      const result = process(text);
      code += result;
      return result;
    };
    this.ajv.compile({
      type: "object",
      properties: { nodes: { ...NODES, uniqueItems: true } },
      additionalProperties: { anyOf: [{ $ref: "#/definitions/Node" }, { type: "string" }] },
      definitions: { Node: NODE }
    });
    assert.ok(code.includes("self.countWork(1)"));
    for (const replaced of [".replace(/~/g", "vErrors.push(", ".concat(", "vErrors.length = ", "countPatternWork"]) {
      assert.ok(!code.includes(replaced), replaced);
    }
    // A version of Ajv that starts its functions in another way: every validation has a clock
    assert.strictEqual(
      process("const validate = data => {let vErrors = null;}"),
      "const validate = data => {let vErrors = null;self.countPatternWork(Infinity);}"
    );
  }

  /** A short validation has no clock, whatever its result */
  @test
  shortValidationsHaveNoClock() {
    const noClock = () => assert.fail("It has a clock");
    const validate = this.ajv.compile({ type: "object", properties: { nodes: NODES }, definitions: { Node: NODE } });
    assert.strictEqual(
      validateWithin(validate, { nodes: Array(FREE_VALIDATION_WORK - 1).fill({}) }, noClock),
      undefined
    );
    assert.strictEqual(validateWithin(validate, { nodes: [1] }, noClock)?.length, 1);
    // A quadratic pattern neither, on a short text
    const mail = this.ajv.compile({ type: "string", pattern: "^[^@]+@[^@]+\\.[^@]+$" });
    assert.strictEqual(validateWithin(mail, "someone@webda.io", noClock), undefined);
    // Nor a long list of values that is checked in place
    const numbers = this.ajv.compile({ type: "array", items: { type: "number" } });
    assert.strictEqual(validateWithin(numbers, Array(FREE_VALIDATION_WORK * 10).fill(1), noClock), undefined);

    // The others do
    let clocks = 0;
    const clock = () => {
      clocks++;
      return budgetOf();
    };
    assert.strictEqual(validateWithin(validate, { nodes: Array(FREE_VALIDATION_WORK).fill({}) }, clock), undefined);
    assert.strictEqual(clocks, 1);
    assert.strictEqual(validateWithin(mail, `a@${"b".repeat(1000)}.c`, clock), undefined);
    assert.strictEqual(clocks, 2);
    assert.strictEqual(validateWithin(this.ajv.compile(BACKTRACKS), "abc", clock), undefined);
    assert.strictEqual(clocks, 3);
  }

  /** What was quadratic follows the size of the input */
  @test
  workFollowsTheSize() {
    const validate = this.ajv.compile(NODES);
    const name = "k".repeat(100_000);
    const map = this.ajv.compile({ type: "object", additionalProperties: NODES, definitions: { Node: NODE } });
    const unique = this.ajv.compile({ type: "array", uniqueItems: true });
    for (const work of [
      (size: number) => workOf(validate, Array(size).fill(1)),
      (size: number) => workOf(map, { [name]: Array(size).fill({}) }),
      (size: number) => workOf(map, { [name]: Array(size).fill(1) }),
      (size: number) =>
        workOf(
          unique,
          [...Array(size).keys()].map(i => ({ i }))
        )
    ]) {
      const ratio = work(20_000) / work(10_000);
      assert.ok(ratio > 1.3 && ratio < 2.1, `${ratio}`);
    }
  }

  /** The same input is always refused, before the clock */
  @test
  tooMuchWorkIsRefused() {
    const validate = this.ajv.compile(UNION);
    assert.ok(workOf(validate, nested(17)) > 1.9 * workOf(validate, nested(16)));
    // Less than the default one, for the slow machines
    const newBudget = () => Object.assign(budgetOf(), { work: 200_000, maxWork: 200_000 }) as ValidationBudget;
    const budget = newBudget();
    const refused = (message: string, shared: boolean) => (err: any) => {
      assert.ok(err instanceof ValidationTooComplex, err);
      assert.strictEqual(err.getResponseCode(), 400);
      assert.strictEqual(err.message, message);
      assert.strictEqual(err.shared, shared);
      return true;
    };
    const getBudget = () => budget;
    assert.strictEqual(budget.spent, false);
    assert.strictEqual(validateWithin(validate, nested(14), getBudget), undefined);
    assert.strictEqual(budget.spent, true);
    // It could pass in a request of its own
    assert.throws(
      () => validateWithin(validate, nested(16), getBudget),
      refused("The inputs of the request take too much work to validate together", true)
    );
    // Nothing is left, but for the short ones
    assert.strictEqual(budget["work"], 0);
    assert.strictEqual(validateWithin(validate, nested(3), getBudget), undefined);
    assert.throws(
      () => validateWithin(validate, nested(900), newBudget),
      refused("The input takes too much work to validate", false)
    );
  }

  /** The errors in memory are limited: not the ones of the refused branch of a union */
  @test
  errorsAreLimited() {
    const strings = this.ajv.compile({ type: "array", items: { type: "string" } });
    const run = (validate: ValidateFunction, value: unknown) => validateWithin(validate, value, () => budgetOf());
    assert.strictEqual(run(strings, Array(MAX_COLLECTED_ERRORS).fill(1))?.length, MAX_COLLECTED_ERRORS);
    const tooMany = (err: any) =>
      err instanceof ValidationTooComplex && err.message === "The input has more than 100000 validation errors";
    assert.throws(() => run(strings, Array(MAX_COLLECTED_ERRORS + 1).fill(1)), tooMany);
    // Whatever the definitions that hold them
    const names = Array(MAX_COLLECTED_ERRORS / 2 + 1).fill(1);
    assert.throws(() => run(this.ajv.compile(NODES), [{ names }, { names }]), tooMany);
    const union = this.ajv.compile({ type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } });
    assert.strictEqual(run(union, Array(MAX_COLLECTED_ERRORS + 1).fill(1)), undefined);
  }

  /** The clock stops a pattern, and what comes after in the same request */
  @test
  theClockStopsTheValidation() {
    const validate = this.ajv.compile(BACKTRACKS);
    const budget = budgetOf(50);
    const late = (err: any) => {
      assert.ok(err instanceof ValidationTimeout, err);
      assert.strictEqual(err.getResponseCode(), 503);
      assert.strictEqual(err.getCode(), "BUSY");
      assert.strictEqual(err.message, "The inputs of the request take more than 50 ms to validate");
      return true;
    };
    assert.throws(() => validateWithin(validate, ENDLESS, () => budget), late);
    assert.throws(() => validateWithin(validate, "abc", () => budget), late);
    // The next requests, and the values of the application, are not limited by this one
    assert.strictEqual(
      validateWithin(validate, "abc", () => budgetOf()),
      undefined
    );
    assert.strictEqual(this.ajv.compile(NODES)(Array(FREE_VALIDATION_WORK * 2).fill({})), true);
  }

  /** The other errors are kept, but the one of a pattern without memory left */
  @test
  errorsOfTheValidation() {
    const failing = (error: Error) =>
      Object.assign(
        () => {
          throw error;
        },
        { errors: null }
      ) as unknown as ValidateFunction;
    const failure = new Error("format");
    assert.throws(() => validateWithin(failing(failure), 1, budgetOf), failure);
    assert.throws(() => budgetOf().validate(failing(failure), 1), failure);
    assert.throws(
      () => validateWithin(failing(new RangeError("Maximum call stack size exceeded")), 1, budgetOf),
      (err: any) => err instanceof ValidationTooComplex && err.message === "The input is too long to validate"
    );
  }

  /** The pair of duplicates is the one Ajv finds by comparing all the items */
  @test
  duplicates() {
    const original = new Ajv({ allErrors: true, strict: false }).compile({ type: "array", uniqueItems: true });
    const date = (time: number) => new Date(time);
    const values = [
      1,
      2,
      "1",
      "a",
      null,
      true,
      "true",
      0,
      -0,
      [],
      [1],
      ["1"],
      [[1]],
      {},
      { a: 1 },
      { a: 1, b: 2 },
      { b: 2, a: 1 },
      { a: "1" },
      { a: { b: [] } },
      { a: undefined },
      { constructor: 1 },
      Object.assign(Object.create(null), { a: 1 }),
      date(1),
      date(1),
      date(2),
      JSON.parse('{"__proto__":1}'),
      "{}",
      "[1]",
      1.5,
      NaN
    ];
    // Always the same lists
    let seed = 1;
    const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
    let found = 0;
    for (let i = 0; i < 500; i++) {
      const items = Array.from({ length: next(12) }, () => values[next(values.length)]);
      const expected = original(items) ? undefined : original.errors![0].params;
      if (expected) found++;
      assert.deepStrictEqual(findDuplicates(items), expected, JSON.stringify(items));
    }
    assert.ok(found > 100 && found < 450, `${found}`);
  }

  /** A request has one budget, and the application chooses its time */
  @test
  async budgetOfARequest() {
    registerSchema("unitUnion", UNION, true);
    registerSchema("unitPattern", BACKTRACKS, true);
    const context: any = {};
    await runWithInstanceStorage({} as any, () =>
      runWithContext(context, () =>
        withValidationClock(() => {
          assert.strictEqual(validateSchema("unitUnion", nested(3)), true);
          assert.strictEqual(getMarkdownBudget(context).validation["work"], MAX_VALIDATION_WORK);
          assert.strictEqual(validateSchema("unitUnion", nested(16)), true);
          assert.ok(getMarkdownBudget(context).validation["work"] < MAX_VALIDATION_WORK);
          getMarkdownBudget(context).validation["work"] = 1000;
          assert.throws(() => validateSchema("unitUnion", nested(40)), ValidationTooComplex);
        })
      )
    );
    // Outside a request, each validation has its own
    await withValidationClock(() => assert.throws(() => validateSchema("unitPattern", "A"), ValidationError));
    await assert.rejects(
      () =>
        withValidationClock(
          () => validateSchema("unitPattern", "a"),
          () => 0
        ),
      ValidationTimeout
    );
    const application = (maxValidationTime: number) => ({
      application: { getConfiguration: () => ({ parameters: { maxValidationTime } }) }
    });
    for (const [time, work] of [
      [5000, 5 * MAX_VALIDATION_WORK],
      [100, MAX_VALIDATION_WORK / 10],
      [-1, MAX_VALIDATION_WORK]
    ]) {
      await runWithInstanceStorage(application(time) as any, async () => {
        assert.strictEqual(new ValidationBudget()["work"], work);
      });
    }
  }

  /** The parameters of the services come from the application */
  @test
  theApplicationIsNotLimited() {
    const names = Array(MAX_COLLECTED_ERRORS + 1).fill(1);
    assert.throws(
      () => validateSchemaDefinition({ type: "array", items: { type: "string" } }, names),
      (err: any) => err instanceof ValidationError && err.errors.length === MAX_COLLECTED_ERRORS + 1
    );
  }
}
export { ValidatorTest };
