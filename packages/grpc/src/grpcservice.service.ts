import {
  InputTimeout,
  AsyncQueue,
  BuildCommand,
  type ClientCertificate,
  createHttpContext,
  normalizeIp,
  queueFlow,
  type HttpContext,
  OperationDefinition,
  OperationsTransport,
  OperationsTransportParameters,
  WebdaError,
  callOperation,
  emitCoreEvent,
  getOperationStreaming,
  requestConnection,
  runWithContext,
  runWithInstanceStorage,
  traceRequest,
  type RequestTraceHandle,
  useApplication,
  useCore,
  useInstanceStorage,
  useRouter,
  whileSessionLives
} from "@webda/core";
import { useLog } from "@webda/workout";
import * as protoLoader from "@grpc/proto-loader";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { GrpcOperationContext, toGrpcMessage } from "./grpc-context.js";
import { applyUpdateMask, fromMessage, toMessage, type MessageType } from "./grpc-messages.js";
import { encodeStatusMessage, GrpcStream, GrpcStatus, parseGrpcTimeout } from "./grpc-stream.js";
import { type CallPlace, GrpcClients, addressClient } from "./grpc-clients.js";
import { GrpcSessions } from "./grpc-sessions.js";
import { generateProto, isUpdate } from "./proto-generator.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Http2ServerRequest } from "node:http2";

/**
 * Time between the end of a streamed input and its acceptance as complete, in milliseconds
 *
 * Up to Node.js 24, a client that cancels ends its stream, then resets it. Nothing tells this end from a normal one when
 * it is read: the reset is in the same packet or in one of the next. This is a best effort, a later reset is missed.
 */
const RESET_AFTER_END_DELAY = 2;

/**
 * Turns of the event loop after {@link RESET_AFTER_END_DELAY}: in a busy process the reset may have arrived in time and
 * not be read yet
 */
const RESET_AFTER_END_TURNS = 4;

/**
 * Parameters for the gRPC service
 */
export class GrpcServiceParameters extends OperationsTransportParameters {
  /**
   * Path to the generated .proto file
   * @default ".webda/app.proto"
   */
  protoFile: string;

  /**
   * Protobuf package name
   * @default "webda"
   */
  packageName: string;

  /**
   * Most unconsumed messages a client or bidirectional operation may have queued; above it the call fails with
   * RESOURCE_EXHAUSTED
   *
   * @default 1000
   */
  maxQueuedMessages: number;

  /**
   * Most bytes of unconsumed messages a client or bidirectional operation may have queued; above it the call fails
   * with RESOURCE_EXHAUSTED
   *
   * @default 16777216
   */
  maxQueuedBytes: number;

  /**
   * Time a unary or server-streaming call has to send its request message, in milliseconds; after it the call fails
   * with DEADLINE_EXCEEDED. 0 never fails it
   *
   * @default 60000
   */
  requestTimeout: number;

  /**
   * Time a streaming call may stay without a message received or sent before its client is pinged, in milliseconds.
   * The call goes on while the client answers, and fails with DEADLINE_EXCEEDED when it does not. 0 never checks
   *
   * @default 60000
   */
  streamIdleTimeout: number;

  /**
   * Longest a unary call may last, in milliseconds; after it the call fails with DEADLINE_EXCEEDED. A client asking for
   * less in `grpc-timeout` gets its own deadline. 0 only applies the deadline of the client
   *
   * @default 3600000
   */
  maxCallDuration: number;

  /**
   * Longest a streaming call may last, in milliseconds; after it the call fails with DEADLINE_EXCEEDED, even when it is
   * active. 0 only applies the deadline of the client
   *
   * @default 0
   */
  maxStreamDuration: number;

  /**
   * Calls served at the same time, on all connections, above which the clients that hold the most are refused with
   * RESOURCE_EXHAUSTED: the ones that hold an equal part of the total or more. Above twice this number every call is
   * refused. The streams of one connection are limited by `maxConcurrentStreams` of the HttpServer
   *
   * @default 10000
   */
  maxConcurrentCalls: number;

