import { suite, test } from "@webda/test";
import * as assert from "assert";
import { HttpContext, registerOperation, useApplication, useCoreEvents, useService, WebContext } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createInProcessConnection,
  FIXTURE_SERVICES,
  fixtureGate,
  McpFixtureTest,
  registerFixture
} from "../test/fixture.js";
import { McpService } from "./mcpservice.service.js";
import { toRequest } from "./bridge.js";
import { request } from "node:http";

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } }
};
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

@suite
class McpHttpTest extends McpFixtureTest {
  port: number;

  /**
   * @returns configuration with HttpServer and the MCP service
   */
  getTestConfiguration(): any {
    return {
      services: {
        ...FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, requestLimit: 3000 },
        TestAuth: { type: "Webda/HeaderAuthenticator" },
        Mcp: { type: "Webda/McpService", authenticator: "TestAuth", maxOutputBytes: 1024 }
      }
    };
  }

  /**
   * @param app - test application
   */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/McpService", McpService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /**
   * Start the HTTP server once and register fixture operations
   * @returns base URL of the MCP endpoint
   */
  async url(): Promise<string> {
    registerFixture();
    if (!this.port) {
      const http = useService("HttpServer" as any) as any;
      await http.start("127.0.0.1", 0);
      for (let i = 0; i < 100 && !http.server?.listening; i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      this.port = http.server.address().port;
    }
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  /**
   * @param user - value of x-test-user, if any
   * @returns a connected SDK client and its transport
   */
  async client(user?: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    const transport = new StreamableHTTPClientTransport(new URL(await this.url()), {
      requestInit: { headers: user ? { "x-test-user": user } : {} }
    });
    const client = new Client({ name: "spec", version: "1.0.0" });
    await client.connect(transport);
    return { client, transport };
  }

  @test
  async listsAndCallsTools() {
    const { client } = await this.client();
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("Fixture.Echo"));
    const result = await client.callTool({ name: "Fixture.Echo", arguments: { text: "over http" } });
    assert.deepStrictEqual(result.structuredContent, { text: "over http" });
    await client.close();
  }

  @test
  async filtersToolsPerCaller() {
    const anonymous = await this.client();
    assert.ok(!(await anonymous.client.listTools()).tools.some(t => t.name === "Fixture.Secret"));
    const alice = await this.client("alice");
    assert.ok((await alice.client.listTools()).tools.some(t => t.name === "Fixture.Secret"));
    const secret = await alice.client.callTool({ name: "Fixture.Secret", arguments: {} });
    assert.deepStrictEqual(JSON.parse((secret.content[0] as any).text), { secret: 42 });
  }

  @test
  async streamsProgressIncrementallyOverSse() {
    const { client } = await this.client();
    const steps: number[] = [];
    // Fixture.Gate yields step 1, then blocks until the gate opens. The gate is
    // opened from the progress callback, so this deadlocks (and times out)
    // unless the first SSE event reaches the client before the response ends.
    const result = await client.callTool({ name: "Fixture.Gate", arguments: {} }, undefined, {
      onprogress: p => {
        steps.push(JSON.parse(p.message).step);
        fixtureGate.open();
      },
      timeout: 5000
    });
    assert.deepStrictEqual(steps, [1, 2]);
    assert.deepStrictEqual(JSON.parse((result.content[0] as any).text).items, [{ step: 1 }, { step: 2 }]);
  }

  @test
  async readsResources() {
    const { client } = await this.client();
    const read = await client.readResource({ uri: "webda://Thing/alpha" });
    assert.deepStrictEqual(JSON.parse((read.contents[0] as any).text), { slug: "alpha", label: "First" });
  }

  @test
  async rejectsSessionOfAnotherUser() {
    const { transport } = await this.client("alice");
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": transport.sessionId, "x-test-user": "bob" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    });
    assert.strictEqual(res.status, 403);
  }

  @test
  async unknownSessionIs404AndMissingSessionIs400() {
    const url = await this.url();
    const unknown = await fetch(url, {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": "00000000-0000-0000-0000-000000000000" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    });
    assert.strictEqual(unknown.status, 404);
    const missing = await fetch(url, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    });
    assert.strictEqual(missing.status, 400);
  }

  @test
  async malformedJsonIsParseError() {
    const res = await fetch(await this.url(), { method: "POST", headers: HEADERS, body: "{not json" });
    assert.strictEqual(res.status, 400);
    const body = await res.json();
    assert.strictEqual(body.error.code, -32700);
  }

  @test
  async oversizedMessageIsRefused() {
    const started = Date.now();
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ ...INIT, padding: "a".repeat(3000) })
    });
    assert.strictEqual(res.status, 413);
    assert.ok(Date.now() - started < 1000);
  }

  @test
  async rejectsForeignOrigin() {
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, origin: "http://evil.example" },
      body: JSON.stringify(INIT)
    });
    assert.strictEqual(res.status, 403);
  }

  @test
  async deleteEndsTheSession() {
    const { transport } = await this.client();
    const id = transport.sessionId;
    await transport.terminateSession();
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    });
    assert.strictEqual(res.status, 404);
  }

  @test
  async notifiesToolListChanged() {
    const { client } = await this.client();
    let notified = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      notified = true;
    });
    // give the client time to open its GET notification stream
    await new Promise(r => setTimeout(r, 200));
    registerOperation("Fixture.Late", { service: "Fixture", method: "version", input: "void", output: "void" });
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("Fixture.Late"));
    for (let i = 0; i < 50 && !notified; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.strictEqual(notified, true);
  }

  @test
  async clientAbortStopsStream() {
    const { client } = await this.client();
    const controller = new AbortController();
    const call = client.callTool({ name: "Fixture.Gate", arguments: {} }, undefined, {
      onprogress: () => controller.abort(),
      signal: controller.signal
    });
    await assert.rejects(call);
    fixtureGate.open();
    // the server must still answer new requests on the same session
    assert.ok((await client.listTools()).tools.length > 0);
  }

  /**
   * POST with an explicit Host header (fetch does not allow overriding it)
   * @param headers - request headers
   * @param body - JSON body
   * @returns the HTTP status
   */
  async rawPost(headers: Record<string, string>, body: any): Promise<number> {
    await this.url();
    const http = useService("HttpServer" as any) as any;
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: this.port,
          path: "/mcp",
          method: "POST",
          headers: { ...HEADERS, ...headers },
          createConnection: createInProcessConnection(http.server) as any
        },
        res => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  @test
  async rejectsForeignHost() {
    const port = (await this.url(), this.port);
    assert.strictEqual(
      await this.rawPost({ host: `evil.example:${port}`, origin: `http://evil.example:${port}` }, INIT),
      403
    );
    assert.strictEqual(await this.rawPost({ host: `localhost:${port}` }, INIT), 200);
  }

  @test
  async acceptsIpv6LoopbackHost() {
    const port = (await this.url(), this.port);
    assert.strictEqual(await this.rawPost({ host: `[::1]:${port}` }, INIT), 200);
    assert.strictEqual(await this.rawPost({ host: `[::1]:${port}`, origin: `http://[::1]:${port}` }, INIT), 200);
    assert.strictEqual(await this.rawPost({ host: `[::2]:${port}` }, INIT), 403);
    // Refused by HttpServer before the endpoint
    assert.strictEqual(await this.rawPost({ host: `localhost@evil.example:${port}` }, INIT), 400);
  }

  @test
  async forwardedHostIsCheckedWhenTrusted() {
    const port = (await this.url(), this.port);
    // untrusted source: HttpServer itself refuses forwarded headers
    assert.strictEqual(
      await this.rawPost({ host: `localhost:${port}`, "x-forwarded-host": "evil.example" }, INIT),
      400
    );
    const http = useService("HttpServer" as any) as any;
    const checker = http.subnetChecker;
    http.subnetChecker = () => true;
    try {
      // behind a trusted proxy the forwarded host is the one checked
      assert.strictEqual(
        await this.rawPost({ host: `localhost:${port}`, "x-forwarded-host": "evil.example" }, INIT),
        403
      );
      assert.strictEqual(
        await this.rawPost({ host: "internal.proxy", "x-forwarded-host": `localhost:${port}` }, INIT),
        200
      );
    } finally {
      http.subnetChecker = checker;
    }
  }

  @test
  async unauthorizedIs401() {
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "x-test-user": "reject" },
      body: JSON.stringify(INIT)
    });
    assert.strictEqual(res.status, 401);
  }

  @test
  async limitsSessionCountByEvictingTheLeastRecentlyUsed() {
    const service = useService("Mcp" as any) as any;
    await service.sessions.closeAll();
    const oldest = await this.client();
    await new Promise(r => setTimeout(r, 5));
    const recent = await this.client();
    const previous = service.parameters.maxSessions;
    service.parameters.maxSessions = 2;
    try {
      const res = await fetch(await this.url(), { method: "POST", headers: HEADERS, body: JSON.stringify(INIT) });
      assert.strictEqual(res.status, 200);
      assert.ok(res.headers.get("mcp-session-id"));
      await res.body?.cancel();
      assert.strictEqual(service.sessions.all().length, 2);
      // the least recently used session was closed
      const stale = await fetch(await this.url(), {
        method: "POST",
        headers: { ...HEADERS, "mcp-session-id": oldest.transport.sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      assert.strictEqual(stale.status, 404);
      // the more recent one keeps working
      assert.ok((await recent.client.listTools()).tools.length > 0);
    } finally {
      service.parameters.maxSessions = previous;
    }
  }

  /**
   * Call Fixture.Headers over a session whose requests carry `headers`
   * @param headers - extra request headers
   * @returns what the operation saw
   */
  async seenHeaders(headers: Record<string, string>): Promise<any> {
    registerOperation("Fixture.Headers", { service: "Fixture", method: "headers", input: "void", output: "void" });
    const transport = new StreamableHTTPClientTransport(new URL(await this.url()), { requestInit: { headers } });
    const client = new Client({ name: "spec", version: "1.0.0" });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "Fixture.Headers", arguments: {} });
      return JSON.parse((result.content[0] as any).text);
    } finally {
      await client.close();
    }
  }

  @test
  async forwardsOnlyAllowlistedHeaders() {
    const mcp = useService<McpService>("Mcp");
    const sent = {
      "x-example-key": "k1",
      "x-other": "o",
      "x-test-user": "alice",
      cookie: "a=b",
      authorization: "Bearer t"
    };
    const addresses: (string | undefined)[] = [];
    const off = useCoreEvents("Webda.OperationSuccess", ({ context }) => {
      addresses.push((context as WebContext).getHttpContext().getClientIp());
    });
    // default: the operation sees where the request was sent, and none of its headers
    assert.deepStrictEqual(await this.seenHeaders(sent), {
      http: true,
      key: null,
      other: null,
      authorization: null,
      cookie: null,
      user: null,
      path: "/mcp"
    });
    off();
    assert.strictEqual(addresses.length, 1);
    assert.ok(["127.0.0.1", "::1"].includes(addresses[0]!), addresses[0]);
    mcp.getParameters().forwardHeaders = ["X-Example-Key", "authorization", "cookie"];
    try {
      assert.deepStrictEqual(await this.seenHeaders(sent), {
        http: true,
        key: "k1",
        other: null,
        authorization: null,
        cookie: null,
        user: null,
        path: "/mcp"
      });
      const missing = await this.seenHeaders({ "x-test-user": "alice" });
      assert.strictEqual(missing.http, true);
      assert.strictEqual(missing.key, null);
    } finally {
      mcp.getParameters().forwardHeaders = [];
    }
  }

  @test
  async forwardedHeadersBelongToEachRequestNotTheSession() {
    const mcp = useService<McpService>("Mcp");
    mcp.getParameters().forwardHeaders = ["x-example-key"];
    registerOperation("Fixture.Headers", { service: "Fixture", method: "headers", input: "void", output: "void" });
    let key: string | undefined = "first";
    const transport = new StreamableHTTPClientTransport(new URL(await this.url()), {
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        if (key) headers.set("x-example-key", key);
        else headers.delete("x-example-key");
        return fetch(url, { ...init, headers });
      }
    });
    const client = new Client({ name: "spec", version: "1.0.0" });
    try {
      await client.connect(transport);
      const call = async () =>
        JSON.parse(((await client.callTool({ name: "Fixture.Headers", arguments: {} })).content[0] as any).text).key;
      assert.strictEqual(await call(), "first");
      key = "second";
      assert.strictEqual(await call(), "second");
      key = undefined;
      assert.strictEqual(await call(), null);
    } finally {
      mcp.getParameters().forwardHeaders = [];
      await client.close();
    }
  }

  @test
  async coversBridgeArrayHeadersAndServiceEdgeCases() {
    // 1. toRequest with array-valued header
    const httpCtx = new HttpContext("localhost", "POST", "/mcp", "http", 8080, {
      "x-multi": ["a", "b"] as any,
      "x-undef": undefined as any
    });
    const fakeCtx: any = {
      getHttpContext: () => httpCtx,
      getRequestBody: async () => "{}"
    };
    const webReq = await toRequest(fakeCtx);
    assert.strictEqual(webReq.headers.get("x-multi"), "a, b");
    // a request target without its leading slash is still resolved against the origin
    const bareCtx: any = { getHttpContext: () => new HttpContext("localhost", "POST", "mcp", "http", 8080, {}) };
    assert.strictEqual(toRequest(bareCtx, "{}", new URL("http://localhost:8080")).url, "http://localhost:8080/mcp");

    // 2. resolve() when authenticator does not implement authenticate()
    const mcp = useService<McpService>("Mcp");
    const origAuth = mcp.getParameters().authenticator;
    mcp.getParameters().authenticator = "Fixture";
    try {
      assert.throws(() => mcp.resolve(), /must implement authenticate/);
    } finally {
      mcp.getParameters().authenticator = origAuth;
      mcp.resolve();
    }

    // 3. init() schema resolver catch when getSchema throws
    const app = useApplication();
    const origGetSchema = app.getSchema.bind(app);
    app.getSchema = () => {
      throw new Error("schema failure");
    };
    try {
      assert.strictEqual((mcp as any).tools.resolve("Any"), undefined);
    } finally {
      app.getSchema = origGetSchema;
    }

    // 4. requestOrigin when new URL throws & isHostAllowed when allowedHosts includes "*"
    const badHostHttp = new HttpContext("localhost", "POST", "/mcp", "http", 8080, {
      host: "bad:host:port"
    });
    const badHostCtx: any = { getHttpContext: () => badHostHttp };
    assert.strictEqual((mcp as any).requestOrigin(badHostCtx), undefined);
    const origAllowedHosts = mcp.getParameters().allowedHosts;
    mcp.getParameters().allowedHosts = ["*"];
    try {
      assert.strictEqual((mcp as any).isHostAllowed(badHostCtx), true);
    } finally {
      mcp.getParameters().allowedHosts = origAllowedHosts;
    }

    // 5. JSON-RPC batch containing initialize without session id
    const batchRes = await fetch(await this.url(), {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify([INIT])
    });
    assert.strictEqual(batchRes.status, 200);
    await batchRes.body?.cancel();
  }

  @test
  async anotherInitReplacesTheSessionsAndTheirTimer() {
    const mcp: any = useService<McpService>("Mcp");
    const { evictTimer, sessions } = mcp;
    let closed = 0;
    const closeAll = sessions.closeAll.bind(sessions);
    sessions.closeAll = () => {
      closed++;
      return closeAll();
    };
    await mcp.init();
    assert.strictEqual(evictTimer._destroyed, true);
    assert.strictEqual(closed, 1);
    assert.notStrictEqual(mcp.sessions, sessions);
  }

  @test
  async requestsWithoutUsableHost() {
    const mcp = useService<McpService>("Mcp");
    // No Host header at all: no origin, refused unless every host is allowed
    for (const headers of [{}, { host: "localhost@evil.example" }, { host: "bad:host:port" }]) {
      const ctx: any = { getHttpContext: () => new HttpContext("localhost", "POST", "/mcp", "http", 8080, headers) };
      assert.strictEqual((mcp as any).requestOrigin(ctx), undefined);
      assert.strictEqual((mcp as any).isHostAllowed(ctx), false);
    }
    assert.strictEqual(await this.rawPost({ host: "bad:host:port" }, INIT), 400);
    const allowedHosts = mcp.getParameters().allowedHosts;
    mcp.getParameters().allowedHosts = ["*"];
    try {
      // Without an origin of the request, the session is created without any allowed origin of its own
      (mcp as any).requestOrigin = () => undefined;
      assert.strictEqual(await this.rawPost({ host: "evil.example" }, INIT), 200);
    } finally {
      delete (mcp as any).requestOrigin;
      mcp.getParameters().allowedHosts = allowedHosts;
    }
  }

  @test
  async forwardedRequestKeepsTheLastValueOfARepeatedHeader() {
    const mcp = useService<McpService>("Mcp");
    mcp.getParameters().forwardHeaders = ["X-Example-Key", "x-missing"];
    try {
      const http = new HttpContext("mcp.example.com", "POST", "/mcp", "https", 8443, {
        "x-example-key": ["first", "last"] as any
      });
      assert.deepStrictEqual((mcp as any).forwardedRequest({ getHttpContext: () => http }), {
        hostname: "mcp.example.com",
        protocol: "https",
        port: http.getPort(),
        uri: "/mcp",
        headers: { "x-example-key": "last" },
        clientIp: undefined
      });
      http.setClientIp("2001:DB8::1");
      mcp.getParameters().forwardHeaders = [];
      assert.deepStrictEqual((mcp as any).forwardedRequest({ getHttpContext: () => http }), {
        hostname: "mcp.example.com",
        protocol: "https",
        port: http.getPort(),
        uri: "/mcp",
        headers: {},
        clientIp: "2001:db8::1"
      });
    } finally {
      mcp.getParameters().forwardHeaders = [];
    }
  }

  @test
  async stdioOnlyServiceWithoutResources() {
    const bound: string[] = [];
    const auth = useService("TestAuth" as any) as any;
    auth.bindResource = (path: string) => bound.push(path);
    try {
      const service = await this.addService(
        McpService,
        McpService.createConfiguration({ url: false, resources: false, authenticator: "TestAuth" }),
        "McpStdioOnly"
      );
      // Without an HTTP endpoint there is no resource to bind to the authenticator
      assert.deepStrictEqual(bound, []);
      assert.strictEqual(service.getParameters().resources, false);
      registerFixture();
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await service.serveStdio(serverTransport);
      const client = new Client({ name: "spec", version: "1.0.0" });
      await client.connect(clientTransport);
      assert.strictEqual(client.getServerCapabilities().resources, undefined);
      assert.ok((await client.listTools()).tools.some(t => t.name === "Fixture.Echo"));
      await client.close();
      await service.stop();
    } finally {
      delete auth.bindResource;
    }
  }
}
