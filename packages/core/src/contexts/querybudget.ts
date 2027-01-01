import { EvaluationBudget, setEvaluationBudgetProvider } from "@webda/ql";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "./icontext.js";

// Test are transpiling and creating several instances of this file
const webdaProcess = process as NodeJS.Process & {
  webdaQueryBudgets?: { current: AsyncLocalStorage<EvaluationBudget>; byContext: WeakMap<object, EvaluationBudget> };
};
webdaProcess.webdaQueryBudgets ??= {
  current: new AsyncLocalStorage<EvaluationBudget>(),
  byContext: new WeakMap<object, EvaluationBudget>()
};
const { current, byContext } = webdaProcess.webdaQueryBudgets;

setEvaluationBudgetProvider(() => current.getStore());

/**
 * Budget of the client queries of a context
 * @param context - the caller context
 * @returns the budget, created on first use; a new one each time for the global context, which lives as long as the
 * process
 */
function budgetOf(context: object): EvaluationBudget {
  if ((context as Partial<Context>).isGlobalContext?.()) {
    return new EvaluationBudget();
  }
  let budget = byContext.get(context);
  if (!budget) {
    budget = new EvaluationBudget();
    byContext.set(context, budget);
  }
  return budget;
}

/**
 * Run a query written by a client: whatever the process evaluates of it (the filters a store does not run in its
 * backend, its next pages, its total) takes its steps from the one budget of the context, `maxSteps` of
 * `setQueryLimits()` in `@webda/ql`
 *
 * Used by `queryModelWithPermissions`. Call it around a client expression evaluated any other way.
 * @param context - the caller context
 * @param run - runs the query
 * @returns the result of `run`
 */
export function runWithQueryBudget<T>(context: object, run: () => T): T {
  return current.run(budgetOf(context), run);
}

/**
 * Make a context spend the budget of another one: the context of an operation run for a wider client request
 * @param context - the context of the operation
 * @param parent - the context of the client request
 */
export function shareQueryBudget(context: object, parent: object): void {
  byContext.set(context, budgetOf(parent));
}

/**
 * Give a context a new budget: a context that outlives a request (a subscription) starts another unit of work
 * @param context - the context
 */
export function renewQueryBudget(context: object): void {
  byContext.delete(context);
}