  /**
   * Most calls of one client served at the same time, its streams included; above it its calls fail with
   * RESOURCE_EXHAUSTED. A client is the authenticated user, or without one an IPv4 address or the /48 network of an
   * IPv6 one. 0 for no limit
   *
   * @default 1000
   */
  maxCallsPerClient: number;

  /**
   * Most streaming calls of one client at the same time. 0 for no limit
   *
   * @default 500
   */
  maxStreamsPerClient: number;

  /**
   * Connections of one client above which its oldest ones without a call in progress are closed when it opens another,
   * which is always served. A connection counts for the first user logged on it, or for its address as long as there is
   * none. The connections of the `trustedProxies` of the HttpServer are not limited. 0 for no limit
   *
   * @default 100
   */
  maxConnectionsPerClient: number;

  /**
   * Runs of the operations that go on after their call was cancelled or expired above which the calls of the clients
   * that left the most fail with RESOURCE_EXHAUSTED. The clients that left none are never refused
   *
   * @default 1000
   */
  maxAbandonedRuns: number;

  /**
   * Most runs one client may leave behind; above it its calls fail with RESOURCE_EXHAUSTED until some end. 0 for no
   * limit
   *
   * @default 100
   */
  maxAbandonedRunsPerClient: number;

  /**
   * Time a run that goes on after its call is counted, in milliseconds. After it a warning names its operation: the
   * code may never return
   *
   * @default 600000
   */
  abandonedRunTimeout: number;

  /**
   * Time the client of an answered call has to end its HTTP/2 stream, in milliseconds. After it the connection is
   * closed, once its other calls are answered or after three times this delay
   *
   * @default 10000
   */
  answeredStreamTimeout: number;

  /**
   * Load and apply default parameter values.
   * @param params - raw configuration object to load into this parameters instance
   * @returns this instance with defaults applied
   */
  load(params: any = {}): this {
    super.load(params);
    this.protoFile ??= ".webda/app.proto";
    this.packageName ??= "webda";
    this.maxQueuedMessages ??= 1000;
    this.maxQueuedBytes ??= 16 * 1024 * 1024;
    this.requestTimeout ??= 60000;
    this.streamIdleTimeout ??= 60000;
    this.maxCallDuration ??= 3600000;
    this.maxStreamDuration ??= 0;
    this.maxConcurrentCalls ??= 10000;
    this.maxCallsPerClient ??= 1000;
    this.maxStreamsPerClient ??= 500;
    this.maxConnectionsPerClient ??= 100;
    this.maxAbandonedRuns ??= 1000;
    this.maxAbandonedRunsPerClient ??= 100;
    this.abandonedRunTimeout ??= 600000;
    this.answeredStreamTimeout ??= 10000;
    return this;
  }
}

/**
 * gRPC transport service.
 *
 * Exposes Webda operations as gRPC services over HTTP/2.
 * Hooks into the HttpServer via the `Webda.Init.Http` event to intercept
 * requests with `content-type: application/grpc`.
 *
 * Run `webdac build` to generate the .proto file from operations.
 *
 * @WebdaModda
 */
export class GrpcService<T extends GrpcServiceParameters = GrpcServiceParameters> extends OperationsTransport<T> {
  /** Loaded protobuf definitions */
  private definitions: protoLoader.PackageDefinition;
  /** Map of gRPC path → operation ID */
  private rpcToOperation: Map<string, string> = new Map();
  /** Map of gRPC path → method definition */
  private rpcMethods: Map<string, protoLoader.MethodDefinition<any, any>> = new Map();
  /** Calls and abandoned runs of each client */
  private clients = new GrpcClients(() => this.parameters);
  /** HTTP/2 streams and connections of the calls */
  private sessions = new GrpcSessions({
    grace: () => this.parameters.answeredStreamTimeout,
    maxAnswered: () => this.parameters.maxConcurrentCalls,
    maxConnectionsPerClient: () => this.parameters.maxConnectionsPerClient
  });

  /**
   * Create configuration
   * @param params - raw service parameters
   * @returns the loaded parameters (with the operations include/exclude filter)
   */
  static createConfiguration(params: any = {}): GrpcServiceParameters {
    return new GrpcServiceParameters().load(params);
  }

