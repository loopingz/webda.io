import { bind } from "@webda/ql";
import { operationIdSegment, TransformCase, TransformCaseType } from "@webda/utils";
import { OperationsTransport, OperationsTransportParameters } from "../services/operationstransport.js";
import { OperationDefinition } from "../core/icore.js";
import { OpenAPIWebdaDefinition } from "./irest.js";
import * as WebdaError from "../errors/errors.js";
import { excerpt } from "../errors/excerpt.js";
import { useRouter } from "./hooks.js";
import { useLog } from "@webda/workout";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { emitCoreEvent, useCoreEvents } from "../events/events.js";
import { useApplication, useParameters } from "../application/hooks.js";
import { useCore, useModelMetadata } from "../core/hooks.js";
import { runWithInstanceStorage, useInstanceStorage } from "../core/instancestorage.js";
import { callOperation, getOperationStreaming, parseOperationQuery, readOperationBody } from "../core/operations.js";
import { InputTimeout } from "../contexts/clock.js";
import { DEFAULT_SANITIZE_OPTIONS } from "../contexts/sanitize.js";
import { runOperation } from "./streaming.js";
import { InsufficientScope } from "../services/scopeauthorizer.js";
import { AsyncQueue, queueFlow } from "../core/asyncqueue.js";
import { WebContext } from "../contexts/webcontext.js";
import { WebSocketOperationContext } from "../contexts/websocketcontext.js";
import { toSocketClose, whileSessionLives } from "../session/live.js";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { hasSchema } from "../schemas/hooks.js";
import {
  CONDITIONED_QUERY,
  isParentPath,
  QUERY_DESCRIPTION,
  QUERY_RESULTS_DESCRIPTION,
  QUERY_TOTAL_SCHEMA,
  ROUTE_PARENTS,
  type RouteParents
} from "../models/permissions.js";
import type { ModelClass } from "@webda/models";
import type { ModelAction } from "../models/types.js";
import { isModelRestricted } from "../models/restrict.js";
import type { ModelGraphBehaviorDefinition, ModelMetadata } from "@webda/compiler";
import { bindRestInput, resolveInputSchema, inputSchemaToOpenAPI } from "./binding.js";

/**
 * Return its length in bytes
 * @param data - a raw WebSocket message
 * @returns its length in bytes
 */
