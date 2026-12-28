import { evaluate, ValueSizes } from "./expression.js";
import type { Expr, FlowDefinition, FlowError, Journal, Stmt, TaskOptions } from "./graph.js";

/**
 * Maximum number of iterations of a `while`
 */
export const MAX_LOOP_ITERATIONS = 10000;

/**
 * Default number of steps of an instance, see {@link RunLimits.maxSteps}
 */
export const MAX_FLOW_STEPS = 100000;

/**
 * Default size of a value of a flow, see {@link RunLimits.maxSize}
 */
export const MAX_FLOW_VALUE_SIZE = 262144;

/**
 * Nodes of an expression evaluated in one step
 */
const NODES_PER_STEP = 100;

/**
 * Characters read or built in one step
 */
const CHARS_PER_STEP = 1024;

/**
 * What a flow may use
 */
export interface RunLimits {
  /**
   * Steps of the flow since its start: a statement, a turn of a loop, a branch, and one more for each 100 nodes of an
   * expression, each KiB of the strings it builds, compares or converts, and each KiB of the input of a task to run
   * @default 100000
   */
  maxSteps?: number;
  /**
   * Size of each value the flow computes, in characters of JSON
   * @default 262144
   */
  maxSize?: number;
}

/**
 * A task the engine has to run: the next missing outcome of the journal
 */
export interface ScheduledTask {
  /**
   * Task key: `<statement id>@<iteration path>`
   */
  key: string;
  /**
   * Operation
   */
  operation: string;
  /**
   * Input
   */
  input: any;
  /**
   * Flow defaults merged with the task options
   */
  options: TaskOptions;
}

/**
 * Result of a replay
 */
export type RunResult =
  | { status: "done"; output: any }
  | { status: "error"; error: FlowError }
  | { status: "pending"; schedule: ScheduledTask[] };

/**
 * An error thrown inside the flow, catchable by a `try`
 */
class FlowThrow {
  /**
   * Create a new FlowThrow instance
   * @param error - the flow error
   */
  constructor(public error: FlowError) {}
}

/**
 * The flow is over one of its {@link RunLimits}: it ends, no `try` of the flow catches it
 */
class FlowLimit {
  /**
   * Create a new FlowLimit instance
   * @param error - the flow error
   */
  constructor(public error: FlowError) {}
}

/**
 * Number of nodes of an expression, a literal being one
 * @param expr - the expression, or a list of them
 * @returns the number of nodes
 */
function countNodes(expr: any): number {
  if (!expr || typeof expr !== "object" || (!Array.isArray(expr) && "lit" in expr)) return 1;
  const children: any[] = Object.values("obj" in expr ? (expr.obj ?? {}) : expr);
  return children.reduce((count, child) => count + countNodes(child), 1);
}

/**
 * How a block ended
 */
type Completion = { type: "normal" } | { type: "return"; value: any } | { type: "pending"; schedule: ScheduledTask[] };

const NORMAL: Completion = { type: "normal" };

/**
 * Task key of a statement at an iteration path
 * @param id - the statement id
 * @param path - indexes of the enclosing loops and branches
 * @returns the key
 */
export function taskKey(id: string, path: number[]): string {
  return `${id}@${path.join(".")}`;
}

/**
 * Statement id of a task key
 * @param key - the task key
 * @returns the statement id
 */
export function statementIdOf(key: string): string {
  return key.substring(0, key.lastIndexOf("@"));
}

/**
 * Replay of one flow against its journal
 */
class Replay {
  /**
   * Steps done
   */
  protected steps = 0;
  /**
   * Sizes of the values
   */
  protected sizes = new ValueSizes(chars => {
    this.chars += chars;
    if (this.chars < CHARS_PER_STEP) return;
    this.step(Math.floor(this.chars / CHARS_PER_STEP));
    this.chars %= CHARS_PER_STEP;
  });
  /**
   * Characters read or built since the last step they took
   */
  protected chars = 0;
  /**
   * Number of nodes of the expressions evaluated
   */
  protected nodes = new WeakMap<object, number>();

  /**
   * Create a new Replay instance
   * @param def - the flow
   * @param journal - finished task outcomes
   * @param limits - what the flow may use
   */
  constructor(
    protected def: FlowDefinition,
    protected journal: Journal,
    protected limits: Required<RunLimits>
  ) {}

  /**
   * Take steps from the budget of the instance
   *
   * A replay starts from the first statement: the steps of one replay are all the steps of the instance.
   * @param count - number of steps
   */
  step(count: number = 1): void {
    this.steps += count;
    if (this.steps > this.limits.maxSteps) {
      throw new FlowLimit({
        code: "StepLimit",
        message: `The workflow is over its ${this.limits.maxSteps} steps`,
        operation: this.def.id
      });
    }
  }

  /**
   * Check the size of a value the flow computed
   * @param value - the value
   * @returns the value
   */
  sized<T>(value: T): T {
    if (this.sizes.of(value) > this.limits.maxSize) {
      throw new FlowLimit({
        code: "ContextTooLarge",
        message: `A value of the workflow is over ${this.limits.maxSize} bytes, or too deep`,
        operation: this.def.id
      });
    }
    return value;
  }