  /**
   * Get the operations gRPC serves: the filtered ones, without those kept out of the transports (`hidden`) or of
   * this one (`grpc: false`)
   *
   * The generated .proto file and the served methods both come from it: a method that a .proto file names is not served
   * when its operation is not here.
   * @returns filtered map of operation id to definition
   */
  getOperations(): Record<string, OperationDefinition> {
    return Object.fromEntries(
      Object.entries(super.getOperations()).filter(([, operation]) => !operation.hidden && operation.grpc !== false)
    );
  }

  /**
   * Generate a .proto file from the current operation registry.
   *
   * @returns a promise that resolves when the proto file has been written to disk
   */
  @BuildCommand({
    description: "Generate protobuf definition from operations",
    requires: ["rest-domain"]
  })
  async build(): Promise<void> {
    const outPath = this.parameters.protoFile;
    const operations = this.getOperations();
    const app = useApplication();
    const schemas: Record<string, any> = { ...(app.getSchemas?.() || {}) };
    // The schemas of the models are not in `getSchemas()`, which only has the operation ones. A model gets two
    // messages: `<Model>` from its output schema, what the operations return, and `<Model>Input` from its input
    // schema, what they accept. One message from the input schema dropped the output-only fields from every
    // response (creation date, binaries...) and typed the links as the union their input accepts.
    const inputSchemas: Record<string, any> = {};
    const models = app.getModels?.() || {};
    for (const modelId of Object.keys(models)) {
      const modelSchemas = (models[modelId] as any)?.Metadata?.Schemas;
      const outputSchema = modelSchemas?.Output ?? modelSchemas?.Input;
      if (!outputSchema || schemas[modelId]) continue;
      schemas[modelId] = outputSchema;
      if (modelSchemas.Input && modelSchemas.Output) {
        inputSchemas[modelId] = modelSchemas.Input;
      }
    }

    const proto = generateProto(operations, schemas, this.parameters.packageName, inputSchemas);

    // Ensure directory exists
    const dir = dirname(outPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(outPath, proto, "utf-8");
    this.log("INFO", `Generated proto file: ${outPath}`);
    this.log("INFO", `  ${Object.keys(operations).length} operations → ${this.countServices(operations)} services`);
  }

  /**
   * Count unique service prefixes in operations
   * @param operations - map of operation IDs to their definitions
   * @returns the number of distinct gRPC service groups derived from operation prefixes
   */
  private countServices(operations: Record<string, any>): number {
    const prefixes = new Set<string>();
    for (const opId of Object.keys(operations)) {
      const dot = opId.indexOf(".");
      prefixes.add(dot > 0 ? opId.substring(0, dot) : "Default");
    }
    return prefixes.size;
  }

  /**
   * Load the .proto file and map its RPC methods to operations (also callable after registering operations late)
   */
  loadDefinitions(): void {
    const protoFile = this.parameters.protoFile;
    if (!existsSync(protoFile)) {
      useLog("WARN", `Proto file not found: ${this.parameters.protoFile}. Run 'webdac build' to generate it.`);
      return;
    }
    try {
      this.definitions = protoLoader.loadSync(protoFile, {
        keepCase: true,
        longs: String,
        enums: String,
        // A field that was not sent stays absent: its default value would replace the stored one
        defaults: false,
        oneofs: false
      });
      this.rpcToOperation.clear();
      this.rpcMethods.clear();
      this.buildRpcMap();
      useLog(
        "INFO",
        `Loaded gRPC definitions from ${this.parameters.protoFile} — ${this.rpcToOperation.size} RPC methods mapped`
      );
    } catch (err: any) {
      useLog("WARN", `Failed to load proto file: ${err.message}`);
    }
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [
      ...super.getLiveParameters(),
      "abandonedRunTimeout",
      "answeredStreamTimeout",
      "maxAbandonedRuns",
      "maxAbandonedRunsPerClient",
      "maxCallDuration",
      "maxCallsPerClient",
      "maxConcurrentCalls",
      "maxConnectionsPerClient",
      "maxQueuedBytes",
      "maxQueuedMessages",
      "maxStreamDuration",
      "maxStreamsPerClient",
      "requestTimeout",
      "streamIdleTimeout"
    ];
  }

  /**
   * Initialize the gRPC transport: load proto, build RPC map, hook into HTTP/2.
   * @returns a promise resolving to this service instance once initialization is complete
   */
  async init(): Promise<this> {
    await super.init();

    this.loadDefinitions();

    // Plug the gRPC dispatcher into every HttpServer instance in the app.
    // Serving both REST (HTTP/1.1 or TLS+ALPN) and plaintext gRPC (h2c) means
    // configuring two HttpServer services with different protocols; gRPC
    // doesn't care which one — it claims any `application/grpc` request.
    //
    // AsyncLocalStorage doesn't reliably cross HTTP/2 data events, so capture
    // the InstanceStorage here and re-enter it per request.
    const capturedStorage = useInstanceStorage();
    // A service that could not be created stays `undefined` in the map: the others are served without it, as on the
    // other transports
    const services = Object.entries(useCore().getServices());
    const missing = services.filter(([, service]) => !service).map(([name]) => name);
    if (missing.length > 0) {
      this.log("WARN", `Served over gRPC without the operations of the services not created: ${missing.join(", ")}`);
    }
    const servers = services
      .map(([, service]) => service)
      .filter(s => typeof (s as any)?.registerRequestInterceptor === "function");
    if (servers.length === 0) {
      useLog("WARN", "No HttpServer found — gRPC cannot register its interceptor");
      return this;
    }
    const interceptor = (req: IncomingMessage, res: ServerResponse, server: any): boolean => {
      const contentType = (req.headers["content-type"] as string) || "";
      if (!contentType.startsWith("application/grpc")) return false;
      runWithInstanceStorage(capturedStorage, () => {
        this.handleGrpcRequest(req as any, res as any, server).catch(err => {
          useLog("ERROR", "[GrpcService] handler failed:", err);
        });
      });
      return true;
    };
    for (const server of servers) {
      (server as any).registerRequestInterceptor((req: IncomingMessage, res: ServerResponse) =>
        interceptor(req, res, server)
      );
    }

    return this;
  }

  /**
   * Build the mapping from gRPC path → operation ID using the loaded proto definitions.
   */
  private buildRpcMap(): void {
    if (!this.definitions) return;

    const operations = this.getOperations();
    const pkg = this.parameters.packageName;

    // `protoLoader.loadSync` returns a flat map where service entries are plain
    // objects keyed by method name (each method has a `.path`), mixed with
    // top-level message types. Walk both levels so we catch every method.
    const visitMethod = (methodDef: any) => {
      if (!methodDef?.path) return;
      const parts = (methodDef.path as string).split("/").filter(Boolean);
      if (parts.length !== 2) return;
      const [fullService, method] = parts;
      const serviceName = fullService.replace(`${pkg}.`, "").replace(/Service$/, "");
      const opId = `${serviceName}.${method}`;
      if (operations[opId]) {
        this.rpcToOperation.set(methodDef.path, opId);
        this.rpcMethods.set(methodDef.path, this.withJsonMessages(methodDef, operations[opId]));
      }
    };
    for (const def of Object.values(this.definitions)) {
      if (typeof def !== "object" || def === null) continue;
      if ((def as any).path) {
        visitMethod(def);
      } else {
        // Service object — iterate its method members
        for (const inner of Object.values(def)) {
          if (typeof inner === "object" && (inner as any)?.path) visitMethod(inner);
        }
      }
    }
  }

  /**
   * Make a method take and return the JSON objects of its operation
   * @param methodDef - the method, as loaded from the proto file
   * @param operation - the operation it calls
   * @returns the method, converting its messages
   */
  private withJsonMessages(
    methodDef: protoLoader.MethodDefinition<any, any>,
    operation: OperationDefinition
  ): protoLoader.MethodDefinition<any, any> {
    // The messages arrive out of any context
    const app = useApplication();
    const packageName = methodDef.path.slice(1, Math.max(methodDef.path.lastIndexOf("."), 1));
    const resolve = (name: string) =>
      (this.definitions[`${packageName}.${name}`] ?? this.definitions[name])?.type as MessageType | undefined;
    const requestType = methodDef.requestType.type as MessageType;
    const responseType = methodDef.responseType.type as MessageType;
    return {
      ...methodDef,
      requestDeserialize: (buffer: Buffer) => {
        const schema = operation.input === "void" ? undefined : app.getSchema(operation.input);
        const input = fromMessage(methodDef.requestDeserialize(buffer), requestType, resolve, schema);
        applyUpdateMask(input, requestType, resolve, isUpdate(operation));
        return input;
      },
      responseSerialize: (output: any) => methodDef.responseSerialize(toMessage(output, responseType, resolve))
    };
  }

  /**
   * Arm the deadlines of a call: its longest duration (the shorter of the one of the service and the `grpc-timeout` of
   * the client), the time its request message has to arrive, and the check of the client of a silent stream
   * @param req - the HTTP/2 request
   * @param streaming - the streaming mode of the operation
   * @param expire - ends the call with DEADLINE_EXCEEDED
   * @returns `received` and `active` to call when a message is received and when one is received or sent, `clear`
   * once the call is over
   */
  private armDeadlines(
    req: IncomingMessage,
    streaming: string,
    expire: (message: string) => void
  ): { received: () => void; active: () => void; clear: () => void } {
    const { maxCallDuration, maxStreamDuration, requestTimeout, streamIdleTimeout } = this.parameters;
    const timers: { call?: NodeJS.Timeout; request?: NodeJS.Timeout; idle?: NodeJS.Timeout } = {};
    let over = false;
    // The timers never keep the process alive; a delay over 2^31-1 ms would fire at once
    const arm = (delay: number, run: () => void) => setTimeout(run, Math.min(delay, 2 ** 31 - 1)).unref();
    const longest = (streaming === "none" ? maxCallDuration : maxStreamDuration) || Infinity;
    const duration = Math.min(parseGrpcTimeout(req.headers?.["grpc-timeout"]) ?? Infinity, longest);
    if (Number.isFinite(duration)) {
      timers.call = arm(duration, () => expire("Deadline exceeded"));
    }
    if (requestTimeout > 0 && (streaming === "none" || streaming === "server")) {
      timers.request = arm(requestTimeout, () => expire("The request message was not received in time"));
    }
    let activity = 0;
    const checkClient = async () => {
      const before = activity;
      const alive = await this.sessions.isAlive((req as unknown as Http2ServerRequest).stream);
      // A message went through meanwhile: it armed the next check
      if (over || activity !== before) return;
      if (alive) active();
      else expire("The client of the silent stream does not answer");
    };
    const active = () => {
      activity++;
      clearTimeout(timers.idle);
      if (streamIdleTimeout > 0 && streaming !== "none" && !over) {
        timers.idle = arm(streamIdleTimeout, checkClient);
      }
    };
    active();
    return {
      received: () => clearTimeout(timers.request),
      active,
      clear: () => {
        over = true;
        Object.values(timers).forEach(timer => clearTimeout(timer));
      }
    };
  }

  /**
   * Handle an incoming gRPC request: one path for the four modes. Incoming messages feed the operation (as its
   * input, or as the stream in `operationInputStream`), streamed output is sent as it is produced.
   *
   * Called by the HttpServer when content-type is application/grpc.
   *
   * @param req - HTTP/2 request carrying the gRPC method path and framed message body
   * @param res - HTTP/2 response used to write gRPC frames and trailers
   * @param server - the HttpServer that received the request, it extracts the client certificate
   * @param server.extractClientCertificate - client certificate of the request
   * @param server.resolveClientIp - client address of the request, for the trace
   * @param server.isProxyTrusted - tells whether an address is a trusted proxy; without it no proxy is trusted
   * @returns a promise that resolves when the response has been fully sent
   */
  async handleGrpcRequest(
    req: IncomingMessage,
    res: ServerResponse,
    server?: {
      extractClientCertificate?(req: IncomingMessage): ClientCertificate | undefined;
      resolveClientIp?(req: IncomingMessage): string | undefined;
      isProxyTrusted?(ip: string | undefined): boolean;
    }
  ): Promise<void> {
    const grpcPath = req.url ?? "";
    const known = this.rpcToOperation.has(grpcPath) && this.rpcMethods.has(grpcPath);
    let clientIp: string | undefined;
    try {
      clientIp = server?.resolveClientIp?.(req);
    } catch {
      // the client address is only informative
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers ?? {}).filter(([key]) => !key.startsWith(":"))
    ) as Record<string, string | string[] | undefined>;
    await traceRequest(
      {
        protocol: "grpc",
        method: "POST",
        // Only registered methods keep their path: a caller must not inflate the metric cardinality
        path: known ? grpcPath : "/_OTHER/_OTHER",
        scheme: requestConnection(req).scheme,
        protocolVersion: "2",
        headers,
        clientIp
      },
      handle => this.serveGrpcRequest(req, res, server, handle)
    );
  }

