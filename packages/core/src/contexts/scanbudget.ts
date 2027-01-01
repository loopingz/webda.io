import { ScanBudget, setScanBudgetProvider } from "@webda/models";
import { AsyncLocalStorage } from "node:async_hooks";

// Test are transpiling and creating several instances of this file
const webdaProcess = process as NodeJS.Process & { webdaScanBudgets?: AsyncLocalStorage<ScanBudget> };
webdaProcess.webdaScanBudgets ??= new AsyncLocalStorage<ScanBudget>();
const storage: AsyncLocalStorage<ScanBudget> = webdaProcess.webdaScanBudgets;

setScanBudgetProvider(() => storage.getStore());

/**
 * Run the store queries of a client query within a budget: past it a store returns what it found and a continuation
 * token instead of reading on (see `ScanBudget` in `@webda/models`)
 *
 * `queryModelWithPermissions` uses it. The queries of the application run without budget.
 * @param budget - the budget, the same one for the successive pages of a query
 * @param run - runs the query
 * @returns the result of `run`
 */
export function runWithScanBudget<T>(budget: ScanBudget, run: () => T): T {
  return storage.run(budget, run);
}
