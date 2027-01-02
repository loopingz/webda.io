import {
  shareQueryBudget,
  AsyncQueue,
  HttpContext,
  type OperationDefinition,
  Session,
  StreamingOperationContext,
  WebContext,
  WebdaError,
  getOperationStreaming,
  limitMessage,
  runWithContext,
  toOperationOutputAsync,
  toPublicChunk,
  shareMarkdownBudget
} from "@webda/core";
import { operationError } from "./mutations.js";

/** Operations the model schema already serves (X, Xs, createX, updateX, deleteX) */
export const CRUD_METHODS = new Set([
  "modelCreate",
  "modelUpdate",
  "modelPatch",
  "modelDelete",
  "modelGet",
  "modelQuery"
]);

/** A valid GraphQL name: a leading `__` is reserved by GraphQL introspection */
export const GRAPHQL_NAME = /^(?!__)[_A-Za-z][_0-9A-Za-z]*$/;

/** Streamed chunks waiting for the subscriber above which the operation waits */
const HIGH_WATER = 16;

/**
 * Return its PascalCase name without dots (`TaskService.Summary` → `TaskServiceSummary`)
 * @param id - operation id
 * @returns its PascalCase name without dots (`TaskService.Summary` → `TaskServiceSummary`)
 */
export function operationTypeName(id: string): string {
  return id
    .split(".")
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Return its GraphQL field name (`TaskService.Summary` → `taskServiceSummary`)
 * @param id - operation id
 * @returns its GraphQL field name (`TaskService.Summary` → `taskServiceSummary`)
 */
export function operationFieldName(id: string): string {
  const name = operationTypeName(id);
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/**
 * Check whether read only operation
 * @param op - operation
 * @returns true when it only reads (REST GET, or MCP readOnly)
 */
export function isReadOnlyOperation(op: OperationDefinition): boolean {
  return (
    (typeof op.rest === "object" && op.rest?.method?.toLowerCase() === "get") ||
    (typeof op.mcp === "object" && op.mcp?.readOnly === true)
  );
}

/** Where an operation goes in the GraphQL schema */
export type GraphQLPlacement = { kind: "query" | "mutation" | "subscription"; name: string };

/**
 * Where an operation is exposed in GraphQL
 * @param id - operation id
 * @param op - operation
 * @returns its placement, undefined when GraphQL does not expose it
 * @throws Error when an explicit placement does not match the streaming mode
 */
export function graphqlPlacement(id: string, op: OperationDefinition): GraphQLPlacement | undefined {
  if (op.hidden || op.graphql === false || CRUD_METHODS.has(op.method)) {
    return undefined;
  }
  const streaming = getOperationStreaming(op);
  if (streaming === "client" || streaming === "bidi") {
    return undefined;
  }
  const explicit = typeof op.graphql === "object" ? op.graphql : undefined;
  const forced: GraphQLPlacement | undefined = explicit?.subscription
    ? { kind: "subscription", name: explicit.subscription }
    : explicit?.query
      ? { kind: "query", name: explicit.query }
      : explicit?.mutation
        ? { kind: "mutation", name: explicit.mutation }
        : undefined;
  if (forced && (forced.kind === "subscription") !== (streaming === "server")) {
    throw new WebdaError.CodeError(
      "GRAPHQL_ERROR",
      `Operation ${id}: graphql.${forced.kind} does not match its streaming mode (${streaming}); a server-streaming operation is a subscription, the others a query or a mutation`
    );
  }
  if (forced) {
    return forced;
  }
  if (streaming === "server") {
    return { kind: "subscription", name: operationFieldName(id) };
  }
  return { kind: isReadOnlyOperation(op) ? "query" : "mutation", name: operationFieldName(id) };
}

/**
 * A value as it is sent: plain JSON, the models in it as their DTO, built as the caller
 * @param value - an operation result or chunk, an event
 * @param context - the context of the caller receiving it
 * @returns the copy (null for undefined)
 */
export function publicCopy(value: unknown, context: WebContext): unknown {
  return value === undefined ? null : runWithContext(context, () => toPublicChunk(value));
}

/**
 * A value as it is sent ({@link publicCopy}), waiting for the models whose `toDTO()` is asynchronous
 * @param value - an event
 * @param context - the context of the caller receiving it
 * @returns the copy (null for undefined)
 */
export async function publicCopyAsync(value: unknown, context: WebContext): Promise<unknown> {
  return value === undefined
    ? null
    : runWithContext(context, async () => toPublicChunk(await toOperationOutputAsync(value)));
}

/**
 * The context of an operation called from GraphQL: the GraphQL request's session and headers, the field arguments as
 * input; a non-streamed result is kept as is (`result`), streamed chunks are queued for the subscription.
 */
export class GraphQLOperationContext extends StreamingOperationContext {
  /** Last value written by a non-streamed operation */
  result: unknown;
  /**
   * Message
   */
  private readonly message: Buffer;
  /**
   * Queue
   */
  private readonly queue = new AsyncQueue<unknown>();
  /**
   * Pending
   */
  private pending = 0;
  /**
   * Wakers
   */
  private wakers: (() => void)[] = [];
  /**
   * Finished
   */
  private finished = false;
  /**
   * Failure
   */
  private failure?: unknown;

  /**
   * Called when the method of the operation gave its stream: what the call throws from then on ends the stream
   */
  onStreaming?: () => void;

  /**
   * Create a new GraphQLOperationContext instance
   * @param parent - the GraphQL request context
   * @param input - the operation input (from the field arguments)
   * @param transform - turns a streamed chunk into what the subscriber receives
   */
  constructor(
    parent: WebContext,
    input: unknown,
    private readonly transform: (chunk: unknown, context: WebContext) => unknown = publicCopy
  ) {
    super(parent.getHttpContext?.() ?? new HttpContext("localhost", "POST", "/graphql"));
    this.setExtension("transport", "graphql");
    shareQueryBudget(this, parent);
    shareMarkdownBudget(this, parent);
    this.setSession(parent.getSession() ?? new Session());
    this.message = Buffer.from(input === undefined ? "" : JSON.stringify(input));
  }

  /**
   * Tell when the operation starts to stream
   * @override
   */
  setExtension(name: string, extension: any): this {
    super.setExtension(name, extension);
    if (name === "operationStreaming" && extension) this.onStreaming?.();
    return this;
  }

  /**
   * The session comes from the GraphQL request, already loaded
   * @override
   */
  async init(_force: boolean = false): Promise<this> {
    return this;
  }

  /**
   * @override
   */
  async getRawInput(limit: number = 10 * 1024 * 1024, _timeout: number = 60000): Promise<Buffer> {
    return limitMessage(this.message, limit);
  }

  /**
   * @override
   */
  async getRawInputAsString(
    limit: number = 10 * 1024 * 1024,
    _timeout: number = 60000,
    encoding?: string
  ): Promise<string> {
    return limitMessage(this.message, limit).toString((encoding as BufferEncoding) || "utf8");
  }

  /**
   * No connection: the subscriber leaving is signalled by cancel()
   * @override
   */
  protected get connectionEnded(): boolean {
    return false;
  }

  /**
   * A non-streamed result is kept as is
   * @override
   */
  protected writeResult(output: any): boolean {
    this.result = output;
    return true;
  }

  /**
   * Streamed chunks are queued for the subscriber
   * @override
   * @throws OperationCancelledError when the stream is over
   */
  protected sendChunk(chunk: any): boolean {
    if (this.finished) throw new WebdaError.OperationCancelledError();
    this.queue.push(this.transform(chunk, this));
    this.pending++;
    return this.pending < HIGH_WATER;
  }

  /**
   * Wait for the subscriber to consume the queued chunks (or to leave)
   * @override
   */
  protected async waitForDrain(): Promise<void> {
    while (!this.isCancelled && this.pending >= HIGH_WATER) {
      await new Promise<void>(resolve => this.wakers.push(resolve));
    }
  }

  /** The subscriber left: the next write or drain throws, the iterator ends. */
  cancel(): void {
    super.cancel();
    this.queue.end(true);
    this.wake();
  }

  /** The operation completed. */
  finish(): void {
    this.finished = true;
    this.queue.end();
  }

  /**
   * The operation failed: the subscriber gets the error after the chunks already queued, unless it already left
   * @param error - what the operation threw (mapped like a query error: unexpected ones are hidden)
   */
  fail(error: unknown): void {
    this.finished = true;
    if (this.isCancelled && error instanceof WebdaError.OperationCancelledError) {
      // The expected end of an operation whose subscriber left
      this.queue.end();
      return;
    }
    // Any other error is mapped (and logged when unexpected) even if nobody listens anymore
    const mapped = operationError(error);
    if (!this.isCancelled) {
      this.failure = mapped;
    }
    this.queue.end();
  }

  /**
   * Return the chunks, for a subscription field (return() cancels the operation)
   *
   * The `Aggregate` subscription does not merge them: the iterator itself is the value of its field, sent as an empty
   * object.
   * @returns the chunks, for a subscription field (return() cancels the operation)
   */
  chunks(): AsyncIterableIterator<unknown> {
    const iterator: AsyncIterableIterator<unknown> & { toJSON: () => object } = {
      toJSON: () => ({}),
      next: async () => {
        const item = await this.queue.next();
        if (item.done) {
          if (this.failure !== undefined) {
            const failure = this.failure;
            this.failure = undefined;
            throw failure;
          }
          return item;
        }
        this.pending--;
        this.wake();
        return item;
      },
      return: async () => {
        this.cancel();
        return { value: undefined, done: true };
      },
      [Symbol.asyncIterator]: () => iterator
    };
    return iterator;
  }

  /** Lets a waiting drained() check again */
  private wake(): void {
    for (const waker of this.wakers.splice(0)) waker();
  }
}
