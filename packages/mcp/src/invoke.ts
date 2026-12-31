import {
  callOperation,
  HttpContext,
  InputTimeout,
  Session,
  SimpleOperationContext,
  toPublicChunk,
  WebdaError,
  whileSessionLives
} from "@webda/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { useLog } from "@webda/workout";
import type { ToolEntry } from "./tools.js";

/**
 * Raised when an MCP client cancels a running operation
 */
export class CancelledError extends Error {
  /**
   * Build the cancellation error
   */
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

/**
 * Raised when a streamed output passes its limit
 */
export class OutputLimitError extends Error {
  /**
   * Build the limit error
   * @param maxOutputBytes - the limit
   */
  constructor(maxOutputBytes: number) {
    super(`Output larger than ${maxOutputBytes} bytes`);
    this.name = "OutputLimitError";
  }
}

/**
 * Called for every streamed chunk that is kept, with its 1-based index and the size of the result up to it
 */
export type ChunkListener = (chunk: unknown, index: number, bytes: number) => void;

/**
 * Operation context used for MCP calls: collects AsyncGenerator chunks
 * instead of concatenating them into the output, and stops on cancellation
 * or once they pass `maxOutputBytes`.
 */
export class McpOperationContext extends SimpleOperationContext {
  /**
   * Chunks yielded by a streaming operation
   */
  chunks: unknown[] = [];
  /**
   * Size of the result holding the chunks: `{"items":[...]}`
   */
  private bytes = 11;
  /**
   * Stops the operation
   */
  private readonly stop = new AbortController();
  /**
   * Aborted when the call is: the client cancelled it or left, or its output is over the limit
   */
  signal: AbortSignal = this.stop.signal;
  /**
   * Limit of the streamed output
   */
  maxOutputBytes: number = Infinity;
  /**
   * Called for every streamed chunk
   */
  onChunk?: ChunkListener;
  /**
   * The MCP HTTP request, reduced to its forwarded headers (see McpService `forwardHeaders`)
   */
  protected httpContext?: HttpContext;
  /**
   * Why the session is over
   */
  private sessionError?: Error;

  /**
   * Whether the client cancelled the call
   * @returns true when nobody waits for the result
   */
  get isCancelled(): boolean {
    return this.signal.aborted;
  }

  /**
   * Also stop the call with the request it answers
   * @param signal - abort signal of the MCP request
   */
  abortWith(signal: AbortSignal): void {
    this.signal = AbortSignal.any([this.stop.signal, signal]);
    // The operation can go on for long before its next chunk
    signal.addEventListener("abort", () => (this.chunks = []), { once: true });
  }

  /**
   * The session of the caller is over, or its right to call the operation: the call is aborted, the next chunk throws
   * @param error - why
   */
  endSession(error: Error): void {
    this.sessionError = error;
    this.chunks = [];
    this.stop.abort();
  }

  /**
   * Set the HTTP context
   * @param http - the reduced MCP HTTP request
   * @returns this
   */
  setHttpContext(http: HttpContext | undefined): this {
    this.httpContext = http;
    return this;
  }

  /**
   * Set the HTTP context from the MCP HTTP request of the call
   * @param request - the request reduced to its forwarded headers, undefined over stdio
   * @returns this
   */
  setRequest(request: McpRequestInfo | undefined): this {
    if (!request) return this;
    const { hostname, protocol, port, uri, headers, clientIp } = request;
    // a copy: HttpContext.getUniqueHeader pops multi-valued headers
    const http = new HttpContext(hostname, "POST", uri, protocol, port, { ...headers });
    // setClientIp keeps an unknown address unknown
    return this.setHttpContext(http.setClientIp(clientIp as string));
  }

  /**
   * The MCP HTTP request carrying only its forwarded headers; undefined over stdio or when none is forwarded
   * @returns the reduced request
   */
  getHttpContext(): HttpContext | undefined {
    return this.httpContext;
  }

