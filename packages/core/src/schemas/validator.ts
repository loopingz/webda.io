import { _, Ajv, type Code, type CodeOptions, type KeywordCxt, type Name, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import equalModule from "ajv/dist/runtime/equal.js";
import { isLinearPattern } from "./patterncost.js";
import {
  askClock,
  type CompiledFunction,
  type CompiledSchema,
  countName,
  countWork,
  FREE_VALIDATION_WORK,
  LISTED_VALIDATION_WORK,
  workOf
} from "./validationbudget.js";

/**
 * The comparison Ajv uses: the default export of a CommonJS module
 */
const equal = ((equalModule as any).default ?? equalModule) as (a: unknown, b: unknown) => boolean;

/**
 * The formats of `ajv-formats` that take a time in proportion with the text. The others are only checked with a clock
 */
const LINEAR_FORMATS = new Set([
  "date",
  "time",
  "date-time",
  "uuid",
  "email",
  "int32",
  "int64",
  "float",
  "double",
  "password",
  "binary"
]);

/**
 * What a validation without clock, or that lists all the errors, really does at most: its work times the size of the
 * schema. Each step can be an error
 */
const MAX_STEPS = 1e6;

/**
 * Levels of a value that are written to find the duplicates
 */
const MAX_CANONICAL_DEPTH = 100;

/**
 * Write a value so that two equal ones, for Ajv, are written the same way
 * @param value - the value
 * @param depth - the levels above it
 * @returns the text: values that do not come from JSON, or are deep, can share it without being equal
 */
function canonical(value: unknown, depth: number = 0): string {
  countWork(0.1);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object" || value === null) return String(value === 0 ? 0 : value);
  if (depth === MAX_CANONICAL_DEPTH) {
    // The deep items are compared with each other, whatever their size
    askClock();
    return "...";
  }
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join()}]`;
  if (value instanceof Date) return `Date ${value.getTime()}`;
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return "{}";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(record[key], depth + 1)}`).join()}}`;
}

/**
 * Find the duplicates Ajv reports for `uniqueItems`, without comparing each item with all the others
 * @param items - the array
 * @returns the last item that has a duplicate before it, and the last of these; undefined without duplicate
 */
export function findDuplicates(items: unknown[]): { i: number; j: number } | undefined {
  const seen = new Map<string, number[]>();
  let found: { i: number; j: number } | undefined;
  for (const [i, item] of items.entries()) {
    const text = canonical(item);
    const same = seen.get(text);
    if (!same) {
      seen.set(text, [i]);
      continue;
    }
    let at = same.length - 1;
    for (; at >= 0; at--) {
      countWork(1);
      if (equal(items[same[at]], item)) break;
    }
    if (at >= 0) {
      found = { i, j: same[at] };
      // The next duplicate of this value is compared with this one only
      same.splice(at, 1);
    }
    same.push(i);
  }
  return found;
}

/**
 * Whether the items of an array all have a type Ajv finds the duplicates of in one pass
 * @param items - the schema of the items
 * @returns true when none is an array or an object
 */
function areScalars(items: any): boolean {
  const types = [items?.type ?? "object"].flat();
  return !types.includes("object") && !types.includes("array");
}

/**
 * Change the code generated for a keyword
 * @param ajv - the instance
 * @param keyword - the keyword
 * @param change - generates the code, given what generates the one of Ajv
 */
function changeKeyword(ajv: Ajv, keyword: string, change: (cxt: KeywordCxt, generate: () => void) => void): void {
  const definition = ajv.getKeyword(keyword) as { code: (cxt: KeywordCxt, ...options: unknown[]) => void };
  const { code } = definition;
  definition.code = (cxt, ...options) => change(cxt, () => code(cxt, ...options));
}

/**
 * Count the work of the keywords that read the input again, or the whole of it: the other ones, for a value, do not take
 * longer than the schema is long
 * @param ajv - the instance
 */
function countKeywords(ajv: Ajv): void {
  /**
   * Count a work before the one of some keywords
   * @param keywords - the keywords
   * @param work - gives the work, from the value
   */
  const countBefore = (keywords: string[], work: (data: Name) => Code) => {
    for (const keyword of keywords) {
      changeKeyword(ajv, keyword, (cxt, generate) => {
        cxt.gen.code(_`${cxt.gen.scopeValue("func", { ref: countWork })}(${work(cxt.data)})`);
        generate();
      });
    }
  };
  // The branches of a recursive union each validate the values below again
  countBefore(["$ref"], () => _`1`);
  countBefore(["items", "additionalItems", "contains", "uniqueItems"], data => _`${data}.length`);
  countBefore(["pattern", "format", "maxLength", "minLength"], data => _`${data}.length / 8`);
  for (const keyword of ["additionalProperties", "patternProperties", "propertyNames"]) {
    changeKeyword(ajv, keyword, (cxt, generate) => {
      const { gen } = cxt;
      const { forIn } = gen;
      const count = gen.scopeValue("func", { ref: countName });
      gen.forIn = (name, value, body, kind) =>
        forIn.call(
          gen,
          name,
          value,
          (key: Name) => {
            gen.code(_`${count}(${key})`);
            body(key);
          },
          kind
        );
      generate();
      gen.forIn = forIn;
    });
  }
}

/**
 * A schema with each keyword whose work is counted, and an input for it
 */
const SAMPLE = {
  schema: {
    properties: {
      list: { type: "array", items: { $ref: "#/definitions/Text" }, contains: { type: "string" }, uniqueItems: true },
      pair: { type: "array", items: [{ type: "number" }], additionalItems: { type: "number" } },
      map: {
        type: "object",
        additionalProperties: { type: "number" },
        patternProperties: { "^x": { type: "number" } },
        propertyNames: { type: "string" }
      }
    },
    definitions: {
      Text: { type: "string", pattern: "a", format: "date", minLength: 1, maxLength: 9, not: { $ref: "#" } }
    }
  },
  input: { list: ["12345678", "abcdefgh"], pair: [1, 2], map: { x: 1, y: 2 } },
  work: 28.2
};

/**
 * The instances that do not count all the work
 */
const uncounted = new WeakSet<Ajv>();

/**
 * Create the Ajv instance of the client inputs, whose validation can be limited
 *
 * It counts its work, and `uniqueItems` follows the size of the array. The errors, and their order, are the ones of Ajv.
 * @param code - options of the generated code
 * @param allErrors - whether it lists all the errors, or stops at the first one
 * @returns the instance
 */
export function createAjv(code?: CodeOptions, allErrors: boolean = true): Ajv {
  const ajv = new Ajv({ allErrors, strict: false, allowUnionTypes: true, code });
  // When content is generated
  ajv.addKeyword("$generated");
  addFormats.default(ajv);
  changeKeyword(ajv, "uniqueItems", (cxt, generate) => {
    if (!cxt.schema || areScalars(cxt.parentSchema.items)) {
      generate();
      return;
    }
    const found = cxt.gen.const("found", _`${cxt.gen.scopeValue("func", { ref: findDuplicates })}(${cxt.data})`);
    cxt.setParams({ i: _`${found}.i`, j: _`${found}.j` });
    cxt.fail(_`${found} !== undefined`);
  });
  countKeywords(ajv);
  // The other one generates its code in the same way, and always has a clock
  if (allErrors && workOf(ajv.compile(SAMPLE.schema), SAMPLE.input).toFixed(1) !== SAMPLE.work.toFixed(1))
    uncounted.add(ajv);
  return ajv;
}

/**
 * Whether an instance counts its work. A version of Ajv that is not known can generate the code in another way: each
 * validation then has a clock, that is its only sure limit
 * @param ajv - the instance
 * @returns true when it does
 */
export function countsWork(ajv: Ajv): boolean {
  return !uncounted.has(ajv);
}

/**
 * Whether a keyword can take a time that neither what is counted nor the size of the schema limits
 * @param ajv - the instance
 * @param keyword - the keyword
 * @param value - its value
 * @returns true when it is not proven that it cannot
 */
function canBeSlow(ajv: Ajv, keyword: string, value: unknown): boolean {
  switch (keyword) {
    case "pattern":
      return typeof value === "string" && !isLinearPattern(value);
    case "patternProperties":
      return !Object.keys(Object(value)).every(isLinearPattern);
    case "format":
      return typeof value === "string" && value in ajv.formats && !LINEAR_FORMATS.has(value);
    // They list the names of the value, for each object they compare it with
    case "minProperties":
    case "maxProperties":
      return typeof value === "number";
    case "const":
      return typeof value === "object" && value !== null;
    case "enum":
      return Array.isArray(value) && value.some(item => typeof item === "object" && item !== null);
    default:
      return false;
  }
}

/**
 * The keywords whose value is a schema for each name, and not a schema
 */
const NAMED_SCHEMAS = ["properties", "patternProperties", "dependencies", "definitions", "$defs"];

/**
 * Count the values a schema is made of, the ones of its definitions once for each reference: Ajv can write them there
 * @param ajv - the instance that compiled it
 * @param schema - the schema
 * @returns their number, Infinity when it is not known, and whether a part of the schema can be slow
 */
function measureSchema(ajv: Ajv, schema: any): { size: number; slow: boolean } {
  let slow = false;
  const sizes = new Map<unknown, number>();
  const references: string[] = [];
  /**
   * Count the values of a part of the schema
   * @param part - the part
   * @param named - whether its keys are names, and not keywords
   * @returns their number
   */
  const measure = (part: unknown, named: boolean = false): number => {
    if (typeof part !== "object" || part === null) return 1;
    let size = 1;
    for (const [keyword, value] of Object.entries(part)) {
      slow ||= !named && canBeSlow(ajv, keyword, value);
      if (typeof value === "string") {
        if (keyword === "$ref") references.push(value);
        // The references below are relative to it
        if (keyword === "$id" && part !== schema) return Infinity;
      }
      size += measure(value, !named && NAMED_SCHEMAS.includes(keyword));
    }
    sizes.set(part, size);
    return size;
  };
  let total = measure(schema);
  for (const reference of references) {
    if (reference === "#") continue;
    const target = /^#\/(definitions|\$defs)\/([^/~%]+)$/.exec(reference);
    // Anywhere else, it was not measured
    total += (target && sizes.get(schema[target[1]]?.[target[2]])) || Infinity;
  }
  return { size: total, slow };
}

/**
 * Find the functions a compiled schema is made of: its own, and the ones of the definitions that are not written in it
 * @param validate - the compiled schema
 * @returns the functions, and the schema
 */
export function withFunctions(validate: ValidateFunction): CompiledFunction {
  const functions = new Set<ValidateFunction | undefined>([validate]);
  const roots = new Set([validate.schemaEnv.root]);
  for (const root of roots) {
    for (const reference of [root, ...Object.values(root.refs)]) {
      // The schema of a definition that is written in the others has no function
      if (!(reference instanceof root.constructor)) continue;
      const { validate: compiled, root: other } = reference as typeof root;
      functions.add(compiled);
      roots.add(other);
    }
  }
  return { validate, functions: [...functions].filter((fn): fn is ValidateFunction => Boolean(fn)) };
}

/**
 * Prepare a compiled schema for the inputs
 * @param ajv - the instance that compiled it
 * @param validate - the compiled schema
 * @param compileFirstError - compiles the same schema with an instance that stops at the first error. It is only called
 * for a large input
 * @returns the schema
 */
export function prepareSchema(
  ajv: Ajv,
  validate: ValidateFunction,
  compileFirstError: () => ValidateFunction
): CompiledSchema {
  let first: CompiledFunction | undefined;
  const { size, slow } = measureSchema(ajv, validate.schema);
  const free = !slow && size * FREE_VALIDATION_WORK <= MAX_STEPS;
  const listed = size === Infinity ? FREE_VALIDATION_WORK : Math.min(LISTED_VALIDATION_WORK, MAX_STEPS / size);
  return {
    ...withFunctions(validate),
    free: free && countsWork(ajv),
    // What is not counted cannot be limited
    listed: countsWork(ajv) ? listed : 0,
    getFirstError: () => (first ??= withFunctions(compileFirstError()))
  };
}