  /**
   * Serve a gRPC call, reporting its status to the trace until the trailers are sent
   * @param req - HTTP/2 request
   * @param res - HTTP/2 response
   * @param server - the HttpServer that received the request
   * @param server.extractClientCertificate - client certificate of the request
   * @param server.isProxyTrusted - tells whether an address is a trusted proxy
   * @param handle - the trace of the call
   * @returns a promise that resolves when the response has been fully sent
   */
  private async serveGrpcRequest(
    req: IncomingMessage,
    res: ServerResponse,
    server:
      | {
          extractClientCertificate?(req: IncomingMessage): ClientCertificate | undefined;
          isProxyTrusted?(ip: string | undefined): boolean;
        }
      | undefined,
    handle: RequestTraceHandle
  ): Promise<void> {
    const setStatus = (code: number) => {
      try {
        handle.setStatus(code);
      } catch {
        // the tracer never breaks the response
      }
    };
    const grpcPath = req.url ?? "";
    const opId = this.rpcToOperation.get(grpcPath);
    const methodDef = this.rpcMethods.get(grpcPath);

    const { stream } = req as unknown as Http2ServerRequest;
    const { peer } = requestConnection(req);
    const answered = this.sessions.track(
      stream,
      server?.isProxyTrusted?.(peer) ? undefined : addressClient(normalizeIp(peer))
    );
    const refuse = (status: number, message: string) => {
      setStatus(status);
      // Without writeHead(): the status must be in the only headers of the response, the ones that end it
      res.setHeader("content-type", "application/grpc");
      res.setHeader("grpc-status", String(status));
      res.setHeader("grpc-message", encodeStatusMessage(message));
      res.end();
      answered();
    };
    if (!opId || !methodDef) {
      return refuse(GrpcStatus.UNIMPLEMENTED, `Method not found: ${grpcPath}`);
    }
    let httpContext: HttpContext;
    try {
      // Host, scheme and client address by the rule of the HTTP server: the connection, a trusted proxy excepted
      httpContext = createHttpContext(req, server);
    } catch (err) {
      if (WebdaError.getErrorStatus(err) === 421) {
        // The client certificate must be presented again: another connection does it
        return refuse(GrpcStatus.UNAVAILABLE, "Connect again");
      }
      // A malformed host, or a header only a proxy may set from an untrusted source
      return refuse(GrpcStatus.PERMISSION_DENIED, "Forbidden");
    }
    const place = this.clients.arrive(addressClient(httpContext.getClientIp()), opId);
    if (!place) {
      return refuse(GrpcStatus.RESOURCE_EXHAUSTED, "Too many calls in progress");
    }
    // The place is given back when the call ends, whatever its operation still does: it may never resume
    res.on("close", place.leave);
    try {
      await this.serveCall(req, res, httpContext, opId, methodDef, place, code => {
        setStatus(code);
        place.leave();
        // Once the response is ended
        queueMicrotask(answered);
      });
    } finally {
      place.end();
    }
  }

