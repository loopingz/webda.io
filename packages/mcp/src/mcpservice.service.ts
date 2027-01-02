import {
  WebdaError,
  Command,
  OperationsTransport,
  OperationsTransportParameters,
  OperationDefinition,
  Session,
  useApplication,
  requestHost,
  type RequestHeaders,
  useService,
  watchSession,
  WebContext,
  ServiceParameters
} from "@webda/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { AsyncResource } from "node:async_hooks";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { isInitializeRequest, isJSONRPCRequest, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { useLog } from "@webda/workout";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { McpAuthenticator, SessionAuthenticator } from "./auth.js";
import { jsonRpcError, jsonRpcErrorResponse, toRequest, writeResponse } from "./bridge.js";
import { RunningCalls, type Caller } from "./calls.js";
import { sessionContext, type McpRequestInfo } from "./invoke.js";
import { ResourceRegistry } from "./resources.js";
import { challengeScope, createMcpServer, INSUFFICIENT_SCOPE, reportRefusal, toolAccess } from "./server.js";
import { McpSessionEntry, McpSessionManager } from "./sessions.js";
import { operationsFingerprint, ToolRegistry } from "./tools.js";

/**
 * Parameters for the MCP transport
 */
export class McpServiceParameters extends OperationsTransportParameters {
  /**
   * HTTP endpoint; false disables HTTP (stdio only)
   * @default "/mcp"
   */
  url: string | false;
  /**
   * Models exposed as resources (short ids or "*"); false disables resources
   * @default {"models":["*"]}
   */
  resources:
    | false
    | {
        /**
         * Models exposed as resources
         * @default ["*"]
         */
        models: string[];
      };
  /**
   * Seconds of inactivity before an MCP session is evicted
   * @default 1800
   */
  sessionTimeout: number;
  /**
   * Extra Origin values accepted besides the request's own origin
   * @default []
   */
  allowedOrigins: string[];
  /**
   * Hostnames (any port) accepted in the request Host, against DNS rebinding;
   * "*" disables the check
   * @default ["localhost","127.0.0.1","::1"]
   */
  allowedHosts: string[];
  /**
   * Maximum number of concurrent MCP HTTP sessions; at the limit the least
   * recently used session is closed to make room for a new one
   * @default 1000
   */
  maxSessions: number;
  /**
   * Larger tool/resource outputs are truncated, and a streaming operation is stopped
   * @default 1048576
   */
  maxOutputBytes: number;
  /**
   * Maximum number of operations (tool calls and resource reads) running at the same time
   * for one MCP session
   * @default 16
   */
  maxSessionCalls: number;
  /**
   * Maximum number of operations running at the same time for one user, whatever its sessions, or
   * for the anonymous callers of one network (an IPv4 address or an IPv6 /64)
   * @default 25
   */
  maxCallerCalls: number;
  /**
   * Seconds after which an operation that was stopped but still runs only counts for its caller,
   * and that a client has to read each 64 KB of its answer before it is disconnected
   * @default 30
   */
  abandonDelay: number;
  /**
   * Maximum number of operations running at the same time for all the anonymous callers together
   * @default 100
   */
  maxAnonymousCalls: number;
  /**
   * Server name announced to clients (defaults to the application package name)
   */
  serverName?: string;
  /**
   * Server version announced to clients (defaults to the application package version)
   */
  serverVersion?: string;
  /**
   * stdio defaults
   * @default {}
   */
  stdio: {
    /**
     * Default user for `webda mcp`
     */
    user?: string;
  };
  /**
   * Name of a service implementing McpAuthenticator; default uses the Webda session
   */
  authenticator?: string;
  /**
   * List the tools the token scope does not cover in tools/list; calling them still
   * answers insufficient_scope so the client can ask for a wider grant
   * @default false
   */
  listOutOfScopeTools: boolean;
  /**
   * Request headers passed to the operations a tool call or resource read runs, which see
   * them through `getHttpContext()` (only these headers, on the MCP request's host and path):
   * for per-request credentials besides the bearer token. `authorization` and `cookie` are
   * never forwarded. Over stdio nothing is.
   * @default []
   */
  forwardHeaders: string[];

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this with defaults applied
   */
  load(params: any = {}): this {
    super.load(params);
    if (this.resources) {
      this.resources ??= { models: ["*"] };
      this.resources.models ??= ["*"];
    }
    return this;
  }
}

