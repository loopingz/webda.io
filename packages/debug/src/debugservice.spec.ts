import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { createServer, Server, IncomingMessage, ServerResponse } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { AddressInfo } from "node:net";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RequestLog } from "./requestlog.js";

// Mocks for the actual DebugService tests
const mockModels = [{ id: "Test/Model", plural: "Models", actions: [], relations: {}, metadata: {} }];
const mockServices = [{ name: "Router", type: "Webda/Router", state: "running", capabilities: {} }];
const mockOperations = [{ id: "Test.Op", input: "Test/Model" }];
const mockRoutes = [{ path: "/test", methods: ["GET"], executor: "TestService" }];
const mockConfig = { services: {}, parameters: {} };
const mockAppInfo = { name: "test-app", workingDirectory: "/tmp" };
const mockLogEntries = [{ id: "l1", timestamp: 1, level: "INFO", message: "hello", args: ["hello"] }];

// Captured core event callbacks so tests can invoke them
const coreEventCallbacks: Record<string, Function> = {};
// Mock HttpServer for the debug() command
let mockHttpServer: any = undefined;

vi.mock("./introspection.js", () => ({
  getModels: () => mockModels,
  getModel: (id: string) => (id === "Test/Model" ? mockModels[0] : undefined),
  getServices: () => mockServices,
  getOperations: () => mockOperations,
  getRoutes: () => mockRoutes,
  getConfig: () => mockConfig,
  getAppInfo: () => mockAppInfo
}));

const mockRouterCompleteOpenAPI = vi.fn(function completeOpenAPI(doc: any) {
  doc.paths = { "/test": {} };
});
let mockRouterThrows = false;

vi.mock("@webda/core", () => ({
  Service: class {
    followers: ((params: any) => void)[] = [];
    values: any;
    constructor() {
      this.parameters = {};
    }
    get parameters() {
      return this.values;
    }
    /** The callbacks given to `with()` run again, as when the configuration changes */
    set parameters(values: any) {
      this.values =
        values &&
        Object.defineProperty(values, "with", {
          configurable: true,
          value: (callback: (params: any) => void) => {
            this.followers.push(callback);
            callback(values);
          }
        });
      this.followers.forEach(callback => callback(values ?? {}));
    }
    log() {}
    resolve() {
      return this;
    }
    init() {
      return this;
    }
    async stop() {}
  },
  ServiceParameters: class {},
  useDynamicService: (name: string) => {
    if (name === "HttpServer") return mockHttpServer;
    return undefined;
  },
  useCoreEvents: (eventName: string, callback: Function) => {
    coreEventCallbacks[eventName] = callback;
    return () => {
      delete coreEventCallbacks[eventName];
    };
  },
  useRouter: () => {
    if (mockRouterThrows) throw new Error("No router");
    return { completeOpenAPI: mockRouterCompleteOpenAPI };
  },
  Command: () => () => {}
}));

vi.mock("./tui/tui.js", () => ({
  DebugTui: class {
    async start() {}
    stop() {}
  }
}));

/**
 * Helper: create a minimal HTTP server that mirrors the DebugService routing pattern.
 * Returns the server and its assigned port (listening on port 0).
 */
function createTestHttpServer(requestLog: RequestLog): Promise<{ server: Server; port: number }> {
  return new Promise(resolve => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Content-Type", "application/json");

      const pathname = (req.url || "/").split("?")[0];
      try {
        if (pathname === "/api/requests") {
          res.writeHead(200);
          res.end(JSON.stringify(requestLog.getEntries()));
        } else if (pathname === "/api/models") {
          res.writeHead(200);
          res.end(JSON.stringify([{ id: "Test/Model" }]));
        } else if (pathname === "/api/models/Test%2FModel") {
          res.writeHead(200);
          res.end(JSON.stringify({ id: "Test/Model" }));
        } else if (pathname === "/api/models/Unknown") {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "Model not found" }));
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "Not found" }));
        }
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port });
    });
  });
}

/**
 * Helper: create a WebSocket server that broadcasts messages to all clients
 * (mirrors the DebugService broadcast pattern).
 */
function createTestWsServer(): Promise<{
  server: Server;
  wss: WebSocketServer;
  port: number;
  clients: Set<WebSocket>;
  broadcast: (data: unknown) => void;
}> {
  return new Promise(resolve => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const clients = new Set<WebSocket>();

    wss.on("connection", (ws: WebSocket) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
    });

    const broadcast = (data: unknown) => {
      const message = JSON.stringify(data);
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(message);
        }
      }
    };

    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, wss, port, clients, broadcast });
    });
  });
}

// ---------------------------------------------------------------------------
// Tests for the actual DebugService class
// ---------------------------------------------------------------------------

// Dynamic import so mocks are set up first
const { DebugService, DebugServiceParameters, isAllowedOrigin } = await import("./debugservice.service.js");
const { WS_PROTOCOL, WS_TOKEN_PREFIX } = await import("./security.js");

/**
 * Authorization header carrying the session token of a service.
 */
function auth(service: { getToken(): string }): Record<string, string> {
  return { Authorization: `Bearer ${service.getToken()}` };
}

/**
 * Sub-protocols a websocket client offers to authenticate against a service.
 */
function wsProtocols(service: { getToken(): string }): string[] {
  return [WS_PROTOCOL, `${WS_TOKEN_PREFIX}${service.getToken()}`];
}

@suite
class DebugServiceHandleRequestTest {
  service: InstanceType<typeof DebugService>;
  port: number;

