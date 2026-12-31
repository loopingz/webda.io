import {
  canCallOperation,
  formatScope,
  isOperationCallEnabled,
  probeOperation,
  Session,
  SimpleOperationContext,
  union,
  WebdaError,
  waitCoreEvent
} from "@webda/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  Resource
} from "@modelcontextprotocol/sdk/types.js";
import { useLog } from "@webda/workout";
import {
  errorToToolResult,
  limitOutput,
  McpOperationContext,
  runOperation,
  sessionContext,
  toToolResult,
  toClientError,
  type McpRequestInfo,
  type RunOptions
} from "./invoke.js";
import type { Caller } from "./calls.js";
import { decodeCursor, encodeCursor, queryFor, ResourceRegistry } from "./resources.js";
import { ToolRegistry } from "./tools.js";

/**
 * JSON-RPC error code for a missing resource (MCP spec)
 */
export const RESOURCE_NOT_FOUND = -32002;

/**
 * Bytes sent around a progress message: its JSON-RPC version and its event
 */
const PROGRESS_OVERHEAD = 48;

/**
 * Number of tools per tools/list page
 */
export const TOOLS_PAGE_SIZE = 100;

/**
 * JSON-RPC error code of a tool call refused for insufficient token scope
 */
export const INSUFFICIENT_SCOPE = -32001;

/**
 * Access of a caller to a tool
 *
 * `out_of_scope`: only the bearer token scope refuses it, a wider grant would allow it.
 * `denied`: refused for any other reason (permission, authorizer), as if it did not exist.
 */
export type ToolAccess = "allowed" | "out_of_scope" | "denied";

/**
 * The Webda authorization server never delegates its own `OAuth.*` operations (they manage consent and only serve
 * browser sessions): no grant can cover them
 * @param operationId - operation
 * @returns true when a delegated token may be granted the operation
 */
export function isDelegable(operationId: string): boolean {
  return !operationId.startsWith("OAuth.");
}

/**
 * Copy a session without any link to the original: the request session may be a change-tracking
 * Proxy whose writes (even through a prototype view) land on the real session
 * @param session - session to copy, plain or proxied
 * @returns an unproxied, unchanged session of the same class with copied fields
 */
function detachedCopy(session: Session): Session {
  const copy = Object.create(Object.getPrototypeOf(session)) as Session;
  // Raw field value, without the proxy `get` trap: it wraps every `object`, and `new Proxy(null)` throws
  const raw = (key: string): unknown => Object.getOwnPropertyDescriptor(session, key)?.value;
  const clone = (value: unknown) =>
    value === null || typeof value !== "object"
      ? value
      : Array.isArray(value)
        ? [...value]
        : Object.getPrototypeOf(value) === Object.prototype
          ? { ...value }
          : value;
  for (const key of Object.keys(session)) {
    (copy as any)[key] = clone(raw(key));
  }
  Object.defineProperty(copy, "changed", { value: false, writable: true, configurable: true });
  Object.defineProperty(copy, "transientAmr", {
    value: clone(raw("transientAmr")),
    writable: true,
    configurable: true
  });
  return copy;
}

/**
 * Authorizers stop at the first refusal: a scope refusal may hide another authorizer's refusal. A tool is out of
 * scope only when the caller could call it with the operation added to the token scope.
 * @param context - caller context; authorizers (such as IAM) cache the caller's user on it across a listing
 * @param operationId - operation behind the tool
 * @returns the caller's access to the tool
 */
export async function toolAccess(context: McpOperationContext, operationId: string): Promise<ToolAccess> {
  // A delegated token never reaches the operations no grant can cover, whatever its scope (even `*`)
  if (context.getSession()?.scopes !== undefined && !isDelegable(operationId)) {
    return "denied";
  }
  const result = await probeOperation(context, operationId);
  if (result === true) {
    return "allowed";
  }
  if (result !== "insufficient_scope") {
    return "denied";
  }
  // Probe again as if the scope covered the operation, on a copy: the caller's session is never written
  const widened = detachedCopy(context.getSession());
  widened.scopes = union(widened.scopes ?? [], [operationId]);
  const probe = sessionContext(widened).setHttpContext(context.getHttpContext());
  return (await probeOperation(probe, operationId)) === true ? "out_of_scope" : "denied";
}

