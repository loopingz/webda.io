import { CharStreams, CommonTokenStream, RecognitionException, Recognizer } from "antlr4ts";
import { AbstractParseTreeVisitor, ParseTree, TerminalNode } from "antlr4ts/tree/index.js";
import { WebdaQLLexer } from "./WebdaQLLexer.js";
import {
  AndLogicExpressionContext,
  AssignmentContext,
  AtomExpressionContext,
  BinaryComparisonExpressionContext,
  BooleanLiteralContext,
  ContainsExpressionContext,
  CountAllItemContext,
  CountDistinctItemContext,
  DeleteStatementContext,
  ExpressionContext,
  FieldItemContext,
  FieldListContext,
  FilterQueryContext,
  InExpressionContext,
  IntegerLiteralContext,
  IsNotNullExpressionContext,
  IsNullExpressionContext,
  LikeExpressionContext,
  LimitExpressionContext,
  MetricItemContext,
  NowFunctionContext,
  NumberLiteralContext,
  OffsetExpressionContext,
  OrLogicExpressionContext,
  OrderExpressionContext,
  OrderFieldExpressionContext,
  ParameterContext,
  SelectStatementContext,
  SetExpressionContext,
  StatementContext,
  StringLiteralContext,
  SubExpressionContext,
  UpdateStatementContext,
  WebdaQLParser,
  WebdaqlContext
} from "./WebdaQLParser.js";
import { WebdaQLParserVisitor } from "./WebdaQLParserVisitor.js";
import {
  checkAlias,
  validateAggregation,
  type AggregateFunction,
  type AggregationQuery,
  type Metric
} from "./aggregation-query.js";
import { escapeValue, WebdaQLError } from "./webdaql-string.js";
import { likeMatch, parseLikePattern } from "./like.js";
import { evaluationBudget, getQueryLimits, type EvaluationBudget } from "./limits.js";

/**
 * Primitive value types supported by WebdaQL expressions
 */
type value = boolean | string | number;

/**
 * A value computed at evaluation time
 */
export abstract class DynamicValue {
  abstract readonly name: string;
  /**
   * Resolve dynamic value to a concrete scalar
   * @returns resolved scalar value
   */
  abstract resolve(): value;
  /**
   * String representation
   * @returns WQL string
   */
  abstract toString(): string;
}

/**
 * Dynamic value representing the current timestamp (in milliseconds since epoch) with an optional duration offset
 */
export class NowValue extends DynamicValue {
  /**
   * Name
   */
  readonly name = "NOW";

  /**
   * Create a new NowValue instance
   * @param offsetMs - offset in milliseconds to add to Date.now()
   * @param raw - original duration string literal (if parsed from one)
   */
  constructor(
    public readonly offsetMs: number = 0,
    public readonly raw?: string
  ) {
    super();
  }

  /**
   * Resolve to current timestamp + offset
   * @returns timestamp in milliseconds
   */
  resolve(): number {
    return Date.now() + this.offsetMs;
  }

  /**
   * String representation of NOW function call
   * @returns WQL NOW function string
   */
  toString(): string {
    if (this.raw !== undefined && this.raw !== "") {
      return `NOW('${this.raw}')`;
    }
    if (this.offsetMs !== 0) {
      if (this.offsetMs % 1000 === 0) {
        return `NOW('${this.offsetMs / 1000}s')`;
      }
      return `NOW('${this.offsetMs}ms')`;
    }
    return "NOW()";
  }
}

/**
 * Supported duration units and their factor in seconds
 */
const DURATION_UNITS: Record<string, number> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hour: 3600,
  hours: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
  mo: 86400 * 30,
  mon: 86400 * 30,
  month: 86400 * 30,
  months: 86400 * 30,
  y: 86400 * 365,
  yr: 86400 * 365,
  year: 86400 * 365,
  years: 86400 * 365,
  ms: 0.001,
  msec: 0.001,
  msecs: 0.001,
  millisecond: 0.001,
  milliseconds: 0.001
};

/**
 * Parse a duration string or numeric seconds into milliseconds.
 *
 * Supports an optional leading sign (`+` or `-`), and composite parts like `1d2h`, `10m`, `30`, `1.5h`.
 * Numeric inputs are treated as seconds.
 *
 * @param input - duration string or numeric seconds
 * @returns duration offset in milliseconds
 * @throws {WebdaQLError} if the format or unit is invalid
 */
export function parseDurationToMs(input: number | string): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new WebdaQLError(`Invalid duration: ${input}`);
    }
    return Math.round(input * 1000);
  }
  const raw = String(input).trim();
  if (!raw) {
    throw new WebdaQLError("Duration value cannot be empty");
  }

  let sign = 1;
  let rest = raw;
  if (rest.startsWith("-")) {
    sign = -1;
    rest = rest.slice(1).trim();
  } else if (rest.startsWith("+")) {
    rest = rest.slice(1).trim();
  }
  if (!rest) {
    throw new WebdaQLError(`Invalid duration format: ${raw}`);
  }

  const re = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)?/g;
  let totalSeconds = 0;
  let matched = false;
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(rest)) !== null) {
    const skipped = rest.slice(lastIndex, m.index).trim();
    if (skipped) {
      throw new WebdaQLError(`Invalid duration format: ${raw}`);
    }
    matched = true;
    lastIndex = re.lastIndex;

    const num = parseFloat(m[1]);
    const unitStr = m[2];
    if (unitStr) {
      const u = unitStr.toLowerCase();
      const factor = DURATION_UNITS[u];
      if (factor === undefined) {
        throw new WebdaQLError(`Unsupported duration unit: ${unitStr}`);
      }
      totalSeconds += num * factor;
    } else {
      totalSeconds += num;
    }
  }

  const trailing = rest.slice(lastIndex).trim();
  if (!matched || trailing) {
    throw new WebdaQLError(`Invalid duration format: ${raw}`);
  }

  return Math.round(sign * totalSeconds * 1000);
}

/**
 * Kind of statement a query is: a plain filter is an implicit `SELECT` of every field
 */
export type QueryType = "SELECT" | "DELETE" | "UPDATE";

/**
 * One `field = value` of an `UPDATE SET`
 */
export interface Assignment {
  /** Field path (dot-notation for nested attributes) */
  field: string;
  /** Value to assign (evaluated at access time if dynamic) */
  value: value;
  /** Raw parsed value or DynamicValue */
  rawValue?: value | DynamicValue;
}

/**
 * Strip the quotes of a WebdaQL string literal and unescape its contents.
 *
 * Processes the inner text (between outer quotes) with these rules, applied left-to-right:
 * - `\\` → `\` (escaped backslash)
 * - `\` followed by the literal's quote char → the quote char (backslash-escaped quote)
 * - the quote char doubled → one quote char (SQL-style doubled quote)
 * - any other `\x` → `\x` kept verbatim (so LIKE's `\%` and `\_` reach the LIKE pattern unchanged)
 *
 * @param literal - the literal including its surrounding quotes
 * @returns the literal value
 */
export function unescapeStringLiteral(literal: string): string {
  const quote = literal[0];
  const inner = literal.substring(1, literal.length - 1);
  let result = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\") {
      if (i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next === "\\") {
          // \\ → \
          result += "\\";
          i++;
        } else if (next === quote) {
          // \' or \" → ' or "
          result += quote;
          i++;
        } else {
          // other \x → \x (kept verbatim, e.g., \%, \_, etc.)
          result += "\\";
        }
      } else {
        // trailing backslash
        result += "\\";
      }
    } else if (inner[i] === quote && i + 1 < inner.length && inner[i + 1] === quote) {
      // '' or "" → ' or "
      result += quote;
      i++;
    } else {
      result += inner[i];
    }
  }
  return result;
}

/**
 * Represents a single ORDER BY clause field with its sort direction
 */
export interface OrderBy {
  /** Field name (supports dot-notation for nested attributes) */
  field: string;
  /** Sort direction */
  direction: "ASC" | "DESC";
}

/**
 * Prepend a condition to an existing query string using AND logic
 *
 * Parses both strings, merges them, and reconstructs the combined query.
 * The statement head (`SELECT fields`, `DELETE`, `UPDATE SET ...`) and the ORDER BY, LIMIT, and OFFSET clauses
 * of the original query are preserved; the condition joins the WHERE part. Both sides keep their own grouping:
 * `a OR b` merged with `c OR d` is `( a OR b ) AND ( c OR d )`.
 *
 * @param query - existing query string (a plain filter or a statement, may include ORDER BY / LIMIT / OFFSET)
 * @param condition - condition to prepend (a plain filter: a statement is refused)
 * @returns merged query string
 * @throws {SyntaxError} if the condition is a statement, or adds ORDER BY / OFFSET to a DELETE or UPDATE
 *
 * @example
 * ```ts
 * PrependCondition("status = 'active' ORDER BY name LIMIT 10", "age > 18")
 * // => 'status = "active" AND age > 18 ORDER BY name LIMIT 10'
 * ```
 */
export function PrependCondition(query: string = "", condition?: string): string {
  return new QueryValidator(query).merge(condition).toString();
}
/**
 * ANTLR parse tree visitor that builds an optimized Expression AST from the parsed tokens
 *
 * Converts the ANTLR parse tree into a flat, evaluatable expression tree.
 * Automatically flattens nested AND/OR expressions of the same type to reduce depth.
 */
