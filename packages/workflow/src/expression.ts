import { WebdaError } from "@webda/core";
import { BINARY_OPS, type BinaryOp, type Expr } from "./graph.js";

/** Maximum length of a string produced by a flow expression */
export const MAX_EXPR_STRING_LENGTH = 1_048_576;
/** Maximum depth of a value of a flow */
export const MAX_VALUE_DEPTH = 500;
/** Object keys that must never be set on evaluated objects */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Sizes of the values of a flow, once written as JSON
 *
 * A value can hold the same object many times, so a few statements make a value far larger in JSON than in memory. Each
 * object is measured once: the values of a flow never change.
 */
export class ValueSizes {
  /**
   * Create a new ValueSizes instance
   * @param onText - told the characters each operation on strings reads or builds
   */
  constructor(public onText: (chars: number) => void = () => {}) {}

  /**
   * Size and depth of the objects already measured
   */
  protected known = new WeakMap<object, { size: number; depth: number }>();

  /**
   * Measure a value without writing it
   * @param value - the value
   * @returns its number of characters in JSON (escapes not counted), Infinity when it is deeper than
   * {@link MAX_VALUE_DEPTH}
   */
  of(value: any): number {
    const { size, depth } = this.measure(value, 0);
    return depth > MAX_VALUE_DEPTH ? Infinity : size;
  }

  /**
   * Measure a value and its depth
   * @param value - the value
   * @param level - its level in the value being measured
   * @returns its size and depth
   */
  protected measure(value: any, level: number): { size: number; depth: number } {
    if (typeof value === "string") return { size: value.length + 2, depth: 0 };
    if (value === null || typeof value !== "object") return { size: String(value).length, depth: 0 };
    let res = this.known.get(value);
    if (res) return res;
    if (level > MAX_VALUE_DEPTH) return { size: Infinity, depth: Infinity };
    res = { size: 2, depth: 0 };
    for (const key of Object.keys(value)) {
      const item = this.measure(value[key], level + 1);
      res.size += item.size + 1 + (Array.isArray(value) ? 0 : key.length + 3);
      res.depth = Math.max(res.depth, item.depth + 1);
    }
    this.known.set(value, res);
    return res;
  }
}

/**
 * Count an operand about to be converted, and check its string is not too long
 * @param value - the operand
 * @param sizes - the sizes already measured
 * @returns the operand
 * @throws Error when its string would be too long
 */
function convertible(value: any, sizes: ValueSizes): any {
  const size = sizes.of(value);
  if (typeof value === "object" && size > MAX_EXPR_STRING_LENGTH) {
    throw new WebdaError.CodeError("WORKFLOW_ERROR", "Expression string length limit exceeded");
  }
  sizes.onText(size);
  return value;
}

/**
 * Read a member of a value: own properties only, so an expression never reaches a prototype
 * @param target - the object, array or string
 * @param key - the member name or index
 * @param sizes - the sizes already measured
 * @returns the member, undefined when the target is null/undefined or has no such own member
 */
function member(target: any, key: any, sizes: ValueSizes): any {
  if (target === null || target === undefined) {
    return undefined;
  }
  const name = typeof key === "number" ? key : String(convertible(key, sizes));
  return Object.hasOwn(Object(target), name) ? target[name] : undefined;
}

/**
 * Apply a binary operator to evaluated operands (the short-circuit ones are handled by the caller)
 * @param op - the operator
 * @param a - left value
 * @param b - right value
 * @param sizes - the sizes already measured
 * @returns the result
 */
function binary(op: BinaryOp, a: any, b: any, sizes: ValueSizes): any {
  // Two objects, or an object and a missing value, are compared without a conversion
  const converted =
    op === "==" || op === "!="
      ? (a ?? undefined) !== undefined && (b ?? undefined) !== undefined && typeof a !== typeof b
      : op !== "===" && op !== "!==";
  if (typeof a === "string" && typeof b === "string") {
    // Built by "+", or compared
    sizes.onText(op === "+" ? a.length + b.length : Math.min(a.length, b.length));
  } else if (converted) {
    convertible(a, sizes);
    convertible(b, sizes);
  }
  switch (op) {
    case "==":
      return a == b;
    case "!=":
      return a != b;
    case "===":
      return a === b;
    case "!==":
      return a !== b;
    case "<":
      return a < b;
    case "<=":
      return a <= b;
    case ">":
      return a > b;
    case ">=":
      return a >= b;
    case "+": {
      if (typeof a === "string" || typeof b === "string") {
        const left = String(a);
        const right = String(b);
        if (left.length + right.length > MAX_EXPR_STRING_LENGTH) {
          throw new WebdaError.CodeError("WORKFLOW_ERROR", "Expression string length limit exceeded");
        }
        return left + right;
      }
      return a + b;
    }
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      return a / b;
    case "%":
      return a % b;
  }
  throw new WebdaError.CodeError("WORKFLOW_ERROR", `Invalid expression operator ${op}`);
}

