import { _, Ajv, type KeywordCxt } from "ajv";
import addFormats from "ajv-formats";
import equalModule from "ajv/dist/runtime/equal.js";
import { measurePattern } from "./patterncost.js";
import { countErrors, countPatternWork, countWork, escapeName } from "./validationbudget.js";

/**
 * The comparison Ajv uses: the default export of a CommonJS module
 */
const equal = ((equalModule as any).default ?? equalModule) as (a: unknown, b: unknown) => boolean;

/**
 * Steps of a pattern that take as long as a unit of work
 */
const STEPS_PER_WORK = 10;

/**
 * Changes of the code Ajv generates: the first of them is needed for the limits to apply
 */
const REWRITES: [RegExp, string][] = [
  // Count the calls: the branches of a recursive union each validate the values below again
  [/(function \w+\(data, \{.*?\}=\{\}\)\{)/g, "$1self.countWork(1);"],
  // The path of an error, of a reference and of the branch of a union holds the names of the input
  [/(\w+)\.replace\(\/~\/g, "~0"\)\.replace\(\/\\\/\/g, "~1"\)/g, "self.escapeName($1)"],
  [
    /if\(vErrors === null\)\{vErrors = \[(\w+)\];\}else \{vErrors\.push\(\1\);\}/g,
    "vErrors = self.addError(vErrors, $1);"
  ],
  // Copied for each item of an array that has errors
  [
    /vErrors = vErrors === null \? ([\w.]+)\.errors : vErrors\.concat\(\1\.errors\);/g,
    "vErrors = self.addErrors(vErrors, $1.errors);"
  ],
  [
    /if\(vErrors !== null\)\{if\((\w+)\)\{vErrors\.length = \1;\}else \{vErrors = null;\}\}/g,
    "vErrors = self.keepErrors(vErrors, $1);"
  ]
];

/**
 * What the generated code calls
 */
const RUNTIME = {
  countWork,
  countPatternWork,
  escapeName,
  /**
   * Add an error
   * @param errors - the errors, null when there is none
   * @param error - the error
   * @returns the errors
   */
  addError(errors: unknown[] | null, error: unknown): unknown[] {
    countWork(1);
    countErrors(1);
    if (errors === null) return [error];
    errors.push(error);
    return errors;
  },
  /**
   * Add the errors of a definition
   * @param errors - the errors, null when there is none
   * @param added - the ones to add, not used by the definition anymore
   * @returns the errors
   */
  addErrors(errors: unknown[] | null, added: unknown[]): unknown[] {
    if (errors === null) return added;
    countWork(added.length);
    for (const error of added) errors.push(error);
    return errors;
  },
  /**
   * Release the errors of the refused branches of a union
   * @param errors - the errors, null when there is none
   * @param length - the number of the ones to keep
   * @returns the errors
   */
  keepErrors(errors: unknown[] | null, length: number): unknown[] | null {
    if (errors === null) return null;
    countErrors(length - errors.length);
    if (length === 0) return null;
    errors.length = length;
    return errors;
  },
  findDuplicates
};

/**
 * Write a value so that two equal ones, for Ajv, are written the same way
 * @param value - the value
 * @returns the text: values that do not come from JSON can share it without being equal
 */
function canonical(value: unknown): string {
  countWork(0.1);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object" || value === null) return String(value === 0 ? 0 : value);
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return "{}";
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join()}}`;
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
 * Compile a pattern: one that can backtrack asks for a clock when its text is long
 * @param pattern - the compiled pattern
 * @returns the pattern itself when it takes a time in proportion with the text
 */
function limitPattern(pattern: RegExp): { test(text: string): boolean; toString(): string } {
  const { degree } = measurePattern(pattern.source, pattern.flags);
  if (degree === 1) return pattern;
  return {
    test: (text: string) => {
      // 1 ** Infinity is not a number
      countPatternWork(degree === Infinity ? Infinity : text.length ** degree / STEPS_PER_WORK);
      return pattern.test(text);
    },
    // Ajv keeps one pattern for each text
    toString: () => pattern.toString()
  };
}

/**
 * Create the Ajv instance of the client inputs, whose validation can be limited
 *
 * Some parts of the code Ajv generates take a time, or a memory, out of proportion with the input. They are replaced,
 * and the rest counts its work. The errors, and their order, are the same.
 * @returns the instance
 */
export function createAjv(): Ajv {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    allowUnionTypes: true,
    code: {
      process: code => {
        const [counted, ...others] = REWRITES;
        const result = code.replace(...counted);
        // Another version of Ajv: every validation has a clock
        const start = result === code ? "self.countPatternWork(Infinity);" : "";
        return others
          .reduce((text, rewrite) => text.replace(...rewrite), result)
          .replace("let vErrors = null;", `$&${start}`);
      },
      regExp: Object.assign((pattern: string, flags: string) => limitPattern(new RegExp(pattern, flags)) as RegExp, {
        code: "new RegExp"
      })
    }
  });
  Object.assign(ajv, RUNTIME);
  // When content is generated
  ajv.addKeyword("$generated");
  addFormats.default(ajv);
  for (const [name, format] of Object.entries(ajv.formats)) {
    if (!(format instanceof RegExp)) continue;
    const limited = limitPattern(format);
    if (limited !== format) ajv.addFormat(name, text => limited.test(text));
  }
  const uniqueItems = ajv.getKeyword("uniqueItems") as { code: (cxt: KeywordCxt) => void };
  const { code } = uniqueItems;
  uniqueItems.code = cxt => {
    if (cxt.$data || !cxt.schema || areScalars(cxt.parentSchema.items)) {
      code(cxt);
      return;
    }
    const found = cxt.gen.const("found", _`self.findDuplicates(${cxt.data})`);
    cxt.setParams({ i: _`${found}.i`, j: _`${found}.j` });
    cxt.fail(_`${found} !== undefined`);
  };
  return ajv;
}