/**
 * Report the call of a tool its caller may not call, as `callOperation` reports a refusal on the other transports: the
 * refusal, then the failure the audit records. A tool disabled by a feature flag does not exist for this caller: as
 * on the other transports, calling it is not a refusal, and is reported as the call of a disabled operation
 * @param context - the context of the caller, with the request of the call ({@link sessionContext})
 * @param operationId - the operation of the tool
 */
export async function reportRefusal(context: McpOperationContext, operationId: string): Promise<void> {
  if (!(await isOperationCallEnabled(context, operationId))) {
    return;
  }
  const error = new WebdaError.Forbidden(`${operationId} is refused`);
  await waitCoreEvent("Webda.OperationRefused", { context, operationId, error });
  await waitCoreEvent("Webda.OperationFailure", { context, operationId, error, duration: 0 });
}

/**
 * Scope to request for an out-of-scope operation: the current token scope plus the operation
 * @param session - caller session
 * @param operationId - refused operation
 * @returns space-separated scope
 */
export function challengeScope(session: Session | undefined, operationId: string): string {
  return formatScope(union(session?.scopes ?? [], [operationId]));
}

/**
 * Return the insufficient_scope JSON-RPC error
 * @param session - caller session
 * @param operationId - refused operation
 * @returns the insufficient_scope JSON-RPC error
 */
export function insufficientScopeError(session: Session | undefined, operationId: string): McpError {
  return new McpError(INSUFFICIENT_SCOPE, "insufficient_scope", {
    error: "insufficient_scope",
    scope: challengeScope(session, operationId)
  });
}

/**
 * Dependencies of an MCP server instance
 */
export interface McpServerOptions {
  /**
   * Server name and version announced at initialize
   */
  info: { name: string; version: string };
  /**
   * Tools exposed
   */
  tools: ToolRegistry;
  /**
   * Resources exposed; undefined disables resources
   */
  resources?: ResourceRegistry;
  /**
   * Truncation threshold for tool and resource text; a streaming operation is stopped past it
   */
  maxOutputBytes: number;
  /**
   * Caller session for a request
   */
  getSession: (extra: { authInfo?: AuthInfo }) => Session;
  /**
   * The HTTP request of a call, reduced to its forwarded headers; undefined over stdio
   */
  getRequest?: (extra: { authInfo?: AuthInfo }) => McpRequestInfo | undefined;
  /**
   * Aborted when the client of a call is gone and cannot get its answer anymore
   */
  getSignal?: (extra: { authInfo?: AuthInfo }) => AbortSignal | undefined;
  /**
   * Hook run when the client cancels a call: it gets no answer
   */
  onCancel?: (extra: { authInfo?: AuthInfo }) => void;
  /**
   * What is known of the connection of a call
   */
  getCaller?: (extra: { authInfo?: AuthInfo }) => Omit<Caller, "userId"> | undefined;
  /**
   * Hook run when an operation starts: throws to refuse it, or returns what to call when it is over. The signal is
   * aborted when the call is
   */
  startCall?: (caller: Caller, operationId: string, signal: AbortSignal) => () => void;
  /**
   * Hook run before tools/resources requests (tool list change detection)
   */
  beforeRequest?: () => void;
  /**
   * List the tools the token scope does not cover (they are still refused with insufficient_scope)
   */
  listOutOfScopeTools?: boolean;
}

/**
 * Map an error thrown by a resource operation to an MCP error.
 *
 * With a `uri` (resources/read) a NotFound becomes RESOURCE_NOT_FOUND; without
 * one (resources/list) a NotFound is treated like any other client error.
 * The message of any other error {@link toClientError} gives is forwarded, anything else is logged and masked.
 * @param err - thrown error
 * @param uri - requested resource uri, when reading one resource
 * @returns the error to throw
 */