  /**
   * Write operation
   * @param output - chunk or result
   * @param encoding - unused for chunks
   * @param cb - unused for chunks
   * @returns true
   * @throws CancelledError when nobody waits for the chunk
   * @throws OutputLimitError when the chunk, kept, passes the limit
   */
  write(output: any, encoding?: any, cb?: any): boolean {
    if (!this.getExtension("operationStreaming")) {
      return super.write(output, encoding, cb);
    }
    if (this.sessionError) {
      throw this.sessionError;
    }
    if (this.signal.aborted) {
      // Throwing ends callOperation's for-await loop, which calls the generator's return()
      throw new CancelledError();
    }
    // Same public form as OperationContext.write: plain JSON, the models in it as their DTO
    const chunk = toPublicChunk(output);
    this.chunks.push(chunk);
    // One more for the comma, or for the end of the list
    this.bytes += Buffer.byteLength(JSON.stringify(chunk) ?? "null") + 1;
    if (this.bytes > this.maxOutputBytes) {
      this.stop.abort();
      throw new OutputLimitError(this.maxOutputBytes);
    }
    try {
      this.onChunk?.(chunk, this.chunks.length, this.bytes);
    } catch (err) {
      useLog("WARN", "MCP progress notification failed", err);
    }
    return true;
  }
}

/**
 * The parts of an MCP HTTP request an operation may see: where it was sent and the
 * headers McpService forwards (never `authorization` or `cookie`)
 */
export interface McpRequestInfo {
  /**
   * Hostname
   */
  hostname: string;
  /**
   * Protocol
   */
  protocol: "http" | "https";
  /**
   * Port
   */
  port: number | string;
  /**
   * URI
   */
  uri: string;
  /**
   * Forwarded headers, lowercase names
   */
  headers: Record<string, string>;
  /**
   * Client address resolved by the HTTP server
   */
  clientIp?: string;
}

/**
 * Options to run an operation for MCP
 */
export interface RunOptions {
  /**
   * Session of the caller; permissions are evaluated against it
   */
  session: Session;
  /**
   * Operation input (tool arguments)
   */
  input?: unknown;
  /**
   * Abort signal of the MCP request
   */
  signal?: AbortSignal;
  /**
   * Stop a streaming operation once its output is larger
   */
  maxOutputBytes?: number;
  /**
   * Called when the operation starts, with the signal of its context: throws to refuse it, or returns what to call when it
   * is over
   */
  onStart?: (signal: AbortSignal) => () => void;
  /**
   * The HTTP request of the call, reduced to the forwarded headers
   */
  request?: McpRequestInfo;
  /**
   * Streaming chunk callback
   */
  onChunk?: ChunkListener;
}

/**
 * Build the context of a caller, for the permission checks and the report of a refusal: what an authorizer or a
 * listener reads on it (the transport, the address and the forwarded headers) is what the call of the operation has
 * @param session - caller session
 * @param request - the HTTP request of the call, reduced to the forwarded headers; undefined over stdio
 * @returns a context with that session
 */
export function sessionContext(session: Session, request?: McpRequestInfo): McpOperationContext {
  const ctx = new McpOperationContext();
  ctx.setExtension("transport", "mcp");
  ctx.setSession(session);
  return ctx.setRequest(request);
}

/**
 * Run an operation as the caller through core `callOperation`
 * (permission, validation, events, audit and dispatch all apply)
 * @param operationId - operation id
 * @param options - session, input, cancellation and streaming hooks
 * @returns the parsed result, or the chunks when the operation streamed (`stopped` when they passed the limit)
 */
export async function runOperation(
  operationId: string,
  options: RunOptions
): Promise<{ value: unknown; streamed: boolean; stopped?: boolean }> {
  if (options.signal?.aborted) {
    throw new CancelledError();
  }
  const ctx = new McpOperationContext();
  ctx.setExtension("transport", "mcp");
  await ctx.init();
  ctx.setSession(options.session);
  ctx.setInput(Buffer.from(JSON.stringify(options.input ?? {})));
  if (options.signal) {
    ctx.abortWith(options.signal);
  }
  ctx.maxOutputBytes = options.maxOutputBytes ?? Infinity;
  ctx.onChunk = options.onChunk;
  ctx.setRequest(options.request);
  try {
    await whileSessionLives(ctx, async () => {
      // Until the operation is really over, even when its caller got an answer before
      const release = options.onStart?.(ctx.signal);
      try {
        await callOperation(ctx, operationId);
      } finally {
        release?.();
      }
    });
  } catch (err) {
    if (err instanceof OutputLimitError) {
      return { value: ctx.chunks, streamed: true, stopped: true };
    }
    // The operation listened to the signal of its context
    if (ctx.isCancelled && (err as Error)?.name === "AbortError") {
      throw new CancelledError();
    }
    throw err;
  }
  if (ctx.getExtension("operationStreaming")) {
    return { value: ctx.chunks, streamed: true };
  }
  const output = ctx.getOutput();
  if (output === undefined || output === null || output === "") {
    return { value: undefined, streamed: false };
  }
  try {
    return { value: JSON.parse(output), streamed: false };
  } catch {
    return { value: output, streamed: false };
  }
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without cutting a character
 * @param text - the text
 * @param maxBytes - maximum number of bytes kept
 * @returns the (possibly) truncated text, whether it was truncated and the original byte length
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) {
    return { text, truncated: false, bytes: bytes.length };
  }
  // Back off to a valid UTF-8 boundary so a cut multibyte character is dropped, not replaced
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return { text: bytes.subarray(0, end).toString(), truncated: true, bytes: bytes.length };
}