export class ExpressionBuilder extends AbstractParseTreeVisitor<Query> implements WebdaQLParserVisitor<any> {
  /**
   * Parsed LIMIT value, if present
   */
  limit: number;
  /**
   * Parsed OFFSET continuation token, if present
   */
  offset: string;
  /**
   * Parsed ORDER BY clauses, if present
   */
  orderBy: OrderBy[];

  /**
   * Default result when no expression is matched (empty AND, always true)
   * @returns an empty AND query
   */
  protected defaultResult(): Query {
    // An empty AND return true
    return {
      type: "SELECT",
      filter: new AndExpression([])
    };
  }

  /**
   * Get parsed OFFSET continuation token
   * @returns the offset token
   */
  getOffset(): string {
    return this.offset;
  }

  /**
   * Get parsed LIMIT value
   * @returns the limit value
   */
  getLimit(): number {
    return this.limit;
  }

  /**
   * Visit a LIMIT clause and store the integer value
   * @param ctx - the limit expression context
   */
  visitLimitExpression(ctx: LimitExpressionContext) {
    this.limit = this.visit(ctx.getChild(1)) as unknown as number;
  }

  /**
   * Visit an OFFSET clause and store the string continuation token
   * @param ctx - the offset expression context
   */
  visitOffsetExpression(ctx: OffsetExpressionContext) {
    this.offset = this.visit(ctx.getChild(1)) as unknown as string;
  }

  /**
   * Visit a order field expression
   * @param ctx - the order field expression context
   * @returns the parsed OrderBy
   */
  visitOrderFieldExpression(ctx: OrderFieldExpressionContext): OrderBy {
    return {
      field: ctx.getChild(0).text,
      direction: ctx.childCount > 1 ? (ctx.getChild(1).text as any) : "ASC"
    };
  }

  /**
   * Read the order by values
   * @param ctx - the order expression context
   */
  visitOrderExpression(ctx: OrderExpressionContext): void {
    this.orderBy = (ctx.children ?? [])
      .filter(c => c instanceof OrderFieldExpressionContext)
      .map((c: OrderFieldExpressionContext) => this.visitOrderFieldExpression(c));
  }

  /**
   * Visit the root `webdaql` rule and build the complete Query: a statement or a plain filter query
   * @param ctx - the webdaql parse context
   * @returns the built Query
   */
  visitWebdaql(ctx: WebdaqlContext): Query {
    const statement = ctx.statement();
    const filter = ctx.filterQuery();
    return statement ? this.visitStatement(statement) : filter ? this.visitFilterQuery(filter) : this.defaultResult();
  }

  /**
   * Visit a DELETE, UPDATE or SELECT statement
   * @param ctx - the statement context
   * @returns the built Query
   */
  visitStatement(ctx: StatementContext): Query {
    return this.visit(ctx.getChild(0));
  }

  /**
   * Visit a plain filter query: an implicit SELECT of every field
   *
   * Parses filter expression, ORDER BY, LIMIT, and OFFSET clauses.
   * Returns an empty AND expression (always true) when no filter is present.
   * @param ctx - the filter query context
   * @returns the built Query
   */
  visitFilterQuery(ctx: FilterQueryContext): Query {
    return this.buildQuery("SELECT", ctx.expression(), ctx);
  }

  /**
   * Visit `DELETE [WHERE ...] [LIMIT n]`
   * @param ctx - the DELETE statement context
   * @returns the built Query
   */
  visitDeleteStatement(ctx: DeleteStatementContext): Query {
    return this.buildQuery("DELETE", ctx.whereClause()?.expression(), ctx);
  }

  /**
   * Visit `UPDATE SET a = v, ... [WHERE ...] [LIMIT n]`
   * @param ctx - the UPDATE statement context
   * @returns the built Query
   */
  visitUpdateStatement(ctx: UpdateStatementContext): Query {
    return {
      ...this.buildQuery("UPDATE", ctx.whereClause()?.expression(), ctx),
      assignments: ctx
        .assignmentList()
        .assignment()
        .map(a => this.visitAssignment(a))
    };
  }

  /**
   * Visit a SELECT statement: a field list, or an aggregation when it has metrics or a GROUP BY
   * @param ctx - the select statement context
   * @returns the query
   */
  visitSelectStatement(ctx: SelectStatementContext): Query {
    const query: Query = { ...this.buildQuery("SELECT", ctx.whereClause()?.expression(), ctx) };
    const { fields, metrics } = this.visitFieldList(ctx.fieldList());
    query.fields = fields;
    const groupBy = ctx
      .groupByExpression()
      ?.identifier()
      .map(identifier => identifier.text);
    if (!Object.keys(metrics).length && groupBy === undefined) {
      return query;
    }
    if (query.continuationToken !== undefined) {
      throw new WebdaQLError("OFFSET is not supported with GROUP BY or aggregate functions");
    }
    const by = groupBy ?? [];
    if (fields.length !== by.length || fields.some(field => !by.includes(field))) {
      throw new WebdaQLError("With aggregate functions, the selected fields must be exactly the GROUP BY fields");
    }
    query.aggregation = validateAggregation({
      filter: query.filter,
      groupBy: by,
      metrics,
      orderBy: query.orderBy?.map(order => ({ key: order.field, direction: order.direction })),
      limit: query.limit
    });
    return query;
  }

  /**
   * Read one `field = value` of an UPDATE SET
   * @param ctx - the assignment context
   * @returns the assignment
   */
  visitAssignment(ctx: AssignmentContext): Assignment {
    const raw = this.visit(ctx.getChild(2)) as unknown as value | DynamicValue;
    if (raw instanceof DynamicValue) {
      return {
        field: ctx.identifier().text,
        rawValue: raw,
        /**
         * Get value
         * @returns the value
         */
        get value(): value {
          return raw.resolve();
        }
      };
    }
    return {
      field: ctx.identifier().text,
      value: raw
    };
  }

  /**
   * Read the field list of a SELECT: plain fields and aggregate metrics
   * @param ctx - the field list context
   * @returns the field paths and the metrics by alias
   */
  visitFieldList(ctx: FieldListContext): { fields: string[]; metrics: Record<string, Metric> } {
    const fields: string[] = [];
    const metrics: Record<string, Metric> = {};
    const add = (alias: string, metric: Metric) => {
      // Before assigning: a `__proto__` alias would otherwise change the prototype of `metrics`
      checkAlias(alias);
      if (Object.prototype.hasOwnProperty.call(metrics, alias)) {
        throw new WebdaQLError(`Duplicate metric alias '${alias}'`);
      }
      metrics[alias] = metric;
    };
    for (const item of ctx.selectItem()) {
      if (item instanceof FieldItemContext) {
        fields.push(item.identifier().text);
      } else if (item instanceof CountAllItemContext) {
        add(item.identifier().text, { fn: "COUNT" });
      } else if (item instanceof CountDistinctItemContext) {
        add(item.identifier(1).text, { fn: "COUNT_DISTINCT", field: item.identifier(0).text });
      } else if (item instanceof MetricItemContext) {
        add(item.identifier(1).text, {
          fn: item.getChild(0).text as AggregateFunction,
          field: item.identifier(0).text
        });
      }
    }
    return { fields, metrics };
  }

  /**
   * Visit a parenthesised expression: the inner expression
   * @param ctx - the sub expression context
   * @returns the inner expression
   */
  visitSubExpression(ctx: SubExpressionContext): Expression {
    return this.visit(ctx.expression()) as unknown as Expression;
  }

  /**
   * Build the Query of a statement or filter query: its condition and its ORDER BY, LIMIT and OFFSET clauses
   * @param type - the statement type
   * @param expression - the condition, if any
   * @param ctx - the statement context holding the optional clauses
   * @returns the Query
   */
  protected buildQuery(
    type: QueryType,
    expression: ExpressionContext | undefined,
    ctx: FilterQueryContext | DeleteStatementContext | UpdateStatementContext | SelectStatementContext
  ): Query {
    for (const clause of [
      "orderExpression" in ctx ? ctx.orderExpression() : undefined,
      ctx.limitExpression(),
      "offsetExpression" in ctx ? ctx.offsetExpression() : undefined
    ]) {
      if (clause) {
        this.visit(clause);
      }
    }
    return {
      type,
      filter: normalizeFilter(
        (expression ? (this.visit(expression) as unknown as Expression) : undefined) || new AndExpression([])
      ),
      limit: this.limit,
      continuationToken: this.offset,
      orderBy: this.orderBy
    };
  }

  /**
   * Recursively flatten nested logical expressions of the same type
   *
   * ANTLR produces right-recursive trees like `a AND (b AND (c AND d))`.
   * This method flattens them into `[a, b, c, d]` so a single LogicalExpression
   * holds all children at one level.
   *
   * @param ctx - an AND or OR logical expression context
   * @returns flat array of child parse tree nodes
   */
  getComparison(ctx: AndLogicExpressionContext | OrLogicExpressionContext): any[] {
    const res = [];

    let left = ctx.getChild(0);
    let right = ctx.getChild(2);
    if (right instanceof SubExpressionContext) {
      right = right.getChild(1);
    }
    if (left instanceof SubExpressionContext) {
      left = left.getChild(1);
    }
    if (left instanceof ctx.constructor) {
      res.push(...this.getComparison(left as unknown as AndLogicExpressionContext | OrLogicExpressionContext));
    } else {
      res.push(left);
    }
    if (right instanceof ctx.constructor) {
      res.push(...this.getComparison(right as unknown as AndLogicExpressionContext | OrLogicExpressionContext));
    } else {
      res.push(right);
    }
    return res;
  }