function toResourceError(err: unknown, uri?: string): McpError {
  if (err instanceof McpError) {
    return err;
  }
  if (uri !== undefined && WebdaError.isNotFound(err)) {
    return new McpError(RESOURCE_NOT_FOUND, "Resource not found", { uri });
  }
  const readable = toClientError(err);
  if (readable) {
    return new McpError(ErrorCode.InternalError, readable.message);
  }
  useLog("ERROR", "MCP resource operation failed", err);
  return new McpError(ErrorCode.InternalError, "Internal error");
}

/**
 * Create an SDK server wired to Webda operations
 * @param options - registries, session resolution and limits
 * @returns an unconnected SDK Server
 */
export function createMcpServer(options: McpServerOptions): Server {
  const { tools, resources } = options;
  const server = new Server(options.info, {
    capabilities: {
      tools: { listChanged: true },
      ...(resources ? { resources: { listChanged: false, subscribe: false } } : {})
    }
  });
  // One context per request: authorizers (such as IAM) cache the caller's user on it across a listing
  const allowed = (context: SimpleOperationContext, operationId: string): Promise<boolean> =>
    canCallOperation(context, operationId);

  /**
   * What every operation runs with, whatever the request
   * @param operationId - the operation
   * @param session - caller session
   * @param extra - the MCP request
   * @param extra.authInfo - what the transport knows of the caller
   * @param extra.signal - aborted when the client cancels the request
   * @returns the options to run the operation
   */
  const callOptions = (
    operationId: string,
    session: Session,
    extra: { authInfo?: AuthInfo; signal: AbortSignal }
  ): RunOptions => {
    const gone = options.getSignal?.(extra);
    extra.signal.addEventListener("abort", () => options.onCancel?.(extra), { once: true });
    return {
      session,
      request: options.getRequest?.(extra),
      signal: gone ? AbortSignal.any([extra.signal, gone]) : extra.signal,
      maxOutputBytes: options.maxOutputBytes,
      onStart: signal =>
        options.startCall?.({ userId: session?.userId, ...options.getCaller?.(extra) }, operationId, signal) ??
        (() => {})
    };
  };

  server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    options.beforeRequest?.();
    const session = options.getSession(extra);
    const all = tools.list();
    const context = sessionContext(session, options.getRequest?.(extra));
    const access = await Promise.all(all.map(e => toolAccess(context, e.operationId)));
    const visible = all.filter(
      (_e, i) => access[i] === "allowed" || (options.listOutOfScopeTools && access[i] === "out_of_scope")
    );
    const offset = Number(request.params?.cursor ?? 0) || 0;
    const page = visible.slice(offset, offset + TOOLS_PAGE_SIZE);
    const next = offset + TOOLS_PAGE_SIZE < visible.length ? String(offset + TOOLS_PAGE_SIZE) : undefined;
    return { tools: page.map(e => e.tool), ...(next ? { nextCursor: next } : {}) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    options.beforeRequest?.();
    const session = options.getSession(extra);
    const entry = tools.get(request.params.name);
    const context = sessionContext(session, options.getRequest?.(extra));
    const access = entry ? await toolAccess(context, entry.operationId) : "denied";
    if (entry && access !== "allowed") {
      await reportRefusal(context, entry.operationId);
    }
    if (access === "out_of_scope") {
      throw insufficientScopeError(session, entry!.operationId);
    }
    if (!entry || access === "denied") {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    }
    const args = request.params.arguments ?? {};
    const progressToken = request.params._meta?.progressToken;
    const pending: Promise<unknown>[] = [];
    let progressBytes = 0;
    try {
      const { value, streamed, stopped } = await runOperation(entry.operationId, {
        ...callOptions(entry.operationId, session, extra),
        input: entry.wrapped ? (args as any).value : args,
        onChunk:
          progressToken === undefined
            ? undefined
            : (chunk, index, bytes) => {
                const total = (chunk as any)?.total;
                const notification = {
                  method: "notifications/progress" as const,
                  params: {
                    progressToken,
                    progress: index,
                    ...(typeof total === "number" ? { total } : {}),
                    message: JSON.stringify(chunk)
                  }
                };
                progressBytes += Buffer.byteLength(JSON.stringify(notification)) + PROGRESS_OVERHEAD;
                // The result still holds every chunk: only the progress stops
                if (bytes + progressBytes > options.maxOutputBytes) return;
                const sent = extra
                  .sendNotification(notification)
                  .catch(err => useLog("WARN", "MCP progress notification failed", err));
                pending.push(sent);
              }
      });
      await Promise.allSettled(pending);
      return toToolResult(entry, value, streamed, options.maxOutputBytes, stopped);
    } catch (err) {
      await Promise.allSettled(pending);
      return errorToToolResult(err);
    }
  });

  if (!resources) {
    return server;
  }

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (_request, extra) => {
    options.beforeRequest?.();
    // Only advertise models the caller may read, like tools/list
    const context = sessionContext(options.getSession(extra), options.getRequest?.(extra));
    const models = resources.models();
    const flags = await Promise.all(models.map(m => allowed(context, m.getOperationId)));
    return { resourceTemplates: resources.templates(models.filter((_m, i) => flags[i])) };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
    options.beforeRequest?.();
    const match = resources.parse(request.params.uri);
    if (!match) {
      throw new McpError(RESOURCE_NOT_FOUND, "Resource not found", { uri: request.params.uri });
    }
    try {
      const { value, stopped } = await runOperation(match.model.getOperationId, {
        ...callOptions(match.model.getOperationId, options.getSession(extra), extra),
        input: match.key
      });
      const { text } = limitOutput(JSON.stringify(value ?? null), options.maxOutputBytes, stopped);
      return { contents: [{ uri: request.params.uri, mimeType: "application/json", text }] };
    } catch (err) {
      throw toResourceError(err, request.params.uri);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (request, extra) => {
    options.beforeRequest?.();
    const session = options.getSession(extra);
    const models = resources.models();
    const context = sessionContext(session, options.getRequest?.(extra));
    const flags = await Promise.all(
      models.map(m => (m.queryOperationId ? allowed(context, m.queryOperationId) : Promise.resolve(false)))
    );
    const listable = models.filter((_m, i) => flags[i]);
    const cursor = decodeCursor(request.params?.cursor);
    const index = cursor ? listable.findIndex(m => m.name === cursor.model) : 0;
    if (index < 0) {
      throw new McpError(ErrorCode.InvalidParams, "Invalid cursor");
    }
    if (index >= listable.length) {
      return { resources: [] };
    }
    const model = listable[index];
    /* v8 ignore start */
    if (!model.queryOperationId) {
      throw new McpError(ErrorCode.InvalidParams, "Model is not queryable");
    }
    /* v8 ignore stop */
    let value: unknown;
    try {
      ({ value } = await runOperation(model.queryOperationId, {
        ...callOptions(model.queryOperationId, session, extra),
        input: { query: queryFor(cursor?.token) }
      }));
    } catch (err) {
      throw toResourceError(err);
    }
    const result = (value ?? {}) as { results?: Record<string, unknown>[]; continuationToken?: string };
    const items: Resource[] = (result.results ?? []).map(record => ({
      uri: resources.uriFor(model, record),
      name: `${model.name} ${model.pkFields.map(f => String(record[f])).join("/")}`,
      mimeType: "application/json"
    }));
    let nextCursor: string | undefined;
    if (result.continuationToken) {
      nextCursor = encodeCursor({ model: model.name, token: result.continuationToken });
    } else if (index + 1 < listable.length) {
      nextCursor = encodeCursor({ model: listable[index + 1].name });
    }
    return { resources: items, ...(nextCursor ? { nextCursor } : {}) };
  });

  return server;
}
