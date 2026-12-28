// CommonJS package: named imports are not available under native Node ESM
import expressionEval from "@casbin/expression-eval";
import { Util } from "casbin";
import { iamGlobMatch } from "./glob.js";

const { parse } = expressionEval;

/**
 * Invalid policy document or condition
 */
export class PolicyCompileError extends Error {}

/**
 * Functions a condition may call: Casbin built-ins plus `includes`, registered by the engine
 *
 * `regexMatch` is deliberately absent: a tenant-authored regex could block the event loop (ReDoS)
 */
export const CONDITION_FUNCTIONS: ReadonlySet<string> = new Set(["globMatch", "keyMatch", "ipMatch", "includes"]);

/**
 * Member names that could reach the prototype chain
 */
const FORBIDDEN_MEMBERS = new Set(["constructor", "__proto__", "prototype"]);

/**
 * Path of a member chain rooted at `r.ctx`
 * @param node - a jsep MemberExpression
 * @returns the segments after `r`, e.g. `r.ctx.input.status` gives ["ctx", "input", "status"]
 * @throws PolicyCompileError for a chain not rooted at `r.ctx`, a non-literal computed key or a forbidden member
 */
function memberPath(node: any): string[] {
  const path: string[] = [];
  let current = node;
  while (current.type === "MemberExpression") {
    let segment: string;
    if (!current.computed && current.property.type === "Identifier") {
      segment = current.property.name;
    } else if (
      current.computed &&
      current.property.type === "Literal" &&
      ["string", "number"].includes(typeof current.property.value)
    ) {
      segment = String(current.property.value);
    } else {
      throw new PolicyCompileError("Computed member access must use a literal key");
    }
    if (FORBIDDEN_MEMBERS.has(segment)) {
      throw new PolicyCompileError(`Access to '${segment}' is not allowed`);
    }
    path.unshift(segment);
    current = current.object;
  }
  if (current.type !== "Identifier" || current.name !== "r" || path[0] !== "ctx") {
    throw new PolicyCompileError("Conditions may only read r.ctx");
  }
  return path;
}

/**
 * Operators a condition may use: every one of them has a defined result for every operand, see {@link evaluate}
 */