  /**
   * Get the AndExpression, regrouping all the parameters
   *
   * By default the parser is doing a AND (b AND (c AND d)) creating 3 depth expressions
   * This visitor simplify to a AND b AND c AND d with only one Expression
   * @param ctx - the AND logic expression context
   * @returns the flattened AndExpression
   */
  visitAndLogicExpression(ctx: AndLogicExpressionContext): Expression {
    return foldLogical(
      "AND",
      this.getComparison(ctx).map(c => this.visit(c) as unknown as Expression)
    );
  }

  /**
   * Implement the BinaryComparison with all methods managed
   * @param ctx - the binary comparison context
   * @returns the comparison expression
   */
  visitBinaryComparisonExpression(ctx: BinaryComparisonExpressionContext) {
    const left = ctx.getChild(0);
    const op = ctx.getChild(1);
    const right = ctx.getChild(2);
    // @ts-ignore
    return new ComparisonExpression(op.text, left.text, this.visit(right));
  }

  /**
   * Visit each value of the [..., ..., ...] set
   * @param ctx - the set expression context
   * @returns the array of values
   */
  visitSetExpression(ctx: SetExpressionContext): value[] {
    return (ctx.children ?? []).filter((_i, id) => id % 2).map(c => this.visit(c)) as unknown as value[];
  }

  /**
   * Visit a LIKE expression (e.g. `field LIKE '%pattern_'`)
   * @param ctx - the LIKE expression context
   * @returns the comparison expression
   */
  visitLikeExpression(ctx: LikeExpressionContext) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as string;
    parseLikePattern(value);
    return new ComparisonExpression("LIKE", left.text, value);
  }

  /**
   * Map the a IN ['b','c']
   * @param ctx - the IN expression context
   * @returns the comparison expression
   */
  visitInExpression(ctx: InExpressionContext) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as any[];
    return new ComparisonExpression("IN", left.text, value);
  }

  /**
   * Map the a CONTAINS 'b'
   * @param ctx - the CONTAINS expression context
   * @returns the comparison expression
   */
  visitContainsExpression(ctx: ContainsExpressionContext) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as any[];
    return new ComparisonExpression("CONTAINS", left.text, value);
  }

  /**
   * Map the a IS NULL
   * @param ctx - the IS NULL expression context
   * @returns the comparison expression
   */
  visitIsNullExpression(ctx: IsNullExpressionContext) {
    return new ComparisonExpression("IS NULL", ctx.getChild(0).text, null);
  }

  /**
   * Map the a IS NOT NULL
   * @param ctx - the IS NOT NULL expression context
   * @returns the comparison expression
   */
  visitIsNotNullExpression(ctx: IsNotNullExpressionContext) {
    return new ComparisonExpression("IS NOT NULL", ctx.getChild(0).text, null);
  }

  /**
   * Get the OrExpression, regrouping all the parameters
   *
   * By default the parser is doing a OR (b OR (c OR d)) creating 3 depth expressions
   * This visitor simplify to a OR b OR c OR d with only one Expression
   * @param ctx - the OR logic expression context
   * @returns the flattened OrExpression
   */
  visitOrLogicExpression(ctx: OrLogicExpressionContext): Expression {
    return foldLogical(
      "OR",
      this.getComparison(ctx).map(c => this.visit(c) as unknown as Expression)
    );
  }

  /**
   * A bare atom used as an expression: only `TRUE` / `FALSE` are valid
   * @param ctx - the atom expression context
   * @returns the constant expression
   * @throws {SyntaxError} for identifiers, numbers and strings
   */
  visitAtomExpression(ctx: AtomExpressionContext): Expression {
    const value = this.visit(ctx.getChild(0));
    if (typeof value === "boolean") {
      return new BooleanExpression(value);
    }
    throw new SyntaxError(`Expected an expression, got '${ctx.text}'`);
  }

  /**
   * Read a string literal, stripping the surrounding single or double quotes
   * @param ctx - the string literal context
   * @returns the unquoted string value
   */
  visitStringLiteral(ctx: StringLiteralContext): string {
    return unescapeStringLiteral(ctx.text);
  }

  /**
   * Read the boolean literal
   * @param ctx - the boolean literal context
   * @returns the boolean value
   */
  visitBooleanLiteral(ctx: BooleanLiteralContext): boolean {
    return "TRUE" === ctx.text;
  }

  /**
   * Read the number literal
   * @param ctx - the integer literal context
   * @returns the parsed integer value
   */
  visitIntegerLiteral(ctx: IntegerLiteralContext): number {
    return parseInt(ctx.text);
  }

  /**
   * Read a signed or decimal number literal
   * @param ctx - the number literal context
   * @returns the parsed number
   */
  visitNumberLiteral(ctx: NumberLiteralContext): number {
    return parseFloat(ctx.text);
  }

  /**
   * Visit a NOW() function call with optional duration offset
   * @param ctx - the now function context
   * @returns the NowValue
   */
  visitNowFunction(ctx: NowFunctionContext): NowValue {
    const stringLiteral = ctx.stringLiteral();
    if (stringLiteral) {
      const raw = unescapeStringLiteral(stringLiteral.text);
      const offsetMs = parseDurationToMs(raw);
      return new NowValue(offsetMs, raw);
    }
    const integerLiteral = ctx.integerLiteral();
    if (integerLiteral) {
      const seconds = parseInt(integerLiteral.text);
      return new NowValue(seconds * 1000, integerLiteral.text);
    }
    const numberLiteral = ctx.numberLiteral();
    if (numberLiteral) {
      const seconds = parseFloat(numberLiteral.text);
      return new NowValue(Math.round(seconds * 1000), numberLiteral.text);
    }
    const parameter = ctx.parameter();
    if (parameter) {
      return this.visitParameter(parameter);
    }
    return new NowValue(0);
  }

  /**
   * A `?` or `:name` placeholder reaching evaluation was never bound
   * @param ctx - the parameter context
   * @throws {WebdaQLError} always: use `bind()` or pass the parameters to `query()`
   */
  visitParameter(ctx: ParameterContext): never {
    throw new WebdaQLError(
      `Unbound parameter '${ctx.text}' in WebdaQL query: pass its value with the query parameters`
    );
  }
}

/**
 * Represent a full Query
 */
export interface Query {
  /**
   * Filtering part of the expression
   */
  filter: Expression;
  /**
   * Limit value
   */
  limit?: number;
  /**
   * Offset value
   */
  continuationToken?: string;
  /**
   * Order by clause
   */
  orderBy?: OrderBy[];
  /**
   * Statement type: `SELECT` for a plain filter query (an implicit SELECT of every field) and an explicit SELECT
   */
  type: QueryType;
  /**
   * Field list of an explicit `SELECT f1, f2`; undefined means every field
   */
  fields?: string[];
  /**
   * Assignments of an `UPDATE SET`
   */
  assignments?: Assignment[];
  /**
   * Aggregation of a `SELECT … GROUP BY` or a SELECT with aggregate functions
   */
  aggregation?: AggregationQuery;
  /**
   * Get the string representation of the query
   */
  toString(): string;
}

/**
 * Represent the query expression or subset
 */
export abstract class Expression<T = string> {
  /**
   * Operator
   */
  operator: T;

  /** Create a new Expression.
   * @param operator - the expression operator
   */
  constructor(operator: T) {
    this.operator = operator;
  }

  /**
   * Evaluate the expression for the target object
   * @param target to evaluate
   * @param budget - the steps the evaluation may take, shared by the rows of a query; by default the one of
   * {@link evaluationBudget}
   * @throws {QueryCostError} when the budget is spent
   */
  abstract eval(target: any, budget?: EvaluationBudget): boolean;
  /**
   * Return the representation of the expression
   * @param depth
   */
  abstract toString(depth?: number): string;
  /**
   * Check whether the expression depends on dynamic values (such as NOW())
   */
  abstract isDynamic(): boolean;
}

/**
 * All supported comparison operators
 *
 * - `=` / `!=` use loose equality (`==` / `!=`)
 * - `<`, `<=`, `>`, `>=` use standard JS comparison
 * - `LIKE` uses SQL-style pattern matching on the whole value (`%` = any chars, `_` = single char, `\\` escapes them)
 * - `IN` checks membership in a set (`field IN ['a', 'b']`)
 * - `CONTAINS` checks if an array field contains a value (`field CONTAINS 'a'`)
 * - `IS NULL` matches a missing, `undefined` or `null` field (`field IS NULL`)
 * - `IS NOT NULL` matches any other value (`field IS NOT NULL`)
 *
 * A missing, `undefined` or `null` field matches `IS NULL` only: every other operator is false on it, `!=` included
 */