  /**
   * Throw a flow error
   * @param code - error code
   * @param message - error message
   * @returns never
   */
  fail(code: string, message: string): never {
    throw new FlowThrow({ code, message, operation: this.def.id });
  }

  /**
   * Evaluate an expression, an invalid one throws in the flow
   * @param expr - the expression
   * @param scope - the variables
   * @returns the value
   */
  value(expr: Expr, scope: Record<string, any>): any {
    if (expr && typeof expr === "object") {
      if (!this.nodes.has(expr)) this.nodes.set(expr, countNodes(expr));
      this.step(Math.floor(this.nodes.get(expr)! / NODES_PER_STEP));
    }
    let value: any;
    try {
      value = evaluate(expr, scope, this.sizes);
    } catch (err) {
      if (err instanceof FlowLimit) throw err;
      return this.fail("ExpressionError", (err as Error).message);
    }
    return this.sized(value);
  }

  /**
   * Run a block of statements in order, stopping at the first one that does not complete normally
   * @param stmts - the statements
   * @param scope - the variables
   * @param path - the iteration path
   * @returns the completion
   */
  block(stmts: Stmt[] | undefined, scope: Record<string, any>, path: number[]): Completion {
    for (const stmt of stmts ?? []) {
      const res = this.stmt(stmt, scope, path);
      if (res.type !== "normal") {
        return res;
      }
    }
    return NORMAL;
  }

  /**
   * Run one statement
   * @param stmt - the statement
   * @param scope - the variables
   * @param path - the iteration path
   * @returns the completion
   */
  stmt(stmt: Stmt, scope: Record<string, any>, path: number[]): Completion {
    this.step();
    switch (stmt.kind) {
      case "task":
        return this.task(stmt, scope, path);
      case "assign":
        scope[stmt.name] = this.value(stmt.value, scope);
        return NORMAL;
      case "if":
        return this.block(this.value(stmt.cond, scope) ? stmt.then : stmt.else, scope, path);
      case "forOf": {
        const items = this.value(stmt.items, scope);
        if (!Array.isArray(items)) {
          this.fail("TypeError", `${stmt.id}: items is not an array`);
        }
        for (let i = 0; i < items.length; i++) {
          this.step();
          scope[stmt.item] = items[i];
          const res = this.block(stmt.body, scope, [...path, i]);
          if (res.type !== "normal") {
            return res;
          }
        }
        return NORMAL;
      }
      case "while":
        for (let i = 0; this.value(stmt.cond, scope); i++) {
          if (i >= MAX_LOOP_ITERATIONS) {
            this.fail("LoopLimit", `${stmt.id}: more than ${MAX_LOOP_ITERATIONS} iterations`);
          }
          this.step();
          const res = this.block(stmt.body, scope, [...path, i]);
          if (res.type !== "normal") {
            return res;
          }
        }
        return NORMAL;
      case "try":
        return this.try(stmt, scope, path);
      case "parallel":
        return this.concurrent(
          stmt.branches.map((branch, i) => ({ body: branch, path: [...path, i] })),
          Infinity,
          scope,
          stmt.assign
        );
      case "map": {
        const items = this.value(stmt.items, scope);
        if (!Array.isArray(items)) {
          this.fail("TypeError", `${stmt.id}: items is not an array`);
        }
        return this.concurrent(
          items.map((item, i) => ({
            body: stmt.body,
            variables: { [stmt.item]: item },
            path: [...path, i]
          })),
          stmt.concurrency && stmt.concurrency > 0 ? stmt.concurrency : Infinity,
          scope,
          stmt.assign
        );
      }
      case "return":
        return { type: "return", value: stmt.value === undefined ? undefined : this.value(stmt.value, scope) };
      case "throw": {
        const value = this.value(stmt.value, scope);
        if (value && typeof value.code === "string" && typeof value.message === "string") {
          // A caught FlowError rethrown
          throw new FlowThrow({
            code: value.code,
            message: value.message,
            operation: String(value.operation ?? ""),
            ...(value.system === true ? { system: true } : {})
          });
        }
        return this.fail("FlowError", typeof value === "string" ? value : JSON.stringify(value));
      }
    }
    return this.fail("InvalidStatement", `Unknown statement kind ${(stmt as any)?.kind}`);
  }

  /**
   * A task: its outcome from the journal, or schedule it
   * @param stmt - the task statement
   * @param scope - the variables
   * @param path - the iteration path
   * @returns the completion
   */
  task(stmt: Extract<Stmt, { kind: "task" }>, scope: Record<string, any>, path: number[]): Completion {
    const key = taskKey(stmt.id, path);
    const outcome = this.journal[key];
    if (outcome === undefined) {
      const input = this.value(stmt.input, scope);
      this.step(Math.floor(this.sizes.of(input) / CHARS_PER_STEP));
      return {
        type: "pending",
        schedule: [
          {
            key,
            operation: stmt.operation,
            input,
            options: { ...this.def.options, ...stmt.options }
          }
        ]
      };
    }
    if ("error" in outcome) {
      throw new FlowThrow(outcome.error);
    }
    if (stmt.assign) {
      scope[stmt.assign] = structuredClone(outcome.result);
    }
    return NORMAL;
  }