/**
 * What the client of a stopped operation is told: a store without transactions keeps what was written before
 */
const STOPPED_NOTICE =
  "[the operation was stopped before its end and failed: its transaction is rolled back, do not count on any of its changes]";

/**
 * Text of a result, cut with a notice when it is too large
 * @param json - the result
 * @param maxOutputBytes - truncation threshold
 * @param stopped - whether the operation was stopped before its end
 * @returns the text and whether it was cut
 */
export function limitOutput(
  json: string,
  maxOutputBytes: number,
  stopped: boolean = false
): { text: string; truncated: boolean } {
  const { text, truncated, bytes } = truncateUtf8(json, maxOutputBytes);
  if (!truncated) {
    return { text, truncated };
  }
  const notice = `${text}\n[output truncated: ${bytes} bytes exceeds maxOutputBytes ${maxOutputBytes}]`;
  return { text: stopped ? `${notice}\n${STOPPED_NOTICE}` : notice, truncated };
}

/**
 * Convert an operation result into an MCP tool result.
 *
 * Tools declare no outputSchema (serialized models rarely match their schema exactly),
 * so structuredContent is informative only: the object itself, `{ value }` for scalars
 * and arrays, `{ items }` for streamed chunks, and nothing for void.
 * @param _entry - the tool
 * @param value - operation result
 * @param streamed - whether value is the list of streamed chunks
 * @param maxOutputBytes - truncation threshold for the text content
 * @param stopped - whether the operation was stopped before its end
 * @returns the tool result
 */
export function toToolResult(
  _entry: ToolEntry,
  value: unknown,
  streamed: boolean,
  maxOutputBytes: number,
  stopped: boolean = false
): CallToolResult {
  let structured: Record<string, unknown> | undefined;
  if (streamed) {
    structured = { items: value };
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    structured = value as Record<string, unknown>;
  } else if (value !== undefined) {
    structured = { value };
  }
  if (structured === undefined) {
    return { content: [{ type: "text", text: "" }] };
  }
  const { text, truncated } = limitOutput(JSON.stringify(structured), maxOutputBytes, stopped);
  if (truncated) {
    return { isError: true, content: [{ type: "text", text }] };
  }
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/**
 * Get what a client may read of an error: a client error (4xx), so that it corrects its request, or one that can pass
 * later, so that it tries again
 * @param err - the error
 * @returns its code and message, undefined when it must be masked
 */
export function toClientError(err: unknown): { code: string; message: string } | undefined {
  if (
    !WebdaError.isClientError(err) &&
    !(err instanceof InputTimeout) &&
    !(err instanceof WebdaError.SessionUnverified)
  ) {
    return undefined;
  }
  const { code } = err as { code?: unknown };
  return { code: typeof code === "string" && code ? code : "BAD_REQUEST", message: err.message };
}

/**
 * Convert an error into an MCP tool error result: what {@link toClientError} gives, anything else is logged and masked.
 * @param err - the error
 * @returns the tool error result
 */
export function errorToToolResult(err: unknown): CallToolResult {
  if (err instanceof CancelledError) {
    return { isError: true, content: [{ type: "text", text: "Cancelled" }] };
  }
  if (WebdaError.isNotFound(err)) {
    return { isError: true, content: [{ type: "text", text: `NOT_FOUND: ${err.message}` }] };
  }
  const readable = toClientError(err);
  if (readable) {
    return { isError: true, content: [{ type: "text", text: `${readable.code}: ${readable.message}` }] };
  }
  useLog("ERROR", "MCP tool call failed", err);
  return { isError: true, content: [{ type: "text", text: "Internal error" }] };
}