export type ComparisonOperator =
  "=" | "<=" | ">=" | "<" | ">" | "!=" | "LIKE" | "IN" | "CONTAINS" | "IS NULL" | "IS NOT NULL";

/**
 * Comparison operators that take no value
 */
export const UNARY_COMPARISON_OPERATORS: readonly ComparisonOperator[] = ["IS NULL", "IS NOT NULL"];

/**
 * Operators reading an object as its text, as JavaScript comparisons do
 */
const TEXT_OPERATORS: ReadonlySet<string> = new Set(["=", "!=", "<", "<=", ">", ">=", "LIKE"]);

/**
 * Compare two values as `=` does, for `IN` and `CONTAINS`: a number equals its text. An object is only itself
 * @param a - a value
 * @param b - another one
 * @returns true when `=` would match them
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const primitive = (value: unknown) => value !== null && typeof value !== "object" && typeof value !== "function";
  // ignore strong type on purpose, as `=`
  return primitive(a) && primitive(b) && a == b;
}

/**
 * Steps of one comparison, next to the ones of its operands
 */
const COMPARISON_STEPS = 8;

/**
 * Steps of testing one value of an `IN` list
 */
const LIST_VALUE_STEPS = 4;

/**
 * Steps of reading the right side of a comparison: per value of a list, per 16 characters of a text
 * @param raw - the right side
 * @returns the steps
 */
function operandSteps(raw: unknown): number {
  return Array.isArray(raw) ? raw.length * LIST_VALUE_STEPS : typeof raw === "string" ? raw.length >> 4 : 0;
}

/**
 * Text of a list, as `Array.prototype.toString` writes it: the items of the nested lists joined by commas. Not
 * recursive, the depth of a stored list is not bounded here; its items and its length are taken from the budget.
 * @param list - the list
 * @param budget - the steps left
 * @returns the text
 */
function listText(list: unknown[], budget: EvaluationBudget): string {
  const texts: string[] = [];
  const pending: unknown[] = [list];
  while (pending.length) {
    const item = pending.pop();
    if (Array.isArray(item) && item.length) {
      budget.spend(item.length * LIST_VALUE_STEPS);
      for (let i = item.length - 1; i >= 0; i--) {
        pending.push(item[i]);
      }
      continue;
    }
    const text = item === undefined || item === null ? "" : String(item);
    budget.spend(text.length);
    texts.push(text);
  }
  return texts.join();
}

/**
 * The list a value is stored as
 * @param value - an array, or an object that serializes as one (a list of links)
 * @returns the list, undefined when the value is not one
 */
function listOf(value: any): unknown[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }
  if (value !== null && typeof value === "object" && typeof value.toJSON === "function") {
    const stored = value.toJSON();
    return Array.isArray(stored) ? stored : undefined;
  }
  return undefined;
}

/**
 * Primitive a stored object compares as in JavaScript
 * @param value - the object
 * @param budget - the steps left
 * @returns the primitive, or the object itself when it defines its own conversion (a Date)
 */
function primitiveOf(value: any, budget: EvaluationBudget): unknown {
  if (Array.isArray(value)) {
    return listText(value, budget);
  }
  if (typeof value[Symbol.toPrimitive] === "function") {
    return value;
  }
  const own = value.valueOf();
  return typeof own === "object" ? value.toString() : own;
}

/**
 * A leaf expression comparing an object attribute against a literal value
 *
 * Supports dot-notation for nested attribute access (e.g. `user.profile.name`).
 *
 * @typeParam T - the specific comparison operator type
 */
export class ComparisonExpression<T extends ComparisonOperator = ComparisonOperator> extends Expression<T> {
  /**
   * Right side of the comparison (raw parsed value, possibly DynamicValue)
   */
  rawValue: value | (value | DynamicValue)[] | DynamicValue | null;
  /**
   * Attribute to read from the object (split by .)
   */
  attribute: string[];
  /**
   * Create a new ComparisonExpression instance
   * @param operator - comparison operator
   * @param attribute - dot-notation path to the object property (e.g. `"user.name"`)
   * @param rawValue - literal value, DynamicValue, or array of values (for IN operator) to compare against
   */
  constructor(operator: T, attribute: string, rawValue: value | any[] | DynamicValue | null) {
    super(operator);
    this.rawValue = rawValue;
    this.attribute = attribute.split(".");
  }

  /**
   * Resolved value at evaluation time
   * @returns the resolved scalar or array value
   */
  get value(): value | value[] | null {
    if (this.rawValue instanceof DynamicValue) {
      return this.rawValue.resolve();
    }
    if (Array.isArray(this.rawValue)) {
      return this.rawValue.map(v => (v instanceof DynamicValue ? v.resolve() : v));
    }
    return this.rawValue;
  }

  /**
   * Set the raw value
   * @param val - new value
   */
  set value(val: value | (value | DynamicValue)[] | DynamicValue | null) {
    this.rawValue = val;
  }

  /**
   * @override
   */
  isDynamic(): boolean {
    if (this.rawValue instanceof DynamicValue) {
      return true;
    }
    if (Array.isArray(this.rawValue)) {
      return this.rawValue.some(v => v instanceof DynamicValue);
    }
    return false;
  }

  /**
   * Traverse an object using a dot-notation attribute path
   *
   * @param target - object to read from
   * @param attribute - path segments (e.g. `["user", "profile", "name"]`)
   * @returns the resolved value, or `undefined` if any segment is missing or read on a value that is not an object:
   * a number or a text on the path has no attribute, and is not the value of the path either
   */
  static getAttributeValue(target: any, attribute: string[]): any {
    let res = target;
    for (const segment of attribute) {
      if (res === null || typeof res !== "object") {
        return undefined;
      }
      if (segment === "__proto__" || segment === "constructor" || segment === "prototype") {
        return undefined;
      }
      res = res[segment];
    }
    return res;
  }

  /**
   * Set the value of the attribute based on the assignment
   *
   * If used as a Set expression
   * @param target - the object to assign to
   */
  setAttributeValue(target: any) {
    // Avoid alteration of prototype for security reason
    if (this.attribute.some(a => a === "__proto__" || a === "constructor" || a === "prototype")) {
      return;
    }
    if (this.operator === "=") {
      let res = target;
      for (let i = 0; res && i < this.attribute.length - 1; i++) {
        res[this.attribute[i]] ??= {};
        res = res[this.attribute[i]];
      }
      res[this.attribute[this.attribute.length - 1]] = this.value;
    }
  }
  /**
   * @override
   */
  eval(target: any, budget: EvaluationBudget = evaluationBudget()): boolean {
    budget.spend(COMPARISON_STEPS + this.attribute.length + operandSteps(this.rawValue));
    let left = ComparisonExpression.getAttributeValue(target, this.attribute);
    // WebdaQL has no date literal: a date compared with a string compares as its ISO 8601 form, the way it is
    // serialized; comparisons with numbers keep the native Date behavior
    if (
      left instanceof Date &&
      !isNaN(left.getTime()) &&
      this.operator !== "LIKE" &&
      (typeof this.value === "string" || (Array.isArray(this.value) && this.value.some(v => typeof v === "string")))
    ) {
      left = left.toISOString();
    }
    // A comparison needs a value: an absent attribute is neither equal to nor different from anything
    if (left === undefined || left === null) {
      return this.operator === "IS NULL";
    }
    if (typeof left === "object" && TEXT_OPERATORS.has(this.operator)) {
      left = primitiveOf(left, budget);
    }
    switch (this.operator) {
      case "=":
        // ignore strong type on purpose
        return left == this.value;
      case "<=":
        return left <= (this.value ?? 0);
      case ">=":
        return left >= (this.value ?? 0);
      case "<":
        return left < (this.value ?? 0);
      case ">":
        return left > (this.value ?? 0);
      case "!=":
        return left != this.value;
      case "LIKE":
        // Grammar defines the value as a stringLiteral
        return likeMatch(String(left), this.value as string, budget);
      case "IN":
        return (this.value as value[]).some(item => sameValue(left, item));
      case "CONTAINS": {
        const list = listOf(left);
        if (list) {
          budget.spend(list.length);
          return list.some(item => sameValue(item, this.value));
        }
        return false;
      }
      case "IS NULL":
        return false;
      case "IS NOT NULL":
        return true;
    }
  }

  /**
   * Serialize a value to its WebdaQL string representation
   *
   * Strings are double-quoted, booleans are uppercased, arrays are bracket-wrapped.
   * Dynamic values serialize to their canonical function call string (e.g. `NOW('-10m')`).
   * @param value - the value to serialize
   * @returns the serialized string
   */
  toStringValue(value: value | (value | DynamicValue)[] | DynamicValue | null): string {
    if (value instanceof DynamicValue) {
      return value.toString();
    }
    if (Array.isArray(value)) {
      return `[${value.map(v => this.toStringValue(v)).join(", ")}]`;
    }
    switch (typeof value) {
      case "string":
        return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '""')}"`;
      case "boolean":
        return value.toString().toUpperCase();
    }
    return value === null ? "NULL" : value.toString();
  }

  /**
   * Allow subclass to create different display
   * @returns the attribute string
   */
  toStringAttribute() {
    return this.attribute.join(".");
  }

  /**
   * Allow subclass to create different display
   * @returns the operator string
   */
  toStringOperator() {
    return this.operator;
  }

  /**
   * @override
   */
  toString() {
    if (UNARY_COMPARISON_OPERATORS.includes(this.operator)) {
      return `${this.toStringAttribute()} ${this.toStringOperator()}`;
    }
    return `${this.toStringAttribute()} ${this.toStringOperator()} ${this.toStringValue(this.rawValue)}`;
  }
}