const OPERATORS = new Set(["==", "===", "!=", "!==", "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "&&", "||"]);

/**
 * Unary operators a condition may use
 */
const UNARY_OPERATORS = new Set(["!", "-"]);

/**
 * Refuse an operator without defined semantics
 * @param operator - the operator of a unary, binary or logical expression
 * @param allowed - the allow-list for that kind of expression
 * @throws PolicyCompileError when it is not in the allow-list
 */
function checkOperator(operator: string, allowed: Set<string>): void {
  if (!allowed.has(operator)) {
    throw new PolicyCompileError(`Operator '${operator}' is not allowed`);
  }
}

/**
 * Check a node against the allow-list, collecting the member paths it reads
 * @param node - the jsep node
 * @param paths - collected member paths
 */
function visit(node: any, paths: string[][]): void {
  switch (node?.type) {
    case "Literal":
      return;
    case "ArrayExpression":
      node.elements.forEach((element: any) => visit(element, paths));
      return;
    case "MemberExpression":
      paths.push(memberPath(node));
      return;
    case "UnaryExpression":
      checkOperator(node.operator, UNARY_OPERATORS);
      visit(node.argument, paths);
      return;
    case "BinaryExpression":
    case "LogicalExpression":
      checkOperator(node.operator, OPERATORS);
      visit(node.left, paths);
      visit(node.right, paths);
      return;
    case "ConditionalExpression":
      visit(node.test, paths);
      visit(node.consequent, paths);
      visit(node.alternate, paths);
      return;
    case "CallExpression":
      if (node.callee?.type !== "Identifier" || !CONDITION_FUNCTIONS.has(node.callee.name)) {
        throw new PolicyCompileError("Function call not allowed");
      }
      node.arguments.forEach((arg: any) => visit(arg, paths));
      return;
    case "Identifier":
      throw new PolicyCompileError(`Unknown identifier '${node.name}'`);
    default:
      throw new PolicyCompileError(`Expression '${node?.type}' is not allowed`);
  }
}

/**
 * Parse a condition
 * @param expression - the expression
 * @returns the AST
 * @throws PolicyCompileError on a syntax error
 */
function parseCondition(expression: string): any {
  try {
    return parse(expression);
  } catch (err) {
    throw new PolicyCompileError(`Invalid condition: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * A condition checked against the allow-list, ready to be evaluated
 */
export interface CompiledCondition {
  /**
   * The checked jsep AST
   */
  ast: any;
  /**
   * Whether the condition reads the operation input (`r.ctx.input`)
   */
  readsInput: boolean;
}

/**
 * Parse a condition and check it against the allow-list
 * @param condition - the expression
 * @returns the compiled condition
 * @throws PolicyCompileError when the condition is invalid or not allowed
 */
export function compileCondition(condition: string): CompiledCondition {
  const paths: string[][] = [];
  const ast = parseCondition(condition);
  visit(ast, paths);
  return { ast, readsInput: paths.some(path => path[1] === "input") };
}

/**
 * Validate a condition against the allow-list
 * @param condition - the expression
 * @returns whether the condition reads the operation input (`r.ctx.input`)
 * @throws PolicyCompileError when the condition is invalid or not allowed
 */
export function analyzeCondition(condition: string): { readsInput: boolean } {
  return { readsInput: compileCondition(condition).readsInput };
}

/**
 * Result of an expression that has no defined value: an operand is absent or of a type the operator does not take
 */
const UNKNOWN = Symbol("unknown");

/**
 * Read a member path of the request context
 *
 * Only own properties of objects and elements or `length` of arrays are read, so a path never reaches a method or
 * the prototype of a value the caller chose
 * @param ctx - the `r.ctx` object
 * @param path - the segments after `r.ctx`
 * @returns the value, undefined when any segment is missing or null
 */
function readPath(ctx: unknown, path: string[]): unknown {
  let current: unknown = ctx;
  for (const segment of path) {
    if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current ?? undefined;
}

/**
 * Whether a value can be compared with `==` or passed to `includes`
 * @param value - the value
 * @returns true for a string, a boolean or a number other than NaN
 */
function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && !Number.isNaN(value));
}

/**
 * Evaluate a comparison or an arithmetic operator
 * @param operator - the operator
 * @param left - the left operand
 * @param right - the right operand
 * @returns the result, UNKNOWN when the operands are absent, of different types or of a type the operator refuses
 */
function binary(operator: string, left: unknown, right: unknown): unknown {
  if (!isScalar(left) || !isScalar(right) || typeof left !== typeof right) {
    return UNKNOWN;
  }
  switch (operator) {
    case "==":
    case "===":
      return left === right;
    case "!=":
    case "!==":
      return left !== right;
  }
  if (typeof left === "boolean") {
    return UNKNOWN;
  }
  switch (operator) {
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
  }
  if (operator === "+" && typeof left === "string") {
    return left + right;
  }
  if (typeof left !== "number" || typeof right !== "number") {
    return UNKNOWN;
  }
  let result: number;
  switch (operator) {
    case "+":
      result = left + right;
      break;
    case "-":
      result = left - right;
      break;
    case "*":
      result = left * right;
      break;
    case "/":
      result = left / right;
      break;
    default:
      result = left % right;
  }
  return Number.isFinite(result) ? result : UNKNOWN;
}

/**
 * Evaluate `&&` or `||` with three-valued logic: the result is known when one known operand decides it
 * @param operator - `&&` or `||`
 * @param node - the logical expression
 * @param ctx - the request context
 * @returns true, false or UNKNOWN
 */
function logical(operator: string, node: any, ctx: unknown): unknown {
  const decisive = operator === "||";
  const left = evaluate(node.left, ctx);
  if (left === decisive) {
    return decisive;
  }
  const right = evaluate(node.right, ctx);
  if (right === decisive) {
    return decisive;
  }
  return left === !decisive && right === !decisive ? !decisive : UNKNOWN;
}

/**
 * Call a condition function with typed arguments
 * @param name - the function name
 * @param args - the evaluated arguments
 * @returns the boolean result, UNKNOWN when an argument is absent or of the wrong type, or the function fails
 */
function call(name: string, args: unknown[]): unknown {
  const [first, second] = args;
  if (name === "includes") {
    if (!Array.isArray(first) || !isScalar(second)) {
      return UNKNOWN;
    }
    // An element that cannot be compared with the value may be the one looked for
    return (
      first.includes(second) || (first.every(item => isScalar(item) && typeof item === typeof second) ? false : UNKNOWN)
    );
  }
  if (typeof first !== "string" || typeof second !== "string") {
    return UNKNOWN;
  }
  try {
    switch (name) {
      case "globMatch":
        return iamGlobMatch(first, second);
      case "keyMatch":
        return Util.keyMatchFunc(first, second);
      default:
        return Util.ipMatchFunc(first, second);
    }
  } catch {
    return UNKNOWN;
  }
}

/**
 * Evaluate a checked node
 *
 * No operator coerces: an absent (missing or null) operand, operands of different types and a type an operator does
 * not take all give UNKNOWN, which only `&&`, `||` and a comparison with the `null` literal can turn into a result
 * @param node - the jsep node, checked by {@link compileCondition}
 * @param ctx - the request context
 * @returns the value, undefined when absent, or UNKNOWN
 */
function evaluate(node: any, ctx: unknown): unknown {
  switch (node.type) {
    case "Literal":
      return node.value ?? undefined;
    case "ArrayExpression": {
      const elements = node.elements.map((element: any) => evaluate(element, ctx));
      return elements.includes(UNKNOWN) ? UNKNOWN : elements;
    }
    case "MemberExpression":
      return readPath(ctx, memberPath(node).slice(1));
    case "UnaryExpression": {
      const argument = evaluate(node.argument, ctx);
      if (node.operator === "!") {
        return typeof argument === "boolean" ? !argument : UNKNOWN;
      }
      return typeof argument === "number" && !Number.isNaN(argument) ? -argument : UNKNOWN;
    }
    case "LogicalExpression":
      return logical(node.operator, node, ctx);
    case "BinaryExpression": {
      const equality = ["==", "===", "!=", "!=="].includes(node.operator);
      const nullTest = [node.left, node.right].findIndex(side => side.type === "Literal" && side.value === null);
      if (equality && nullTest !== -1) {
        const other = evaluate(nullTest === 0 ? node.right : node.left, ctx);
        if (other === UNKNOWN) {
          return UNKNOWN;
        }
        return (other === undefined) === node.operator.startsWith("=");
      }
      return binary(node.operator, evaluate(node.left, ctx), evaluate(node.right, ctx));
    }
    case "ConditionalExpression": {
      const test = evaluate(node.test, ctx);
      if (typeof test !== "boolean") {
        return UNKNOWN;
      }
      return evaluate(test ? node.consequent : node.alternate, ctx);
    }
    default:
      return call(
        node.callee.name,
        node.arguments.map((arg: any) => evaluate(arg, ctx))
      );
  }
}

/**
 * Evaluate a compiled condition against a request context
 * @param condition - the compiled condition
 * @param ctx - the `r.ctx` object
 * @returns true or false, or undefined when the condition cannot be evaluated: an operand is absent, null or of the
 * wrong type, or the result is not a boolean
 */
export function evaluateCondition(condition: CompiledCondition, ctx: unknown): boolean | undefined {
  const result = evaluate(condition.ast, ctx);
  return typeof result === "boolean" ? result : undefined;
}
