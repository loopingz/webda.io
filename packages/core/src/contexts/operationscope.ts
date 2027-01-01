import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What one call of an operation keeps for itself: it follows the execution of the call, so two operations that run
 * at the same time on one context do not read each other's
 */
export type OperationScope = {
  /**
   * The context the operation was called with
   */
  context: object;
  /**
   * The operation that runs
   */
  operationId: string;
  /**
   * Number of operations that called this one on the same context: 0 for the one its transport called
   */
  depth: number;
  /**
   * The scope of the caller, whatever its context
   */
  parent?: OperationScope;
  /**
   * The extensions of the context that belong to the call, see {@link OPERATION_SCOPED_EXTENSIONS}
   */
  values: { [name: string]: any };
  /**
   * First operation called on this context whose result was neither taken nor written, kept by the operation of
   * depth 0
   */
  unusedResult?: string;
};

/**
 * The extensions of a context that describe the operation that runs: each call has its own
 *
 * `operationStreaming` and the renewal of the authorization are not among them: they describe the answer of the
 * context, which is the one of the operation its transport called, and are read once the call returned.
 */
export const OPERATION_SCOPED_EXTENSIONS: ReadonlySet<string> = new Set([
  "operation",
  "operationContext",
  "operationResolvedInput",
  "operationSubject",
  "operationDisabled"
]);

// Tests transpile several instances of this file: they share one storage
(process as any)["webdaOperationScope"] ??= new AsyncLocalStorage<OperationScope>();
const storage: AsyncLocalStorage<OperationScope> = (process as any)["webdaOperationScope"];

/**
 * Return the scope of the operation that runs on a context
 * @param context - the context
 * @returns the scope of the innermost operation of the current execution called with this context, undefined when
 *   none runs
 */
export function useOperationScope(context: object): OperationScope | undefined {
  let scope = storage.getStore();
  while (scope && scope.context !== context) {
    scope = scope.parent;
  }
  return scope;
}

/**
 * Create the scope of a call: nested in the operation that runs on the same context, if any
 * @param context - the context of the call
 * @param operationId - the operation called
 * @returns the scope
 */
export function createOperationScope(context: object, operationId: string): OperationScope {
  const caller = useOperationScope(context);
  return { context, operationId, depth: caller ? caller.depth + 1 : 0, parent: storage.getStore(), values: {} };
}

/**
 * Run a function within the scope of a call: the scope of the caller is back as soon as it returns
 * @param scope - the scope of the call
 * @param fn - the function to execute
 * @returns the result of fn
 */
export function runWithOperationScope<T>(scope: OperationScope, fn: () => T): T {
  return storage.run(scope, fn);
}