/**
 * Abstract base for logical expressions that combine child expressions (AND / OR)
 *
 * @typeParam T - the literal operator type (`"AND"` or `"OR"`)
 */
export abstract class LogicalExpression<T> extends Expression<T> {
  /**
   * Child expressions combined by this logical operator
   */
  children: Expression[] = [];

  /**
   * Create a new LogicalExpression instance
   * @param operator - logical operator
   * @param children - child expressions to combine
   */
  constructor(operator: T, children: Expression[]) {
    super(operator);
    this.children = children;
  }

  /**
   * @override
   */
  toString(depth: number = 0) {
    if (depth) {
      return "( " + this.children.map(c => c.toString(depth + 1)).join(` ${this.operator} `) + " )";
    }
    return this.children.map(c => c.toString(depth + 1)).join(` ${this.operator} `);
  }

  /**
   * @override
   */
  isDynamic(): boolean {
    return this.children.some(c => c.isDynamic());
  }
}

/**
 * Logical AND expression — evaluates to `true` only if all children are `true`
 *
 * Uses short-circuit evaluation: returns `false` as soon as any child fails.
 * An empty AND (no children) evaluates to `true`.
 */
export class AndExpression extends LogicalExpression<"AND"> {
  /**
   * Create a new AndExpression instance
   * @param children Expressions to use for AND
   */
  constructor(children: Expression[]) {
    super("AND", children);
  }

  /**
   * @override
   */
  eval(target: any, budget: EvaluationBudget = evaluationBudget()): boolean {
    for (const child of this.children) {
      if (!child.eval(target, budget)) {
        return false;
      }
    }
    return true;
  }
}

/**
 * Logical OR expression — evaluates to `true` if any child is `true`
 *
 * Uses short-circuit evaluation: returns `true` as soon as any child passes.
 * An empty OR (no children) evaluates to `true`.
 */
export class OrExpression extends LogicalExpression<"OR"> {
  /**
   * Create a new OrExpression instance
   * @param children Expressions to use for OR
   */
  constructor(children: Expression[]) {
    super("OR", children);
  }

  /**
   * @override
   */
  eval(target: any, budget: EvaluationBudget = evaluationBudget()): boolean {
    for (const child of this.children) {
      if (child.eval(target, budget)) {
        return true;
      }
    }
    return this.children.length === 0;
  }
}

/**
 * Constant expression from a `TRUE` / `FALSE` literal
 *
 * Constants are folded while the tree is built (see `foldLogical`), so this only
 * remains when the whole filter is `FALSE`; a filter that is entirely `TRUE` is
 * the match-everything `AndExpression([])`.
 */
export class BooleanExpression extends Expression<"TRUE" | "FALSE"> {
  /**
   * The constant value
   */
  value: boolean;

  /**
   * Create a new BooleanExpression instance
   * @param value - the constant value
   */
  constructor(value: boolean) {
    super(value ? "TRUE" : "FALSE");
    this.value = value;
  }

  /**
   * @override
   */
  eval(_target: any): boolean {
    return this.value;
  }

  /**
   * @override
   */
  toString(): string {
    return this.operator;
  }

  /**
   * @override
   */
  isDynamic(): boolean {
    return false;
  }
}

/**
 * Build an AND / OR expression, folding `TRUE` / `FALSE` constants away
 *
 * AND drops TRUE and is FALSE as soon as one child is FALSE; OR drops FALSE and is
 * TRUE as soon as one child is TRUE. A constant only remains when every child was one.
 * @param operator - the logical operator
 * @param children - the visited child expressions
 * @returns the folded expression
 */
function foldLogical(operator: "AND" | "OR", children: Expression[]): Expression {
  // The constant that decides the whole expression: FALSE for AND, TRUE for OR
  const decisive = operator === "OR";
  const kept: Expression[] = [];
  for (const child of children) {
    if (child instanceof BooleanExpression) {
      if (child.value === decisive) {
        return child;
      }
      continue;
    }
    kept.push(child);
  }
  if (kept.length === 0) {
    return new BooleanExpression(!decisive);
  }
  return operator === "AND" ? new AndExpression(kept) : new OrExpression(kept);
}

/**
 * Turn a filter that is entirely `TRUE` into the match-everything expression
 * @param filter - the top-level filter
 * @returns the filter stores understand
 */
function normalizeFilter(filter: Expression): Expression {
  return filter instanceof BooleanExpression && filter.value ? new AndExpression([]) : filter;
}

/**
 * Token types that each start one more term of a query
 */
const TERM_TOKENS: ReadonlySet<number> = new Set([
  WebdaQLLexer.EQUAL,
  WebdaQLLexer.NOT_EQUAL,
  WebdaQLLexer.GREATER,
  WebdaQLLexer.GREATER_OR_EQUAL,
  WebdaQLLexer.LESS,
  WebdaQLLexer.LESS_OR_EQUAL,
  WebdaQLLexer.LIKE,
  WebdaQLLexer.IN,
  WebdaQLLexer.CONTAINS,
  WebdaQLLexer.IS,
  WebdaQLLexer.COMMA
]);

/**
 * Check the tokens of a query against the limits, before the parser recurses into them
 *
 * @param tokens - the token stream of the query
 * @throws {SyntaxError} when the query nests deeper or holds more terms than allowed
 */
function checkTokenLimits(tokens: CommonTokenStream): void {
  const { maxDepth, maxTerms } = getQueryLimits();
  tokens.fill();
  let depth = 0;
  let terms = 0;
  for (const token of tokens.getTokens()) {
    if (token.type === WebdaQLLexer.LR_BRACKET) {
      if (++depth > maxDepth) {
        throw new SyntaxError(`WebdaQL query nests deeper than ${maxDepth} levels`);
      }
    } else if (token.type === WebdaQLLexer.RR_BRACKET) {
      depth--;
    } else if (TERM_TOKENS.has(token.type) && ++terms > maxTerms) {
      throw new SyntaxError(`WebdaQL query holds more than ${maxTerms} terms`);
    }
  }
}

/**
 * Error listener turning lexer and parser errors into exceptions
 *
 * Without it, ANTLR logs the error and recovers: an unknown character was dropped,
 * so `x = #1` was evaluated as `x = 1`.
 *
 * @param sql - the query, for the error message
 * @returns the error listener
 */
function throwingErrorListener(sql: string) {
  return {
    syntaxError: (
      _recognizer: Recognizer<any, any>,
      _offendingSymbol: any,
      _line: number,
      _charPositionInLine: number,
      msg: string,
      _e: RecognitionException | undefined
    ) => {
      throw new SyntaxError(`${msg} (Query: ${sql})`);
    }
  };
}

/**
 * Options for creating an ANTLR WebdaQL parser
 */
export interface CreateParserOptions {
  /** If true, error listeners that throw on syntax errors are omitted */
  tolerant?: boolean;
}

/**
 * Create a lexer and a parser for a query
 * @param sql - the query string
 * @param options - parser options
 * @returns the lexer, parser and token stream
 */
export function createParser(
  sql: string,
  options?: CreateParserOptions
): { lexer: WebdaQLLexer; parser: WebdaQLParser; tokens: CommonTokenStream } {
  const { maxLength } = getQueryLimits();
  if (sql && sql.length > maxLength) {
    throw new SyntaxError(`WebdaQL query is longer than ${maxLength} characters`);
  }
  const lexer = new WebdaQLLexer(CharStreams.fromString(sql || ""));
  lexer.removeErrorListeners();
  if (!options?.tolerant) {
    lexer.addErrorListener(throwingErrorListener(sql));
  }
  const tokens = new CommonTokenStream(lexer);
  const parser = new WebdaQLParser(tokens);
  parser.removeErrorListeners();
  if (!options?.tolerant) {
    parser.addErrorListener(throwingErrorListener(sql));
    checkTokenLimits(tokens);
  }
  return { lexer, parser, tokens };
}

/**
 * Create a tolerant lexer and parser that do not throw on syntax errors
 * @param sql - the query string
 * @returns the lexer, parser and token stream
 */
export function createTolerantParser(sql: string): {
  lexer: WebdaQLLexer;
  parser: WebdaQLParser;
  tokens: CommonTokenStream;
} {
  return createParser(sql, { tolerant: true });
}

/**
 * Check a query against the WebdaQL grammar without evaluating it
 *
 * Unlike {@link QueryValidator}, unbound `?` / `:name` parameters are accepted, so a
 * query can be checked before its parameters are bound.
 *
 * @param query - the query string
 * @throws {SyntaxError} if the query does not follow the grammar
 */
export function validateSyntax(query: string): void {
  createParser(query).parser.webdaql();
}

