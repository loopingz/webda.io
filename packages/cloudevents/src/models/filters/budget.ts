import { useLog } from "@webda/core";

/**
 * The evaluation used all the work it is allowed: whether the event matches is unknown
 */
export class FilterBudgetError extends Error {
  /** Create a new FilterBudgetError. */
  constructor() {
    super(`The filters need more than ${FilterBudget.MAX_STEPS} steps`);
    this.name = "FilterBudgetError";
  }
}

/**
 * Work done to evaluate one event against all the filters of a definition
 *
 * A step is about one character read or compared. The outermost evaluation opens the budget and everything it
 * evaluates draws from it, so the cost of a definition does not depend on how it is split into filters and expressions.
 */
export class FilterBudget {
  /**
   * Steps of one evaluation at most
   */
  static MAX_STEPS = 1_000_000;
  /**
   * The budget of the evaluation in progress: an evaluation is synchronous
   */
  protected static current?: FilterBudget;
  /**
   * Definitions already reported as too costly
   */
  protected static reported = new WeakSet<object>();
  /**
   * Steps used
   */
  spent: number = 0;

  /**
   * Evaluate with this budget
   * @param action - the evaluation
   * @returns its result
   * @throws FilterBudgetError when it needs more steps
   */
  run<T>(action: () => T): T {
    const previous = FilterBudget.current;
    FilterBudget.current = this;
    try {
      return action();
    } finally {
      FilterBudget.current = previous;
    }
  }

  /**
   * Steps the evaluation in progress can still use
   * @returns the steps, all of them outside of an evaluation
   */
  static remaining(): number {
    return FilterBudget.MAX_STEPS - (FilterBudget.current?.spent ?? 0);
  }

  /**
   * Draw from the budget of the evaluation in progress
   * @param steps - the work about to be done
   * @throws FilterBudgetError when the budget is used up
   */
  static charge(steps: number): void {
    const budget = FilterBudget.current;
    if (budget && (budget.spent += steps) > FilterBudget.MAX_STEPS) {
      throw new FilterBudgetError();
    }
  }

  /**
   * Log a definition that is too costly
   * @param err - the error
   */
  protected static report(err: FilterBudgetError): void {
    useLog("WARN", `${err.message} for one event: the event does not match them`);
  }

  /**
   * Evaluate a filter: in the budget of the evaluation in progress, or in a new one for the outermost filter
   * @param filter - the filter
   * @param match - its evaluation
   * @returns whether it matches; false for the outermost filter when the budget is used up, logged once per filter
   */
  static match(filter: object, match: () => boolean): boolean {
    if (FilterBudget.current) {
      return match();
    }
    try {
      return new FilterBudget().run(match);
    } catch (err) {
      if (!(err instanceof FilterBudgetError)) {
        throw err;
      }
      if (!FilterBudget.reported.has(filter)) {
        FilterBudget.reported.add(filter);
        FilterBudget.report(err);
      }
      return false;
    }
  }
}
