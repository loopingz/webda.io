import { suite, test } from "@webda/test";
import { Ajv, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import * as assert from "assert";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { runWithin } from "../contexts/clock.js";
import { runWithContext } from "../contexts/execution.js";
import { getMarkdownBudget } from "../contexts/markdownbudget.js";
import { withValidationClock } from "../test/validation.js";
import { registerSchema, validateSchema, validateSchemaDefinition, ValidationError } from "./hooks.js";
import {
  type CompiledSchema,
  FREE_VALIDATION_WORK,
  LISTED_VALIDATION_WORK,
  MAX_VALIDATION_WORK,
  ValidationBudget,
  ValidationTimeout,
  ValidationTooComplex,
  validateWithin,
  workOf
} from "./validationbudget.js";
import { countsWork, createAjv, findDuplicates, prepareSchema } from "./validator.js";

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
        { type: "object", properties: { a: { $ref: "#/definitions/Union" }, k: { const: 1 } }, required: ["a"] },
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
  for (let i = 0; i < levels; i++) value = { a: value, k: 2 };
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
 * A budget that must not be asked for
 */
const noClock = () => assert.fail("It has a clock");

@suite
class ValidatorTest {
  /** The instance of the test */
  ajv = createAjv();
  /** The one that stops at the first error */
  first = createAjv(undefined, false);

  /**
   * Prepare a schema for the inputs
   * @param validate - the compiled schema
   * @param ajv - the instance that compiled it
   * @returns the schema
   */
  prepare(validate: ValidateFunction, ajv = this.ajv): CompiledSchema {
    return prepareSchema(ajv, validate, () => this.first.compile(validate.schema as object));
  }

  /**
   * Validate a value like the input of a request
   * @param validate - the compiled schema
   * @param value - the value
   * @param getBudget - gives the budget of the request
   * @returns the errors
   */
  run(validate: ValidateFunction, value: unknown, getBudget: () => ValidationBudget = () => budgetOf()) {
    return validateWithin(this.prepare(validate), value, getBudget);
  }

  /**
   * Whether the validation of a value has a clock
   * @param schema - the schema
   * @param value - the value
   * @param ajv - the instance
   * @returns true when it does
   */
  hasClock(schema: any, value: unknown, ajv = this.ajv): boolean {
    let clocks = 0;
    validateWithin(this.prepare(ajv.compile(schema), ajv), value, () => {
      clocks++;
      return budgetOf();
    });
    return clocks === 1;
  }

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
        this.run(validate, value),
        budgetOf().validate(this.prepare(validate), value),
        // Without limit
        validate(value) ? undefined : validate.errors
      ]) {
        assert.deepStrictEqual(actual, errors, before);
      }
      assert.strictEqual(JSON.stringify(value), before);
    }
  }

  /** The work is counted whatever the form of the generated functions, or every validation has a clock */
  @test
  unknownGeneratedCode() {
    const header = /function (\w+)\(data, \{.*?\}=\{\}\)\{/;
    const start = "const {instancePath='',parentData,parentDataProperty,rootData=data}=options||{};";
    let changed = 0;
    for (const code of [
      { es5: true },
      { lines: true },
      {
        process: (text: string) =>
          text.replace(header, (_, name) => {
            changed++;
            return `function ${name}(data, options){${start}`;
          })
      }
    ]) {
      const ajv = createAjv(code);
      assert.ok(countsWork(ajv));
      assert.strictEqual(workOf(ajv.compile(NODES), Array(10).fill({})), 20);
      assert.strictEqual(this.hasClock(NODES, [{}], ajv), false);
      assert.strictEqual(this.hasClock(NODES, Array(FREE_VALIDATION_WORK).fill({}), ajv), true);
    }
    assert.ok(changed > 0);

    // Without the count of the references: nothing runs without clock, and the clock stops it
    const ajv = createAjv({ process: text => text.replace(/func\d+\(1\);/g, "") });
    assert.strictEqual(countsWork(ajv), false);
    assert.strictEqual(this.hasClock({ type: "number" }, 1, ajv), true);
    const validate = ajv.compile(UNION);
    assert.throws(() => validateWithin(this.prepare(validate, ajv), nested(60), () => budgetOf(50)), ValidationTimeout);
  }

  /** What the schema says is never taken for code */
  @test
  literalsAreKept() {
    const text = "function f(data, {x}={}){func0(1);}";
    assert.strictEqual(this.run(this.ajv.compile({ const: text }), text, noClock), undefined);
  }

  /** Only a small input without anything slow has no clock, whatever its result */
  @test
  smallInputsHaveNoClock() {
    const half = FREE_VALIDATION_WORK / 2;
    const objects = { type: "object", properties: { nodes: NODES }, definitions: { Node: NODE } };
    assert.strictEqual(this.hasClock(objects, { nodes: Array(half).fill({}) }), false);
    assert.strictEqual(this.hasClock(objects, { nodes: Array(half + 1).fill({}) }), true);
    assert.strictEqual(this.run(this.ajv.compile(objects), { nodes: [1] }, noClock)?.length, 1);

    // Everything that is read again counts
    const number = { type: "number" };
    const long = "a".repeat(8 * FREE_VALIDATION_WORK + 8);
    const list = Array(FREE_VALIDATION_WORK + 1).fill(1);
    const map = Object.fromEntries(list.map((value, i) => [`k${i}`, value]));
    for (const [schema, small, large] of [
      [{ type: "array", items: number }, [1], list],
      [{ type: "array", items: { enum: Array.from({ length: 490 }, (_, i) => i) } }, [1], list],
      [{ type: "array", items: [number], additionalItems: number }, [1, 1], list],
      [{ type: "array", contains: number }, [1], list],
      [{ type: "array", items: number, uniqueItems: true }, [1], list],
      [{ type: "object", additionalProperties: number }, { a: 1 }, map],
      [{ type: "object", additionalProperties: false }, {}, map],
      [{ type: "object", patternProperties: { "^k": number } }, { a: 1 }, map],
      [{ type: "object", propertyNames: { maxLength: 9 } }, { a: 1 }, map],
      [{ type: "object", additionalProperties: number }, { a: 1 }, { ["a".repeat(101)]: 1 }],
      [{ type: "string", maxLength: 9 }, "a", long],
      [{ type: "string", minLength: 1 }, "a", long],
      [{ type: "string", pattern: "^[a-z]+$" }, "a", long],
      [{ type: "string", format: "email" }, "a@b.c", long]
    ] as [any, unknown, unknown][]) {
      assert.strictEqual(this.hasClock(schema, small), false, JSON.stringify(schema).slice(0, 100));
      assert.strictEqual(this.hasClock(schema, large), true, JSON.stringify(schema).slice(0, 100));
    }
  }

  /** What is not proven to be fast has a clock, with the smallest input */
  @test
  schemasThatCanBeSlow() {
    const definitions = { "a/b": { type: "string" }, Word: { type: "string", pattern: "^(a|a)*$" } };
    for (const [schema, value] of [
      [BACKTRACKS, ""],
      [{ type: "object", properties: { mail: { type: "string", pattern: "^[^@]+@[^@]+$" } } }, {}],
      [{ type: "object", patternProperties: { "^(a|b)*$": {} } }, {}],
      [{ type: "object", patternProperties: { properties: BACKTRACKS } }, {}],
      [{ type: "object", dependencies: { properties: BACKTRACKS } }, {}],
      [{ type: "string", format: "uri" }, "a"],
      [{ type: "object", minProperties: 1 }, {}],
      [{ type: "object", maxProperties: 1 }, {}],
      [{ const: { a: 1 } }, 1],
      [{ enum: [1, [2]] }, 1],
      [{ $ref: "#/definitions/Word", definitions }, "a"],
      [{ $ref: "#/definitions/a~1b", definitions }, "a"],
      [{ items: { $id: "http://localhost/a", type: "number" } }, 1],
      // The size of the schema counts as well
      [{ enum: Array.from({ length: 5000 }, (_, i) => i) }, 1]
    ] as [any, unknown][]) {
      assert.strictEqual(this.hasClock(schema, value), true, JSON.stringify(schema).slice(0, 100));
    }
    // The names of the properties are not keywords, and an unknown format is ignored
    const properties = {
      pattern: { type: "string" },
      format: { type: "string", format: "unknown" },
      minProperties: { type: "number" },
      const: { type: ["string", "null"], enum: ["a", null] },
      self: { $ref: "#" }
    };
    assert.strictEqual(this.hasClock({ $id: "http://localhost/b", type: "object", properties }, { self: {} }), false);
    assert.strictEqual(
      this.hasClock({ $ref: "#/$defs/Name", $defs: { Name: { type: "string", format: "uuid" } } }, "a"),
      false
    );
  }

  /** What compares the items follows the size of the array */
  @test
  workFollowsTheSize() {
    const unique = this.ajv.compile({ type: "array", uniqueItems: true });
    const work = (size: number) =>
      workOf(
        unique,
        [...Array(size).keys()].map(i => ({ i }))
      );
    const ratio = work(20_000) / work(10_000);
    assert.ok(ratio > 1.3 && ratio < 2.1, `${ratio}`);
  }

  /** The same input is always refused, before the clock */
  @test
  tooMuchWorkIsRefused() {
    const validate = this.ajv.compile(UNION);
    assert.ok(workOf(validate, nested(17)) > 1.9 * workOf(validate, nested(16)));
    // Less than the default one, for the slow machines
    const work = 1.5 * workOf(validate, nested(14));
    const newBudget = () => Object.assign(budgetOf(), { work, maxWork: work }) as ValidationBudget;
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
    assert.strictEqual(this.run(validate, nested(14), getBudget), undefined);
    assert.strictEqual(budget.spent, true);
    // It could pass in a request of its own
    assert.throws(
      () => this.run(validate, nested(14), getBudget),
      refused("The inputs of the request take too much work to validate together", true)
    );
    // Nothing is left, but for the short ones
    assert.strictEqual(budget["work"], 0);
    assert.strictEqual(this.run(validate, nested(3), getBudget), undefined);
    assert.throws(
      () => this.run(validate, nested(900), newBudget),
      refused("The input takes too much work to validate", false)
    );
  }

  /** A valid input is never refused for the errors of the branches of a union that it does not match */
  @test
  refusedBranchesAreForgotten() {
    const numbers = Array(100_001).fill(1);
    const list = (type: string) => ({ type: "array", items: { type } });
    const map = (type: string) => ({ type: "object", additionalProperties: { type } });
    assert.strictEqual(this.run(this.ajv.compile({ anyOf: [list("string"), list("number")] }), numbers), undefined);
    assert.strictEqual(
      this.run(this.ajv.compile({ oneOf: [map("string"), map("number")] }), Object.fromEntries(numbers.entries())),
      undefined
    );
  }

  /** A large input only has its first error, and the function of a definition keeps none */
  @test
  errorsHaveALimit() {
    const compiled = this.prepare(this.ajv.compile(NODES));
    assert.strictEqual(compiled.functions.length, 2, "the schema and its recursive definition");
    const run = (value: unknown) => validateWithin(compiled, value, () => budgetOf());
    const bad = (length: number) => Array(length).fill({ name: 1 });
    // The items count twice: in the list, and against the definition
    const listed = compiled.listed / 2;
    assert.ok(listed > FREE_VALIDATION_WORK && listed <= LISTED_VALIDATION_WORK / 2);
    assert.strictEqual(run(bad(Math.floor(listed)))?.length, Math.floor(listed));
    const errors = run(bad(Math.floor(listed) + 1));
    assert.deepStrictEqual(errors, this.ajv.compile(NODES)(bad(1)) || this.ajv.compile(NODES).errors);
    assert.strictEqual(run(Array(Math.floor(listed) + 1).fill({})), undefined);
    const functions = [...compiled.functions, ...compiled.getFirstError().functions];
    assert.strictEqual(functions.length, 4);
    for (const value of [[{ name: 1 }], bad(Math.floor(listed) + 1), bad(FREE_VALIDATION_WORK + 1)]) {
      run(value);
      assert.deepStrictEqual(
        functions.map(validate => validate.errors),
        [null, null, null, null]
      );
    }
    // Also after the branch of a union that did not match, and when the clock stops
    const union = this.prepare(this.ajv.compile({ anyOf: [NODES.items, {}], definitions: { Node: NODE } }));
    assert.strictEqual(validateWithin(union, { name: 1 }, noClock), undefined);
    assert.ok(union.functions.every(validate => validate.errors === null));

    // A definition of another schema
    this.ajv.addSchema({ definitions: { Node: NODE } }, "unitLibrary");
    const other = this.prepare(this.ajv.compile({ type: "array", items: { $ref: "unitLibrary#/definitions/Node" } }));
    assert.strictEqual(validateWithin(other, [{ name: 1 }], () => budgetOf())?.length, 1);
    assert.strictEqual(other.functions.length, 3);
    assert.ok(other.functions.every(validate => validate.errors === null));

    // A larger schema can have more errors for each value
    const required = Array.from({ length: 10_000 }, (_, i) => `p${i}`);
    const large = this.prepare(this.ajv.compile({ type: "array", items: { type: "object", required } }));
    assert.strictEqual(validateWithin(large, [{}], () => budgetOf())?.length, required.length);
    assert.strictEqual(validateWithin(large, Array(200).fill({}), () => budgetOf())?.length, 1);
  }

  /** The second instance is only created for a large input, with the schemas of the application */
  @test
  largeInputsOfTheApplication() {
    registerSchema("unitName", { type: "string", default: "x" }, true);
    registerSchema(
      "unitNames",
      {
        type: "array",
        items: { type: "object", properties: { name: { $ref: "unitName" }, count: { type: "number" } } }
      },
      true
    );
    const errorsOf = (value: unknown) => {
      const before = JSON.stringify(value);
      try {
        validateSchema("unitNames", value);
        return 0;
      } catch (err) {
        assert.ok(err instanceof ValidationError, err as Error);
        return err.errors.length;
      } finally {
        assert.strictEqual(JSON.stringify(value), before, "the value is not changed");
      }
    };
    const list = (item: unknown) => Array(LISTED_VALIDATION_WORK + 1).fill(item);
    assert.strictEqual(errorsOf([{ name: 1, count: "1" }]), 2);
    assert.strictEqual(errorsOf(list({ other: 1 })), 0);
    assert.strictEqual(errorsOf(list({ name: 1, count: "1" })), 1);
    // Another schema uses the same instance
    registerSchema("unitTexts", { type: "array", items: { $ref: "unitName" } }, true);
    assert.strictEqual(errorsOf(list({ name: 1 })), 1);
    assert.throws(
      () => validateSchema("unitTexts", list(1)),
      (err: any) => err instanceof ValidationError && err.errors.length === 1
    );
    assert.strictEqual(validateSchema("unitTexts", list("a")), true);
    // A schema registered later is known as well
    registerSchema("unitName", { type: "number" }, true);
    registerSchema(
      "unitNames",
      { type: "array", items: { type: "object", properties: { name: { $ref: "unitName" } } } },
      true
    );
    assert.strictEqual(errorsOf(list({ name: 1 })), 0);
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
    assert.throws(() => this.run(validate, ENDLESS, () => budget), late);
    assert.throws(() => this.run(validate, "abc", () => budget), late);
    // The next requests, and the values of the application, are not limited by this one
    assert.strictEqual(
      this.run(validate, "abc", () => budgetOf()),
      undefined
    );
    assert.strictEqual(this.ajv.compile(NODES)(Array(FREE_VALIDATION_WORK * 2).fill({})), true);
  }

  /** The other errors are kept, but the one of a pattern without memory left */
  @test
  errorsOfTheValidation() {
    const failing = (error: Error): CompiledSchema => {
      const validate = (() => {
        throw error;
      }) as unknown as ValidateFunction;
      return { validate, functions: [validate], free: true, listed: 1, getFirstError: noClock };
    };
    const failure = new Error("format");
    assert.throws(() => validateWithin(failing(failure), 1, budgetOf), failure);
    assert.throws(() => budgetOf().validate(failing(failure), 1), failure);
    assert.throws(
      () => validateWithin(failing(new RangeError("Maximum call stack size exceeded")), 1, budgetOf),
      (err: any) =>
        err instanceof ValidationTooComplex && err.message === "The input is too deep or too long to validate"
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
      [date(1)],
      [date(NaN)],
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

    // Dates are told apart without comparing them
    const unique = this.ajv.compile({ type: "array", uniqueItems: true });
    const dates = Array.from({ length: 1000 }, (_, i) => date(i));
    assert.ok(workOf(unique, dates) < 3 * dates.length);
    // The values of a class are compared like Ajv does, not taken for equal because they are written the same way
    class Point {
      /** @param x - the place */
      constructor(readonly x: number) {}
    }
    for (const [items, same] of [
      [[new Point(1), new Point(2), { x: 1 }], undefined],
      [[new Point(1), new Point(2), new Point(1)], { i: 2, j: 0 }]
    ] as [unknown[], unknown][]) {
      assert.deepStrictEqual(original(items) ? undefined : original.errors![0].params, same);
      assert.deepStrictEqual(findDuplicates(items), same);
      assert.strictEqual(this.run(unique, items) === undefined, same === undefined);
    }
    // The levels of an item do not matter
    const deep = (leaf: unknown) => {
      let value = leaf;
      for (let i = 0; i < 20_000; i++) value = [value];
      return value;
    };
    assert.deepStrictEqual(findDuplicates([deep(1), 1, 1]), { i: 2, j: 1 });
    assert.strictEqual(this.run(unique, [deep(1), 1]), undefined);
    const nest = (leaf: unknown) => JSON.parse(`${"[".repeat(200)}${leaf}${"]".repeat(200)}`);
    assert.deepStrictEqual(findDuplicates([nest(1), nest(2), nest(1)]), { i: 2, j: 0 });
    // They are compared with each other
    assert.strictEqual(this.hasClock({ type: "array", uniqueItems: true }, [nest(1)]), true);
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

  /** A schema that is registered again replaces the one that was used */
  @test
  registeredAgain() {
    registerSchema("unitAgain", { type: "number" }, true);
    assert.strictEqual(validateSchema("unitAgain", 1), true);
    assert.strictEqual(validateSchema("unitAgain", 1), true);
    registerSchema("unitAgain", { type: "string" }, true);
    assert.throws(() => validateSchema("unitAgain", 1), ValidationError);
  }

  /** The clock of the first callback would be lost */
  @test
  clocksDoNotNest() {
    const late = () => new Error("late");
    assert.throws(() => runWithin(1000, () => runWithin(1000, () => 1, late), late), /cannot start another one/);
    assert.strictEqual(
      runWithin(1000, () => 1, late),
      1
    );
  }

  /** The parameters of the services come from the application */
  @test
  theApplicationIsNotLimited() {
    const names = Array(FREE_VALIDATION_WORK + 1).fill(1);
    assert.throws(
      () => validateSchemaDefinition({ type: "array", items: { type: "string" } }, names),
      (err: any) => err instanceof ValidationError && err.errors.length === names.length
    );
  }
}
export { ValidatorTest };
