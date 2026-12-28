import {
  callOperation,
  HttpContext,
  MarkdownTimeout,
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
 * Operation context used for MCP calls: collects AsyncGenerator chunks
 * instead of concatenating them into the output, and stops on cancellation.
 */
export class McpOperationContext extends SimpleOperationContext {
  /**
   * Chunks yielded by a streaming operation
   */
  chunks: unknown[] = [];
  /**
   * Abort signal of the MCP request
   */
  signal?: AbortSignal;
  /**
   * Called for every streamed chunk with its 1-based index
   */
  onChunk?: (chunk: unknown, index: number) => void;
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
    return this.signal?.aborted === true;
  }

  /**
   * The session of the caller is over, or its right to call the operation: the next chunk throws
   * @param error - why
   */
  endSession(error: Error): void {
    this.sessionError = error;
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
   */
  write(output: any, encoding?: any, cb?: any): boolean {
    if (!this.getExtension("operationStreaming")) {
      return super.write(output, encoding, cb);
    }
    if (this.sessionError) {
      throw this.sessionError;
    }
    if (this.signal?.aborted) {
      // Throwing ends callOperation's for-await loop, which calls the generator's return()
      throw new CancelledError();
    }
    // Same public form as OperationContext.write: plain JSON, the models in it as their DTO
    const chunk = toPublicChunk(output);
    this.chunks.push(chunk);
    try {
      this.onChunk?.(chunk, this.chunks.length);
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
   * The HTTP request of the call, reduced to the forwarded headers
   */
  request?: McpRequestInfo;
  /**
   * Streaming chunk callback
   */
  onChunk?: (chunk: unknown, index: number) => void;
}

/**
 * Build a context holding a session, for permission checks
 * @param session - caller session
 * @returns a context with that session
 */
export function sessionContext(session: Session): SimpleOperationContext {
  const ctx = new SimpleOperationContext();
  ctx.setSession(session);
  return ctx;
}

/**
 * Run an operation as the caller through core `callOperation`
 * (permission, validation, events, audit and dispatch all apply)
 * @param operationId - operation id
 * @param options - session, input, cancellation and streaming hooks
 * @returns the parsed result, or the chunks when the operation streamed
 */
export async function runOperation(
  operationId: string,
  options: RunOptions
): Promise<{ value: unknown; streamed: boolean }> {
  if (options.signal?.aborted) {
    throw new CancelledError();
  }
  const ctx = new McpOperationContext();
  await ctx.init();
  ctx.setSession(options.session);
  ctx.setInput(Buffer.from(JSON.stringify(options.input ?? {})));
  ctx.signal = options.signal;
  ctx.onChunk = options.onChunk;
  if (options.request) {
    const { hostname, protocol, port, uri, headers, clientIp } = options.request;
    // a copy: HttpContext.getUniqueHeader pops multi-valued headers
    const http = new HttpContext(hostname, "POST", uri, protocol, port, { ...headers });
    // setClientIp keeps an unknown address unknown
    ctx.setHttpContext(http.setClientIp(clientIp as string));
  }
  await whileSessionLives(ctx, () => callOperation(ctx, operationId));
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
 * Convert an operation result into an MCP tool result.
 *
 * Tools declare no outputSchema (serialized models rarely match their schema exactly),
 * so structuredContent is informative only: the object itself, `{ value }` for scalars
 * and arrays, `{ items }` for streamed chunks, and nothing for void.
 * @param _entry - the tool
 * @param value - operation result
 * @param streamed - whether value is the list of streamed chunks
 * @param maxOutputBytes - truncation threshold for the text content
 * @returns the tool result
 */
export function toToolResult(
  _entry: ToolEntry,
  value: unknown,
  streamed: boolean,
  maxOutputBytes: number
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
  const json = JSON.stringify(structured);
  const cut = truncateUtf8(json, maxOutputBytes);
  if (cut.truncated) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${cut.text}\n[output truncated: ${cut.bytes} bytes exceeds maxOutputBytes ${maxOutputBytes}]`
        }
      ]
    };
  }
  return { content: [{ type: "text", text: json }], structuredContent: structured };
}

/**
 * Get what a client may read of an error: a client error (4xx), so that it corrects its request, or one that can pass
 * later, so that it tries again
 * @param err - the error
 * @returns its code and message, undefined when it must be masked
 */
export function toClientError(err: unknown): { code: string; message: string } | undefined {
  if (err instanceof WebdaError.CodeError) {
    const status = err.getResponseCode();
    return (status >= 400 && status < 500) ||
      err instanceof MarkdownTimeout ||
      err instanceof WebdaError.SessionUnverified
      ? { code: err.getCode(), message: err.message }
      : undefined;
  }
  // The errors of the stores and of the queries (cost, scan, page token) are no WebdaError
  const { getResponseCode, code } = (err ?? {}) as { getResponseCode?(): number; code?: unknown };
  return err instanceof Error && getResponseCode?.call(err) === 400
    ? { code: typeof code === "string" ? code : "BAD_REQUEST", message: err.message }
    : undefined;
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