function rawLength(data: Buffer | ArrayBuffer | Buffer[]): number {
  if (Array.isArray(data)) return data.reduce((sum, chunk) => sum + chunk.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

/** Milliseconds between two pings to the client of a WebSocket the server does not read for now */
const WEBSOCKET_PROBE_INTERVAL = 1000;

/**
 * Swagger static html
 */
const SWAGGER_HTML = `
<html>
  <head>
    <meta charset="UTF-8">
    <link rel="stylesheet" type="text/css" href="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/{{VERSION}}/swagger-ui.css" >
    <style>
      .topbar {
        display: none;
      }
    </style>
  </head>

  <body>
    <div id="swagger-ui"></div>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/{{VERSION}}/swagger-ui-bundle.js"> </script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/{{VERSION}}/swagger-ui-standalone-preset.js"> </script>
    <script>
      const spec = {{OPENAPI}};
      window.onload = function() {
        const ui = SwaggerUIBundle({
          spec: spec,
          dom_id: '#swagger-ui',
          deepLinking: true,
          presets: [
            SwaggerUIBundle.presets.apis,
            SwaggerUIStandalonePreset
          ],
          plugins: [
            SwaggerUIBundle.plugins.DownloadUrl
          ],
          layout: "StandaloneLayout"
        })

        window.ui = ui
      }
  </script>
  </body>
</html>
`;

/**
 * Get the models that have operations
 * @param operations - the operations of the transport
 * @returns the classes
 */
function getServedModels(operations: Record<string, OperationDefinition>): Set<unknown> {
  return new Set(Object.values(operations).map(operation => operation.context?.model));
}

/**
 * Parameters for RESTOperationsTransport
 */
export class RESTOperationsTransportParameters extends OperationsTransportParameters {
  /**
   * Expose the OpenAPI (defaults to true in debug mode, false otherwise)
   */
  exposeOpenAPI?: boolean;
  /**
   * Swagger version to use
   *
   * https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/3.19.5/swagger-ui.css
   * https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/3.19.5/swagger-ui-bundle.js
   * https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/3.19.5/swagger-ui-standalone-preset.js
   *
   * TODO Add renovatebot regex
   */
  swaggerVersion: string = "5.31.0";
  /**
   * Base URL for the REST API
   */
  url: string = "/";
  /**
   * Transform the name of the model to be used in the URL
   *
   * @see https://blog.boot.dev/clean-code/casings-in-coding/
   * @default camelCase
   */
  nameTransformer?: TransformCaseType;
  /**
   * Method used for query objects
   *
   * @default "PUT"
   */
  queryMethod?: "PUT" | "GET";
  /**
   * Largest message (bytes) a client may send on a bidirectional WebSocket operation; a bigger one closes the socket
   *
   * @default 1048576
   */
  webSocketMaxPayload?: number;
  /**
   * Most unconsumed messages a bidirectional operation may have queued; above it the socket closes with 4413
   *
   * @default 1000
   */
  webSocketMaxQueuedMessages?: number;
  /**
   * Most bytes of unconsumed messages a bidirectional operation may have queued; above it the socket closes with 4413
   *
   * @default 16777216
   */
  webSocketMaxQueuedBytes?: number;
  /**
   * Most WebSockets of bidirectional operations open at the same time on one node, the upgrades being checked included;
   * one more is refused with a 503 before anything is read of its request
   *
   * @default 10000
   */
  webSocketMaxSockets?: number;
  /**
   * Milliseconds between two keep-alive comments on an open `text/event-stream` response of a server-streaming
   * operation (0 disables them)
   *
   * @default 20000
   */
  streamKeepAliveInterval?: number;

  /**
   * Load parameters with defaults
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    // Ensure url ends with /
    if (this.url && !this.url.endsWith("/")) {
      this.url += "/";
    }
    return this;
  }
}

/**
 * Truncate a string to a number of UTF-8 bytes without cutting a character (a close reason holds 123 bytes)
 * @param text - the text
 * @param max - the maximum byte length
 * @returns the truncated text
 */
export function truncateUtf8(text: string, max: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= max) return text;
  let end = max;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

/**
 * REST transport that exposes model operations as RESTful HTTP routes.
 *
 * Instead of iterating operations flat, it walks the model tree
 * (parent/child relationships) to build nested URL prefixes like
 * `/companies/{pid.0}/users/{uuid}`.
 *
 * @WebdaModda
 */
export class RESTOperationsTransport<
  T extends RESTOperationsTransportParameters = RESTOperationsTransportParameters
> extends OperationsTransport<T> {
  /**
   * OpenAPI cache
   */
  openapiContent: string;

  /** Bidirectional operations served as WebSocket upgrades: path → operation id */
  webSocketRoutes: Map<string, string> = new Map();
  /** Shared WebSocket server (noServer: upgrades come from the HttpServer) */
  private webSocketServer?: WebSocketServer;
  /** WebSockets open or whose upgrade is being checked */
  private webSockets = 0;
  /** HTTP servers the upgrade listener is already attached to */
  private webSocketServers: WeakSet<Server> = new WeakSet();
  /**
   * Web socket events
   */
  private webSocketEvents = false;

  /**
   * Transform name using configured casing
   * @param name - the name to transform
   * @returns the transformed name
   */
  transformName(name: string): string {
    return TransformCase(name, this.parameters.nameTransformer!);
  }

  /**
   * Resolve the service - set up OpenAPI route if configured
   * @returns this for chaining
   */
  resolve() {
    this.parameters.exposeOpenAPI ??= useCore().isDebug();
    super.resolve();
    if (this.parameters.exposeOpenAPI) {
      this.addRoute(".", ["GET"], this.openapi, { hidden: true });
    }
    // Bidirectional operations: accept WebSocket upgrades on every HTTP server once it listens
    if (!this.webSocketEvents) {
      this.webSocketEvents = true;
      const storage = useInstanceStorage();
      useCoreEvents("Webda.Init.Http" as any, (server: any) => this.attachWebSockets(server, storage));
    }
    return this;
  }

  /**
   * Find the bidirectional operation served on a request URL, the way the router matches HTTP paths: relative to the
   * HttpContext prefix, without the query string, with or without the global route prefix
   * @param uri - the request URL
   * @param prefix - the HttpContext prefix (a gateway stage...)
   * @returns the operation id, if any
   */
  webSocketOperationOf(uri: string, prefix: string = ""): string | undefined {
    const context = new HttpContext("localhost", "GET", uri);
    if (prefix) context.setPrefix(prefix);
    let path = context.getRelativeUri().split("?")[0];
    const routePrefix = useParameters()?.routePrefix || "";
    if (routePrefix && path.startsWith(routePrefix)) path = path.substring(routePrefix.length) || "/";
    return this.webSocketRoutes.get(path);
  }

  /**
   * Serve the bidirectional operations' upgrades on an HTTP server (once per server, only if there are any)
   * @param server - the server emitted by Webda.Init.Http
   * @param storage - the instance storage to run requests in
   */
  protected attachWebSockets(server: Server, storage: ReturnType<typeof useInstanceStorage>): void {
    if (this.webSocketRoutes.size === 0 || this.webSocketServers.has(server)) return;
    this.webSocketServers.add(server);
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      runWithInstanceStorage(storage, () => {
        const opId = this.webSocketOperationOf(req.url ?? "/");
        // Not ours (GraphQL subscriptions...): leave the socket to the other listeners
        if (!opId) return;
        // Before anything is read of the request: each socket keeps an operation running, whoever opened it
        if (this.webSockets >= this.parameters.webSocketMaxSockets!) return this.refuseUpgrade(socket, 503);
        this.webSockets++;
        this.upgradeOperation(opId, server, req, socket, head)
          .catch(err => {
            useLog("ERROR", "WebSocket upgrade failed", opId, err);
            socket.destroy();
          })
          .finally(() => this.webSockets--);
      });
    });
  }

  /**
   * Answer an upgrade with an HTTP error
   * @param socket - the raw socket
   * @param status - HTTP status
   * @param headers - headers of the answer
   */
  private refuseUpgrade(socket: Duplex, status: number, headers: Record<string, string> = {}): void {
    const lines = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("");
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  /**
   * The headers that tell the client of a refused call what to do next, as the answer of an HTTP request has them:
   * when to come back (`Retry-After`) and how to authenticate (`WWW-Authenticate`), set on the context by what
   * refused the call, and the challenge of a token whose scope does not cover the operation
   * @param err - the error of the call
   * @param answered - the response headers of the context of the call
   * @returns the headers to answer the upgrade with
   */
  private refusalHeaders(err: unknown, answered: Record<string, unknown>): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(answered)) {
      const known = ["Retry-After", "WWW-Authenticate"].find(header => header.toLowerCase() === name.toLowerCase());
      // A value with a line break would end the headers of the answer
      if (known && !/[\r\n]/.test(String(value))) headers[known] = String(value);
    }
    if (err instanceof InsufficientScope) {
      headers["WWW-Authenticate"] = `Bearer error="insufficient_scope", scope="${err.operation}"`;
    }
    return headers;
  }

  /**
   * Check the request like a normal one (Webda.Request, router request filters), then call the operation: the
   * WebSocket is accepted by the call, once its caller is authorized
   *
   * A call refused before that is answered as an HTTP request, with the status of its error. The caller is authorized
   * once, and a refusal has the events of any refused call.
   * @param opId - the bidirectional operation
   * @param server - the HTTP server
   * @param req - the upgrade request
   * @param socket - the raw socket
   * @param head - first packet of the upgraded stream
   * @returns a promise settled once the upgrade is refused, or the operation over
   */
  protected async upgradeOperation(
    opId: string,
    server: Server,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    // A service whose creation failed (unknown type, constructor error) stays `undefined` in the map: skip it, one
    // broken service must not take down every WebSocket operation
    const http = Object.values(useCore().getServices()).find(
      s => (s as any)?.server === server && typeof (s as any).getContextFromRequest === "function"
    ) as any;
    const base: WebContext | undefined = http && (await http.getContextFromRequest(req));
    if (!base) return this.refuseUpgrade(socket, 400);
    await base.init();
    const allowed = await runWithContext(base, async () => {
      try {
        emitCoreEvent("Webda.Request", { context: base });
      } catch {
        // listener error
      }
      return useRouter().checkRequest(base);
    });
    if (!allowed) return this.refuseUpgrade(socket, 403);
    const wss = (this.webSocketServer ??= new WebSocketServer({
      noServer: true,
      maxPayload: this.parameters.webSocketMaxPayload
    }));
    const accept = () =>
      new Promise<WebSocket>((resolve, reject) => {
        // `ws` answers a request it refuses, or a client that left, without calling back
        const gone = () => reject(new WebdaError.OperationCancelledError());
        if (socket.destroyed) return gone();
        socket.once("close", gone);
        wss.handleUpgrade(req, socket, head, ws => {
          socket.off("close", gone);
          ws.on("error", err => useLog("DEBUG", "WebSocket error", opId, err));
          resolve(ws);
        });
      });
    const answered: Record<string, unknown> = {};
    try {
      await this.runWebSocketOperation(opId, base.getHttpContext(), accept, base.getSession(), answered);
    } catch (err) {
      if (socket.destroyed) return;
      const status = WebdaError.getErrorStatus(err) ?? 500;
      if (status >= 500) useLog("ERROR", "WebSocket operation failed", opId, err);
      this.refuseUpgrade(socket, status, this.refusalHeaders(err, answered));
    }
  }

  /**
   * Run a bidirectional operation over a WebSocket: messages in, chunks out
   * @param opId - the operation
   * @param httpContext - the upgrade request
   * @param accept - accepts the upgrade: called once the caller is authorized, before anything is read
   * @param session - the session loaded for the upgrade request
   * @param answered - receives the response headers of a call that ends before its upgrade is accepted
   * @throws the error of a call that ends before its upgrade is accepted
   */
  protected async runWebSocketOperation(
    opId: string,
    httpContext: any,
    accept: () => Promise<WebSocket>,
    session?: any,
    answered: Record<string, unknown> = {}
  ): Promise<void> {
    const ctx = new WebSocketOperationContext(httpContext, undefined, session);
    await ctx.init();
    const maxQueued = this.parameters.webSocketMaxQueuedMessages!;
    const maxQueuedBytes = this.parameters.webSocketMaxQueuedBytes!;
    let probe: NodeJS.Timeout | undefined;
    let ws: WebSocket | undefined;
    const input = new AsyncQueue<unknown>({
      flow: queueFlow(
        maxQueued,
        maxQueuedBytes,
        () => {
          ws!.pause?.();
          // A socket that is not read does not tell that its client left: only a write does
          probe = setInterval(() => ws!.ping?.(() => {}), WEBSOCKET_PROBE_INTERVAL).unref();
        },
        () => {
          clearInterval(probe);
          ws!.resume?.();
        }
      )
    });
    ctx.setExtension("operationInputStream", input);
    const isOver = () => !input.paused && (input.pending > maxQueued || input.pendingBytes > maxQueuedBytes);
    let checking = false;
    // Nothing of the client is read before its caller is authorized: its socket does not exist yet
    const open = async () => {
      const socket = await accept();
      ws = socket;
      ctx.attach(socket);
      socket.on("message", data => {
        if (socket.readyState !== WebSocket.OPEN) return;
        let message: unknown;
        try {
          message = JSON.parse(String(data));
        } catch {
          socket.close(4400, "Invalid JSON message");
          return;
        }
        input.push(message, rawLength(data));
        if (!isOver() || checking) return;
        // The messages of a packet come all at once: an operation that keeps up reads them before this runs
        checking = true;
        setImmediate(() => {
          checking = false;
          if (!isOver() || socket.readyState !== WebSocket.OPEN) return;
          // The operation does not keep up: stop it rather than buffering without limit
          const bytes = input.pendingBytes > maxQueuedBytes;
          ctx.cancel();
          input.fail(new WebdaError.OperationCancelledError(), true);
          socket.close(4413, bytes ? "Too many queued bytes" : "Too many queued messages");
        });
      });
      // The client is gone: the operation's writes throw and its pending read ends so its finally blocks run
      socket.on("close", code => {
        ctx.cancel();
        // Only a normal closure (1000, or 1005 without a code) is the end of the messages
        if (code === 1000 || code === 1005) input.end();
        else input.fail(new WebdaError.OperationCancelledError());
      });
    };
    try {
      await whileSessionLives(ctx, () => callOperation(ctx, opId, { prepareInput: open }));
      if (ctx.isCancelled) return;
      const output = ctx.getExtension("operationStreaming") ? undefined : ctx.getOutput();
      if (output) ws!.send(output);
      ws!.close(1000);
    } catch (err: any) {
      // Refused, or left, before the upgrade was accepted: answered as an HTTP request
      if (!ws) {
        Object.assign(answered, ctx.getResponseHeaders());
        throw err;
      }
      // Only a client that went away is a silent cancel: an operation raising it while connected is an error
      if (ctx.isCancelled) return;
      // The operation may still be waiting for a message, when its caller lost its session or its rights
      input.fail(new WebdaError.OperationCancelledError(), true);
      if (err instanceof WebdaError.SessionEnded || err instanceof WebdaError.SessionUnverified) {
        const { code, reason } = toSocketClose(err);
        ws.close(code, reason);
        return;
      }
      const status = WebdaError.getErrorStatus(err);
      if (status !== undefined && ((status >= 400 && status < 500) || err instanceof InputTimeout)) {
        ws.close(4000 + status, truncateUtf8(String(err.message ?? "Error"), 123));
        return;
      }
      useLog("ERROR", `[WebSocket ${opId}] operation threw:`, err);
      ws.close(status ? 4000 + status : 1011, "Internal server error");
    } finally {
      clearInterval(probe);
      ws?.resume?.();
    }
  }

  /**
   * Override initTransport to walk the model tree instead of flat iteration.
   * For each model, we look up its operations and register REST routes.
   */
  protected initTransport(): void {
    const app = useApplication();
    const models = app.getModels();
    const operations = this.getOperations();

    // A model of the framework listed by name in a DomainService is not the one of the application, but has operations
    const served = getServedModels(operations);

    // Build a set of models that have parents, and find root models
    const childModels = new Set<string>();
    for (const modelKey in models) {
      const model = models[modelKey];
      if (!model) continue;
      const metadata = useModelMetadata(model);
      if (!metadata) continue;
      if (!app.isFinalModel(metadata.Identifier) && !served.has(model)) continue;
      if (metadata.Relations?.parent) {
        childModels.add(metadata.Identifier);
      }
    }

    // Walk root models (no parent)
    for (const modelKey in models) {
      const model = models[modelKey];
      if (!model) continue;
      const metadata = useModelMetadata(model);
      if (!metadata) continue;
      if (!app.isFinalModel(metadata.Identifier) && !served.has(model)) continue;
      if (childModels.has(metadata.Identifier)) continue;

      // This is a root model - walk it
      this.walkModel(model, metadata, operations, this.parameters.url, 0);
    }

    // Expose non-model operations (e.g., bean @Operation methods) that have REST hints
    this.exposeServiceOperations(operations);
  }

  /**
   * Expose service/bean operations that have rest hints but aren't tied to model CRUD.
   * These are operations registered by Service.initOperations() from @Operation decorators.
   * @param operations - the filtered operations map
   */
  protected exposeServiceOperations(operations: Record<string, OperationDefinition>): void {
    for (const [opId, op] of Object.entries(operations)) {
      if (op.hidden || op.rest === false) continue;
      // A client stream cannot be carried by a plain HTTP request: reachable over gRPC only
      if (getOperationStreaming(op) === "client") continue;
      // Skip if this operation was already handled by model tree walk
      if (op.context?.model) continue;

      let path: string;
      let methods: HttpMethodType[];

      if (op.rest) {
        const rest = op.rest;
        path = rest.path.startsWith("/") ? rest.path : `${this.parameters.url}${rest.path}`;
        methods = [rest.method.toUpperCase() as HttpMethodType];
      } else {
        // Default: expose as operationId.toLowerCase().replace(".", "/")
        path = `${this.parameters.url}${opId.toLowerCase().replace(/\./g, "/")}`;
        methods = ["PUT"];
      }
      path = bindRestInput(
        path,
        methods[0],
        useApplication().getSchema(op.input),
        (op.rest && op.rest.body) || undefined
      ).path;

      if (getOperationStreaming(op) === "bidi") {
        // Served as a WebSocket upgrade on this path; a plain request cannot carry a bidirectional stream
        if (path.includes("{")) {
          this.log("WARN", `${opId} is bidirectional but its path ${path} has parameters: not served over WebSocket`);
        } else {
          this.webSocketRoutes.set(path, opId);
        }
        this.addRoute(
          path,
          [...new Set<HttpMethodType>(["GET", ...methods])],
          async () => {
            throw new WebdaError.HttpError("Upgrade Required: open a WebSocket on this URL", 426);
          },
          { get: { tags: op.tags || [], summary: `${op.summary || opId} (WebSocket)`, operationId: opId } }
        );
        continue;
      }

      const openapi: OpenAPIWebdaDefinition = {
        [methods[0].toLowerCase()]: {
          ...this.operationOpenAPI(op, path, methods[0])
        }
      };
      this.addRoute(
        path,
        methods,
        async (context: WebContext) => {
          await this.runOperation(context, opId);
        },
        openapi
      );
    }
  }

  /**
   * Document URL values and just the JSON body fields from the same binding the route executes.
   * @param op - registered operation
   * @param path - complete URI template
   * @param method - HTTP verb
   * @returns OpenAPI operation fields
   */
  protected operationOpenAPI(op: OperationDefinition, path: string, method: string): any {
    const app = useApplication();
    const input: any = app.getSchema(op.input);
    const { binding } = bindRestInput(path, method, input, (op.rest && op.rest.body) || undefined);
    const publicSchema = inputSchemaToOpenAPI;
    const parameters: any[] = binding.path.map(name => ({
      name,
      in: "path",
      required: true,
      schema: publicSchema(input?.properties?.[name] ?? { type: "string" })
    }));
    parameters.push(
      ...binding.query.map(query => {
        const schema = resolveInputSchema(input?.properties?.[query.name], input);
        return {
          name: query.name,
          in: "query",
          required: query.required,
          schema: publicSchema(input?.properties?.[query.name] ?? { type: "string" }),
          ...(query.catchAll || schema?.type === "array" ? { style: "form", explode: true } : {})
        };
      })
    );
    const result: any = {
      tags: op.tags || [],
      summary: op.summary || op.id,
      description: op.description,
      operationId: op.id,
      parameters
    };
    if (binding.body.length) {
      const required = (input.required ?? []).filter((name: string) => binding.body.includes(name));
      const schema = binding.bodyParameter
        ? input.properties[binding.bodyParameter]
        : {
            type: "object",
            properties: Object.fromEntries(binding.body.map(name => [name, input.properties[name]])),
            ...(required.length ? { required } : {})
          };
      result.requestBody = {
        required: binding.bodyParameter ? required.includes(binding.bodyParameter) : required.length > 0,
        content: { "application/json": { schema: publicSchema(schema) } }
      };
    }
    if (getOperationStreaming(op) === "server") result.responses = this.streamedResponses();
    else if (op.output !== "void" && hasSchema(op.output)) {
      result.responses = {
        "200": {
          description: "Operation success",
          content: {
            "application/json": {
              schema: { $ref: `#/components/schemas/${op.output.replace(/~/g, "~0").replace(/\//g, "~1")}` }
            }
          }
        }
      };
    }
    if (op.rest && op.rest.responses) result.responses = { ...result.responses, ...op.rest.responses };
    return result;
  }

  /**
   * The OpenAPI responses of a server-streaming operation
   * @returns the 200 response with both stream formats
   */
  protected streamedResponses(): Record<string, any> {
    return {
      "200": {
        description:
          "Stream of chunks: one JSON line each (application/x-ndjson), or one `data:` event each when `Accept` is " +
          "text/event-stream, ended by an `end` event. An error after the first chunk is a last `error` event or " +
          '`{"error": {"message", "code"}}` line.',
        content: {
          "application/x-ndjson": { schema: { type: "string", description: "One JSON value per line" } },
          "text/event-stream": { schema: { type: "string", description: "Server-sent events with a JSON `data`" } }
        }
      }
    };
  }

  /**
   * Run an operation for a route: a server-streaming one is streamed to the client as its generator yields, any other
   * is called and its result flushed with the response
   * @param context - the request context
   * @param operationId - the operation
   * @returns a promise settled once the operation is done (a stream: once the response is over)
   */
  protected async runOperation(context: WebContext, operationId: string): Promise<void> {
    return runOperation(context, operationId, this.parameters.streamKeepAliveInterval);
  }

  /**
   * Recursively walk a model and its children, registering routes at each level
   * @param model - the model class
   * @param metadata - model metadata
   * @param operations - filtered operations map
   * @param basePrefix - URL prefix from parent context
   * @param depth - nesting depth for parent id parameters
   */
  protected walkModel(
    model: ModelClass,
    metadata: ModelMetadata,
    operations: Record<string, OperationDefinition>,
    basePrefix: string,
    depth: number
  ): void {
    const app = useApplication();
    const { Relations: relations, Identifier, Plural: plural, Actions: actions } = metadata;
    const injectAttribute = relations?.parent?.attribute;
    const shortId = Identifier.split("/").pop()!;
    const name = plural;

    // Build prefix for this model
    const prefix = basePrefix + this.transformName(name);

    // Register the model url with the router
    useRouter()?.registerModelUrl(app.getModelId(model)!, prefix);

    // Determine whether item operations were registered under singular or plural model name
    const registered = useInstanceStorage().operations!;
    const itemOpPrefix = ["Create", "Get", "Update", "Delete", "Patch"].some(k => registered[`${plural}.${k}`])
      ? plural
      : shortId;

    // Register routes for standard CRUD operations
    this.exposeQueryRoute(prefix, plural, shortId, Identifier, depth, injectAttribute, operations);
    this.exposeCreateRoute(prefix, itemOpPrefix, Identifier, depth, injectAttribute, operations);
    this.exposeDeleteRoute(prefix, itemOpPrefix, Identifier, operations);
    this.exposeUpdateRoute(prefix, itemOpPrefix, Identifier, operations);
    this.exposeGetRoute(prefix, itemOpPrefix, Identifier, operations);

    // Register action routes
    const actionsName = Object.keys(actions);
    actionsName
      .filter(k => !["create", "update", "delete", "get", "query"].includes(k))
      .forEach(actionName => {
        this.exposeActionRoute(
          prefix,
          itemOpPrefix,
          Identifier,
          actionName,
          actions[actionName],
          depth,
          injectAttribute,
          operations
        );
      });

    // Register behavior routes
    (relations.behaviors || []).forEach(behavior => {
      this.exposeBehaviorRoutes(prefix, itemOpPrefix, Identifier, name, behavior, operations);
    });

    // Find children (models whose parent points to this model)
    const childPrefix = prefix + `/{pid.${depth}}/`;
    const models = app.getModels();
    const served = getServedModels(operations);
    for (const childKey in models) {
      const childModel = models[childKey];
      if (!childModel) continue;
      const childMetadata = useModelMetadata(childModel);
      if (!childMetadata) continue;
      if (!app.isFinalModel(childMetadata.Identifier) && !served.has(childModel)) continue;
      if (!childMetadata.Relations?.parent) continue;
      if (childMetadata.Relations.parent.model !== Identifier) continue;

      this.walkModel(childModel, childMetadata, operations, childPrefix, depth + 1);
    }
  }

  /**
   * Register query route for a model
   * @param prefix - the URL prefix for this model
   * @param plural - the pluralized model name
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param depth - nesting depth for parent id parameters
   * @param injectAttribute - parent attribute to inject in queries
   * @param operations - the filtered operations map
   */
  protected exposeQueryRoute(
    prefix: string,
    plural: string,
    shortId: string,
    identifier: string,
    depth: number,
    injectAttribute: string | undefined,
    operations: Record<string, OperationDefinition>
  ): void {
    const operationId = operations[`${plural}.Query`] ? `${plural}.Query` : `${shortId}.Query`;
    if (!operations[operationId]) return;

    const queryMethod = this.parameters.queryMethod!;
    const openapi: OpenAPIWebdaDefinition = {
      [queryMethod.toLowerCase()]: {
        tags: [shortId],
        summary: `Query ${shortId}`,
        operationId,
        requestBody:
          queryMethod === "GET"
            ? undefined
            : {
                content: {
                  "application/json": {
                    schema: {
                      properties: {
                        q: {
                          type: "string",
                          description: QUERY_DESCRIPTION
                        },
                        count: {
                          type: "boolean",
                          description: "Also return the total of the query (first page only)"
                        }
                      }
                    }
                  }
                }
              },
        parameters:
          queryMethod === "GET"
            ? [
                {
                  name: "q",
                  in: "query",
                  description: QUERY_DESCRIPTION,
                  schema: {
                    type: "string"
                  }
                },
                {
                  name: "count",
                  in: "query",
                  description: "Also return the total of the query (first page only)",
                  schema: {
                    type: "boolean"
                  }
                }
              ]
            : [],
        responses: {
          "200": {
            description: "Operation success",
            content: {
              "application/json": {
                schema: {
                  properties: {
                    continuationToken: {
                      type: "string"
                    },
                    results: {
                      type: "array",
                      description: QUERY_RESULTS_DESCRIPTION,
                      items: {
                        $ref: `#/components/schemas/${identifier}`
                      }
                    },
                    total: {
                      ...structuredClone(QUERY_TOTAL_SCHEMA),
                      description:
                        "Total of the query, when asked with count and allowed by the model: with relation gte, the total is at least value"
                    }
                  }
                }
              }
            }
          },
          "400": {
            description: "Query is invalid"
          },
          "403": {
            description: "You don't have permissions"
          }
        }
      }
    };

    this.addRoute(
      `${prefix}${queryMethod === "GET" ? "{?q?,count?}" : ""}`,
      [queryMethod],
      async (context: WebContext) => {
        /**
         * Read the query, from the body or the URL, once the caller may call the operation
         */
        const prepareInput = async () => {
          let queryString = "";
          let count: unknown;
          const parentId = `pid.${depth - 1}`;
          if (context.getHttpContext().getMethod() === "PUT") {
            // The query is not HTML-sanitized, like the `q` of the URL with GET: it is parsed, and its literals are
            // sanitized per attribute by the query operation
            const input = await context.getInput({ ...DEFAULT_SANITIZE_OPTIONS, modes: { q: "none" } });
            if (input === undefined || input === null) {
              // getInput() yields undefined for an empty body (query everything) but also for a body that is not
              // JSON: report the latter as a client error instead of failing on `.q`
              if ((await context.getRawInputAsString()).trim() !== "") {
                throw new WebdaError.BadRequest("Query body must be a JSON object");
              }
            } else if (typeof input !== "object") {
              throw new WebdaError.BadRequest("Query body must be a JSON object");
            } else {
              // A misnamed field (e.g. `query`, the GraphQL and MCP name) would otherwise query everything
              const unknown = Object.keys(input).filter(key => key !== "q" && key !== "count");
              if (unknown.length > 0) {
                throw new WebdaError.BadRequest(
                  `Unknown query body field ${excerpt(unknown.join(", "))}: the WebdaQL query goes in "q"`
                );
              }
            }
            queryString = input?.q ?? "";
            count = input?.count;
            context.clearInput();
            if (count !== undefined && typeof count !== "boolean") {
              throw new WebdaError.BadRequest("count must be a boolean");
            }
          } else {
            queryString = context.parameter("q", "");
            // "true" / "1" are coerced by the operation input schema, other values are refused
            count = context.parameter("count");
          }
          if (typeof queryString !== "string") {
            throw new WebdaError.BadRequest("Query must be a string");
          }
          context.getParameters().query = queryString;
          // The parent of the route, apart from the client query: it may be an attribute a client does not see
          if (injectAttribute) {
            const query = parseOperationQuery(queryString);
            // The parent id comes from the URL: bind it as an escaped value
            const parentKey = context.parameter(parentId);
            const model = operations[operationId].context?.model;
            // Under parents that do not follow each other there is no child: the answer of an empty parent
            const condition =
              depth < 2 || (await isParentPath(model, this.parentIds(context, depth)))
                ? bind(`${injectAttribute} = ?`, [parentKey])
                : bind(`${injectAttribute} = ? AND ${injectAttribute} != ?`, [parentKey, parentKey]);
            const client = query.toString();
            query.merge(condition);
            context.setExtension(CONDITIONED_QUERY, { query: query.toString(), client, condition });
            context.getParameters().query = query.toString();
          }
          if (count !== undefined) {
            context.getParameters().count = count;
          }
        };
        return callOperation(context, operationId, { prepareInput });
      },
      openapi
    );
  }

  /**
   * Register create route for a model
   * @param prefix - the URL prefix for this model
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param depth - nesting depth for parent id parameters
   * @param injectAttribute - parent attribute to inject on create
   * @param operations - the filtered operations map
   */
  protected exposeCreateRoute(
    prefix: string,
    shortId: string,
    identifier: string,
    depth: number,
    injectAttribute: string | undefined,
    operations: Record<string, OperationDefinition>
  ): void {
    const operationId = `${shortId}.Create`;
    if (!operations[operationId]) return;

    const openapi: OpenAPIWebdaDefinition = {
      post: {
        tags: [shortId],
        summary: `Create ${shortId}`,
        operationId,
        requestBody: {
          content: {
            "application/json": {
              schema: {
                $ref: `#/components/schemas/${identifier}`
              }
            }
          }
        },
        responses: {
          "201": {
            description: "Operation success",
            content: {
              "application/json": {
                schema: {
                  $ref: `#/components/schemas/${identifier}`
                }
              }
            }
          },
          "400": {
            description: "Invalid input"
          },
          "403": {
            description: "You don't have permissions"
          },
          "409": {
            description: "Object already exists"
          }
        }
      }
    };

    // Lookup pkFields from the operation context to build a Location header
    // that uses the model's real primary key (slug, uuid, composite, etc.).
    const createCtx = operations[operationId]?.context as { pkFields?: string[] } | undefined;
    const pkFields = createCtx?.pkFields ?? ["uuid"];
    this.addRoute(
      `${prefix}`,
      ["POST"],
      async (context: WebContext) => {
        const parentId = context.parameter(`pid.${depth - 1}`);
        this.bindRouteParents(context, operationId, prefix);
        await callOperation(context, operationId, {
          prepareInput: async () => {
            if (!injectAttribute) {
              return;
            }
            const schema: any = useApplication().getSchema(operations[operationId].input);
            // A parent link the client cannot write (`@readOnly`) is not in the schema: the operation takes it from the
            // parents of the route
            if (schema?.additionalProperties === false && !schema.properties?.[injectAttribute]) {
              return;
            }
            // Read as the operation will, so the injected value is on the body it validates and stores
            const body = await readOperationBody(context, operationId);
            if (body && typeof body === "object") {
              body[injectAttribute] = parentId;
            }
          }
        });
        // Add Location for successful creates without changing the status code —
        // the rest of the framework (and the shipped tests) assume 2xx without
        // the 200→201 upgrade, so surface the URL via header only.
        if (context.statusCode < 300 || context.statusCode === 204) {
          const output = context.getOutput();
          if (output) {
            try {
              const parsed = typeof output === "string" ? JSON.parse(output) : output;
              const pkParts = pkFields.map(f => parsed?.[f]).filter(v => v !== undefined && v !== null);
              if (pkParts.length === pkFields.length) {
                context.setHeader("Location", `${context.getHttpContext().getAbsoluteUrl()}/${pkParts.join("/")}`);
              }
            } catch {
              // Not JSON, skip Location
            }
          }
        }
      },
      openapi
    );
  }

  /**
   * Register delete route for a model
   * @param prefix - the URL prefix for this model
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param operations - the filtered operations map
   */
  protected exposeDeleteRoute(
    prefix: string,
    shortId: string,
    identifier: string,
    operations: Record<string, OperationDefinition>
  ): void {
    const operationId = `${shortId}.Delete`;
    if (!operations[operationId]) return;

    const openapi: OpenAPIWebdaDefinition = {
      delete: {
        tags: [shortId],
        operationId,
        description: `Delete ${shortId} if the permissions allow`,
        summary: `Delete a ${shortId}`,
        responses: {
          "204": {
            description: "Operation success"
          },
          "403": {
            description: "You don't have permissions"
          },
          "404": {
            description: "Unknown object"
          }
        }
      }
    };

    // Use the operation's declared REST path so the URL params match the model's
    // actual primary-key field names (e.g. {slug} for Tag, {follower}/{following}
    // for UserFollow). Fall back to {uuid} for legacy operations.
    const pathSuffix =
      typeof operations[operationId].rest === "object"
        ? (operations[operationId].rest as any).path || "{uuid}"
        : "{uuid}";
    this.addRoute(
      `${prefix}/${pathSuffix}`,
      ["DELETE"],
      async (context: WebContext) => {
        this.bindRouteParents(context, operationId, prefix);
        await callOperation(context, operationId);
        // Convention: 204 No Content
        if (context.statusCode < 300 || context.statusCode === 204) {
          context.writeHead(204);
        }
      },
      openapi
    );
  }

  /**
   * Register update (PUT) and patch (PATCH) routes for a model
   * @param prefix - the URL prefix for this model
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param operations - the filtered operations map
   */
  protected exposeUpdateRoute(
    prefix: string,
    shortId: string,
    identifier: string,
    operations: Record<string, OperationDefinition>
  ): void {
    const updateOpId = `${shortId}.Update`;
    const patchOpId = `${shortId}.Patch`;
    if (!operations[updateOpId] && !operations[patchOpId]) return;

    const hasUpdate = operations[updateOpId] !== undefined;
    const hasPatch = operations[patchOpId] !== undefined;
    // The other verb must not serve what `@Restrict` keeps out of the domain, nor what this transport excludes
    const model = useApplication().getModels()[identifier];
    const mayServe = (operationId: string, verb: "update" | "patch") =>
      this.parameters.isIncluded(operationId) && (!model || !isModelRestricted(model, verb));
    const servesPut = hasUpdate || mayServe(updateOpId, "update");
    const servesPatch = hasPatch || mayServe(patchOpId, "patch");
    const describe = (operationId: string, verb: "Update" | "Patch") => ({
      tags: [shortId],
      operationId,
      description: `${verb} ${shortId} if the permissions allow`,
      summary: operations[operationId]?.summary ?? `${verb} a ${shortId}`,
      requestBody: {
        content: {
          "application/json": {
            schema: {
              $ref: `#/components/schemas/${identifier}`
            }
          }
        }
      },
      responses: {
        "204": {
          description: "Operation success"
        },
        "400": {
          description: "Invalid input"
        },
        "403": {
          description: "You don't have permissions"
        },
        "404": {
          description: "Unknown object"
        }
      }
    });
    // A verb without its own operation is served by the other one (see the
    // handler below); document it without an operationId, which must be unique
    const servedBy = (info: ReturnType<typeof describe>) => {
      const { operationId: _servedBy, ...rest } = info;
      return rest;
    };
    const updateInfo = hasUpdate ? describe(updateOpId, "Update") : undefined;
    const patchInfo = hasPatch ? describe(patchOpId, "Patch") : undefined;
    const openapi: OpenAPIWebdaDefinition = {
      ...(servesPut ? { put: updateInfo ?? servedBy(patchInfo!) } : {}),
      ...(servesPatch ? { patch: patchInfo ?? servedBy(updateInfo!) } : {})
    };

    // Use the update op's declared REST path so URL params match the PK fields.
    const updateOp = operations[updateOpId] ?? operations[patchOpId];
    const pathSuffix = typeof updateOp?.rest === "object" ? (updateOp.rest as any).path || "{uuid}" : "{uuid}";
    // DomainService registers both `${shortId}.Update` and `${shortId}.Patch`;
    // when an application declares only one of them, route both verbs to it
    // (modelUpdate's load() already merges, which is patch semantics).
    this.addRoute(
      `${prefix}/${pathSuffix}`,
      [...(servesPut ? ["PUT" as const] : []), ...(servesPatch ? ["PATCH" as const] : [])],
      (context: WebContext) => {
        // Fall back to whichever operation is registered so users can override
        // just one of Update/Patch without breaking the other HTTP verb.
        const patches = context.getHttpContext().getMethod() === "PATCH" ? hasPatch : !hasUpdate;
        const operationId = patches ? patchOpId : updateOpId;
        this.bindRouteParents(context, operationId, prefix);
        return callOperation(context, operationId);
      },
      openapi
    );
  }

  /**
   * Register get route for a model
   * @param prefix - the URL prefix for this model
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param operations - the filtered operations map
   */
  protected exposeGetRoute(
    prefix: string,
    shortId: string,
    identifier: string,
    operations: Record<string, OperationDefinition>
  ): void {
    const operationId = `${shortId}.Get`;
    if (!operations[operationId]) return;

    const openapi: OpenAPIWebdaDefinition = {
      get: {
        tags: [shortId],
        description: `Retrieve ${shortId} model if permissions allow`,
        summary: `Retrieve a ${shortId}`,
        operationId,
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  $ref: `#/components/schemas/${identifier}`
                }
              }
            }
          },
          "400": {
            description: "Object is invalid"
          },
          "403": {
            description: "You don't have permissions"
          },
          "404": {
            description: "Unknown object"
          }
        }
      }
    };

    const pathSuffix =
      typeof operations[operationId].rest === "object"
        ? (operations[operationId].rest as any).path || "{uuid}"
        : "{uuid}";
    this.addRoute(
      `${prefix}/${pathSuffix}`,
      ["GET"],
      (context: WebContext) => {
        this.bindRouteParents(context, operationId, prefix);
        return callOperation(context, operationId);
      },
      openapi
    );
  }

  /**
   * The parents in the URL of a nested route
   * @param context - the web context
   * @param depth - how many parents the route has
   * @returns their keys, the outermost first
   */
  protected parentIds(context: WebContext, depth: number): string[] {
    return Array.from({ length: depth }, (_, level) => String(context.parameter(`pid.${level}`)));
  }

  /**
   * Hand the parents of a nested route to the operation, which answers a missing object unless the object is under
   * them, and drop their `{pid.N}` parameters: `callOperation` merges the path parameters into the validated input,
   * and a model schema with `additionalProperties: false` rejects them
   * @param context - the web context
   * @param operationId - the operation the route calls
   * @param prefix - the URL prefix of the model, with a `{pid.N}` for each parent
   */
  protected bindRouteParents(context: WebContext, operationId: string, prefix: string): void {
    const ids = this.parentIds(context, prefix.match(/\{pid\.\d+\}/g)?.length ?? 0);
    const parameters = context.getParameters();
    for (const key of Object.keys(parameters)) {
      if (/^pid\.\d+$/.test(key)) delete parameters[key];
    }
    if (ids.length) {
      const operationContext = useInstanceStorage().operations?.[operationId]?.context;
      context.setExtension(ROUTE_PARENTS, { operationContext, ids } satisfies RouteParents);
    }
  }

  /**
   * Register action route for a model
   * @param prefix - the URL prefix for this model
   * @param shortId - the short model identifier
   * @param identifier - the full model identifier
   * @param actionName - the name of the action
   * @param action - the action definition
   * @param depth - nesting depth for parent id parameters
   * @param injectAttribute - parent attribute to inject
   * @param operations - the filtered operations map
   */
  protected exposeActionRoute(
    prefix: string,
    shortId: string,
    identifier: string,
    actionName: string,
    action: ModelAction,
    depth: number,
    injectAttribute: string | undefined,
    operations: Record<string, OperationDefinition> = this.getOperations()
  ): void {
    const actionOperationName = actionName.substring(0, 1).toUpperCase() + actionName.substring(1);
    const operationId = `${shortId}.${actionOperationName}`;
    const op = operations[operationId];
    if (!op || op.hidden || op.rest === false) return;
    const hint = op.rest;
    const methods = (
      action.rest && action.rest.method ? [action.rest.method] : action.methods || [hint?.method || "PUT"]
    ).map(method => method.toUpperCase() as HttpMethodType);
    const relativePath = op.context?.restPath ?? hint?.path ?? (action.global ? actionName : `{uuid}/${actionName}`);
    methods.forEach((method, index) => {
      const path = bindRestInput(
        `${prefix}/${relativePath}`,
        method,
        useApplication().getSchema(op.input),
        hint?.body
      ).path;
      const methodKey = method.toLowerCase() as Lowercase<HttpMethodType>;
      const openapi: OpenAPIWebdaDefinition = { ...action.openapi };
      openapi[methodKey] = {
        ...this.operationOpenAPI(op, path, method),
        ...(action.openapi?.[methodKey] ?? {})
      };
      if (index > 0) delete openapi[methodKey]?.operationId;
      this.addRoute(
        path,
        [method],
        async (context: WebContext) => {
          if (injectAttribute) {
            context.getParameters()[injectAttribute] = context.parameter(`pid.${depth - 1}`);
            this.bindRouteParents(context, operationId, prefix);
          }
          await this.runOperation(context, operationId);
        },
        openapi
      );
    });
  }

  /**
   * Register routes for every `@Action` on every Behavior attribute of a
   * model. The default URL pattern is `{prefix}/{uuid}/{attribute}.{action}`
   * (PUT) — the dot disambiguates Behavior calls from nested-resource routing.
   *
   * Authors can override the route via `@Action({ rest: { route, method } })`.
   * `addBehaviorOperations` resolves that hint and writes the final
   * `rest.method`/`rest.path` on the registered operation; this method just
   * mirrors what's there, falling back to the dot-notation default if no
   * hint was set.
   *
   * Each route dispatches the registered behavior operation
   * (`{ShortId}.{AttributeCap}.{ActionCap}`). The dispatcher itself
   * (`modelBehaviorAction`) handles model load, `canAct` gating, and method
   * invocation — this method only wires the HTTP surface.
   *
   * Schema decoration on the OpenAPI doc is best-effort — we lean on
   * `hasSchema()` (the AJV registry) to decide whether to emit
   * `requestBody` / `responses` `$ref`s.
   *
   * @param prefix - the URL prefix for this model (e.g. `/api/users`)
   * @param shortId - the short model identifier (e.g. `User`)
   * @param identifier - the full model identifier (e.g. `MyApp/User`) — accepted
   *   for symmetry with `walkModel`'s caller signature even though we don't currently use it
   * @param name - the model display name used in OpenAPI tags
   * @param behavior - the Behavior attribute relation to expose
   * @param operations - the filtered operations map
   */
  protected exposeBehaviorRoutes(
    prefix: string,
    shortId: string,
    identifier: string,
    name: string,
    behavior: ModelGraphBehaviorDefinition,
    operations: Record<string, OperationDefinition> = this.getOperations()
  ): void {
    void identifier;
    void name;
    const app = useApplication();
    const behaviorMeta = app.getBehaviorMetadata(behavior.behavior);
    if (!behaviorMeta) {
      return;
    }
    const attributeCap = operationIdSegment(behavior.attribute);

    Object.keys(behaviorMeta.Actions || {}).forEach(actionName => {
      const actionCap = actionName.substring(0, 1).toUpperCase() + actionName.substring(1);
      const operationId = `${shortId}.${attributeCap}.${actionCap}`;

      // Read REST hints from the registered operation. addBehaviorOperations
      // resolves the action's `rest: { route, method }` decorator option (if
      // any) and writes the final method+path here, so we just mirror it.
      const op = operations[operationId];
      const restHint = op?.rest && typeof op.rest === "object" ? op.rest : undefined;
      if (!op || op.hidden || op.rest === false) return;
      const metadata = behaviorMeta.Actions[actionName];
      const methods =
        metadata.rest && metadata.rest.method
          ? [metadata.rest.method]
          : (metadata.methods ?? [restHint?.method ?? "put"]);
      const relativePath = op.context?.restPath ?? restHint?.path ?? `{uuid}/${behavior.attribute}.${actionName}`;
      methods.forEach((method, index) => {
        const httpMethod = method.toUpperCase() as HttpMethodType;
        const methodKey = httpMethod.toLowerCase() as Lowercase<HttpMethodType>;
        const fullPath = bindRestInput(
          `${prefix}/${relativePath}`,
          method,
          app.getSchema(op.input),
          restHint?.body
        ).path;
        const openapi: OpenAPIWebdaDefinition = {
          ...metadata.openapi,
          [methodKey]: { ...this.operationOpenAPI(op, fullPath, httpMethod), ...metadata.openapi?.[methodKey] }
        };
        if (index > 0) delete openapi[methodKey]?.operationId;
        this.addRoute(
          fullPath,
          [httpMethod],
          async (context: WebContext) => {
            this.bindRouteParents(context, operationId, prefix);
            await this.runOperation(context, operationId);
          },
          openapi
        );
      });
    });
  }

  /**
   * No-op: route exposure is handled entirely by initTransport's tree walk
   * @param _operationId - the operation identifier (unused)
   * @param _definition - the operation definition (unused)
   */
  exposeOperation(_operationId: string, _definition: OperationDefinition): void {
    // Handled by initTransport's tree walk
  }

  /**
   * Serve the openapi with the swagger-ui
   * @param ctx - the web context
   */
  async openapi(ctx: WebContext) {
    const safeVersion = encodeURIComponent(this.parameters.swaggerVersion);
    const safeOpenApiJson = JSON.stringify(useRouter().exportOpenAPI(true))
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026");
    this.openapiContent ??= SWAGGER_HTML.replace(/\{\{VERSION}}/g, () => safeVersion).replace(
      "{{OPENAPI}}",
      () => safeOpenApiJson
    );
    ctx.write(this.openapiContent);
  }
}