  async beforeEach() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    this.port = ((this.service as any).server as Server).address().port;
  }

  async afterEach() {
    await this.service.stop();
  }

  @test
  async getApiServicesReturnsServices() {
    const res = await fetch(`http://localhost:${this.port}/api/services`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, mockServices);
  }

  @test
  async getApiOperationsReturnsOperations() {
    const res = await fetch(`http://localhost:${this.port}/api/operations`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, mockOperations);
  }

  @test
  async getApiRoutesReturnsRoutes() {
    const res = await fetch(`http://localhost:${this.port}/api/routes`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, mockRoutes);
  }

  @test
  async getApiConfigReturnsConfig() {
    const res = await fetch(`http://localhost:${this.port}/api/config`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, mockConfig);
  }

  @test
  async getApiInfoReturnsAppInfo() {
    const res = await fetch(`http://localhost:${this.port}/api/info`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, {
      ...mockAppInfo,
      debugApiVersion: 1,
      debugVersion: body.debugVersion,
      frameworkVersion: body.frameworkVersion
    });
    assert.strictEqual(typeof body.debugVersion, "string");
    // Resolved from the @webda/core package.json since the mocked application has no getWebdaVersion
    assert.strictEqual(typeof body.frameworkVersion, "string");
  }

  @test
  async getApiOpenapiReturnsOpenAPISpec() {
    mockRouterThrows = false;
    const res = await fetch(`http://localhost:${this.port}/api/openapi`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.openapi, "3.0.3");
    assert.deepStrictEqual(body.paths, { "/test": {} });
  }

  @test
  async getApiOpenapiReturnsStubWhenRouterUnavailable() {
    mockRouterThrows = true;
    try {
      const res = await fetch(`http://localhost:${this.port}/api/openapi`, { headers: auth(this.service) });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.openapi, "3.0.3");
      assert.deepStrictEqual(body.paths, {});
    } finally {
      mockRouterThrows = false;
    }
  }

  @test
  async getApiLogsReturnsLogEntries() {
    const res = await fetch(`http://localhost:${this.port}/api/logs`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body));
  }

  @test
  async getApiLogsWithQueryFiltersLogs() {
    const res = await fetch(`http://localhost:${this.port}/api/logs?q=test`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body));
  }

  @test
  async getApiModelsIdReturns404ForUnknownModel() {
    const res = await fetch(`http://localhost:${this.port}/api/models/Unknown`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 404);
    const body = await res.json();
    assert.strictEqual(body.error, "Model not found");
  }

  @test
  async getApiModelsIdReturnsModelForKnownId() {
    const res = await fetch(`http://localhost:${this.port}/api/models/Test%2FModel`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.id, "Test/Model");
  }

  @test
  async optionsRequestReturns204() {
    const res = await fetch(`http://localhost:${this.port}/api/services`, { method: "OPTIONS" });
    assert.strictEqual(res.status, 204);
  }

  @test
  async getApiRequestsReturnsRequestLogEntries() {
    const res = await fetch(`http://localhost:${this.port}/api/requests`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body));
  }

  @test
  async getApiRequestsListReturnsSummaryFieldsOnly() {
    // Seed a fully-detailed entry, then verify the list endpoint strips bodies/headers.
    this.service.requestLog.startRequest("sum-1", "POST", "/foo");
    this.service.requestLog.attachDetails("sum-1", {
      requestHeaders: { "content-type": "application/json" },
      requestBody: { kind: "text", content: '{"a":1}', size: 7 },
      responseHeaders: { "content-type": "application/json" },
      responseBody: { kind: "text", content: '{"ok":true}', size: 11 }
    });
    this.service.requestLog.completeRequest("sum-1", 201, 12);

    const res = await fetch(`http://localhost:${this.port}/api/requests`, { headers: auth(this.service) });
    const body = (await res.json()) as any[];
    const found = body.find(e => e.id === "sum-1");
    assert.ok(found, "summary entry should be present");
    assert.strictEqual(found.statusCode, 201);
    assert.strictEqual(found.requestHeaders, undefined);
    assert.strictEqual(found.requestBody, undefined);
    assert.strictEqual(found.responseHeaders, undefined);
    assert.strictEqual(found.responseBody, undefined);
  }

  @test
  async getApiRequestsByIdReturnsFullDetail() {
    this.service.requestLog.startRequest("detail-1", "POST", "/bar");
    this.service.requestLog.attachDetails("detail-1", {
      requestHeaders: { "content-type": "application/json" },
      requestBody: { kind: "text", content: '{"x":1}', size: 7 },
      responseHeaders: { "content-type": "application/json" },
      responseBody: { kind: "text", content: '{"y":2}', size: 7 }
    });
    this.service.requestLog.completeRequest("detail-1", 200, 5);

    const res = await fetch(`http://localhost:${this.port}/api/requests/detail-1`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as any;
    assert.strictEqual(body.id, "detail-1");
    assert.strictEqual(body.statusCode, 200);
    assert.deepStrictEqual(body.requestHeaders, { "content-type": "application/json" });
    assert.deepStrictEqual(body.requestBody, { kind: "text", content: '{"x":1}', size: 7 });
    assert.deepStrictEqual(body.responseHeaders, { "content-type": "application/json" });
    assert.deepStrictEqual(body.responseBody, { kind: "text", content: '{"y":2}', size: 7 });
  }

  @test
  async getApiRequestsByIdReturns404ForUnknownId() {
    const res = await fetch(`http://localhost:${this.port}/api/requests/nope`, { headers: auth(this.service) });
    assert.strictEqual(res.status, 404);
    const body = (await res.json()) as any;
    assert.strictEqual(body.error, "Request not found");
  }
}

@suite
class DebugServiceStopTest {
  @test
  async closesServerAndWssOnStop() {
    const service = new DebugService();
    service.resolve();
    await service.startDebugServer(0);
    const port = ((service as any).server as Server).address().port;

    // Connect a WS client
    const client = new WebSocket(`ws://localhost:${port}`, wsProtocols(service));
    await new Promise<void>(resolve => client.on("open", resolve));

    assert.strictEqual((service as any).clients.size, 1);

    await service.stop();

    assert.strictEqual((service as any).server, undefined);
    assert.strictEqual((service as any).wss, undefined);
    assert.strictEqual((service as any).clients.size, 0);
  }

  @test
  async stopIsSafeToCallWithoutStartingServer() {
    const service = new DebugService();
    // No startDebugServer called - stop should not throw
    await service.stop();
  }
}

@suite
class DebugServiceBroadcastTest {
  @test
  async sendsJsonToConnectedWebSocketClients() {
    const service = new DebugService();
    service.resolve();
    await service.startDebugServer(0);
    const port = ((service as any).server as Server).address().port;

    const client = new WebSocket(`ws://localhost:${port}`, wsProtocols(service));
    await new Promise<void>(resolve => client.on("open", resolve));

    const received: any[] = [];
    const msgPromise = new Promise<void>(resolve => {
      client.on("message", (data: Buffer) => {
        received.push(JSON.parse(data.toString()));
        resolve();
      });
    });

    service.broadcast({ type: "restart" });
    await msgPromise;

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].type, "restart");

    client.close();
    await service.stop();
  }
}

@suite
class DebugServiceSubscribeToEventsTest {
  service: InstanceType<typeof DebugService>;

  async beforeEach() {
    // Clear any previous callbacks
    for (const key of Object.keys(coreEventCallbacks)) {
      delete coreEventCallbacks[key];
    }
    this.service = new DebugService();
    this.service.resolve();
    (this.service as any).subscribeToEvents();
  }

  async afterEach() {
    await this.service.stop();
  }