  /**
   * try/catch/finally: finally runs after the body or the catch, then their completion goes on
   * @param stmt - the try statement
   * @param scope - the variables
   * @param path - the iteration path
   * @returns the completion
   */
  try(stmt: Extract<Stmt, { kind: "try" }>, scope: Record<string, any>, path: number[]): Completion {
    let res: Completion = NORMAL;
    let thrown: FlowThrow | undefined;
    try {
      res = this.block(stmt.body, scope, path);
    } catch (err) {
      if (!(err instanceof FlowThrow)) throw err;
      if (stmt.catch) {
        if (stmt.catchVar) {
          scope[stmt.catchVar] = structuredClone(err.error);
        }
        try {
          res = this.block(stmt.catch, scope, path);
        } catch (err2) {
          if (!(err2 instanceof FlowThrow)) throw err2;
          thrown = err2;
        }
      } else {
        thrown = err;
      }
    }
    if (res?.type === "pending") {
      return res;
    }
    const fin = this.block(stmt.finally, scope, path);
    if (fin.type !== "normal") {
      return fin;
    }
    if (thrown) {
      throw thrown;
    }
    return res;
  }

  /**
   * Run branches concurrently: each one with its own variables, at most `concurrency` unfinished
   *
   * The values are shared: a statement replaces the value of a variable, it never changes it.
   * @param branches - the bodies with their own variables and path
   * @param concurrency - maximum number of unfinished branches
   * @param scope - the parent variables
   * @param assign - variable receiving the return values
   * @returns the completion
   */
  concurrent(
    branches: { body: Stmt[]; variables?: Record<string, any>; path: number[] }[],
    concurrency: number,
    scope: Record<string, any>,
    assign?: string
  ): Completion {
    const values: any[] = [];
    const schedule: ScheduledTask[] = [];
    let running = 0;
    let error: FlowThrow | undefined;
    for (const branch of branches) {
      if (running >= concurrency) {
        // A later branch cannot start before one of the running ones finishes
        break;
      }
      this.step();
      try {
        const res = this.block(branch.body, { ...scope, ...branch.variables }, branch.path);
        if (res.type === "pending") {
          running++;
          schedule.push(...res.schedule);
        } else {
          values.push(res.type === "return" ? res.value : undefined);
        }
      } catch (err) {
        if (!(err instanceof FlowThrow)) throw err;
        // The first branch to fail (in order) fails the whole statement
        error ??= err;
      }
    }
    if (error) {
      throw error;
    }
    if (schedule.length) {
      return { type: "pending", schedule };
    }
    if (assign) {
      scope[assign] = this.sized(values);
    }
    return NORMAL;
  }
}

/**
 * Replay a flow against its journal
 *
 * Pure: no I/O, the same arguments always give the same result.
 * @param def - the flow definition
 * @param input - the flow input, by parameter name
 * @param journal - outcomes of the finished tasks
 * @param limits - what the flow may use
 * @returns done with the output, error with the uncaught error, or pending with the tasks to run
 */
export function run(
  def: FlowDefinition,
  input: Record<string, any>,
  journal: Journal,
  limits: RunLimits = {}
): RunResult {
  const replay = new Replay(def, journal, {
    maxSteps: limits.maxSteps ?? MAX_FLOW_STEPS,
    maxSize: limits.maxSize ?? MAX_FLOW_VALUE_SIZE
  });
  try {
    const res = replay.block(def.body, structuredClone(input ?? {}), []);
    if (res.type === "pending") {
      return { status: "pending", schedule: res.schedule };
    }
    return { status: "done", output: res.type === "return" ? res.value : undefined };
  } catch (err) {
    if (err instanceof FlowThrow || err instanceof FlowLimit) {
      return { status: "error", error: err.error };
    }
    throw err;
  }
}

/**
 * Statement ids of a definition, nested ones included
 * @param def - the flow definition
 * @returns the ids
 */
export function keysOf(def: Pick<FlowDefinition, "body">): Set<string> {
  return new Set(statementsOf(def).keys());
}

/**
 * Statements of a definition, nested ones included
 * @param def - the flow definition
 * @param def.body - its statements
 * @returns the statements by id
 */
export function statementsOf(def: { body: any[] }): Map<string, any> {
  const ids = new Map<string, any>();
  const walk = (stmts: any[] | undefined) => {
    for (const stmt of stmts ?? []) {
      if (!stmt || typeof stmt !== "object") continue;
      ids.set(stmt.id, stmt);
      walk(stmt.then);
      walk(stmt.else);
      walk(stmt.body);
      walk(stmt.catch);
      walk(stmt.finally);
      for (const branch of stmt.branches ?? []) walk(branch);
    }
  };
  walk(def.body);
  return ids;
}