/**
 * Parses a WebdaQL query string and provides evaluation, merging, and serialization
 *
 * This is the main entry point for working with WebdaQL queries. It handles:
 * - Parsing query strings via ANTLR into an expression AST
 * - Evaluating objects against the parsed filter
 * - Merging multiple queries together
 * - Serializing back to a query string
 *
 * @example
 * ```ts
 * const validator = new QueryValidator("status = 'active' AND age > 18 LIMIT 50");
 * validator.eval({ status: "active", age: 25 }); // true
 * validator.getLimit(); // 50
 * ```
 */
export class QueryValidator {
  /**
   * Lexer
   */
  protected lexer: WebdaQLLexer;
  /**
   * Tree
   */
  protected tree: WebdaqlContext;
  /**
   * Query
   */
  protected query: Query;
  /**
   * Builder
   */
  protected builder: ExpressionBuilder;

  /**
   * Parse a WebdaQL query string
   *
   * @param sql - the query string to parse
   * @param builder - expression builder to use (override for custom expression types)
   * @throws {SyntaxError} if the query string is malformed
   */
  constructor(
    protected sql: string,
    builder: ExpressionBuilder = new ExpressionBuilder()
  ) {
    const { lexer, parser } = createParser(sql);
    this.lexer = lexer;
    // Parse the input, where `compilationUnit` is whatever entry point you defined
    this.tree = parser.webdaql();
    this.builder = builder;
    this.query = this.builder.visit(this.tree);
  }

  /**
   * Get parsed OFFSET continuation token, or empty string if none
   * @returns the offset token
   */
  getOffset(): string {
    return this.query.continuationToken || this.builder.getOffset() || "";
  }

  /**
   * Check whether the query has a non-empty filter condition
   *
   * An empty AND expression (no children) is considered to have no condition.
   * @returns true if there is a filter condition
   */
  hasCondition() {
    const filter = this.query.filter;
    const isAnd = filter instanceof AndExpression;
    if (isAnd) {
      return filter.children.length > 0;
    }
    return true;
  }

  /**
   * Reconstruct the query string from the parsed AST
   *
   * Includes filter, ORDER BY, LIMIT, and OFFSET clauses.
   * @returns the reconstructed query string
   */
  toString() {
    return stringifyQuery(this.query);
  }

  /**
   * Merge another query string into this query
   *
   * Filter expressions are combined using the specified logical operator.
   * LIMIT, OFFSET, and ORDER BY from the merged query override existing values.
   *
   * @param query - query string to merge in
   * @param type - logical operator to combine filters (`"AND"` or `"OR"`)
   * @returns `this` for chaining
   */
  merge(query: string = "", type: "OR" | "AND" = "AND"): this {
    const adds = new QueryValidator(query);
    if (adds.query.type !== "SELECT" || adds.query.fields) {
      throw new SyntaxError(`Only a filter can be merged into a query, not a statement (Query: ${query})`);
    }
    if (
      (this.query.type === "DELETE" || this.query.type === "UPDATE") &&
      (adds.query.orderBy || adds.query.continuationToken)
    ) {
      throw new SyntaxError(`${this.query.type} statements take no ORDER BY or OFFSET (Query: ${query})`);
    }
    // Add additional conditions
    if (adds.hasCondition()) {
      if (
        (this.query.filter instanceof AndExpression && type === "AND") ||
        (this.query.filter instanceof OrExpression && type === "OR")
      ) {
        this.query.filter.children.push(adds.query.filter);
      } else {
        this.query.filter = new (type === "AND" ? AndExpression : OrExpression)([this.query.filter, adds.query.filter]);
      }
    }
    // Set the limit if overriden
    if (adds.query.limit !== undefined) {
      this.query.limit = adds.query.limit;
    }
    // Set the offset if overriden
    if (adds.query.continuationToken) {
      this.query.continuationToken = adds.query.continuationToken;
    }
    // Add the order by if overriden
    if (adds.query.orderBy) {
      const fields = adds.query.orderBy.map(o => o.field);
      this.query.orderBy ??= [];
      // Remove the fields that are already in the query
      this.query.orderBy = [...adds.query.orderBy, ...this.query.orderBy.filter(o => !fields.includes(o.field))];
    }
    return this;
  }

  /**
   * Get parsed LIMIT value, defaulting to 1000
   * @returns the limit value
   */
  getLimit(): number {
    return this.query.limit || this.builder.getLimit() || 1000;
  }

  /**
   * Get the filter expression (without LIMIT / OFFSET / ORDER BY)
   * @returns the filter expression
   */
  getExpression(): Expression {
    return this.query.filter;
  }

  /**
   * Retrieve the full parsed query including filter, limit, offset, and orderBy
   * @returns the full query object
   */
  getQuery(): Query {
    const query: Query = { ...this.query };
    // Print the current state of the query, so a caller changing its LIMIT or OFFSET prints the new values
    query.toString = () => stringifyQuery(query);
    return query;
  }

  /**
   * Verify if a target fit the expression
   * @param target - the object to evaluate
   * @returns true if the target matches
   */
  eval(target: any) {
    return this.query.filter.eval(target);
  }

  /**
   * Check whether this query's filter contains any dynamic values
   * @returns true if any child comparison holds a DynamicValue
   */
  isDynamic(): boolean {
    return this.query.filter.isDynamic();
  }

  /**
   * Display parse tree back as query
   * @param tree - the parse tree to display
   * @returns the query string representation
   */
  displayTree(tree: ParseTree = this.tree): string {
    let res = "";
    for (let i = 0; i < tree.childCount; i++) {
      const child = tree.getChild(i);
      if (child instanceof TerminalNode) {
        if (child.text === "<EOF>") {
          continue;
        }
        res += child.text.trim() + " ";
      } else {
        res += this.displayTree(child).trim() + " ";
      }
    }
    return res;
  }
}

/**
 * A query validator that operates in assignment mode
 *
 * Instead of filtering objects, it assigns values to object properties.
 * Only supports `=` (assignment) combined with `AND`. No comparisons, OR, or other operators.
 *
 * Protects against prototype pollution by ignoring `__proto__` attributes.
 *
 * @example
 * ```ts
 * const target: any = {};
 * new SetterValidator('name = "John" AND age = 30').eval(target);
 * // target = { name: "John", age: 30 }
 * ```
 *
 * @throws {SyntaxError} if non-assignment operators or OR expressions are used
 */
export class SetterValidator extends QueryValidator {
  /**
   * Create a new SetterValidator instance
   * @param sql - assignment expression (e.g. `'field = "value" AND other = 10'`)
   * @throws {SyntaxError} if the expression contains non-assignment operators
   */
  constructor(sql: string) {
    super(sql);
    // Do one empty run to raise any issue with disallowed expression
    this.eval({});
  }

  /**
   * Apply the assignments to the target object
   *
   * @param target - object to assign values to (mutated in place)
   * @returns always `true`
   */
  eval(target: any): boolean {
    if (this.query.filter) {
      this.assign(target, this.query.filter);
    }
    return true;
  }

  /**
   * Recursively walk the expression tree and apply assignments
   *
   * @param target - object to assign values to
   * @param expression - must be an AndExpression or a `=` ComparisonExpression
   * @throws {SyntaxError} if any non-assignment expression is encountered
   */
  assign(target: any, expression: Expression) {
    if (expression instanceof AndExpression) {
      expression.children.forEach(c => this.assign(target, c));
    } else if (expression instanceof ComparisonExpression && (expression as ComparisonExpression).operator === "=") {
      expression.setAttributeValue(target);
    } else {
      throw new SyntaxError(`Set Expression can only contain And and assignment expression '='`);
    }
  }
}

/**
 * A query validator that supports partial object matching
 *
 * In partial mode, comparisons against `undefined` attributes evaluate to `true`
 * (the missing field is ignored). This is useful for PATCH operations where only
 * a subset of fields is provided.
 *
 * @example
 * ```ts
 * const v = new PartialValidator("name = 'John' AND age > 18");
 * v.eval({ name: "John" });        // true (age is undefined, skipped)
 * v.wasPartialMatch();             // true
 * v.eval({ name: "John" }, false); // false (strict mode, age required)
 * ```
 */
export class PartialValidator extends QueryValidator {
  /**
   * Builder
   */
  declare builder: PartialExpressionBuilder;

  /**
   * Create a new PartialValidator instance
   * @param query - WebdaQL query string
   * @param builder - partial expression builder (override for customization)
   */
  constructor(query: string, builder: PartialExpressionBuilder = new PartialExpressionBuilder()) {
    super(query, builder);
  }

  /**
   * Eval the query
   * @param target - the object to evaluate
   * @param partial - whether to use partial matching
   * @returns true if the target matches
   */
  eval(target: any, partial: boolean = true): boolean {
    this.builder.setPartial(partial);
    this.builder.setPartialMatch(false);
    return this.query.filter.eval(target);
  }

  /**
   * Return if the result ignored some fields
   * @returns true if some fields were skipped
   */
  wasPartialMatch(): boolean {
    return this.builder.partialMatch;
  }
}

/**
 * A comparison expression that treats `undefined` attributes as a match in partial mode
 *
 * When the builder is in partial mode and the target attribute is `undefined`,
 * evaluation returns `true` and flags the result as a partial match.
 *
 * @typeParam T - the specific comparison operator type
 */