/**
 * The HTTP connection that waits for the answer of a call
 */
interface McpConnection extends Omit<Caller, "userId"> {
  /**
   * Aborted when the client leaves before the end of the answer
   */
  left: AbortSignal;
  /**
   * Called when the client cancels a call: nothing more is written, unless other requests wait for their answer
   */
  cancel: () => void;
}

/**
 * Reserve stdout for the MCP protocol: every other write to `stdout` (log lines,
 * whatever `--log-stream` says, unpatched console calls, third-party output) is
 * sent to `stderr`, and the returned stream writes to the real stdout.
 * @param stdout - stream carrying protocol frames
 * @param stderr - stream receiving everything else
 * @returns the protocol stream and a function restoring stdout
 */
export function reserveStdout(
  stdout: NodeJS.WritableStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr
): { protocol: Writable; restore: () => void } {
  const original = stdout.write;
  const write = original.bind(stdout) as (chunk: any, encoding?: any) => boolean;
  const protocol = new Writable({
    /**
     * Write operation
     * @param chunk - the chunk
     * @param encoding - the encoding
     * @param callback - the callback
     */
    write(chunk, encoding, callback) {
      if (write(chunk, encoding)) {
        callback();
      } else {
        stdout.once("drain", () => callback());
      }
    }
  });
  stdout.write = stderr.write.bind(stderr) as any;
  return {
    protocol,
    restore: () => {
      stdout.write = original;
    }
  };
}

/**
 * MCP transport: exposes operations as Model Context Protocol tools and
 * models as resources, over Streamable HTTP (a Webda route) and stdio (`webda mcp`).
 *
 * @WebdaModda
 */
export class McpService<T extends McpServiceParameters = McpServiceParameters> extends OperationsTransport<T> {
  /**
   * Tools
   */
  protected tools: ToolRegistry;
  /**
   * Resource registry
   */
  protected resourceRegistry?: ResourceRegistry;
  /**
   * Sessions
   */
  protected sessions: McpSessionManager;
  /**
   * Running calls
   */
  protected calls: RunningCalls;
  /**
   * Fingerprint
   */
  protected fingerprint: string = "";
  /**
   * Authenticator
   */
  protected authenticator: McpAuthenticator;
  /**
   * Evict timer
   */
  protected evictTimer?: NodeJS.Timeout;
  /**
   * Stdio servers
   */
  protected stdioServers: Server[] = [];

  /**
   * Build typed parameters with defaults. Application replaces this with the
   * webda.module.json `Configuration` class (the same McpServiceParameters);
   * it is defined here so the service also works when registered by hand.
   * @param params - raw parameters
   * @returns typed parameters
   */
  static createConfiguration(params: any = {}): McpServiceParameters {
    return new McpServiceParameters().load(params);
  }

  /**
   * Tools are built in bulk by refreshRegistries
   * @param _operationId - unused
   * @param _definition - unused
   */
  exposeOperation(_operationId: string, _definition: OperationDefinition): void {}

  /**
   * Resolve operation
   * @returns this once the authenticator is resolved
   */
  resolve(): this {
    super.resolve();
    if (this.parameters.authenticator) {
      const service = useService(this.parameters.authenticator as any) as unknown as McpAuthenticator;
      if (typeof service?.authenticate !== "function") {
        throw new WebdaError.CodeError(
          "MCP_ERROR",
          `MCP authenticator '${this.parameters.authenticator}' must implement authenticate(ctx)`
        );
      }
      this.authenticator = service;
      if (typeof this.parameters.url === "string") {
        (service as any).bindResource?.(this.parameters.url);
      }
    } else {
      this.authenticator = new SessionAuthenticator();
    }
    return this;
  }

  /**
   * @override
   */
  protected initTransport(): void {
    // What is served follows the parameters afterwards: these operations are not kept from the start
    ServiceParameters.untracked(() => super.initTransport());
  }

