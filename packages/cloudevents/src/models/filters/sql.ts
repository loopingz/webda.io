import { WebdaError } from "@webda/core";
import { ANTLRErrorListener, ANTLRInputStream, CommonTokenStream, RecognitionException, Recognizer } from "antlr4ts";
import { AbstractParseTreeVisitor } from "antlr4ts/tree/index.js";
import { CloudEvent } from "cloudevents";
import { FilterImplementation } from "./abstract.js";
import { FilterBudget, FilterBudgetError } from "./budget.js";
import { CESQLParserLexer } from "./sql/CESQLParserLexer.js";
import {
  BinaryAdditiveExpressionContext,
  BinaryComparisonExpressionContext,
  BinaryLogicExpressionContext,
  BinaryMultiplicativeExpressionContext,
  BooleanLiteralContext,
  CESQLParserParser,
  CesqlContext,
  ExistsExpressionContext,
  FunctionInvocationExpressionContext,
  FunctionParameterListContext,
  IdentifierContext,
  InExpressionContext,
  IntegerLiteralContext,
  LikeExpressionContext,
  SetExpressionContext,
  StringLiteralContext,
  SubExpressionContext,
  UnaryLogicExpressionContext,
  UnaryNumericExpressionContext
} from "./sql/CESQLParserParser.js";
import { CESQLParserVisitor } from "./sql/CESQLParserVisitor.js";
import type { ExactFilter, PrefixFilter, SuffixFilter } from "./types.js";
import { ExactFilterImplementation, PrefixFilterImplementation, SuffixFilterImplementation } from "./string.js";

/**
 * Use of this MUST have a string value, representing a CloudEvents SQL Expression.
 * The filter result MUST be true if the result value of the expression, coerced to boolean,
 * equals to the TRUE boolean value, otherwise MUST be false if an error occurred while
 * evaluating the expression or if the result value, coerced to boolean, equals to the FALSE
 * boolean value.
 *
 * Implementations SHOULD reject subscriptions with invalid CloudEvents SQL expressions.
 */
export interface SqlFilter {
  /**
   * SQL
   */
  sql: string;
}

/**
 * Function name defined by the specification
 */
type FunctionName =
  | "ABS"
  | "LENGTH"
  | "CONCAT"
  | "CONCAT_WS"
  | "LOWER"
  | "UPPER"
  | "LEFT"
  | "RIGHT"
  | "TRIM"
  | "BOOL"
  | "INT"
  | "SUBSTRING"
  | "STRING"
  | "IS_BOOL"
  | "IS_INT";

/**
 * Functions implementation
 */