/**
 * Evaluate a flow expression
 *
 * Pure: it reads `scope` and never changes it.
 * @param expr - the expression
 * @param scope - the variables
 * @param sizes - the sizes already measured
 * @returns the value
 * @throws Error on an invalid expression node
 */
export function evaluate(expr: Expr, scope: Record<string, any>, sizes: ValueSizes = new ValueSizes()): any {
  const e: any = expr;
  if (e === null || typeof e !== "object") {
    throw new WebdaError.CodeError("WORKFLOW_ERROR", `Invalid expression ${JSON.stringify(e)}`);
  }
  if ("lit" in e) {
    return e.lit;
  }
  if ("var" in e) {
    return Object.hasOwn(scope, e.var) ? scope[e.var] : undefined;
  }
  if ("get" in e) {
    return member(evaluate(e.get[0], scope, sizes), evaluate(e.get[1], scope, sizes), sizes);
  }
  if ("op" in e) {
    const [left, right] = e.args;
    const a = evaluate(left, scope, sizes);
    switch (e.op as BinaryOp) {
      case "&&":
        return a ? evaluate(right, scope, sizes) : a;
      case "||":
        return a ? a : evaluate(right, scope, sizes);
      case "??":
        return a ?? evaluate(right, scope, sizes);
    }
    return binary(e.op, a, evaluate(right, scope, sizes), sizes);
  }
  if ("not" in e) {
    return !evaluate(e.not, scope, sizes);
  }
  if ("neg" in e) {
    return -convertible(evaluate(e.neg, scope, sizes), sizes);
  }
  if ("cond" in e) {
    return evaluate(e.cond[0], scope, sizes) ? evaluate(e.cond[1], scope, sizes) : evaluate(e.cond[2], scope, sizes);
  }
  if ("obj" in e) {
    const res: Record<string, any> = {};
    for (const [key, value] of Object.entries(e.obj as Record<string, Expr>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new WebdaError.CodeError("WORKFLOW_ERROR", `Forbidden object key ${key}`);
      }
      Object.defineProperty(res, key, {
        value: evaluate(value, scope, sizes),
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return res;
  }
  if ("arr" in e) {
    return (e.arr as Expr[]).map(item => evaluate(item, scope, sizes));
  }
  if ("tpl" in e) {
    let out = "";
    for (const part of e.tpl as (string | Expr)[]) {
      if (typeof part === "string") sizes.onText(part.length);
      const piece = typeof part === "string" ? part : String(convertible(evaluate(part, scope, sizes), sizes));
      if (out.length + piece.length > MAX_EXPR_STRING_LENGTH) {
        throw new WebdaError.CodeError("WORKFLOW_ERROR", "Expression string length limit exceeded");
      }
      out += piece;
    }
    return out;
  }
  throw new WebdaError.CodeError("WORKFLOW_ERROR", `Invalid expression ${JSON.stringify(e)}`);
}

/**
 * Whether a value is a plain object (not an array, not null)
 * @param value - the value
 * @returns true for an object
 */
function isObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate an expression tree, as received from an untrusted source (a stored workflow)
 * @param expr - the candidate expression
 * @param path - path of this node, `$` for the root
 * @returns the paths of the invalid nodes, empty when the expression is valid
 */
export function validateExpr(expr: unknown, path: string = "$"): string[] {
  if (!isObject(expr)) {
    return [path];
  }
  const keys = Object.keys(expr);
  const tuple = (key: string, length: number): string[] =>
    Array.isArray(expr[key]) && expr[key].length === length
      ? expr[key].flatMap((item: unknown, i: number) => validateExpr(item, `${path}.${key}[${i}]`))
      : [path];
  if (keys.length === 2 && keys.includes("op") && keys.includes("args")) {
    return BINARY_OPS.includes(expr.op) ? tuple("args", 2) : [path];
  }
  if (keys.length !== 1) {
    return [path];
  }
  const value = expr[keys[0]];
  switch (keys[0]) {
    case "lit":
      return [];
    case "var":
      return typeof value === "string" ? [] : [path];
    case "get":
      return tuple("get", 2);
    case "not":
    case "neg":
      return validateExpr(value, `${path}.${keys[0]}`);
    case "cond":
      return tuple("cond", 3);
    case "obj":
      return isObject(value)
        ? Object.entries(value).flatMap(([k, v]) =>
            FORBIDDEN_KEYS.has(k) ? [`${path}.obj.${k}`] : validateExpr(v, `${path}.obj.${k}`)
          )
        : [path];
    case "arr":
      return Array.isArray(value) ? value.flatMap((v, i) => validateExpr(v, `${path}.arr[${i}]`)) : [path];
    case "tpl":
      return Array.isArray(value)
        ? value.flatMap((v, i) =>
            typeof v === "string" ? [] : isObject(v) ? validateExpr(v, `${path}.tpl[${i}]`) : [`${path}.tpl[${i}]`]
          )
        : [path];
  }
  return [path];
}