  /**
   * Build registries, mount the HTTP route and start session eviction
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    const resolve = (name: string) => {
      try {
        return useApplication().getSchema(name) as any;
      } catch {
        return undefined;
      }
    };
    this.tools = new ToolRegistry(resolve);
    this.resourceRegistry = this.parameters.resources
      ? new ResourceRegistry(this.parameters.resources.models)
      : undefined;
    await this.sessions?.closeAll();
    this.sessions = new McpSessionManager(() => this.parameters.sessionTimeout * 1000);
    const { parameters } = this;
    this.calls = new RunningCalls({
      // Read at each call: they follow the configuration
      /**
       * Limit of a session
       * @returns the number of calls
       */
      get session() {
        return parameters.maxSessionCalls;
      },
      /**
       * Limit of a user, or of an address
       * @returns the number of calls
       */
      get caller() {
        return parameters.maxCallerCalls;
      },
      /**
       * Limit of all the calls without user
       * @returns the number of calls
       */
      get anonymous() {
        return parameters.maxAnonymousCalls;
      },
      /**
       * Time left to an operation that goes on without its client
       * @returns the milliseconds
       */
      get abandonDelay() {
        return parameters.abandonDelay * 1000;
      }
    });
    // The tools and the resources follow the operations of the parameters, open sessions are told
    this.parameters.with(() => this.checkForChanges());
    if (this.parameters.url !== false) {
      this.addRoute(this.parameters.url, ["GET", "POST", "DELETE"], this.handleHttp, { hidden: true } as any);
    }
    clearInterval(this.evictTimer);
    this.evictTimer = setInterval(() => void this.sessions.evictIdle(), 60_000);
    this.evictTimer.unref();
    return this;
  }

  /**
   * Rebuild tool and resource registries when operations changed
   * @returns true when they were rebuilt
   */
  refreshRegistries(): boolean {
    const ops = this.getOperations();
    const fingerprint = operationsFingerprint(ops);
    if (fingerprint === this.fingerprint) {
      return false;
    }
    this.fingerprint = fingerprint;
    this.tools.build(ops);
    this.resourceRegistry?.build(ops);
    return true;
  }

  /**
   * Detect runtime operation registration and notify open sessions
   */
  checkForChanges(): void {
    if (!this.refreshRegistries()) {
      return;
    }
    const servers = [...this.sessions.all().map(e => e.server), ...this.stdioServers];
    for (const server of servers) {
      server.sendToolListChanged().catch(err => useLog("DEBUG", "tools/list_changed not delivered", err));
    }
  }

  /**
   * Create server
   * @param getSession - caller session resolution
   * @param getRequest - the request of a call reduced to its forwarded headers (none over stdio)
   * @param getConnection - the connection of a call (none over stdio)
   * @returns a new SDK server over this service's registries
   */
  createServer(
    getSession: (extra: { authInfo?: AuthInfo }) => Session,
    getRequest?: (extra: { authInfo?: AuthInfo }) => McpRequestInfo | undefined,
    getConnection?: (extra: { authInfo?: AuthInfo }) => McpConnection | undefined
  ): Server {
    const mcpSession = {};
    const { parameters } = this;
    const pkg = useApplication().getPackageDescription?.() || ({} as any);
    return createMcpServer({
      info: {
        name: this.parameters.serverName ?? pkg.name ?? "webda",
        version: this.parameters.serverVersion ?? pkg.version ?? "0.0.0"
      },
      tools: this.tools,
      resources: this.resourceRegistry,
      // Read at each request: an open session follows the configuration
      /**
       * Limit of an answer
       * @returns the number of bytes
       */
      get maxOutputBytes() {
        return parameters.maxOutputBytes;
      },
      /**
       * Whether the tools out of the scope of the token are listed
       * @returns true to list them
       */
      get listOutOfScopeTools() {
        return parameters.listOutOfScopeTools;
      },
      getSession,
      getRequest,
      getSignal: extra => getConnection?.(extra)?.left,
      getCaller: getConnection,
      onCancel: extra => getConnection?.(extra)?.cancel(),
      startCall: (caller, operationId, signal) => this.calls.start(mcpSession, caller, operationId, signal),
      beforeRequest: () => this.checkForChanges()
    });
  }

  /**
   * Return the operation behind the tool, undefined for an unknown tool
   * @param name - tool name
   * @returns the operation behind the tool, undefined for an unknown tool
   */
  protected toolOperation(name: string): string | undefined {
    return this.tools.get(name)?.operationId;
  }

  /**
   * Refuse a single tools/call whose tool the token scope does not cover with an HTTP 403
   * `insufficient_scope` challenge: the SDK transport would answer its JSON-RPC error with HTTP 200.
   * Requests the transport refuses (Origin, protocol version) are left to it.
   * @param ctx - the request context
   * @param entry - MCP session of the request
   * @param session - caller session
   * @param message - parsed request body
   * @returns true when the request was answered
   */
  protected async challengeOutOfScope(
    ctx: WebContext,
    entry: McpSessionEntry,
    session: Session,
    message: unknown
  ): Promise<boolean> {
    if (!isJSONRPCRequest(message) || message.method !== "tools/call") {
      return false;
    }
    const http = ctx.getHttpContext();
    const origin = http.getUniqueHeader("origin");
    if (origin && entry.allowedOrigins && !entry.allowedOrigins.includes(origin)) {
      return false;
    }
    const version = http.getHeaders()["mcp-protocol-version"];
    if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(String(version))) {
      return false;
    }
    const name = (message.params as any)?.name;
    const operationId = typeof name === "string" ? this.toolOperation(name) : undefined;
    const context = sessionContext(session, this.forwardedRequest(ctx));
    if (!operationId || (await toolAccess(context, operationId)) !== "out_of_scope") {
      return false;
    }
    // Answered here: the call does not reach the server that reports the refusals
    await reportRefusal(context, operationId);
    const scope = challengeScope(session, operationId);
    const metadata = this.authenticator.resourceMetadataUrl?.(ctx);
    jsonRpcErrorResponse(
      ctx,
      403,
      { code: INSUFFICIENT_SCOPE, message: "insufficient_scope", data: { error: "insufficient_scope", scope } },
      message.id,
      {
        "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"${
          metadata ? `, resource_metadata="${metadata}"` : ""
        }`
      }
    );
    return true;
  }

  /**
   * Origin (protocol + host[:port]) of a request, from the `x-forwarded-host` header
   * when present (HttpServer rejects forwarded headers from untrusted sources) or
   * the `host` header. Parsed here rather than via HttpContext.getAbsoluteUrl,
   * which cannot represent IPv6 literals like `[::1]:18080`.
   * @param ctx - the request context
   * @returns the parsed origin, or undefined when the host is missing or invalid
   */
  protected requestOrigin(ctx: WebContext): URL | undefined {
    const http = ctx.getHttpContext();
    const host = requestHost(http.getHeaders() as RequestHeaders);
    // a Host header is only host[:port]: reject anything that smuggles a path, credentials, etc.
    if (!host || /[/\\@?#\s]/.test(host)) {
      return undefined;
    }
    try {
      return new URL(`${http.getProtocol() || "http:"}//${host}`);
    } catch {
      return undefined;
    }
  }

  /**
   * DNS-rebinding guard: the request hostname must be in allowedHosts
   * @param ctx - the request context
   * @returns true when the host is accepted
   */
  protected isHostAllowed(ctx: WebContext): boolean {
    const allowed = this.parameters.allowedHosts;
    if (allowed.includes("*")) {
      return true;
    }
    const origin = this.requestOrigin(ctx);
    if (!origin) {
      return false;
    }
    const hostname = origin.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    return allowed.some(h => h.replace(/^\[(.*)\]$/, "$1").toLowerCase() === hostname);
  }

  /**
   * The request as operations may see it: its host and path, the client address the HTTP server
   * resolved, and only the allowlisted headers (`forwardHeaders`)
   * @param ctx - the MCP HTTP request
   * @returns the reduced request
   */
  protected forwardedRequest(ctx: WebContext): McpRequestInfo {
    const names = this.parameters.forwardHeaders
      .map(h => h.toLowerCase())
      .filter(h => h !== "authorization" && h !== "cookie");
    const http = ctx.getHttpContext();
    const headers: Record<string, string> = {};
    for (const name of names) {
      const value = http.getHeader(name);
      // the last value, as getUniqueHeader reads it (without its pop)
      const last = Array.isArray(value) ? value[value.length - 1] : value;
      if (typeof last === "string") {
        headers[name] = last;
      }
    }
    return {
      hostname: http.getHostName(),
      protocol: http.getProtocol() === "https:" ? "https" : "http",
      port: http.getPort(),
      uri: http.getRelativeUri(),
      headers,
      clientIp: http.getClientIp()
    };
  }

  /**
   * Handle GET/POST/DELETE on the MCP endpoint
   * @param ctx - the request context
   */
  async handleHttp(ctx: WebContext): Promise<void> {
    const http = ctx.getHttpContext();
    const origin = this.requestOrigin(ctx);
    if (!this.isHostAllowed(ctx)) {
      jsonRpcError(ctx, 403, -32000, "Host not allowed");
      return;
    }
    const session = await this.authenticator.authenticate(ctx);
    const userId: string | undefined = (session as any)?.userId;
    const body = http.getMethod() === "POST" ? await ctx.getRawInputAsString() : undefined;
    let parsedBody: unknown;
    if (body) {
      try {
        parsedBody = JSON.parse(body);
      } catch {
        // left undefined: the SDK transport parses the raw body and answers with a parse error
      }
    }
    const sessionId = http.getUniqueHeader("mcp-session-id");
    let entry: McpSessionEntry | undefined;
    let newlyCreated = false;
    if (sessionId) {
      entry = this.sessions.get(sessionId);
      if (!entry) {
        jsonRpcError(ctx, 404, -32001, "Session not found");
        return;
      }
      if (entry.userId !== userId) {
        jsonRpcError(ctx, 403, -32000, "Session belongs to another user");
        return;
      }
    } else {
      const initializing =
        http.getMethod() === "POST" &&
        parsedBody !== undefined &&
        (Array.isArray(parsedBody) ? parsedBody.some(m => isInitializeRequest(m)) : isInitializeRequest(parsedBody));
      if (!initializing) {
        if (http.getMethod() === "POST" && parsedBody === undefined) {
          jsonRpcError(ctx, 400, -32700, "Parse error: Invalid JSON");
        } else {
          jsonRpcError(ctx, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
        }
        return;
      }
      // At the cap, make room by evicting the least recently used session without letting anonymous
      // callers evict authenticated users' sessions
      while (this.sessions.all().length >= Math.max(1, this.parameters.maxSessions)) {
        const evicted = await this.sessions.evictOldest(Boolean(userId));
        if (!evicted) {
          jsonRpcError(ctx, 429, -32000, "MCP session limit reached");
          return;
        }
        useLog("INFO", "MCP session limit reached, evicted least recently used session", evicted);
      }
      entry = await this.createHttpSession(ctx, userId, origin);
      newlyCreated = true;
    }
    this.checkForChanges();
    entry.allowedOrigins!.splice(0, Infinity, ...this.getAllowedOrigins(entry.origin));
    if (await this.challengeOutOfScope(ctx, entry, session, parsedBody)) {
      return;
    }
    const bearer = (http.getUniqueHeader("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const left = new AbortController();
    let deliver: () => void;
    const delivered = new Promise<void>(resolve => (deliver = resolve));
    const over = new AbortController();
    const connection: McpConnection = {
      left: left.signal,
      delivered,
      address: http.getClientIp(),
      cancel: () => {
        if (!Array.isArray(parsedBody)) over.abort();
      }
    };
    const authInfo: AuthInfo = {
      token: bearer,
      clientId: session?.clientId ?? userId ?? "anonymous",
      scopes: session?.scopes ?? [],
      extra: { session, request: this.forwardedRequest(ctx), connection }
    };
    const stallDelay = this.parameters.abandonDelay * 1000;
    const isStream = http.getMethod() === "GET";
    // Known with its client certificate, for the calls of this request too: they answer the end of their session
    const stop = watchSession({ getSession: () => session, getHttpContext: () => http }, () => {
      if (isStream) over.abort();
    });
    try {
      const response = await (entry.transport as WebStandardStreamableHTTPServerTransport).handleRequest(
        toRequest(ctx, body, origin),
        {
          parsedBody,
          authInfo
        }
      );
      if (response.ok) this.sessions.touch(entry);
      // Sessions cannot be resumed: an answer has nowhere to go once this connection is closed. A stream has the
      // notifications of the MCP session, and is open until the client leaves
      const onLeave = isStream ? undefined : () => left.abort();
      await writeResponse(ctx, response, { signal: over.signal, onLeave, stallDelay });
    } finally {
      stop();
      deliver!();
      if (newlyCreated && !entry.id) {
        await Promise.allSettled([entry.transport.close(), entry.server.close()]);
      }
    }
  }

  /**
   * Get the origins that a session accepts
   * @param origin - the origin of the endpoint for the client of the session
   * @returns this origin, and the ones of `allowedOrigins`: never an empty list
   */
  protected getAllowedOrigins(origin?: string): string[] {
    const origins = [...(origin ? [origin] : []), ...this.parameters.allowedOrigins];
    // The SDK reads an empty list as any origin: no Origin header has an empty value
    return origins.length ? origins : [""];
  }

  /**
   * Create an SDK server + transport pair for a new MCP session
   * @param ctx - the initializing request
   * @param userId - caller user id
   * @param requestOrigin - origin of the request (see requestOrigin)
   * @returns the (not yet registered) session entry; it registers on initialize
   */
  protected async createHttpSession(
    ctx: WebContext,
    userId: string | undefined,
    requestOrigin: URL | undefined = this.requestOrigin(ctx)
  ): Promise<McpSessionEntry> {
    const origin = requestOrigin?.origin;
    const allowedOrigins = this.getAllowedOrigins(origin);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedOrigins,
      onsessioninitialized: id => {
        entry.id = id;
        this.sessions.add(entry);
      },
      onsessionclosed: id => this.sessions.remove(id)
    });
    const entry: McpSessionEntry = {
      id: "",
      userId,
      lastSeen: Date.now(),
      origin,
      allowedOrigins,
      transport,
      server: this.createServer(
        extra => extra.authInfo?.extra?.session as Session,
        extra => extra.authInfo?.extra?.request as McpRequestInfo | undefined,
        extra => extra.authInfo?.extra?.connection as McpConnection | undefined
      )
    };
    await entry.server.connect(transport);
    return entry;
  }

  /**
   * Serve the MCP tools over stdio until stdin closes
   *
   * Anyone able to start this command acts with `user`'s permissions
   * (or anonymous permissions when no user is given).
   *
   * @param user - user id whose permissions apply
   */
  @Command("mcp", { description: "Serve operations as MCP tools over stdio", requires: ["mcp"] })
  async mcp(user: string = ""): Promise<void> {
    // stdout carries only protocol frames: logging goes to stderr regardless of --log-stream
    const { protocol, restore } = reserveStdout();
    try {
      const server = await this.serveStdio(
        new StdioServerTransport(process.stdin, protocol),
        user || this.parameters.stdio.user
      );
      await new Promise<void>(resolve => {
        server.onclose = () => resolve();
        process.stdin.once("end", () => void server.close());
      });
    } finally {
      restore();
    }
  }

  /**
   * Connect a new MCP server to a transport, acting as `user`
   * @param transport - stdio (or any) transport
   * @param user - user id whose permissions apply; anonymous when empty
   * @returns the connected server
   */
  async serveStdio(transport: Transport, user?: string): Promise<Server> {
    const session = new Session();
    if (user) {
      session.login(user, user);
      // Set by the configuration: nobody logged in
      delete session.authAt;
    }
    const server = this.createServer(() => session);
    this.stdioServers.push(server);
    await server.connect(transport);
    // Stream events (stdin) fire outside the instance storage: rebind the handlers to the current async context
    if (transport.onmessage) {
      transport.onmessage = AsyncResource.bind(transport.onmessage);
    }
    return server;
  }

  /**
   * Stop eviction and close every MCP session
   */
  async stop(): Promise<void> {
    clearInterval(this.evictTimer);
    await this.sessions?.closeAll();
    await Promise.all(this.stdioServers.map(s => s.close().catch(() => {})));
    this.stdioServers = [];
    await super.stop();
  }
}
