import { AsyncLocalStorage } from "node:async_hooks";
import { Context } from "./icontext.js";
import { runWithContext } from "./execution.js";

/**
 * The dry state of an execution
 */
export type DryRunState = {
  /**
   * Whether the execution is dry
   */
  dry: boolean;
  /**
   * The context of the operation that runs, when one does
   */
  context?: Context;
  /**
   * Whether the operation that runs was asked dry by its context and runs for real (`dryRun.exclude`): the calls it
   * makes on this context are not asked dry again
   */
  declined?: boolean;
};

// Tests transpile several instances of this file: they share one storage
const webdaProcess = process as NodeJS.Process & {
  webdaDryRun?: AsyncLocalStorage<DryRunState>;
};
webdaProcess.webdaDryRun ??= new AsyncLocalStorage<DryRunState>();
const storage: AsyncLocalStorage<DryRunState> = webdaProcess.webdaDryRun;

/**
 * Return the dry state of the current execution
 *
 * It follows the execution, not the context: it is the same inside `runAsSystem` or `runWithContext`.
 * @returns the state, undefined outside an operation and outside `runDryRun`
 */
export function useDryRunState(): DryRunState | undefined {
  return storage.getStore();
}

/**
 * Return whether the current execution is in dry-run mode
 *
 * It stays true in whatever the execution calls, including under another context (`runAsSystem`, `runWithContext`,
 * `callOperation` with a new context).
 * @returns true if dry run is active
 */
export function useDryRun(): boolean {
  return storage.getStore()?.dry === true;
}

/**
 * Run a function with a dry state: the state of the caller is back as soon as it returns
 * @param state - the dry state
 * @param fn - the function to execute
 * @returns the result of fn
 */
export function runWithDryRunState<T>(state: DryRunState, fn: () => T): T {
  return storage.run(state, fn);
}

/**
 * Execute a function in dry-run mode: everything it calls is dry, the caller is not once it returns
 *
 * @param fn - the function to execute
 * @param context - optional context to run the function with
 * @returns the result of fn
 */
export function runDryRun<T>(fn: () => T, context?: Context): T {
  const state = { ...storage.getStore(), dry: true };
  return storage.run(state, () => (context ? runWithContext(context, fn) : fn()));
}