  /**
   * Serve an accepted gRPC call
   * @param req - HTTP/2 request
   * @param res - HTTP/2 response
   * @param httpContext - the request line, metadata and origin of the call
   * @param opId - the operation the method stands for
   * @param methodDef - the method definition
   * @param place - the place of the call, given to its user once the session is loaded
   * @param setStatus - told the status of the call when it is answered
   * @returns a promise that resolves when the operation is over
   */
  private async serveCall(
    req: IncomingMessage,
    res: ServerResponse,
    httpContext: HttpContext,
    opId: string,
    methodDef: protoLoader.MethodDefinition<any, any>,
    place: CallPlace,
    setStatus: (code: number) => void
  ): Promise<void> {
    const stream = new GrpcStream(req, res, methodDef);
    // The messages are neither received nor decoded before the caller is authorized
    req.pause?.();
    stream.onStatus(setStatus);
    const streaming = getOperationStreaming(this.getOperations()[opId]);
    const streamed = streaming === "client" || streaming === "bidi";
    const ctx = new GrpcOperationContext(httpContext, stream, res);
    const input = new AsyncQueue<unknown>({
      flow: queueFlow(
        this.parameters.maxQueuedMessages,
        this.parameters.maxQueuedBytes,
        () => req.pause?.(),
        () => req.resume?.()
      )
    });
    // What a client sent before a streamed operation starts is not held against it
    let consumed = !streamed;
    const isOver = () =>
      !input.paused &&
      (input.pendingBytes > this.parameters.maxQueuedBytes || input.pending > this.parameters.maxQueuedMessages);
    const checkQueue = () => {
      if (isOver() && !finished()) {
        const bytes = input.pendingBytes > this.parameters.maxQueuedBytes;
        // The operation does not keep up: stop it rather than buffering without limit
        stream.sendError(GrpcStatus.RESOURCE_EXHAUSTED, bytes ? "Too many queued bytes" : "Too many queued messages");
        ctx.cancel();
        input.fail(new WebdaError.OperationCancelledError(), true);
      }
    };
    // The messages of a packet come all at once: an operation that keeps up reads them before this runs
    let checking = false;
    const scheduleCheck = () => {
      if (checking || !isOver()) return;
      checking = true;
      setImmediate(() => {
        checking = false;
        checkQueue();
      });
    };
    const deadlines = this.armDeadlines(req, streaming, message => {
      if (finished()) return;
      stream.sendError(GrpcStatus.DEADLINE_EXCEEDED, message);
      ctx.cancel();
      input.fail(new WebdaError.OperationCancelledError(), true);
    });
    stream.onSend(deadlines.active);
    // Handlers first: data may arrive while the session loads
    stream.onMessage((message, size) => {
      deadlines.received();
      deadlines.active();
      input.push(message, size);
      if (consumed) scheduleCheck();
    });
    stream.onEnd(async () => {
      deadlines.received();
      if (streamed) {
        await new Promise(resolve => setTimeout(resolve, RESET_AFTER_END_DELAY));
        for (let turn = 0; turn < RESET_AFTER_END_TURNS; turn++) {
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      // Does nothing when a reset failed it meanwhile
      input.end();
    });
    stream.onCancel(() => {
      ctx.cancel();
      // The operation must not take what it received for the whole input
      input.fail(new WebdaError.OperationCancelledError());
    });
    // Whatever ends the response (client gone, or the stream failing on a bad frame): stop the operation
    res.on("close", () => {
      ctx.cancel();
      input.fail(new WebdaError.OperationCancelledError());
    });
    // The stream may fail itself (bad frame, ...): it then ends the response, nothing more must be written
    const finished = () => ctx.isCancelled || (res as any).writableEnded;

    try {
      await ctx.init();
      if (finished()) return;
      const user = ctx.getCurrentUserId();
      if (user) this.sessions.claim((req as unknown as Http2ServerRequest).stream, `user:${user}`);
      const refusal = place.admit(
        user ? `user:${user}` : addressClient(httpContext.getClientIp()),
        streaming !== "none"
      );
      if (refusal) {
        stream.sendError(GrpcStatus.RESOURCE_EXHAUSTED, refusal);
        return;
      }
      const allowed = await runWithContext(ctx, async () => {
        try {
          emitCoreEvent("Webda.Request", { context: ctx });
        } catch {
          // listener error
        }
        return useRouter().checkRequest(ctx);
      });
      if (!allowed) {
        if (!finished()) stream.sendError(GrpcStatus.PERMISSION_DENIED, "Forbidden");
        return;
      }
      if (streamed) {
        ctx.setExtension("operationInputStream", input);
      } else {
        // Whoever reads the input first receives the message: an authorizer may, before the operation
        ctx.setMessageSource(async () => {
          req.resume?.();
          const first = await input.next();
          if (first.done && !finished()) {
            // Also how some clients start a reset
            stream.sendError(GrpcStatus.UNIMPLEMENTED, "The call has no request message");
          }
          if (first.done) throw new WebdaError.OperationCancelledError();
          return first.value;
        });
      }
      if (finished()) return;
      const run = () =>
        callOperation(ctx, opId, {
          prepareInput: async () => {
            req.resume?.();
            if (streamed) {
              // Only wait for what the client already sent
              await new Promise(resolve => setImmediate(resolve));
              setImmediate(() => {
                consumed = true;
                checkQueue();
              });
            } else {
              await ctx.getRawInput();
            }
            // The message is refused or the client gone: never run the operation without the input it was sent
            if (finished()) throw new WebdaError.OperationCancelledError();
          }
        });
      await (streaming === "none" ? run() : whileSessionLives(ctx, run));
      if (finished()) return;
      if (ctx.getExtension("operationStreaming")) {
        stream.end(GrpcStatus.OK);
      } else {
        stream.sendUnary(this.unaryResponse(ctx.getOutput()));
      }
    } catch (err: any) {
      if (finished()) return;
      if (err instanceof WebdaError.OperationCancelledError) {
        // Raised by the operation itself while the client is still there
        stream.sendError(GrpcStatus.CANCELLED, err.message || "Operation cancelled");
        return;
      }
      // The operation may still be waiting for a message, when its caller lost its session or its rights
      input.fail(new WebdaError.OperationCancelledError(), true);
      // The server is too busy, or cannot check the session: not an error of the operation
      const unavailable = err instanceof InputTimeout || err instanceof WebdaError.SessionUnverified;
      if (!unavailable && (WebdaError.getErrorStatus(err) ?? 500) >= 500)
        useLog("ERROR", `[gRPC ${opId}] handler threw:`, err);
      // Only client errors (4xx) and an unavailable server carry their message: anything else may leak internals
      const visible = unavailable || WebdaError.isClientError(err);
      stream.sendError(this.errorToGrpcStatus(err), visible ? err.message || "Bad request" : "Internal server error");
    } finally {
      deadlines.clear();
      // Drain what a refused caller sent, so the call can end
      req.resume?.();
    }
  }

  /**
   * The unary response for an operation output (a plain string/number is wrapped as `{ value }`)
   * @param output - the context output
   * @returns the response message
   */
  private unaryResponse(output: string | undefined): Record<string, unknown> {
    if (output === undefined || output === null || output === "") return {};
    try {
      return toGrpcMessage(JSON.parse(output));
    } catch {
      return { value: output };
    }
  }

  /**
   * Map a Webda error to a gRPC status code.
   * @param err - the error thrown by a Webda operation, expected to have a getResponseCode method
   * @returns the corresponding gRPC status code integer
   */
  private errorToGrpcStatus(err: any): number {
    if (err instanceof InputTimeout) return GrpcStatus.UNAVAILABLE;
    const code = WebdaError.getErrorStatus(err);
    switch (code) {
      case 400:
        return GrpcStatus.INVALID_ARGUMENT;
      case 401:
        return GrpcStatus.UNAUTHENTICATED;
      case 403:
        return GrpcStatus.PERMISSION_DENIED;
      case 404:
        return GrpcStatus.NOT_FOUND;
      case 409:
        return GrpcStatus.ALREADY_EXISTS;
      case 429:
        return GrpcStatus.RESOURCE_EXHAUSTED;
      case 503:
        return GrpcStatus.UNAVAILABLE;
      default:
        return GrpcStatus.INTERNAL;
    }
  }

  /**
   * No-op — gRPC operations are exposed via the proto definition, not individual routes.
   * @param _operationId - the operation ID (unused; routing is handled by the proto definition)
   * @param _definition - the operation definition (unused)
   * @returns void
   */
  exposeOperation(_operationId: string, _definition: OperationDefinition): void {
    // gRPC doesn't register routes individually — handled by proto definition
  }
}