export class PartialComparisonExpression<
  T extends ComparisonOperator = ComparisonOperator
> extends ComparisonExpression<T> {
  /**
   * Create a new PartialComparisonExpression instance
   * @param builder - the partial expression builder (used to read partial mode flag)
   * @param op - comparison operator
   * @param attribute - dot-notation attribute path
   * @param value - value to compare against
   */
  constructor(
    protected builder: PartialExpressionBuilder,
    op: T,
    attribute: string,
    value: any
  ) {
    super(op, attribute, value);
  }

  /**
   * Override the eval to check if the attribute is present
   * if not and we are in partial mode, return true
   *
   * @param target - the object to evaluate
   * @param budget - the steps the evaluation may take
   * @returns true if the target matches
   */
  eval(target: any, budget?: EvaluationBudget): boolean {
    if (this.builder.partial) {
      const left = ComparisonExpression.getAttributeValue(target, this.attribute);
      if (left === undefined) {
        this.builder.setPartialMatch(true);
        return true;
      }
    }
    return super.eval(target, budget);
  }
}

/**
 * Expression builder that creates {@link PartialComparisonExpression} nodes
 * instead of regular {@link ComparisonExpression} nodes
 *
 * Used by {@link PartialValidator} to support partial object matching.
 */
export class PartialExpressionBuilder extends ExpressionBuilder {
  /**
   * Whether partial mode is active (undefined attributes treated as matching)
   */
  partial: boolean;
  /**
   * Set to `true` during evaluation if any attribute was undefined and skipped
   */
  partialMatch: boolean;

  /**
   * Enable or disable partial evaluation mode
   * @param partial - whether to enable partial mode
   */
  setPartial(partial: boolean) {
    this.partial = partial;
  }

  /**
   * Set the partial match flag (reset before each evaluation)
   * @param partial - the partial match flag value
   */
  setPartialMatch(partial: boolean) {
    this.partialMatch = partial;
  }

  /**
   * Visit a LIKE expression, returning a PartialComparisonExpression
   * @param ctx - the LIKE expression context
   * @returns the partial comparison expression
   */
  visitLikeExpression(ctx: any) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as string;
    parseLikePattern(value);
    return new PartialComparisonExpression(this, "LIKE", left.text, value);
  }

  /**
   * Visit a binary comparison, returning a PartialComparisonExpression
   * @param ctx - the binary comparison context
   * @returns the partial comparison expression
   */
  visitBinaryComparisonExpression(ctx: any) {
    const left = ctx.getChild(0);
    const op = ctx.getChild(1);
    const right = ctx.getChild(2);
    // @ts-ignore
    return new PartialComparisonExpression(this, op.text, left.text, this.visit(right));
  }

  /**
   * Visit an IN expression, returning a PartialComparisonExpression
   * @param ctx - the IN expression context
   * @returns the partial comparison expression
   */
  visitInExpression(ctx: any) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as any[];
    return new PartialComparisonExpression(this, "IN", left.text, value);
  }

  /**
   * Visit a CONTAINS expression, returning a PartialComparisonExpression
   * @param ctx - the CONTAINS expression context
   * @returns the partial comparison expression
   */
  visitContainsExpression(ctx: any) {
    const left = ctx.getChild(0);
    const right = ctx.getChild(2);
    const value = this.visit(right) as unknown as any[];
    return new PartialComparisonExpression(this, "CONTAINS", left.text, value);
  }

  /**
   * Visit an IS NULL expression, returning a PartialComparisonExpression
   * @param ctx - the IS NULL expression context
   * @returns the partial comparison expression
   */
  visitIsNullExpression(ctx: any) {
    return new PartialComparisonExpression(this, "IS NULL", ctx.getChild(0).text, null);
  }

  /**
   * Visit an IS NOT NULL expression, returning a PartialComparisonExpression
   * @param ctx - the IS NOT NULL expression context
   * @returns the partial comparison expression
   */
  visitIsNotNullExpression(ctx: any) {
    return new PartialComparisonExpression(this, "IS NOT NULL", ctx.getChild(0).text, null);
  }
}

/**
 * Remove artifact from sanitize-html inside query
 *
 * Client queries are no longer HTML-sanitized by the transports of `@webda/core` and `@webda/graphql`, which do not
 * call this anymore; kept for applications that sanitize a query themselves.
 * @param query - the query string to unsanitize
 * @returns the cleaned query string
 */