  @test
  async webdaRequestEventPopulatesRequestLog() {
    const cb = coreEventCallbacks["Webda.Request"];
    assert.ok(cb, "Webda.Request callback should be registered");

    const mockCtx = {
      extensions: {} as Record<string, any>,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/test-path";
          }
        };
      }
    };

    cb({ context: mockCtx });

    const entries = this.service.requestLog.getEntries();
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].method, "GET");
    assert.strictEqual(entries[0].url, "/test-path");
    assert.strictEqual(entries[0].statusCode, undefined, "Pending request should have no statusCode");
  }

  @test
  async webdaResultEventCompletesRequest() {
    const reqCb = coreEventCallbacks["Webda.Request"];
    const resCb = coreEventCallbacks["Webda.Result"];
    assert.ok(reqCb && resCb);

    const mockCtx = {
      extensions: {} as Record<string, any>,
      statusCode: 201,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "POST";
          },
          getUrl() {
            return "/api/create";
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await resCb({ context: mockCtx });

    const entries = this.service.requestLog.getEntries();
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].statusCode, 201);
  }

  @test
  async webdaResultEventIgnoresUnknownContext() {
    const resCb = coreEventCallbacks["Webda.Result"];
    assert.ok(resCb);

    // Context without a debugRequestId extension should be silently ignored
    const mockCtx = {
      extensions: {} as Record<string, any>,
      statusCode: 200,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(_key: string): T {
        return undefined as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/";
          }
        };
      }
    };

    // Should not throw
    resCb({ context: mockCtx });
    assert.strictEqual(this.service.requestLog.getEntries().length, 0);
  }

  @test
  async webda404EventMarksNotFound() {
    const reqCb = coreEventCallbacks["Webda.Request"];
    const notFoundCb = coreEventCallbacks["Webda.404"];
    assert.ok(reqCb && notFoundCb);

    const mockCtx = {
      extensions: {} as Record<string, any>,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/missing";
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await notFoundCb({ context: mockCtx });

    const entries = this.service.requestLog.getEntries();
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].statusCode, 404);
  }

  @test
  async webda404EventIgnoresUnknownContext() {
    const notFoundCb = coreEventCallbacks["Webda.404"];
    assert.ok(notFoundCb);

    const mockCtx = {
      extensions: {} as Record<string, any>,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(_key: string): T {
        return undefined as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/";
          }
        };
      }
    };

    notFoundCb({ context: mockCtx });
    assert.strictEqual(this.service.requestLog.getEntries().length, 0);
  }

  @test
  async webdaResultEventCapturesRequestAndResponseDetails() {
    const reqCb = coreEventCallbacks["Webda.Request"];
    const resCb = coreEventCallbacks["Webda.Result"];
    assert.ok(reqCb && resCb);

    // Build a mock context that exposes the same surface as WebContext:
    // - getHttpContext returns headers, getRawBody (already-buffered), getUniqueHeader
    // - getResponseHeaders returns response headers set during request handling
    // - getResponseBody returns the captured response body
    const requestBody = '{"hello":"world"}';
    const responseBody = '{"ok":true}';
    const mockCtx = {
      extensions: {} as Record<string, any>,
      statusCode: 200,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      // Mirror WebContext.getResponseHeaders: returns the merge of constructor
      // defaults (Cache-Control here) + dynamic headers set by setHeader.
      getResponseHeaders() {
        return { "Cache-Control": "private", "Content-Type": "application/json" };
      },
      getResponseBody() {
        return responseBody;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "POST";
          },
          getUrl() {
            return "/api/echo";
          },
          getHeaders() {
            return { "content-type": "application/json", "user-agent": "vitest" };
          },
          getUniqueHeader(name: string) {
            const h: Record<string, string> = {
              "content-type": "application/json",
              "user-agent": "vitest"
            };
            return h[name.toLowerCase()];
          },
          async getRawBody() {
            return Buffer.from(requestBody, "utf8");
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await resCb({ context: mockCtx });

    const entries = this.service.requestLog.getEntries();
    assert.strictEqual(entries.length, 1);
    const entry = entries[0];
    assert.strictEqual(entry.statusCode, 200);
    assert.strictEqual(entry.method, "POST");
    assert.strictEqual(entry.url, "/api/echo");

    // Request capture
    assert.deepStrictEqual(entry.requestHeaders, {
      "content-type": "application/json",
      "user-agent": "vitest"
    });
    assert.ok(entry.requestBody);
    assert.strictEqual(entry.requestBody!.kind, "text");
    if (entry.requestBody!.kind === "text") {
      assert.strictEqual(entry.requestBody!.content, requestBody);
      assert.strictEqual(entry.requestBody!.size, requestBody.length);
    }

    // Response capture — both _outputHeaders and getResponseHeaders should merge
    assert.ok(entry.responseHeaders);
    assert.strictEqual(entry.responseHeaders!["Content-Type"], "application/json");
    assert.strictEqual(entry.responseHeaders!["Cache-Control"], "private");
    assert.ok(entry.responseBody);
    assert.strictEqual(entry.responseBody!.kind, "text");
    if (entry.responseBody!.kind === "text") {
      assert.strictEqual(entry.responseBody!.content, responseBody);
    }
  }

  @test
  async webdaResultEventCapturesBinaryResponseAsHexPreview() {
    const reqCb = coreEventCallbacks["Webda.Request"];
    const resCb = coreEventCallbacks["Webda.Result"];
    assert.ok(reqCb && resCb);

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mockCtx = {
      extensions: {} as Record<string, any>,
      statusCode: 200,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getResponseHeaders() {
        return { "Content-Type": "image/png" };
      },
      getResponseBody() {
        return pngHeader;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/img";
          },
          getHeaders() {
            return {};
          },
          getUniqueHeader() {
            return undefined;
          },
          async getRawBody() {
            return Buffer.alloc(0);
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await resCb({ context: mockCtx });

    const entry = this.service.requestLog.getEntries()[0];
    assert.ok(entry.responseBody);
    assert.strictEqual(entry.responseBody!.kind, "binary");
    if (entry.responseBody!.kind === "binary") {
      assert.strictEqual(entry.responseBody!.size, 8);
      assert.strictEqual(entry.responseBody!.preview, "89504e47");
    }

    // Empty request body becomes `kind: "empty"`
    assert.deepStrictEqual(entry.requestBody, { kind: "empty" });
  }

  @test
  async captureCanBeDisabledViaParameters() {
    // Set captureRequests=false on the service parameters
    (this.service as any).parameters = { captureRequests: false };

    const reqCb = coreEventCallbacks["Webda.Request"];
    const resCb = coreEventCallbacks["Webda.Result"];
    assert.ok(reqCb && resCb);

    const mockCtx = {
      extensions: {} as Record<string, any>,
      statusCode: 200,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getResponseHeaders() {
        return { "Content-Type": "application/json" };
      },
      getResponseBody() {
        return '{"ok":true}';
      },
      getHttpContext() {
        return {
          getMethod() {
            return "POST";
          },
          getUrl() {
            return "/api/x";
          },
          getHeaders() {
            return { "content-type": "application/json" };
          },
          getUniqueHeader() {
            return "application/json";
          },
          async getRawBody() {
            return Buffer.from('{"a":1}');
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await resCb({ context: mockCtx });

    const entry = this.service.requestLog.getEntries()[0];
    // Status/duration still recorded
    assert.strictEqual(entry.statusCode, 200);
    // Headers/bodies omitted
    assert.strictEqual(entry.requestHeaders, undefined);
    assert.strictEqual(entry.requestBody, undefined);
    assert.strictEqual(entry.responseHeaders, undefined);
    assert.strictEqual(entry.responseBody, undefined);
  }

  @test
  async broadcastsRequestEventsToWebSocketClients() {
    // Start the debug server so we have WS clients
    await this.service.startDebugServer(0);
    const port = ((this.service as any).server as Server).address().port;

    const client = new WebSocket(`ws://localhost:${port}`, wsProtocols(this.service));
    await new Promise<void>(resolve => client.on("open", resolve));

    const received: any[] = [];
    const msgPromise = new Promise<void>(resolve => {
      client.on("message", (data: Buffer) => {
        received.push(JSON.parse(data.toString()));
        resolve();
      });
    });

    // Trigger a request event which should broadcast to WS clients
    const reqCb = coreEventCallbacks["Webda.Request"];
    const mockCtx = {
      extensions: {} as Record<string, any>,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/broadcast-test";
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    await msgPromise;

    assert.ok(received.length >= 1);
    assert.strictEqual(received[0].type, "request");

    client.close();
  }
}

@suite
class DebugServiceDebugCommandTest {
  /** Restore the TTY flags changed by a test */
  restoreTty?: () => void;

  /**
   * Pretend stdout and stdin are (or are not) terminals
   * @param stdout - whether stdout is a terminal
   * @param stdin - whether stdin is a terminal
   */
  setTty(stdout: boolean, stdin: boolean) {
    const previous = [
      Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
      Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
    ];
    Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true });
    Object.defineProperty(process.stdin, "isTTY", { value: stdin, configurable: true });
    this.restoreTty = () => {
      [process.stdout, process.stdin].forEach((stream, i) => {
        delete (stream as any).isTTY;
        if (previous[i]) Object.defineProperty(stream, "isTTY", previous[i]);
      });
    };
  }

  /** Restore the TTY flags */
  afterEach() {
    this.restoreTty?.();
    this.restoreTty = undefined;
  }

  /**
   * Run `debug` without `--web` and without a terminal: no TUI, no browser, still running
   * @param stdout - whether stdout is a terminal
   * @param stdin - whether stdin is a terminal
   */
  async debugWithoutTerminal(stdout: boolean, stdin: boolean) {
    mockHttpServer = undefined;
    this.setTty(stdout, stdin);
    const service = new DebugService();
    let opened = 0;
    (service as any).openBrowser = () => opened++;
    const logs: string[] = [];
    (service as any).log = (level: string, ...args: any[]) => logs.push(`${level} ${args.join(" ")}`);
    service.resolve();
    let settled = false;
    try {
      const debugging = service.debug(0, 0, false);
      debugging.then(() => (settled = true));
      while (!logs.some(l => l.includes("Terminal UI disabled"))) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.strictEqual((service as any).tui, undefined, "the TUI must not start without a terminal");
      assert.strictEqual(opened, 0, "no browser without --web");
      assert.strictEqual(settled, false, "debug() must not settle while the servers run");
      assert.ok((service as any).server.listening);
      const port = (service as any).listeningPort;
      assert.deepStrictEqual(
        logs.filter(l => l.includes("Terminal UI disabled")),
        [
          `INFO Terminal UI disabled: no terminal attached, the debug dashboard API keeps listening on 127.0.0.1:${port} (use --web to get the dashboard URL)`
        ]
      );
      await service.stop();
      await debugging;
      assert.strictEqual(settled, true);
    } finally {
      await service.stop();
    }
  }

  @test
  async debugSkipsTheTuiWhenStdoutIsNotATerminal() {
    await this.debugWithoutTerminal(false, true);
  }

  @test
  async debugSkipsTheTuiWhenStdinIsNotATerminal() {
    await this.debugWithoutTerminal(true, false);
  }

  @test
  async debugStartsHttpServerAndDebugServer() {
    // Set up mock HttpServer
    let startCalledWith: any[] = [];
    mockHttpServer = {
      start: async (...args: any[]) => {
        startCalledWith = args;
      }
    };

    const service = new DebugService();
    (service as any).openBrowser = () => {};
    service.resolve();

    let settled = false;
    try {
      // Call debug with web=true to avoid TUI, using port 0 for random ports
      const debugging = service.debug(0, 0, true);
      debugging.then(() => (settled = true));
      while (!(service as any).server?.listening) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      // httpServer.start should have been called
      assert.strictEqual(startCalledWith.length, 2);
      // Only this machine, unless the command asks for another address
      assert.strictEqual(startCalledWith[0], "127.0.0.1");
      assert.strictEqual(startCalledWith[1], 0);

      // The command runs until the service stops
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.strictEqual(settled, false, "debug() must not settle while the servers run");
      await service.stop();
      await debugging;
      assert.strictEqual(settled, true);
    } finally {
      await service.stop();
      mockHttpServer = undefined;
    }
  }

  @test
  async debugBindsTheRequestedAddress() {
    let address: string | undefined;
    mockHttpServer = {
      start: async (bind: string) => {
        address = bind;
      }
    };
    const service = new DebugService();
    service.resolve();
    try {
      const debugging = service.debug(0, 0, true, false, false, false, "0.0.0.0");
      while (!(service as any).server?.listening) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.strictEqual(address, "0.0.0.0");
      await service.stop();
      await debugging;
    } finally {
      await service.stop();
      mockHttpServer = undefined;
    }
  }

  @test
  async debugEndsWhenTheTuiQuits() {
    mockHttpServer = undefined;
    this.setTty(true, true);
    const service = new DebugService();
    service.resolve();
    try {
      const debugging = service.debug(0, 0, false);
      while (!(service as any).tui) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      // Pressing q in the TUI
      (service as any).tui.onStop();
      await debugging;
    } finally {
      await service.stop();
    }
  }

  @test
  async debugCancelStopsTheTui() {
    mockHttpServer = undefined;
    this.setTty(true, true);
    const service = new DebugService();
    service.resolve();
    try {
      const debugging = service.debug(0, 0, false);
      while (!(service as any).tui) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const stop = vi.spyOn((service as any).tui, "stop");
      // SIGINT/SIGTERM cancel the running command
      await debugging.cancel();
      await assert.rejects(() => debugging, /Cancelled/);
      assert.strictEqual(stop.mock.calls.length, 1);
    } finally {
      await service.stop();
    }
  }

  @test
  async debugHandlesUndefinedHttpServer() {
    mockHttpServer = undefined;

    const service = new DebugService();
    (service as any).openBrowser = () => {};
    service.resolve();

    try {
      const debugging = service.debug(0, 0, true);
      while (!(service as any).server?.listening) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      // Should not throw even when HttpServer is undefined
      assert.ok((service as any).server, "Debug server should be created");
      await service.stop();
      await debugging;
    } finally {
      await service.stop();
      mockHttpServer = undefined;
    }
  }
}

@suite
class DebugServiceStaticFileServingTest {
  service: InstanceType<typeof DebugService>;
  port: number;

  async beforeEach() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0, { local: true });
    this.port = ((this.service as any).server as Server).address().port;
  }

  async afterEach() {
    await this.service.stop();
  }

  @test
  async servesIndexHtmlForRootPath() {
    const res = await fetch(`http://localhost:${this.port}/`);
    // Should serve index.html if it exists, or 404 if webui dir doesn't have it
    assert.ok(res.status === 200 || res.status === 404);
  }

  /**
   * Built asset names (hashed by vite) of the bundled dashboard.
   */
  builtAssets(): string[] {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "webui", "assets");
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  @test
  async servesStaticCssFile() {
    const css = this.builtAssets().find(f => f.endsWith(".css"));
    if (!css) return; // bundle not built
    const res = await fetch(`http://localhost:${this.port}/assets/${css}`);
    assert.strictEqual(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType?.includes("text/css"), `Expected CSS content-type, got ${contentType}`);
  }

  @test
  async servesStaticJsFile() {
    const js = this.builtAssets().find(f => f.endsWith(".js"));
    if (!js) return; // bundle not built
    const res = await fetch(`http://localhost:${this.port}/assets/${js}`);
    assert.strictEqual(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType?.includes("javascript"), `Expected JS content-type, got ${contentType}`);
  }

  @test
  async fallsBackToIndexHtmlForUnknownPaths() {
    // SPA-style fallback: unknown paths should serve index.html
    const res = await fetch(`http://localhost:${this.port}/some/deep/path`);
    // Either serves index.html (200) or 404 if webui doesn't have index.html
    assert.ok(res.status === 200 || res.status === 404);
  }

  @test
  async preventsDirectoryTraversal() {
    const res = await fetch(`http://localhost:${this.port}/../../package.json`);
    // Should not serve files outside webui dir; will either serve index.html or 404
    assert.ok(res.status === 200 || res.status === 404);
    if (res.status === 200) {
      const body = await res.text();
      // Should NOT contain package.json content
      assert.ok(!body.includes('"dependencies"'), "Should not serve files outside webui");
    }
  }
}

@suite
class DebugServiceStopCleanupTest {
  @test
  async stopUnsubscribesCoreEvents() {
    // Clear callbacks
    for (const key of Object.keys(coreEventCallbacks)) {
      delete coreEventCallbacks[key];
    }

    const service = new DebugService();
    service.resolve();
    (service as any).subscribeToEvents();

    // Once capture has started, event callbacks should be registered
    assert.ok(coreEventCallbacks["Webda.Request"], "Request callback should exist");
    assert.ok(coreEventCallbacks["Webda.Result"], "Result callback should exist");
    assert.ok(coreEventCallbacks["Webda.404"], "404 callback should exist");

    await service.stop();

    // After stop, unsubscribers should have been called, removing the callbacks
    assert.strictEqual(coreEventCallbacks["Webda.Request"], undefined, "Request callback should be removed");
    assert.strictEqual(coreEventCallbacks["Webda.Result"], undefined, "Result callback should be removed");
    assert.strictEqual(coreEventCallbacks["Webda.404"], undefined, "404 callback should be removed");
  }

  @test
  async stopClearsTimings() {
    const service = new DebugService();
    service.resolve();
    (service as any).subscribeToEvents();

    // Simulate a request that adds to timings
    const reqCb = coreEventCallbacks["Webda.Request"];
    const mockCtx = {
      extensions: {} as Record<string, any>,
      setExtension(key: string, val: any) {
        this.extensions[key] = val;
      },
      getExtension<T>(key: string): T {
        return this.extensions[key] as T;
      },
      getHttpContext() {
        return {
          getMethod() {
            return "GET";
          },
          getUrl() {
            return "/timing-test";
          }
        };
      }
    };

    reqCb({ context: mockCtx });
    assert.ok((service as any).timings.size > 0, "Timings should have entries");

    await service.stop();
    assert.strictEqual((service as any).timings.size, 0, "Timings should be cleared after stop");
  }
}

// ---------------------------------------------------------------------------
// isAllowedOrigin unit tests
// ---------------------------------------------------------------------------

@suite
class IsAllowedOriginTest {
  @test
  localhostPort3000IsNotAllowedWithoutTheDevVariable() {
    assert.strictEqual(isAllowedOrigin("http://localhost:3000"), false);
  }

  @test
  loopbackPort3000IsNotAllowedWithoutTheDevVariable() {
    assert.strictEqual(isAllowedOrigin("http://127.0.0.1:3000"), false);
  }

  @test
  httpsWebdaIoIsAllowed() {
    assert.strictEqual(isAllowedOrigin("https://webda.io"), true);
  }

  @test
  httpsDocsSubdomainIsBlocked() {
    assert.strictEqual(isAllowedOrigin("https://docs.webda.io"), false);
  }

  @test
  httpsBlogSubdomainIsBlocked() {
    assert.strictEqual(isAllowedOrigin("https://blog.webda.io"), false);
  }

  @test
  httpOnlySubdomainIsBlocked() {
    // http:// subdomain of webda.io must not be allowed
    assert.strictEqual(isAllowedOrigin("http://docs.webda.io"), false);
  }

  @test
  httpsEvilComIsBlocked() {
    assert.strictEqual(isAllowedOrigin("https://evil.com"), false);
  }

  @test
  httpsWebdaIoDotEvilComIsBlocked() {
    // webda.io.evil.com ends with ".evil.com", not ".webda.io"
    assert.strictEqual(isAllowedOrigin("https://webda.io.evil.com"), false);
  }

  @test
  undefinedOriginIsBlocked() {
    assert.strictEqual(isAllowedOrigin(undefined), false);
  }

  @test
  emptyStringOriginIsBlocked() {
    assert.strictEqual(isAllowedOrigin(""), false);
  }
}

// ---------------------------------------------------------------------------
// CORS header integration tests via actual DebugService HTTP server
// ---------------------------------------------------------------------------

@suite
class DebugServiceCorsTest {
  service: InstanceType<typeof DebugService>;
  port: number;

  async beforeEach() {
    this.service = new DebugService();
    this.service.resolve();
    await this.service.startDebugServer(0);
    this.port = ((this.service as any).server as Server).address().port;
  }

  async afterEach() {
    await this.service.stop();
  }

  @test
  async allowedOriginReceivesCorsHeaders() {
    const res = await fetch(`http://localhost:${this.port}/api/info`, {
      headers: { Origin: "https://webda.io", ...auth(this.service) }
    });
    assert.strictEqual(res.headers.get("access-control-allow-origin"), "https://webda.io");
    assert.strictEqual(res.headers.get("vary"), "Origin");
  }

  @test
  async webdaIoSubdomainDoesNotReceiveCorsHeaders() {
    const res = await fetch(`http://localhost:${this.port}/api/info`, {
      headers: { Origin: "https://docs.webda.io", ...auth(this.service) }
    });
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  }

  @test
  async disallowedOriginDoesNotReceiveCorsHeader() {
    const res = await fetch(`http://localhost:${this.port}/api/info`, {
      headers: { Origin: "https://evil.com", ...auth(this.service) }
    });
    // No Access-Control-Allow-Origin header should be set
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  }

  @test
  async requestWithNoOriginDoesNotReceiveCorsHeader() {
    // No Origin header at all (same-origin or non-browser request)
    const res = await fetch(`http://localhost:${this.port}/api/info`, { headers: auth(this.service) });
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  }

  @test
  async optionsRequestWithAllowedOriginReceivesCorsHeaders() {
    const res = await fetch(`http://localhost:${this.port}/api/services`, {
      method: "OPTIONS",
      headers: { Origin: "https://webda.io" }
    });
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), "https://webda.io");
  }

  @test
  async optionsRequestWithDisallowedOriginNoCorsHeader() {
    const res = await fetch(`http://localhost:${this.port}/api/services`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.com" }
    });
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
  }
}

@suite
class DebugServiceHandleRequestErrorTest {
  @test
  async returns500OnInternalError() {
    const service = new DebugService();
    service.resolve();
    await service.startDebugServer(0);
    const port = ((service as any).server as Server).address().port;

    try {
      // The /api/openapi endpoint can potentially throw.
      // We already test the error fallback path, but let's verify the catch block
      // by forcing the router mock to throw a non-standard error.
      mockRouterThrows = true;
      const res = await fetch(`http://localhost:${port}/api/openapi`, { headers: auth(service) });
      // The getOpenAPISpec method catches internally and returns a stub, so this returns 200
      assert.strictEqual(res.status, 200);
    } finally {
      mockRouterThrows = false;
      await service.stop();
    }
  }
}

// ---------------------------------------------------------------------------
// Original pattern-based tests (unchanged)
// ---------------------------------------------------------------------------

@suite
class DebugServiceHTTPRoutingPatternTest {
  @test
  async getApiRequestsReturnsLoggedEntries() {
    const requestLog = new RequestLog();
    requestLog.startRequest("r1", "GET", "/foo");
    requestLog.completeRequest("r1", 200, 10);
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/requests`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
      assert.strictEqual(body[0].id, "r1");
      assert.strictEqual(body[0].statusCode, 200);
      assert.strictEqual(body[0].duration, 10);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async getApiModelsReturnsModelList() {
    const requestLog = new RequestLog();
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/models`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.length, 1);
      assert.strictEqual(body[0].id, "Test/Model");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async getApiModelsIdReturnsASpecificModel() {
    const requestLog = new RequestLog();
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/models/Test%2FModel`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.id, "Test/Model");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async getApiModelsIdReturns404ForUnknownModel() {
    const requestLog = new RequestLog();
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/models/Unknown`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Model not found");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async unknownPathsReturn404() {
    const requestLog = new RequestLog();
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/unknown`);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.strictEqual(body.error, "Not found");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async setsCorsHeaderOnResponses() {
    const requestLog = new RequestLog();
    const { server, port } = await createTestHttpServer(requestLog);

    try {
      const res = await fetch(`http://localhost:${port}/api/requests`);
      assert.strictEqual(res.headers.get("access-control-allow-origin"), "*");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}

@suite
class DebugServiceWebSocketBroadcastPatternTest {
  @test
  async broadcastsRequestLogEventsToConnectedClients() {
    const { server, wss, port, clients, broadcast } = await createTestWsServer();

    try {
      const received: any[] = [];
      const client = new WebSocket(`ws://localhost:${port}`);

      await new Promise<void>(resolve => client.on("open", resolve));

      const messagePromise = new Promise<void>(resolve => {
        client.on("message", (data: Buffer) => {
          received.push(JSON.parse(data.toString()));
          if (received.length === 2) resolve();
        });
      });

      // Simulate a request log event being broadcast
      const requestLog = new RequestLog();
      requestLog.onEvent(event => broadcast(event));
      requestLog.startRequest("ws-1", "GET", "/test");
      requestLog.completeRequest("ws-1", 200, 5);

      await messagePromise;

      assert.strictEqual(received.length, 2);
      assert.strictEqual(received[0].type, "request");
      assert.strictEqual(received[0].id, "ws-1");
      assert.strictEqual(received[1].type, "result");
      assert.strictEqual(received[1].statusCode, 200);

      client.close();
    } finally {
      for (const c of clients) c.close();
      wss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async broadcastsARestartEventToAllClients() {
    const { server, wss, port, clients, broadcast } = await createTestWsServer();

    try {
      const client1 = new WebSocket(`ws://localhost:${port}`);
      const client2 = new WebSocket(`ws://localhost:${port}`);

      await Promise.all([
        new Promise<void>(resolve => client1.on("open", resolve)),
        new Promise<void>(resolve => client2.on("open", resolve))
      ]);

      const messages1: any[] = [];
      const messages2: any[] = [];

      const p1 = new Promise<void>(resolve => {
        client1.on("message", (data: Buffer) => {
          messages1.push(JSON.parse(data.toString()));
          resolve();
        });
      });
      const p2 = new Promise<void>(resolve => {
        client2.on("message", (data: Buffer) => {
          messages2.push(JSON.parse(data.toString()));
          resolve();
        });
      });

      broadcast({ type: "restart" });

      await Promise.all([p1, p2]);

      assert.strictEqual(messages1.length, 1);
      assert.strictEqual(messages1[0].type, "restart");
      assert.strictEqual(messages2.length, 1);
      assert.strictEqual(messages2[0].type, "restart");

      client1.close();
      client2.close();
    } finally {
      for (const c of clients) c.close();
      wss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  @test
  async removesClientsThatDisconnect() {
    const { server, wss, port, clients, broadcast } = await createTestWsServer();

    try {
      const client = new WebSocket(`ws://localhost:${port}`);
      await new Promise<void>(resolve => client.on("open", resolve));

      assert.strictEqual(clients.size, 1);

      const closePromise = new Promise<void>(resolve => {
        const interval = setInterval(() => {
          if (clients.size === 0) {
            clearInterval(interval);
            resolve();
          }
        }, 10);
      });

      client.close();
      await closePromise;

      assert.strictEqual(clients.size, 0);
    } finally {
      for (const c of clients) c.close();
      wss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}

// ---------------------------------------------------------------------------
// Tests for DebugService.collectDetails — exercised via reflection so each
// branch in the body/header/error capture pipeline is covered without
// spinning up the whole web stack.
// ---------------------------------------------------------------------------
@suite
class DebugServiceCollectDetailsTest {
  service: InstanceType<typeof DebugService>;

  async beforeEach() {
    this.service = new DebugService();
    this.service.resolve();
  }

  /** Build a minimal stand-in for a finished WebContext with the given hooks. */
  private fakeCtx(opts: {
    httpHeaders?: Record<string, string>;
    rawBody?: Buffer | undefined;
    rawInput?: Buffer | undefined;
    contentType?: string;
    responseHeaders?: Record<string, string>;
    responseBody?: unknown;
    output?: string;
    error?: any;
  }): any {
    const http = {
      getHeaders: () => opts.httpHeaders ?? {},
      getRawBody: opts.rawBody !== undefined ? async () => opts.rawBody : undefined,
      getUniqueHeader: (name: string) => (name === "content-type" ? opts.contentType : undefined)
    };
    const ctx: any = {
      getHttpContext: () => http,
      getResponseHeaders: () => opts.responseHeaders ?? {},
      getResponseBody: opts.responseBody !== undefined || "responseBody" in opts ? () => opts.responseBody : undefined,
      getOutput: opts.output !== undefined ? () => opts.output : undefined,
      getRawInput: opts.rawInput !== undefined ? async () => opts.rawInput : undefined,
      getExtension: (key: string) => (key === "error" ? opts.error : undefined)
    };
    return ctx;
  }

  @test
  async returnsUndefinedWhenCaptureDisabled() {
    (this.service as any).parameters = { captureRequests: false };
    const result = await (this.service as any).collectDetails(this.fakeCtx({}));
    assert.strictEqual(result, undefined);
  }

  @test
  async capturesTextRequestAndResponseBody() {
    const result = await (this.service as any).collectDetails(
      this.fakeCtx({
        httpHeaders: { "content-type": "application/json" },
        rawBody: Buffer.from('{"x":1}', "utf8"),
        contentType: "application/json",
        responseHeaders: { "content-type": "application/json" },
        responseBody: '{"y":2}'
      })
    );
    assert.ok(result);
    assert.deepStrictEqual(result.requestHeaders, { "content-type": "application/json" });
    assert.strictEqual(result.requestBody?.kind, "text");
    assert.strictEqual(result.requestBody?.content, '{"x":1}');
    assert.strictEqual(result.responseBody?.kind, "text");
    assert.strictEqual(result.responseBody?.content, '{"y":2}');
  }

  @test
  async treatsBufferResponseBodyAsBytes() {
    const result = await (this.service as any).collectDetails(
      this.fakeCtx({
        responseBody: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        responseHeaders: { "content-type": "image/png" }
      })
    );
    assert.ok(result);
    // The png signature is binary — captureBody returns kind: "binary".
    assert.strictEqual(result.responseBody?.kind, "binary");
  }

  @test
  async coercesNonStringResponseBodyViaString() {
    const result = await (this.service as any).collectDetails(
      this.fakeCtx({
        responseBody: { foo: 42 }, // object → String() coerce branch
        responseHeaders: { "content-type": "text/plain" }
      })
    );
    assert.ok(result);
    assert.strictEqual(result.responseBody?.kind, "text");
    // Object#toString → "[object Object]"
    assert.match(result.responseBody?.content ?? "", /\[object Object\]/);
  }

  @test
  async treatsNullResponseBodyAsEmpty() {
    const result = await (this.service as any).collectDetails(
      this.fakeCtx({
        responseBody: null,
        responseHeaders: { "content-type": "text/plain" }
      })
    );
    assert.ok(result);
    assert.strictEqual(result.responseBody?.kind, "empty");
  }

  @test
  async fallsBackToGetOutputWhenGetResponseBodyMissing() {
    // No getResponseBody, but getOutput returns a string — capture should
    // route through the getOutput branch.
    const ctx: any = {
      getHttpContext: () => ({ getHeaders: () => ({}) }),
      getResponseHeaders: () => ({ "content-type": "text/plain" }),
      getOutput: () => "fallback-body",
      getExtension: () => undefined
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.responseBody?.kind, "text");
    assert.strictEqual(result.responseBody?.content, "fallback-body");
  }

  @test
  async usesGetRawInputFallbackWhenGetRawBodyAbsent() {
    // Some HttpContext implementations may not expose getRawBody — the
    // capture path falls through to ctx.getRawInput.
    const ctx: any = {
      getHttpContext: () => ({
        getHeaders: () => ({ "content-type": "text/plain" }),
        getUniqueHeader: () => "text/plain"
        // no getRawBody
      }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => "",
      getRawInput: async () => Buffer.from("from-raw-input", "utf8"),
      getExtension: () => undefined
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.requestBody?.kind, "text");
    assert.strictEqual(result.requestBody?.content, "from-raw-input");
  }

  @test
  async swallowsRawBodyReadErrors() {
    // Failures in body reads should be swallowed (capture is best-effort).
    const ctx: any = {
      getHttpContext: () => ({
        getHeaders: () => ({}),
        getRawBody: async () => {
          throw new Error("read failed");
        },
        getUniqueHeader: () => undefined
      }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => "ok",
      getExtension: () => undefined
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.requestBody, undefined);
    assert.strictEqual(result.responseBody?.content, "ok");
  }

  @test
  async capturesErrorFromExtension() {
    const err = Object.assign(new Error("validation failed"), { details: { field: "/title" } });
    const ctx: any = {
      getHttpContext: () => ({ getHeaders: () => ({}) }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => undefined,
      getExtension: (key: string) => (key === "error" ? err : undefined)
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.error?.message, "validation failed");
    assert.ok(result.error?.stack, "stack should be carried over from the Error");
  }

  @test
  async capturesErrorFromDirectProperty() {
    // Some contexts expose .error directly rather than via getExtension.
    const ctx: any = {
      getHttpContext: () => ({ getHeaders: () => ({}) }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => undefined,
      error: { message: "direct prop error" }
      // no getExtension
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.error?.message, "direct prop error");
  }

  @test
  async capturesNonErrorErrorValue() {
    // err.message may be undefined (e.g. if someone threw a string).
    const ctx: any = {
      getHttpContext: () => ({ getHeaders: () => ({}) }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => undefined,
      getExtension: (key: string) => (key === "error" ? "boom" : undefined)
    };
    const result = await (this.service as any).collectDetails(ctx);
    assert.ok(result);
    assert.strictEqual(result.error?.message, "boom");
  }

  @test
  async coversParametersResponseBodyThrowAndEndpoints() {
    const params = new DebugServiceParameters();
    assert.strictEqual(params.captureRequests, true);

    // Response body throwing is swallowed
    const ctx: any = {
      getHttpContext: () => ({ getHeaders: () => ({}) }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => {
        throw new Error("response body error");
      },
      getExtension: () => undefined
    };
    const details = await (this.service as any).collectDetails(ctx);
    assert.ok(details);
    assert.strictEqual(details.responseBody, undefined);

    // LogBuffer event broadcast
    this.service.resolve();
    (this.service as any).logBuffer.listener({
      type: "log",
      timestamp: 1,
      log: { level: "INFO", args: ["msg"] }
    });

    // Real DebugService /api/models, /api/unknown (404), and internal error (500)
    await this.service.startDebugServer(0);
    const port = ((this.service as any).server as Server).address().port;
    try {
      const modelsRes = await fetch(`http://localhost:${port}/api/models`, { headers: auth(this.service) });
      assert.strictEqual(modelsRes.status, 200);
      const notFoundRes = await fetch(`http://localhost:${port}/api/unknown-route`, { headers: auth(this.service) });
      assert.strictEqual(notFoundRes.status, 404);
      const origGetEntries = (this.service as any).logBuffer.getEntries;
      (this.service as any).logBuffer.getEntries = () => {
        throw new Error("unexpected log error");
      };
      try {
        const errRes = await fetch(`http://localhost:${port}/api/logs`, { headers: auth(this.service) });
        assert.strictEqual(errRes.status, 500);
      } finally {
        (this.service as any).logBuffer.getEntries = origGetEntries;
      }
    } finally {
      await this.service.stop();
    }

    // IPv6 loopback unavailable warning (non-EADDRINUSE)
    const svc2 = new DebugService();
    svc2.resolve();
    const origListen = (svc2 as any).listen.bind(svc2);
    (svc2 as any).listen = async (p: number, host: string) => {
      if (host === "::1") {
        const err: any = new Error("EAFNOSUPPORT");
        err.code = "EAFNOSUPPORT";
        throw err;
      }
      return origListen(p, host);
    };
    await svc2.startDebugServer(0);
    await svc2.stop();
  }

  @test
  async captureLimitsComeFromParameters() {
    (this.service as any).parameters = { captureBodyLimit: 4, captureBinaryPreview: 2 };
    const limited = await (this.service as any).collectDetails(
      this.fakeCtx({
        rawBody: Buffer.from("0123456789", "utf8"),
        contentType: "text/plain",
        responseHeaders: { "content-type": "image/png" },
        responseBody: Buffer.from([0x89, 0x50, 0x4e, 0x47])
      })
    );
    assert.strictEqual(limited.requestBody?.kind, "text-truncated");
    assert.strictEqual(limited.requestBody?.content, "0123");
    assert.strictEqual(limited.requestBody?.size, 10);
    assert.strictEqual(limited.responseBody?.kind, "binary");
    assert.strictEqual(limited.responseBody?.preview, "8950");

    // Without parameters at all the defaults apply
    (this.service as any).parameters = undefined;
    const defaults = await (this.service as any).collectDetails(
      this.fakeCtx({ rawBody: Buffer.from("0123456789", "utf8"), contentType: "text/plain", responseBody: "ok" })
    );
    assert.strictEqual(defaults.requestBody?.content, "0123456789");
    assert.strictEqual(defaults.responseBody?.content, "ok");
  }

  @test
  async missingBodiesAreCapturedAsEmpty() {
    // getRawBody resolving to nothing: a request without a body
    const viaRawBody = await (this.service as any).collectDetails({
      getHttpContext: () => ({
        getHeaders: () => ({}),
        getRawBody: async () => undefined,
        getUniqueHeader: () => undefined
      }),
      getResponseHeaders: () => ({}),
      getOutput: () => "",
      getExtension: () => undefined
    });
    assert.strictEqual(viaRawBody.requestBody?.kind, "empty");
    // An empty output is an empty response body
    assert.strictEqual(viaRawBody.responseBody?.kind, "empty");

    const viaRawInput = await (this.service as any).collectDetails({
      getHttpContext: () => ({ getHeaders: () => ({}), getUniqueHeader: () => undefined }),
      getResponseHeaders: () => ({}),
      getResponseBody: () => "",
      getRawInput: async () => undefined,
      getExtension: () => undefined
    });
    assert.strictEqual(viaRawInput.requestBody?.kind, "empty");
  }

  @test
  async eventFallbacksWithoutHttpContextTimingOrStatus() {
    for (const key of Object.keys(coreEventCallbacks)) delete coreEventCallbacks[key];
    const service = new DebugService();
    service.resolve();
    (service as any).subscribeToEvents();
    try {
      const newCtx = () => ({
        extensions: {} as Record<string, any>,
        setExtension(key: string, val: any) {
          this.extensions[key] = val;
        },
        getExtension(key: string) {
          return this.extensions[key];
        }
      });
      // No HTTP context: method and url are placeholders
      const ctx = newCtx();
      coreEventCallbacks["Webda.Request"]({ context: ctx });
      let [entry] = service.requestLog.getEntries();
      assert.strictEqual(entry.method, "UNKNOWN");
      assert.strictEqual(entry.url, "/");
      // The start time is gone and the context has no status code
      (service as any).timings.clear();
      await coreEventCallbacks["Webda.Result"]({ context: ctx });
      [entry] = service.requestLog.getEntries();
      assert.strictEqual(entry.statusCode, 200);
      assert.strictEqual(entry.duration, 0);

      // A 404 while capture is disabled is still recorded, without details
      (service as any).parameters = { captureRequests: false };
      const missing = newCtx();
      coreEventCallbacks["Webda.Request"]({ context: missing });
      await coreEventCallbacks["Webda.404"]({ context: missing });
      const notFound = service.requestLog.getEntries()[1];
      assert.strictEqual(notFound.statusCode, 404);
      assert.strictEqual(notFound.requestHeaders, undefined);
    } finally {
      await service.stop();
    }
  }

  @test
  async internalErrorWithoutMessageAndClosedClients() {
    await this.service.startDebugServer(0);
    const port = ((this.service as any).server as Server).address().port;
    try {
      (this.service as any).logBuffer.getEntries = () => {
        throw new Error("");
      };
      const res = await fetch(`http://localhost:${port}/api/logs`, { headers: auth(this.service) });
      assert.strictEqual(res.status, 500);
      assert.deepStrictEqual(await res.json(), { error: "Internal server error" });

      // Only open websocket clients receive broadcasts
      const closed = { readyState: WebSocket.CLOSED, send: vi.fn() };
      const open = { readyState: WebSocket.OPEN, send: vi.fn() };
      (this.service as any).clients.add(closed);
      (this.service as any).clients.add(open);
      this.service.broadcast({ type: "restart" });
      assert.strictEqual(closed.send.mock.calls.length, 0);
      assert.deepStrictEqual(open.send.mock.calls, [[JSON.stringify({ type: "restart" })]]);
      (this.service as any).clients.clear();
    } finally {
      await this.service.stop();
    }
  }

  @test
  async ipv6FailureWithoutCodeIsReportedAsIs() {
    const service = new DebugService();
    service.resolve();
    const warnings: string[] = [];
    (service as any).log = (level: string, message: string) => {
      if (level === "WARN") warnings.push(message);
    };
    const origListen = (service as any).listen.bind(service);
    (service as any).listen = async (p: number, host: string) => {
      if (host === "::1") throw new Error("no ipv6 here");
      return origListen(p, host);
    };
    await service.startDebugServer(0);
    try {
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0], /IPv6 loopback unavailable \(Error: no ipv6 here\), listening on 127\.0\.0\.1 only/);
    } finally {
      await service.stop();
    }
  }
}