const functions: { [key in FunctionName]: (...args: any[]) => any } = Object.assign(Object.create(null), {
  // No prototype: a name like `constructor` or `valueOf` is not a function of the dialect
  ABS: (...args: number[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return Math.abs(args[0]);
  },
  LENGTH: (...args: string[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return (args[0] || "").length;
  },
  CONCAT: (...args: string[]) => {
    return args.join("");
  },
  CONCAT_WS: (...args: string[]) => {
    const merger = args.shift();
    return args.join(merger);
  },
  LOWER: (...args: string[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return (args[0] || "").toLowerCase();
  },
  UPPER: (...args: string[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return (args[0] || "").toUpperCase();
  },
  TRIM: (...args: string[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return (args[0] || "").trim();
  },
  LEFT: (...args: any[]) => {
    if (args.length !== 2) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Wrong arguments count");
    }
    return (args[0] || "").substr(0, args[1]);
  },
  RIGHT: (...args: any[]) => {
    if (args.length !== 2) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Wrong arguments count");
    }
    args[0] ??= "";
    return args[0].substr(args[0].length - args[1]);
  },
  SUBSTRING: (...args: any[]) => {
    if (args.length > 3 || args.length < 2) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Wrong arguments count");
    }
    return (args[0] || "").substring(args[1], args[2]);
  },
  INT: (...args: any[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    switch (typeof args[0]) {
      case "number":
        return args[0];
      case "string":
        const res = Number.parseInt(args[0]);
        if (!Number.isNaN(res)) {
          return res;
        }
    }
    return 0;
  },
  BOOL: (...args: any[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    if (typeof args[0] === "string") {
      return args[0].toLowerCase() === "true";
    } else if (typeof args[0] === "boolean") {
      return args[0];
    }
    return false;
  },
  STRING: (...args: any[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    if (typeof args[0] === "boolean") {
      return args[0].toString().toUpperCase();
    }
    return args[0].toString();
  },
  IS_BOOL: (...args: any[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return typeof args[0] === "boolean";
  },
  IS_INT: (...args: any[]) => {
    if (args.length > 1) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Too many arguments");
    }
    return typeof args[0] === "number";
  }
});

/**
 * Functions producing a string as long as their arguments
 */
const PRODUCING_FUNCTIONS = new Set(["CONCAT", "CONCAT_WS", "LOWER", "UPPER", "TRIM"]);
/**
 * Position of the first argument each function reads as a number
 */
const NUMERIC_FROM: { [key: string]: number } = { ABS: 0, INT: 0, LEFT: 1, RIGHT: 1, SUBSTRING: 1 };
/**
 * Characters of a string a function produces, or a LIKE reads, at most
 */
const MAX_STRING_LENGTH = 65536;
/**
 * Characters of a string read as a number at most: no number the dialect or JavaScript writes is longer
 */
const MAX_NUMBER_LENGTH = 32;

/**
 * Length of a value when it is a string
 * @param value - the value
 * @returns the length, 0 for another type
 */
function lengthOf(value: any): number {
  return typeof value === "string" ? value.length : 0;
}

/**
 * Refuse to read long strings as numbers
 * @param values - the values about to be converted
 * @throws Error when one is a string longer than any number
 */
function checkNumeric(...values: any[]): void {
  if (values.some(value => lengthOf(value) > MAX_NUMBER_LENGTH)) {
    throw new WebdaError.CodeError(
      "CLOUDEVENTS_ERROR",
      `A number is written with at most ${MAX_NUMBER_LENGTH} characters`
    );
  }
}

/**
 * Call a function of the dialect
 *
 * Every function pays for the strings it receives before it runs, whatever it does with them: a function added to
 * the dialect has nothing to declare to be bounded.
 * @param name - the function
 * @param args - its arguments
 * @returns its result
 * @throws Error when a number is too long, or the string it would produce
 */
function callFunction(name: FunctionName, args: any[]): any {
  let size = args.reduce((sum, arg) => sum + lengthOf(arg), 0);
  if (name === "CONCAT_WS") {
    size += lengthOf(args[0]) * args.length;
  }
  FilterBudget.charge(size);
  if (PRODUCING_FUNCTIONS.has(name) && size > MAX_STRING_LENGTH) {
    throw new WebdaError.CodeError(
      "CLOUDEVENTS_ERROR",
      `${name} produces a string of at most ${MAX_STRING_LENGTH} characters`
    );
  }
  checkNumeric(...args.slice(NUMERIC_FROM[name] ?? args.length));
  return functions[name](...args);
}

/**
 * Prepare two values for a comparison, and draw its cost from the budget
 *
 * Two strings are compared by blocks. Compared with a value of another type, a string is read as a number: one that
 * is too long is not a number.
 * @param left - the left value
 * @param right - the right value
 * @returns the values to compare
 */
function comparable(left: any, right: any): [any, any] {
  if (typeof left === "string" && typeof right === "string") {
    FilterBudget.charge(Math.ceil(Math.min(left.length, right.length) / 8));
    return [left, right];
  }
  const read = (value: any) => (lengthOf(value) > MAX_NUMBER_LENGTH ? NaN : value);
  return [read(left), read(right)];
}

/**
 * Represent the query expression or subset
 */
export abstract class Expression {
  /**
   * Deps
   */
  protected deps: Expression[] = [];
  /** Create a new Expression. */
  constructor() {}

  /**
   * Evaluate the expression for the target object
   * @param target to evaluate
   */
  abstract eval(target: any): any;
  /**
   * Return the representation of the expression
   */
  abstract toString(): string;

  /**
   * Resolve the expression if possible
   *
   * If the expression only contains static values then it can be resolved
   * @returns the resolved or original expression
   */
  resolve(): Expression {
    if (this.deps.length && this.deps.every(d => d instanceof ValueExpression)) {
      return new ValueExpression(this.eval({}));
    }
    return this;
  }
}

/**
 * Represent an attribute expression
 */
export class AttributeExpression extends Expression {
  /** Create a new AttributeExpression.
   * @param attribute - the attribute name to evaluate
   */
  constructor(public readonly attribute: string) {
    super();
  }

  /**
   * @override
   */
  eval(target: any): any {
    const value = Object.prototype.hasOwnProperty.call(target, this.attribute) ? target[this.attribute] : undefined;
    // The types of the dialect: converting an object to a string or a number has no bound
    return typeof value === "object" ? undefined : value;
  }

  /**
   * @override
   */
  toString(): string {
    return this.attribute;
  }
}

/**
 * Represent a function expression
 */
export class FunctionExpression extends Expression {
  /**
   * Args
   */
  public readonly args: Expression[];
  /**
   * Create a new FunctionExpression instance
   * @param functionName to execute
   * @param args to call with the function
   */
  constructor(
    public readonly functionName: keyof typeof functions,
    ...args: Expression[]
  ) {
    super();
    if (!functions[functionName]) {
      throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", `Unknown function: '${functionName}'`);
    }
    this.deps.push(...args);
    this.args = args;
  }

  /**
   * @override
   */
  eval(target: any) {
    return callFunction(
      this.functionName,
      this.args.map(a => a.eval(target))
    );
  }

  /**
   * The functions of the dialect
   * @returns their names
   */
  static getFunctions(): FunctionName[] {
    return <FunctionName[]>Object.keys(functions);
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.functionName}(${this.args.map(a => a.toString()).join(",")})`;
  }
}

/**
 * Represent a unary logic expression
 */
export class UnaryLogicExpression extends Expression {
  /**
   * Invert the result of the child expression
   * @param child - the expression to negate
   */
  constructor(public readonly child: Expression) {
    super();
    this.deps.push(child);
  }

  /**
   * @override
   */
  eval(target: any): boolean {
    return !this.deps[0].eval(target);
  }

  /**
   * @override
   */
  toString(): string {
    return `NOT ${this.deps[0].toString()}`;
  }
}

/**
 * Represent a unary numeric expression
 */
export class UnaryNumericExpression extends Expression {
  /**
   * Negative the result of the child expression
   * @param child - the expression to negate numerically
   */
  constructor(public readonly child: Expression) {
    super();
    this.deps.push(child);
  }

  /**
   * @override
   */
  eval(target: any): number {
    const value = this.child.eval(target);
    checkNumeric(value);
    return -1 * value;
  }

  /**
   * @override
   */
  toString(): string {
    return `-${this.child.toString()}`;
  }
}

/**
 * Kinds of the elements of a compiled LIKE pattern: a literal character, `_` and `%`
 */
const LIKE_LITERAL = 0;
const LIKE_ONE = 1;
const LIKE_ANY = 2;

/**
 * A LIKE pattern split into literal characters, `_` (exactly one character) and `%` (any run of
 * characters); `\%` and `\_` are the literal characters
 */
export class LikePattern {
  /**
   * Characters and wildcards a pattern holds at most, a run of `%` counting for one
   */
  static MAX_PATTERN_LENGTH = 256;
  /**
   * Characters of a value a pattern is matched against at most
   */
  static MAX_VALUE_LENGTH = MAX_STRING_LENGTH;
  /**
   * Comparisons made by the last match
   */
  steps: number = 0;
  /**
   * Characters of the pattern, a placeholder for the wildcards
   */
  protected chars: string[] = [];
  /**
   * Kind of each element
   */
  protected kinds: number[] = [];

  /**
   * Compile a pattern
   *
   * @param pattern - the pattern, without its quotes
   * @throws Error when the pattern is longer than {@link LikePattern.MAX_PATTERN_LENGTH}
   */
  constructor(pattern: string) {
    for (let i = 0; i < pattern.length; i++) {
      const char = pattern[i];
      if (char === "\\" && (pattern[i + 1] === "%" || pattern[i + 1] === "_")) {
        this.chars.push(pattern[++i]);
        this.kinds.push(LIKE_LITERAL);
      } else if (char === "%") {
        // A run of `%` matches what one does
        if (this.kinds[this.kinds.length - 1] !== LIKE_ANY) {
          this.chars.push(char);
          this.kinds.push(LIKE_ANY);
        }
      } else {
        this.chars.push(char);
        this.kinds.push(char === "_" ? LIKE_ONE : LIKE_LITERAL);
      }
      if (this.kinds.length > LikePattern.MAX_PATTERN_LENGTH) {
        throw new WebdaError.CodeError(
          "CLOUDEVENTS_ERROR",
          `A LIKE pattern holds at most ${LikePattern.MAX_PATTERN_LENGTH} characters`
        );
      }
    }
  }

  /**
   * Whether a value matches the whole pattern
   *
   * The value is read from left to right with one place to go back to, after the last `%`: one
   * pass for the usual patterns and values. A pattern and a value that repeat each other make
   * every character of the value compared with the whole pattern, so the comparisons are drawn
   * from the {@link FilterBudget} of the evaluation.
   *
   * @param value - the value
   * @returns true when it matches
   * @throws Error when the value is longer than {@link LikePattern.MAX_VALUE_LENGTH}, or
   * FilterBudgetError when the budget is used up: it is unknown whether the value matches
   */
  match(value: string): boolean {
    const { chars, kinds } = this;
    const length = kinds.length;
    this.steps = 0;
    if (value.length > LikePattern.MAX_VALUE_LENGTH) {
      throw new WebdaError.CodeError(
        "CLOUDEVENTS_ERROR",
        `LIKE matches a value of at most ${LikePattern.MAX_VALUE_LENGTH} characters`
      );
    }
    const allowed = FilterBudget.remaining();
    let v = 0;
    let p = 0;
    let any = -1;
    let resume = 0;
    let steps = 0;
    while (v < value.length && steps <= allowed) {
      steps++;
      if (p < length && kinds[p] === LIKE_ANY) {
        any = p++;
        resume = v;
      } else if (p < length && (kinds[p] === LIKE_ONE || chars[p] === value[v])) {
        p++;
        v++;
      } else if (any >= 0) {
        p = any + 1;
        v = ++resume;
      } else {
        break;
      }
    }
    this.steps = steps;
    FilterBudget.charge(steps);
    if (steps > allowed) {
      throw new FilterBudgetError();
    }
    while (p < length && kinds[p] === LIKE_ANY) {
      p++;
    }
    return v === value.length && p === length;
  }
}

/**
 * Represent a LIKE expression
 */
export class LikeExpression extends Expression {
  /**
   * The compiled pattern
   */
  pattern: LikePattern;
  /**
   * Create a new LikeExpression instance
   * @param left part of the expression
   * @param right part of the expression: the quoted pattern with % and _
   * @param invert if NOT LIKE is used
   */
  constructor(
    public readonly left: Expression,
    public readonly right: string,
    public readonly invert: boolean
  ) {
    super();
    this.deps.push(left);
    this.pattern = new LikePattern(right.substring(1, right.length - 1));
  }

  /**
   * @override
   */
  eval(target: any): boolean {
    const value = this.left.eval(target);
    const res = typeof value === "string" && this.pattern.match(value);
    if (this.invert) {
      return !res;
    }
    return res;
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.invert ? "NOT " : ""}LIKE ${this.right}`;
  }
}

/**
 * Represent a EXISTS expression
 */
export class ExistsExpression extends Expression {
  /**
   * Create a new ExistsExpression instance
   * @param property to check
   */
  constructor(public readonly property: string) {
    super();
  }

  /**
   * @override
   */
  eval(target: any): boolean {
    return Object.prototype.hasOwnProperty.call(target, this.property) && target[this.property] !== undefined;
  }

  /**
   * @override
   */
  toString(): string {
    return `EXISTS ${this.property}`;
  }
}

/**
 * Represent a IN expression
 */
export class InExpression extends Expression {
  /**
   * Static content
   */
  staticContent?: any[];
  /**
   * Create a new InExpression instance
   * @param left part of the expression
   * @param right part of the expression
   * @param invert if NOT IN
   */
  constructor(
    public readonly left: Expression,
    public readonly right: Expression[],
    public readonly invert: boolean = false
  ) {
    super();
    this.deps.push(left, ...right);
    this.staticContent = right.every(d => d instanceof ValueExpression) ? right.map(r => r.eval({})) : undefined;
  }

  /**
   * @override
   */
  eval(target: any): boolean {
    const right = this.staticContent || this.right.map(r => r.eval(target));
    const left = this.left.eval(target);
    FilterBudget.charge(right.length * Math.ceil(lengthOf(left) / 8));
    return right.includes(left) !== this.invert;
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.invert ? "NOT " : ""}IN (${this.right.map(r => r.toString()).join(",")})`;
  }
}

/**
 * Represent a binary multiplicative expression
 */
export class BinaryMultiplicativeExpression extends Expression {
  /**
   * Create a new BinaryMultiplicativeExpression instance
   * @param left part of the expression
   * @param right part of the expression
   * @param operator - the arithmetic operator
   */
  constructor(
    public readonly left: Expression,
    public readonly right: Expression,
    public readonly operator: "*" | "/" | "%"
  ) {
    super();
    this.deps.push(left, right);
  }

  /**
   * @override
   */
  eval(target: any) {
    const [left, right] = [this.left.eval(target), this.right.eval(target)];
    checkNumeric(left, right);
    switch (this.operator) {
      case "*":
        return left * right;
      case "/":
        return left / right;
      case "%":
        return left % right;
    }
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.operator} ${this.right.toString()}`;
  }
}

/**
 * Represent a binary additive expression
 */
export class BinaryAdditiveExpression extends Expression {
  /**
   * Create a new BinaryAdditiveExpression instance
   * @param left part of the expression
   * @param right part of the expression
   * @param operator - the additive operator
   */
  constructor(
    public readonly left: Expression,
    public readonly right: Expression,
    public readonly operator: "+" | "-"
  ) {
    super();
    this.deps.push(left, right);
  }

  /**
   * @override
   */
  eval(target: any) {
    const [left, right] = [this.left.eval(target), this.right.eval(target)];
    checkNumeric(left, right);
    return left + right * (this.operator === "+" ? 1 : -1);
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.operator} ${this.right.toString()}`;
  }
}

/**
 * Represent a binary comparison expression
 */
export class BinaryComparisonExpression extends Expression {
  /**
   * Create a new BinaryComparisonExpression instance
   * @param left part of the expression
   * @param right part of the expression
   * @param operator to use
   */
  constructor(
    public readonly left: Expression,
    public readonly right: Expression,
    public readonly operator: ">" | "<" | ">=" | "<=" | "!=" | "="
  ) {
    super();
    this.deps.push(left, right);
  }

  /**
   * @override
   */
  eval(target: any) {
    const [left, right] = comparable(this.left.eval(target), this.right.eval(target));
    switch (this.operator) {
      case ">":
        return left > right;
      case "<":
        return left < right;
      case ">=":
        return left >= right;
      case "<=":
        return left <= right;
      case "!=":
        return left != right;
      case "=":
        return left == right;
    }
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.operator} ${this.right.toString()}`;
  }
}

/**
 * Represent a binary logic expression
 */
export class BinaryLogicExpression extends Expression {
  /**
   * Create a new BinaryLogicExpression instance
   * @param left part of the expression
   * @param right part of the expression
   * @param operator to use
   */
  constructor(
    public readonly left: Expression,
    public readonly right: Expression,
    public readonly operator: "AND" | "OR" | "XOR"
  ) {
    super();
    this.deps.push(left, right);
  }

  /**
   * @override
   */
  eval(target: any) {
    switch (this.operator) {
      case "OR":
        return this.left.eval(target) || this.right.eval(target);
      case "XOR":
        return this.left.eval(target) ? !this.right.eval(target) : this.right.eval(target);
      case "AND":
        return this.left.eval(target) && this.right.eval(target);
    }
  }

  /**
   * @override
   */
  toString(): string {
    return `${this.left.toString()} ${this.operator} ${this.right.toString()}`;
  }
}

/**
 * Represent a value expression
 */
export class ValueExpression extends Expression {
  /**
   * Value represented by the expression
   * @param value - the static value
   */
  constructor(public readonly value: any) {
    super();
  }

  /**
   * @override
   */
  eval(target: any) {
    return this.value;
  }

  /**
   * @override
   */
  toString(): string {
    if (typeof this.value === "string") {
      return `"${this.value}"`;
    } else if (typeof this.value === "boolean") {
      return this.value.toString().toUpperCase();
    }
    return this.value.toString();
  }
}

/**
 * Create Expression based on the parsed token
 *
 * Expression allow to optimize and split between Query and Filter
 */
export class CESQLExpressionBuilder extends AbstractParseTreeVisitor<Expression> implements CESQLParserVisitor<any> {
  /**
   * Fail closed on unhandled or empty AST nodes (visitChildren initializes result with defaultResult)
   * @returns a false value expression
   */
  protected defaultResult(): Expression {
    return new ValueExpression(false);
  }

  /**
   * @override
   */
  visitCesql(ctx: CesqlContext): Expression {
    return this.visit(ctx.children![0]);
  }

  /**
   * @override
   */
  visitFunctionInvocationExpression(ctx: FunctionInvocationExpressionContext): Expression {
    const args = [];
    for (let i = 1; i < ctx.childCount; i += 2) {
      args.push(...(<Expression[]>(<any>this.visit(ctx.children![i]))));
    }
    return new FunctionExpression(<any>ctx.children![0].text, ...args).resolve();
  }

  /**
   * @override
   */
  visitUnaryLogicExpression(ctx: UnaryLogicExpressionContext): Expression {
    return new UnaryLogicExpression(this.getChildrenResults(ctx)[1]).resolve();
  }

  /**
   * @override
   */
  visitUnaryNumericExpression(ctx: UnaryNumericExpressionContext): Expression {
    return new UnaryNumericExpression(this.getChildrenResults(ctx)[1]).resolve();
  }

  /**
   * @override
   */
  visitLikeExpression(ctx: LikeExpressionContext): Expression {
    const [left, regexp] = [this.visit(ctx.children![0]), ctx.children![ctx.children!.length - 1].text];
    return new LikeExpression(left, regexp, ctx.childCount === 4).resolve();
  }

  /**
   * @override
   */
  visitExistsExpression(ctx: ExistsExpressionContext): Expression {
    const results = this.getChildrenResults(ctx);
    return new ExistsExpression(results[1]).resolve();
  }

  /**
   * @override
   */
  visitInExpression(ctx: InExpressionContext): Expression {
    const results = this.getChildrenResults(ctx);
    if (ctx.childCount === 4) {
      return new InExpression(results[0], results[3], true).resolve();
    }
    return new InExpression(results[0], results[2]).resolve();
  }

  /**
   * @override
   */
  visitBinaryMultiplicativeExpression(ctx: BinaryMultiplicativeExpressionContext): Expression {
    const [left, op, right] = [this.visit(ctx.children![0]), ctx.children![1].text, this.visit(ctx.children![2])];
    /* istanbul ignore next */
    /* v8 ignore start */
    if (!["*", "/", "%"].includes(op)) {
      throw new Error("Not implemented");
    }
    /* v8 ignore stop */
    return new BinaryMultiplicativeExpression(left, right, <"*" | "/" | "%">op).resolve();
  }

  /**
   * @override
   */
  visitBinaryAdditiveExpression(ctx: BinaryAdditiveExpressionContext): Expression {
    const [left, op, right] = [this.visit(ctx.children![0]), ctx.children![1].text, this.visit(ctx.children![2])];
    /* istanbul ignore next */
    /* v8 ignore start */
    if (!["+", "-"].includes(op)) {
      throw new Error("Not implemented");
    }
    /* v8 ignore stop */
    return new BinaryAdditiveExpression(left, right, <"+" | "-">op).resolve();
  }

  /**
   * Retrieve the children results
   * @param ctx - the parse tree context
   * @returns the visited children results
   */
  getChildrenResults(ctx: any): any[] {
    return ctx.children.map((c: any) => this.visit(c));
  }

  /**
   * Visit a binary comparison expression node
   * @param ctx - the binary comparison expression context
   * @returns the comparison expression
   */
  visitBinaryComparisonExpression(ctx: BinaryComparisonExpressionContext): Expression {
    const [left, op, right] = [this.visit(ctx.children![0]), ctx.children![1].text, this.visit(ctx.children![2])];
    /* istanbul ignore next */
    /* v8 ignore start */
    if (!["<", ">", "<=", ">=", "!=", "="].includes(op)) {
      throw new Error("Not implemented");
    }
    /* v8 ignore stop */
    return new BinaryComparisonExpression(left, right, op as any).resolve();
  }

  /**
   * @override
   */
  visitBinaryLogicExpression(ctx: BinaryLogicExpressionContext): Expression {
    const [left, op, right] = [this.visit(ctx.children![0]), ctx.children![1].text, this.visit(ctx.children![2])];
    /* istanbul ignore next */
    /* v8 ignore start */
    if (!["AND", "OR", "XOR"].includes(op)) {
      throw new Error("Not implemented");
    }
    /* v8 ignore stop */
    return new BinaryLogicExpression(left, right, <"AND" | "OR" | "XOR">op).resolve();
  }

  /**
   * @override
   */
  visitSubExpression(ctx: SubExpressionContext): Expression {
    return this.visit(ctx.children![1]);
  }

  /**
   * @override
   */
  visitIdentifier(ctx: IdentifierContext): any {
    return new AttributeExpression(ctx.text);
  }

  /**
   * @override
   */
  visitBooleanLiteral(ctx: BooleanLiteralContext): Expression {
    return new ValueExpression(ctx.text === "TRUE");
  }

  /**
   * @override
   */
  visitStringLiteral(ctx: StringLiteralContext): Expression {
    // Remove quotes
    return new ValueExpression(ctx.text.substr(1, ctx.text.length - 2));
  }

  /**
   * @override
   */
  visitIntegerLiteral(ctx: IntegerLiteralContext): Expression {
    return new ValueExpression(Number(ctx.text));
  }

  /**
   * @override
   */
  visitFunctionParameterList(ctx: FunctionParameterListContext): Expression[] {
    // Only take the odd part LBRACKET exp1 COMMA exp2 RBRACKET
    return this.getChildrenResults(ctx).filter((_: any, i: number) => i % 2);
  }

  /**
   * @override
   */
  visitSetExpression(ctx: SetExpressionContext): any[] {
    // Only take the odd part LBRACKET exp1 COMMA exp2 RBRACKET
    return this.getChildrenResults(ctx)
      .filter((_: any, i: number) => i % 2)
      .map(e => e.resolve());
  }
}

/**
 * SQL Filter implementation
 */
export class SqlFilterImplementation extends FilterImplementation<SqlFilter> {
  /**
   * Characters of an expression at most
   */
  static MAX_LENGTH = 4096;
  /**
   * Tokens of an expression at most
   */
  static MAX_TOKENS = 512;
  /**
   * Levels of parentheses and of chained `NOT` or `-` at most
   */
  static MAX_DEPTH = 32;
  /**
   * Steps a token stands for
   */
  static TOKEN_STEPS = 10;
  /**
   * Lexer
   */
  lexer: CESQLParserLexer;
  /**
   * Tree
   */
  tree: any;
  /**
   * Steps charged for an evaluation, on top of the ones of the strings: each token is evaluated once at most
   */
  cost: number;
  /**
   * Query
   */
  query: Expression;
  /**
   * Create a new SqlFilterImplementation instance
   * @param definition {sql: "CESQL Expression"}
   */
  constructor(definition: SqlFilter) {
    super(definition);
    if (typeof definition.sql !== "string" || definition.sql.length > SqlFilterImplementation.MAX_LENGTH) {
      throw new WebdaError.CodeError(
        "CLOUDEVENTS_ERROR",
        `A sql filter is a string of at most ${SqlFilterImplementation.MAX_LENGTH} characters`
      );
    }
    const throwingListener: ANTLRErrorListener<any> = {
      /**
       * Reject invalid CESQL tokens or grammar instead of silently recovering
       * @param _recognizer - ANTLR recognizer
       * @param _offendingSymbol - offending token
       * @param line - 1-based line number
       * @param charPositionInLine - 0-based column offset
       * @param msg - ANTLR syntax diagnostic
       * @param _e - recognition exception
       */
      syntaxError<T>(
        _recognizer: Recognizer<T, any>,
        _offendingSymbol: T | undefined,
        line: number,
        charPositionInLine: number,
        msg: string,
        _e: RecognitionException | undefined
      ) {
        throw new WebdaError.CodeError(
          "CLOUDEVENTS_ERROR",
          `Invalid CESQL syntax at ${line}:${charPositionInLine}: ${msg}`
        );
      }
    };
    this.lexer = new CESQLParserLexer(new ANTLRInputStream(definition.sql));
    this.lexer.removeErrorListeners();
    this.lexer.addErrorListener(throwingListener);
    const tokenStream = new CommonTokenStream(this.lexer);
    SqlFilterImplementation.checkComplexity(tokenStream);
    this.cost = tokenStream.getTokens().length * SqlFilterImplementation.TOKEN_STEPS;
    const parser = new CESQLParserParser(tokenStream);
    parser.removeErrorListeners();
    parser.addErrorListener(throwingListener);

    // Parse the input, where `compilationUnit` is whatever entry point you defined
    this.tree = parser.cesql();
    this.query = new CESQLExpressionBuilder().visit(this.tree);
    // Display query post optimization
    // console.log("SQL", definition.sql, " => ", this.query.toString());
  }

  /**
   * Check if a cloudevent match the filter
   * @param event - the cloud event to check
   * @returns true if the event matches
   */
  match(event: CloudEvent<unknown>): boolean {
    return FilterBudget.match(this, () => {
      try {
        FilterBudget.charge(this.cost);
        return this.query.eval(event);
      } catch (err) {
        // The whole definition does not match, not this expression only
        if (err instanceof FilterBudgetError) {
          throw err;
        }
        // An expression failing on an event does not match it
        return false;
      }
    });
  }

  /**
   * Refuse an expression the parser and the evaluator would recurse too deep on
   *
   * @param tokenStream - the tokens of the expression
   * @throws Error when the expression has too many tokens, or nests too deep
   */
  static checkComplexity(tokenStream: CommonTokenStream): void {
    tokenStream.fill();
    const tokens = tokenStream.getTokens();
    if (tokens.length > SqlFilterImplementation.MAX_TOKENS) {
      throw new WebdaError.CodeError(
        "CLOUDEVENTS_ERROR",
        `A sql filter has at most ${SqlFilterImplementation.MAX_TOKENS} tokens`
      );
    }
    let brackets = 0;
    let unary = 0;
    for (const token of tokens) {
      if (token.type === CESQLParserLexer.LR_BRACKET) {
        brackets++;
      } else if (token.type === CESQLParserLexer.RR_BRACKET) {
        brackets--;
      }
      unary = token.type === CESQLParserLexer.NOT || token.type === CESQLParserLexer.MINUS ? unary + 1 : 0;
      if (brackets + unary > SqlFilterImplementation.MAX_DEPTH) {
        throw new WebdaError.CodeError(
          "CLOUDEVENTS_ERROR",
          `A sql filter nests at most ${SqlFilterImplementation.MAX_DEPTH} levels`
        );
      }
    }
  }

  /**
   * Some filter can be optimized into a simpler form
   *
   * Samples:
   *  LEFT(a, 3) = "foo" => prefix: {a: "foo"}
   *  RIGHT(a, 3) = "foo" => suffix: {a: "foo"}
   *  a = "foo" => exact: {a: "foo"}
   *
   * @returns the optimized filter implementation
   */
  optimize(): FilterImplementation<ExactFilter | PrefixFilter | SuffixFilter | SqlFilter> {
    if (
      this.query instanceof BinaryComparisonExpression &&
      this.query.operator === "=" &&
      this.query.right instanceof ValueExpression
    ) {
      if (this.query.left instanceof AttributeExpression) {
        return new ExactFilterImplementation({
          exact: {
            [this.query.left.attribute]: this.query.right.value
          }
        });
      } else if (
        this.query.left instanceof FunctionExpression &&
        this.query.left.args[0] instanceof AttributeExpression
      ) {
        if (this.query.left.functionName === "LEFT") {
          return new PrefixFilterImplementation({
            prefix: {
              [this.query.left.args[0].attribute]: this.query.right.value
            }
          });
        } else if (this.query.left.functionName === "RIGHT") {
          return new SuffixFilterImplementation({
            suffix: {
              [this.query.left.args[0].attribute]: this.query.right.value
            }
          });
        }
      }
    }
    return this;
  }
}