export function unsanitize(query: string): string {
  return query.replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/**
 * Print a query in its canonical form, which parses back to the same query
 *
 * - plain filter: `<filter> [ORDER BY ...] [LIMIT n] [OFFSET "token"]`
 * - `SELECT f1, f2 [WHERE <filter>] [ORDER BY ...] [LIMIT n] [OFFSET "token"]`
 * - `DELETE [WHERE <filter>] [LIMIT n]`
 * - `UPDATE SET a = v, ... [WHERE <filter>] [LIMIT n]`
 *
 * @param query - the query
 * @returns the query string
 */
export function stringifyQuery(query: Omit<Query, "toString">): string {
  const filter = query.filter.toString();
  let head = "";
  if (query.type === "DELETE") {
    head = "DELETE";
  } else if (query.type === "UPDATE") {
    head = `UPDATE SET ${(query.assignments ?? []).map(a => new ComparisonExpression("=", a.field, a.rawValue ?? a.value).toString()).join(", ")}`;
  } else if (query.aggregation) {
    const metrics = Object.entries(query.aggregation.metrics).map(([alias, metric]) => {
      if (metric.fn === "COUNT_DISTINCT") {
        return `COUNT(DISTINCT ${metric.field}) AS ${alias}`;
      }
      return `${metric.fn}(${metric.field ?? "*"}) AS ${alias}`;
    });
    head = `SELECT ${[...query.aggregation.groupBy, ...metrics].join(", ")}`;
  } else if (query.fields) {
    head = `SELECT ${query.fields.join(", ")}`;
  }
  let res = head ? `${head}${filter ? ` WHERE ${filter}` : ""}` : filter;
  if (query.aggregation?.groupBy.length) {
    res += ` GROUP BY ${query.aggregation.groupBy.join(", ")}`;
  }
  if (query.orderBy?.length) {
    res += ` ORDER BY ${query.orderBy.map(o => `${o.field} ${o.direction}`).join(", ")}`;
  }
  if (query.limit !== undefined) {
    res += ` LIMIT ${query.limit}`;
  }
  if (query.continuationToken) {
    res += ` OFFSET ${ComparisonExpression.prototype.toStringValue(query.continuationToken)}`;
  }
  return res.trim();
}

/**
 * One segment of a field path, as the grammar's identifiers allow it: letters, digits and `_`
 */
const FIELD_SEGMENT = /^[A-Za-z0-9_]+$/;

/**
 * Check a field path of a query object
 * @param field - the path, as a string or its segments
 * @returns the dotted path
 * @throws {WebdaQLError} when a segment is empty or holds anything but letters, digits and `_`
 */
export function checkFieldPath(field: unknown): string {
  // Copy first: what is checked is what is printed, whatever the object does on later reads
  const segments = Array.isArray(field) ? snapshot(field) : typeof field === "string" ? field.split(".") : undefined;
  if (!segments?.length || segments.some(segment => typeof segment !== "string" || !FIELD_SEGMENT.test(segment))) {
    throw new WebdaQLError("Invalid field path in WebdaQL query");
  }
  return segments.join(".");
}

/**
 * Copy an array of a query object into a plain array, reading each element once
 * @param value - the array
 * @returns the copy
 */
function snapshot<V>(value: readonly V[]): V[] {
  const length = value.length;
  const copy: V[] = [];
  for (let i = 0; i < length; i++) {
    copy.push(value[i]);
  }
  return copy;
}

/**
 * Print a single value of a query object
 * @param value - the value
 * @returns its WebdaQL literal
 * @throws {WebdaQLError} for anything but a string, a finite number or a boolean
 */
function checkScalar(value: unknown): string {
  if (value instanceof DynamicValue) {
    return value.toString();
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new WebdaQLError(`Invalid value in WebdaQL query: ${typeof value}`);
  }
  return escapeValue(value);
}

/**
 * Print an expression of a query object from its data only (never its own toString); every property and array is
 * read once, so what is checked is what is printed
 * @param expression - the expression
 * @param nested - whether the expression is inside a logical expression
 * @returns the WebdaQL text
 * @throws {WebdaQLError} for an expression the grammar cannot produce
 */
function printExpression(expression: unknown, nested: boolean): string {
  if (expression instanceof BooleanExpression) {
    const value = expression.value;
    if (typeof value === "boolean") {
      return value ? "TRUE" : "FALSE";
    }
    throw new WebdaQLError("Invalid expression in WebdaQL query");
  }
  if (expression instanceof AndExpression || expression instanceof OrExpression) {
    const operator = expression instanceof AndExpression ? "AND" : "OR";
    const children = expression.children;
    if (!Array.isArray(children)) {
      throw new WebdaQLError("Invalid expression in WebdaQL query");
    }
    const copy = snapshot(children);
    if (copy.length === 0) {
      // An empty AND or OR matches everything
      return nested ? "TRUE" : "";
    }
    const text = copy.map(child => printExpression(child, true)).join(` ${operator} `);
    return nested ? `( ${text} )` : text;
  }
  if (expression instanceof ComparisonExpression) {
    const attribute = checkFieldPath(expression.attribute);
    const operator: unknown = expression.operator;
    const value: unknown = expression.rawValue !== undefined ? expression.rawValue : expression.value;
    if (typeof operator !== "string") {
      throw new WebdaQLError("Invalid operator in WebdaQL query");
    }
    if (UNARY_COMPARISON_OPERATORS.includes(operator as ComparisonOperator)) {
      return `${attribute} ${operator}`;
    }
    if (operator === "IN") {
      const values = Array.isArray(value) ? snapshot(value) : undefined;
      if (!values?.length) {
        throw new WebdaQLError("Invalid IN values in WebdaQL query");
      }
      return `${attribute} IN [${values.map(checkScalar).join(", ")}]`;
    }
    if (!["=", "!=", "<", "<=", ">", ">=", "LIKE", "CONTAINS"].includes(operator)) {
      throw new WebdaQLError(`Invalid operator in WebdaQL query: ${JSON.stringify(operator)}`);
    }
    if ((operator === "LIKE" || operator === "CONTAINS") && typeof value !== "string") {
      throw new WebdaQLError(`${operator} takes a string in WebdaQL query`);
    }
    return `${attribute} ${operator} ${checkScalar(value)}`;
  }
  throw new WebdaQLError("Invalid expression in WebdaQL query");
}

/**
 * Normalize a query object built or changed by code: every part is checked against what the grammar allows, the
 * query is printed from its data and parsed again
 *
 * Use it before handing a `Query` object received from a caller to a backend: field paths (letters, digits, `_`),
 * operators, values (strings, finite numbers, booleans), LIMIT (non-negative integer) and OFFSET (string) are
 * checked, and the result only holds expressions built by the parser.
 *
 * @param query - the query object
 * @returns the same query, as parsed from its canonical text
 * @throws {WebdaQLError} when a part of the query cannot be written in WebdaQL
 */
export function normalizeQuery(query: Partial<Query>): Query {
  if (!query || typeof query !== "object") {
    throw new WebdaQLError("Invalid WebdaQL query object");
  }
  const type: unknown = query.type ?? "SELECT";
  if (typeof type !== "string" || !["SELECT", "DELETE", "UPDATE"].includes(type)) {
    throw new WebdaQLError(`Invalid statement type in WebdaQL query: ${JSON.stringify(type)}`);
  }
  if (query.aggregation !== undefined) {
    throw new WebdaQLError("Aggregation queries cannot be normalized: use toAggregationQuery");
  }
  const filterObject: unknown = query.filter;
  const filter = printExpression(filterObject ?? new AndExpression([]), false);
  let head = "";
  if (type === "DELETE") {
    head = "DELETE";
  } else if (type === "UPDATE") {
    const assignments = Array.isArray(query.assignments) ? snapshot(query.assignments) : [];
    if (assignments.length === 0) {
      throw new WebdaQLError("UPDATE needs at least one SET assignment");
    }
    head = `UPDATE SET ${assignments
      .map(a => {
        const field = a?.field;
        const value = a?.rawValue ?? a?.value;
        return `${checkFieldPath(field)} = ${checkScalar(value)}`;
      })
      .join(", ")}`;
  } else if (query.fields !== undefined) {
    const fields = Array.isArray(query.fields) ? snapshot(query.fields) : [];
    if (fields.length === 0) {
      throw new WebdaQLError("Invalid SELECT field list in WebdaQL query");
    }
    head = `SELECT ${fields.map(checkFieldPath).join(", ")}`;
  }
  let res = head ? `${head}${filter ? ` WHERE ${filter}` : ""}` : filter;
  const orderBy: unknown = query.orderBy;
  if (orderBy !== undefined) {
    if (!Array.isArray(orderBy)) {
      throw new WebdaQLError("Invalid ORDER BY in WebdaQL query");
    }
    const orders = snapshot(orderBy);
    if (orders.length) {
      res += ` ORDER BY ${orders
        .map(o => {
          const field = o?.field;
          const direction = o?.direction;
          if (direction !== "ASC" && direction !== "DESC") {
            throw new WebdaQLError("Invalid ORDER BY direction in WebdaQL query");
          }
          return `${checkFieldPath(field)} ${direction}`;
        })
        .join(", ")}`;
    }
  }
  const limit: unknown = query.limit;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
      throw new WebdaQLError("Invalid LIMIT in WebdaQL query");
    }
    res += ` LIMIT ${limit}`;
  }
  const token: unknown = query.continuationToken;
  if (token !== undefined && token !== null) {
    if (typeof token !== "string") {
      throw new WebdaQLError("Invalid OFFSET in WebdaQL query");
    }
    if (token) {
      res += ` OFFSET ${escapeValue(token)}`;
    }
  }
  try {
    return parse(res.trim());
  } catch (err) {
    throw new WebdaQLError(`Invalid WebdaQL query object: ${(err as Error).message}`);
  }
}

/**
 * Whether a field path is allowed: listed itself, or nested in a listed field (`address.city` with `address`)
 * @param field - the field path
 * @param allowed - the allowed field paths
 * @returns true when allowed
 */
function isAllowedField(field: string, allowed: Set<string>): boolean {
  const segments = field.split(".");
  for (let i = 1; i <= segments.length; i++) {
    if (allowed.has(segments.slice(0, i).join("."))) {
      return true;
    }
  }
  return false;
}

/**
 * Validate the SELECT fields, the aggregation metric fields and the UPDATE SET targets of a query against the
 * allowed fields
 *
 * A dotted path is allowed when it is listed, or when one of its parents is (`profile.email` is allowed by
 * `profile` or by `profile.email`). GROUP BY paths are the SELECT fields; the field of every aggregation metric
 * (`SUM(points)`) is checked too, `COUNT(*)` has none. Filter attributes are not checked.
 *
 * @param query - parsed query to validate
 * @param allowedFields - allowed field paths (dot-notation)
 * @throws {SyntaxError} if a field, a metric field or an assignment target is not allowed
 */
export function validateQueryFields(
  query: Pick<Query, "fields" | "assignments" | "aggregation">,
  allowedFields: string[]
): void {
  const allowed = new Set(allowedFields);
  for (const field of query.fields ?? []) {
    if (!isAllowedField(field, allowed)) {
      throw new SyntaxError(`Unknown field "${field}". Allowed fields: ${allowedFields.join(", ")}`);
    }
  }
  for (const { field } of query.assignments ?? []) {
    if (!isAllowedField(field, allowed)) {
      throw new SyntaxError(`Unknown assignment field "${field}". Allowed fields: ${allowedFields.join(", ")}`);
    }
  }
  for (const [alias, metric] of Object.entries(query.aggregation?.metrics ?? {})) {
    if (metric.field !== undefined && !isAllowedField(metric.field, allowed)) {
      throw new SyntaxError(
        `Unknown field "${metric.field}" in "${alias}". Allowed fields: ${allowedFields.join(", ")}`
      );
    }
  }
}

/**
 * Refuse anything but a plain filter query: DELETE, UPDATE and SELECT with a field list
 *
 * Used where a query only selects objects, such as the Query operations exposed to clients. A query built by hand
 * without `type` is a filter.
 *
 * @param query - the parsed query
 * @throws {WebdaQLError} for a DELETE or UPDATE statement, or a SELECT field list
 */
export function assertFilterQuery(query: Partial<Pick<Query, "type" | "fields">>): void {
  if (query.type !== undefined && query.type !== "SELECT") {
    throw new WebdaQLError(`${query.type} statements are not accepted here: only a filter query is`);
  }
  if (query.fields !== undefined) {
    throw new WebdaQLError("SELECT field lists are not accepted here: only a filter query is");
  }
}

/**
 * Parse a query string into a Query object
 *
 * Accepts a plain filter query (an implicit SELECT of every field) or a statement:
 * - `SELECT f1, f2 [WHERE <condition>] [ORDER BY ...] [LIMIT n] [OFFSET token]`
 * - `SELECT g1, COUNT(*) AS n, SUM(f) AS s [WHERE <condition>] [GROUP BY g1] [ORDER BY ...] [LIMIT n]`: an
 *   aggregation (metrics COUNT, COUNT(DISTINCT f), SUM, AVG, MIN, MAX), returned in `aggregation`; the
 *   selected fields must be the GROUP BY paths, every metric needs an alias, OFFSET is refused
 * - `DELETE [WHERE <condition>] [LIMIT n]`
 * - `UPDATE SET a = v, b = v [WHERE <condition>] [LIMIT n]`
 *
 * Keywords are uppercase only: `select`, `delete`, `set`, `count`... remain field names.
 *
 * @param query - the query string to parse
 * @param allowedFields - when given, SELECT fields, aggregation metric fields and UPDATE SET targets must be in
 *   this list (see {@link validateQueryFields})
 * @returns the parsed Query object
 * @throws {SyntaxError} on a grammar error or a field outside `allowedFields`
 */
export function parse(query: string, allowedFields?: string[]): Query {
  const result = new QueryValidator(query).getQuery();
  if (allowedFields) {
    validateQueryFields(result, allowedFields);
  }
  return result;
}
