import { WebdaQLError } from "./webdaql-string.js";

/**
 * Bounds on a query. The text ones are checked before it is parsed: a query is evaluated against every row a store
 * reads, so its size is a cost multiplier. `maxSteps` bounds the product, whatever the terms, the rows and the values.
 */
export interface QueryLimits {
  /**
   * Longest query text, in UTF-16 code units
   */
  maxLength: number;
  /**
   * Deepest nesting of parentheses
   */
  maxDepth: number;
  /**
   * Most terms: comparisons, plus the values of `IN` lists, the selected fields and the assignments
   */
  maxTerms: number;
  /**
   * Most steps an {@link EvaluationBudget} allows: about ten per comparison and two
   * per character a `LIKE` searches
   */
  maxSteps: number;
}

/**
 * Default {@link QueryLimits}
 */
export const DEFAULT_QUERY_LIMITS: Readonly<QueryLimits> = Object.freeze({
  maxLength: 65536,
  maxDepth: 64,
  maxTerms: 1024,
  maxSteps: 50_000_000
});

let queryLimits: QueryLimits = { ...DEFAULT_QUERY_LIMITS };

/**
 * Limits applied to every query of this process
 * @returns the current limits
 */
export function getQueryLimits(): Readonly<QueryLimits> {
  return queryLimits;
}

/**
 * Change the limits applied to every query of this process
 *
 * @param limits - the limits to change; the others keep their value. Without argument the defaults are restored
 * @returns the limits now in use
 * @throws {WebdaQLError} for a limit that is not a positive integer
 */
export function setQueryLimits(limits: Partial<QueryLimits> = DEFAULT_QUERY_LIMITS): Readonly<QueryLimits> {
  const next = { ...queryLimits };
  for (const key of ["maxLength", "maxDepth", "maxTerms", "maxSteps"] as const) {
    const value = limits[key];
    if (value === undefined) {
      continue;
    }
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new WebdaQLError(`Invalid WebdaQL limit ${key}: ${value}`);
    }
    next[key] = value;
  }
  queryLimits = next;
  return queryLimits;
}

/**
 * Error raised when evaluating a query costs more than its {@link EvaluationBudget}
 *
 * A transport answers it as a 400: the caller asked for too much, a narrower query is accepted.
 */
export class QueryCostError extends WebdaQLError {
  /**
   * Create a new QueryCostError
   * @param max - the steps allowed
   */
  constructor(max: number) {
    super(`Evaluating the query takes more than ${max} steps: use a narrower filter`);
    this.name = "QueryCostError";
  }

  /**
   * Status of the error on a transport
   * @returns the HTTP status code
   */
  getResponseCode(): number {
    return 400;
  }
}

/**
 * Steps left to evaluate filters in the process
 *
 * One budget is shared by everything whose cost adds up: the terms of an expression, the rows it is evaluated on, and
 * the queries of one client request (see {@link setEvaluationBudgetProvider}).
 */
export class EvaluationBudget {
  /**
   * Steps spent
   */
  private spent = 0;

  /**
   * Create a new EvaluationBudget
   * @param max - the steps allowed, `maxSteps` of the {@link QueryLimits} by default
   */
  constructor(public readonly max: number = queryLimits.maxSteps) {}

  /**
   * Steps spent so far
   * @returns the steps
   */
  get used(): number {
    return this.spent;
  }

  /**
   * Take steps before doing the work they stand for
   *
   * A budget that refused once refuses everything after: a caller that catches the error cannot go on.
   * @param steps - the steps
   * @throws {QueryCostError} when they are not left
   */
  spend(steps: number): void {
    if (steps > this.max - this.spent) {
      this.spent = this.max;
      throw new QueryCostError(this.max);
    }
    this.spent += steps;
  }

  /**
   * Give back steps taken for work that was not needed
   * @param steps - the steps
   */
  refund(steps: number): void {
    this.spent -= steps;
  }
}

let budgetProvider: (() => EvaluationBudget | undefined) | undefined;

/**
 * Set how {@link evaluationBudget} finds the budget of the current client request
 * @param provider - returns the budget, undefined outside of a client request; undefined removes the provider
 */
export function setEvaluationBudgetProvider(provider?: () => EvaluationBudget | undefined): void {
  budgetProvider = provider;
}

/**
 * Budget to evaluate a query with: the one of the current client request, or a new one
 *
 * A store takes it once per query and gives it to `Expression.eval` for each row.
 * @returns the budget
 */
export function evaluationBudget(): EvaluationBudget {
  return budgetProvider?.() ?? new EvaluationBudget();
}
