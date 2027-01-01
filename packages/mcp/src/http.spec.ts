import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  HttpContext,
  registerOperation,
  useApplication,
  useCoreEvents,
  useRouter,
  useService,
  WebContext,
  WebdaError
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createInProcessConnection,
  FIXTURE_SERVICES,
  fixtureGate,
  fixtureTrace,
  McpFixtureTest,
  registerFixture
} from "../test/fixture.js";
import { McpService, McpServiceParameters } from "./mcpservice.service.js";
import { toRequest, writeResponse } from "./bridge.js";
import { EventEmitter, once } from "node:events";
import { request } from "node:http";
import { vi } from "vitest";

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
        Mcp: {
          type: "Webda/McpService",
          authenticator: "TestAuth",
          maxOutputBytes: 1024,
          maxSessionCalls: 2,
          maxAnonymousCalls: 3
        }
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
  async anOpenSessionFollowsTheConfiguration() {
    const origin = "https://app.example";
    const url = await this.url();
    let id: string | null = null;
    const post = (body: any) =>
      fetch(url, {
        method: "POST",
        headers: { ...HEADERS, origin, ...(id ? { "mcp-session-id": id } : {}) },
        body: JSON.stringify(body)
      });
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    // The router lets the origins through: the MCP service checks them itself
    const filter = { checkRequest: async () => true };
    const router: any = useRouter();
    router.registerCORSFilter(filter);
    const { client } = await this.client();
    const echo = () => client.callTool({ name: "Fixture.Echo", arguments: { text: "a".repeat(100) } });
    try {
      assert.deepStrictEqual(await changeParameters({ Mcp: { allowedOrigins: [origin] } }), []);
      const opened = await post(INIT);
      assert.strictEqual(opened.status, 200);
      await opened.text();
      id = opened.headers.get("mcp-session-id");
      const listed = await post(list);
      assert.strictEqual(listed.status, 200);
      await listed.text();
      await changeParameters({ Mcp: { allowedOrigins: ["https://other.example"] } });
      assert.strictEqual((await post(list)).status, 403);
      await changeParameters({ Mcp: { allowedOrigins: [origin] } });
      assert.strictEqual((await post(list)).status, 200);
      // The limit of the answers too
      const accepted = JSON.stringify(await echo());
      assert.ok(accepted.includes("a".repeat(100)), accepted);
      assert.deepStrictEqual(await changeParameters({ Mcp: { maxOutputBytes: 50 } }), []);
      const limited = JSON.stringify(await echo());
      assert.ok(!limited.includes("a".repeat(100)), limited);
    } finally {
      await changeParameters({});
      router._requestCORSFilters.splice(router._requestCORSFilters.indexOf(filter), 1);
      await client.close();
    }
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    // The route and the resources are registered once, the authenticator is resolved once and knows the route
    assert.deepStrictEqual(getStartReads("Mcp"), ["authenticator", "openapi", "resources", "url"]);
  }

  @test
  async theDelaysFollowTheConfiguration() {
    const mcp: any = useService("Mcp" as any);
    const { client } = await this.client();
    const start = (address: string, signal = new AbortController().signal) =>
      mcp.calls.start({}, { address }, "Test.Run", signal);
    const ends: (() => void)[] = [];
    try {
      await client.listTools();
      assert.strictEqual(await mcp.sessions.evictIdle(), 0);
      assert.ok(mcp.sessions.all().length > 0);
      assert.deepStrictEqual(
        await changeParameters({ Mcp: { sessionTimeout: -1, abandonDelay: 0.01, maxAnonymousCalls: 1 } }),
        []
      );
      await mcp.sessions.evictIdle();
      assert.strictEqual(mcp.sessions.all().length, 0);
      // An operation that goes on without its client leaves its place to the others after the new delay
      const left = new AbortController();
      ends.push(start("10.0.0.1", left.signal));
      assert.throws(() => start("10.0.0.2"), WebdaError.TooManyRequests);
      left.abort();
      await new Promise(resolve => setTimeout(resolve, 100));
      ends.push(start("10.0.0.2"));
    } finally {
      ends.forEach(end => end());
      await changeParameters({});
      await client.close().catch(() => {});
    }
  }

  @test
  async anOperationExcludedByAChangeIsNotATool() {
    const { client } = await this.client();
    const tools = async () => (await client.listTools()).tools.map(tool => tool.name);
    try {
      assert.ok((await tools()).includes("Fixture.Echo"));
      assert.deepStrictEqual(await changeParameters({ Mcp: { operations: ["*", "!Fixture.Echo"] } }), []);
      assert.ok(!(await tools()).includes("Fixture.Echo"));
      const refused: any = await client.callTool({ name: "Fixture.Echo", arguments: { text: "a" } }).catch(err => err);
      assert.ok(refused instanceof Error || refused.isError, JSON.stringify(refused));
    } finally {
      await changeParameters({});
      await client.close();
    }
    assert.ok((useService("Mcp" as any) as any).tools.get("Fixture.Echo"));
  }

  @test
  async withoutAllowedOriginAnOriginIsRefused() {
    const foreign = "https://app.example";
    const url = await this.url();
    const mcp: any = useService("Mcp" as any);
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    const post = async (body: any, headers: Record<string, string> = {}) => {
      const res = await fetch(url, { method: "POST", headers: { ...HEADERS, ...headers }, body: JSON.stringify(body) });
      await res.text();
      return res;
    };
    const filter = { checkRequest: async () => true };
    const router: any = useRouter();
    router.registerCORSFilter(filter);
    try {
      for (const known of [true, false]) {
        if (!known) mcp.requestOrigin = () => undefined;
        mcp.isHostAllowed = () => true;
        await changeParameters({ Mcp: { allowedOrigins: [foreign] } });
        const opened = await post(INIT, { origin: foreign });
        assert.strictEqual(opened.status, 200);
        const session = { "mcp-session-id": opened.headers.get("mcp-session-id")! };
        assert.strictEqual((await post(list, { ...session, origin: foreign })).status, 200);
        await changeParameters({});
        assert.strictEqual((await post(list, { ...session, origin: foreign })).status, 403, `open, ${known}`);
        assert.strictEqual((await post(INIT, { origin: foreign })).status, 403, `new, ${known}`);
        assert.strictEqual((await post(list, session)).status, 200);
        assert.strictEqual((await post(INIT)).status, 200);
      }
    } finally {
      delete mcp.requestOrigin;
      delete mcp.isHostAllowed;
      await changeParameters({});
      router._requestCORSFilters.splice(router._requestCORSFilters.indexOf(filter), 1);
    }
  }

  @test
  async aRefusedRequestIsNotAnActivity() {
    // Not the client of the SDK: it opens a stream by itself, which is an activity
    const opened = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "x-test-user": "alice" },
      body: JSON.stringify(INIT)
    });
    await opened.text();
    const id = opened.headers.get("mcp-session-id")!;
    const entry = (useService("Mcp" as any) as any).sessions.get(id);
    const send = async (headers: Record<string, string>) => {
      entry.lastSeen = 1;
      const res = await fetch(await this.url(), {
        method: "POST",
        headers: { ...HEADERS, "mcp-session-id": id, "x-test-user": "alice", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      await res.text();
      return [res.status, entry.lastSeen > 1];
    };
    assert.deepStrictEqual(await send({ "x-test-user": "bob" }), [403, false]);
    assert.deepStrictEqual(await send({ "mcp-protocol-version": "1999-01-01" }), [400, false]);
    assert.deepStrictEqual(await send({}), [200, true]);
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

  @test
  async clientLeavingWithoutCancellingStopsTheCall() {
    const { client, transport } = await this.client();
    fixtureTrace.reset();
    const closed = new Promise<void>(resolve => (fixtureTrace.closed = resolve));
    const res = await fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": transport.sessionId! },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "Fixture.Wait", arguments: {}, _meta: { progressToken: 77 } }
      })
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value!).toString(), /notifications\/progress/);
    // The connection closes, no notifications/cancelled is sent
    await reader.cancel();
    await closed;
    assert.deepStrictEqual(fixtureTrace.steps, ["aborted", "closed"]);
    assert.ok((await client.listTools()).tools.length > 0);
    await client.close();
  }

  @test
  async aCancelledCallOfABatchLeavesTheOthers() {
    const { client, transport } = await this.client();
    await this.noCallLeft();
    fixtureTrace.reset();
    const closed = new Promise<void>(resolve => (fixtureTrace.closed = resolve));
    const post = async (body: unknown) =>
      fetch(await this.url(), {
        method: "POST",
        headers: { ...HEADERS, "mcp-session-id": transport.sessionId! },
        body: JSON.stringify(body)
      });
    const call = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "Fixture.Wait", arguments: {}, _meta: { progressToken: id } }
    });
    const reader = (await post([call(81), call(82)])).body!.getReader();
    let text = "";
    while (!text.includes('"progressToken":81') || !text.includes('"progressToken":82')) {
      text += Buffer.from((await reader.read()).value!).toString();
    }
    await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 81 } });
    await closed;
    assert.deepStrictEqual(fixtureTrace.steps, ["aborted", "closed"], "only one is stopped");
    const { calls } = useService<McpService>("Mcp") as any;
    assert.strictEqual(calls.count("anonymous"), 2, "the connection is still open");
    await reader.cancel();
    await this.noCallLeft();
    assert.strictEqual(fixtureTrace.steps.length, 4);
    await client.close();
  }

  /** Wait until every place is given back */
  async noCallLeft(): Promise<void> {
    const { calls } = useService<McpService>("Mcp") as any;
    while (calls.taken.size > 0) await new Promise(resolve => setImmediate(resolve));
  }

  /**
   * A response whose client reads when the test says so
   * @returns the response, as `writeResponse` gets it, and what was written
   */
  lateClient() {
    const written: string[] = [];
    const out: any = Object.assign(new EventEmitter(), {
      write: (chunk: Buffer) => {
        written.push(chunk.toString());
        out.emit("written");
        return false;
      },
      destroy: () => {
        out.destroyed = true;
        out.emit("close");
      }
    });
    return { out, written, ctx: { writeHead: () => {}, getOutputStream: async () => out } as any };
  }

  @test
  async writesNoFasterThanTheClientReads() {
    const { out, written, ctx } = this.lateClient();
    const chunks = ["a", "b", "c"];
    const body = new ReadableStream(
      {
        /** @param controller - takes the next chunk */
        pull(controller) {
          if (chunks.length) controller.enqueue(Buffer.from(chunks.shift()!));
          else controller.close();
        }
      },
      { highWaterMark: 0 }
    );
    let over = false;
    const first = once(out, "written");
    const response = writeResponse(ctx, new Response(body)).then(() => (over = true));
    await first;
    for (const expected of [["a"], ["a", "b"], ["a", "b", "c"]]) {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepStrictEqual(written, expected);
      assert.strictEqual(over, false);
      const next = expected.length < 3 ? once(out, "written") : undefined;
      out.emit("drain");
      await next;
    }
    await response;
    assert.deepStrictEqual([out.listenerCount("drain"), out.listenerCount("close")], [0, 0]);
  }

  @test
  async eachPartThatIsReadIsProgress() {
    const { out, written, ctx } = this.lateClient();
    vi.useFakeTimers();
    try {
      const response = writeResponse(ctx, new Response("a".repeat(300_000)), { stallDelay: 1000 });
      const parts = Math.ceil(300_000 / 65_536);
      for (let i = 1; i <= parts; i++) {
        await vi.advanceTimersByTimeAsync(999);
        assert.strictEqual(written.length, i);
        assert.strictEqual(!!out.destroyed, false);
        out.emit("drain");
      }
      await response;
      assert.strictEqual(written.join("").length, 300_000);

      const stalled = this.lateClient();
      const cut = writeResponse(stalled.ctx, new Response("a".repeat(300_000)), { stallDelay: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      await cut;
      assert.strictEqual(stalled.out.destroyed, true);
      assert.strictEqual(stalled.written.length, 1, "nothing is written once it is gone");
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async aClientThatReadsNothingIsDisconnected() {
    const endless = () => new Response(new ReadableStream({ start: c => c.enqueue(Buffer.from("a")) }));
    let left = 0;
    const late = this.lateClient();
    await writeResponse(late.ctx, endless(), { onLeave: () => left++, stallDelay: 1 });
    assert.strictEqual(late.out.destroyed, true);
    assert.strictEqual(left, 1);
    // At once when nothing more has to be written
    const cancelled = this.lateClient();
    const controller = new AbortController();
    cancelled.out.once("written", () => setImmediate(() => controller.abort()));
    await writeResponse(cancelled.ctx, endless(), { signal: controller.signal });
    assert.strictEqual(cancelled.out.destroyed, true);
  }

  @test
  async aCallKeepsItsPlaceUntilItsAnswerIsDelivered() {
    const { transport, client } = await this.client();
    const mcp = useService<McpService>("Mcp") as any;
    const http = useService("HttpServer" as any) as any;
    await this.noCallLeft();
    // The socket of the client is always late
    let out: any;
    const seen = new Promise<void>(resolve => {
      /**
       * Take the response of the call: the client also opens a stream of notifications
       * @param req - the request
       * @param res - its response
       */
      const take = (req: any, res: any) => {
        if (req.method !== "POST") return;
        http.server.off("request", take);
        out = res;
        const { write } = res;
        res.write = (...args: any[]) => {
          write.apply(res, args);
          if (String(args[0]).includes("1.2.3")) resolve();
          return false;
        };
      };
      http.server.prependListener("request", take);
    });
    const res = fetch(await this.url(), {
      method: "POST",
      headers: { ...HEADERS, "mcp-session-id": transport.sessionId! },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "Fixture.Version", arguments: {} }
      })
    });
    await seen;
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(mcp.calls.count("anonymous"), 1);
    out.emit("drain");
    await (await res).text();
    await this.noCallLeft();
    await client.close();
  }

  @test
  async runningCallsAreLimitedPerSessionAndForAnonymousCallers() {
    fixtureTrace.reset();
    const controller = new AbortController();
    const running: Promise<unknown>[] = [];
    /**
     * Start a call that runs until it is cancelled
     * @param client - the caller
     * @returns once the operation yielded
     */
    const start = (client: Client) =>
      new Promise<void>((resolve, reject) => {
        const call = client.callTool({ name: "Fixture.Wait", arguments: {} }, undefined, {
          onprogress: () => resolve(),
          signal: controller.signal
        });
        running.push(assert.rejects(call));
        call.then(result => reject(new Error(JSON.stringify(result))), reject);
      });
    /**
     * @param client - the caller
     * @returns the result of a call that ends at once
     */
    const version = (client: Client) => client.callTool({ name: "Fixture.Version", arguments: {} });
    const refused = {
      isError: true,
      content: [{ type: "text", text: "TOO_MANY_REQUESTS: Too many running calls, try again once one of them is over" }]
    };
    const [first, second, alice] = [await this.client(), await this.client(), await this.client("alice")];

    await start(first.client);
    await start(first.client);
    assert.deepStrictEqual(await version(first.client), refused, "limit of the session");
    await assert.rejects(first.client.readResource({ uri: "webda://Thing/alpha" }), /Too many running calls/);
    assert.ok(!(await version(second.client)).isError, "another session");
    await start(second.client);
    assert.deepStrictEqual(await version(second.client), refused, "limit of the anonymous callers");
    assert.ok(!(await version(alice.client)).isError, "a known caller");

    const closed = new Promise<void>(resolve => {
      fixtureTrace.closed = () => fixtureTrace.steps.filter(s => s === "closed").length === 3 && resolve();
    });
    controller.abort();
    await Promise.all(running);
    await closed;
    await this.noCallLeft();
    assert.ok(!(await version(first.client)).isError, "the calls are over");
    await Promise.all([first, second, alice].map(c => c.client.close()));
  }

  @test
  async clientGoneBeforeTheAnswerIsNoticed() {
    let left = 0;
    let cancelled = false;
    const body = new ReadableStream({
      /** The answer is not read anymore */
      cancel() {
        cancelled = true;
      }
    });
    const ctx: any = { writeHead: () => {}, getOutputStream: async () => ({ destroyed: true }) };
    await writeResponse(ctx, new Response(body), { onLeave: () => left++ });
    assert.strictEqual(left, 1);
    assert.ok(cancelled);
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
      // The closest proxy adds the last value
      const post = (forwarded: string) => this.rawPost({ host: "internal.proxy", "x-forwarded-host": forwarded }, INIT);
      assert.strictEqual(await post(`localhost:${port}, evil.example`), 403);
      assert.strictEqual(await post(`evil.example, localhost:${port}`), 200);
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
      // Only a session being opened makes room: a request that opens none evicts nobody
      const live = service.sessions.all().map((entry: any) => entry.id);
      for (const request of [
        { method: "GET", headers: { ...HEADERS, accept: "text/event-stream" } },
        { method: "DELETE", headers: HEADERS },
        { method: "POST", headers: HEADERS, body: "" },
        { method: "POST", headers: HEADERS, body: "{not json" }
      ]) {
        const refused = await fetch(await this.url(), request);
        assert.ok(refused.status >= 400 && refused.status < 500, `${request.method} ${refused.status}`);
        await refused.body?.cancel();
      }
      assert.deepStrictEqual(
        service.sessions.all().map((entry: any) => entry.id),
        live
      );
    } finally {
      service.parameters.maxSessions = previous;
    }
  }

  @test
  async anonymousCallerGets429WhenAuthenticatedSessionsFillCap() {
    const service = useService("Mcp" as any) as any;
    await service.sessions.closeAll();
    const previous = service.parameters.maxSessions;
    service.parameters.maxSessions = 1;
    try {
      const authed = await fetch(await this.url(), {
        method: "POST",
        headers: { ...HEADERS, "x-test-user": "alice" },
        body: JSON.stringify(INIT)
      });
      assert.strictEqual(authed.status, 200);
      await authed.body?.cancel();
      const anon = await fetch(await this.url(), {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify(INIT)
      });
      assert.strictEqual(anon.status, 429);
      await anon.body?.cancel();
    } finally {
      service.parameters.maxSessions = previous;
      await service.sessions.closeAll();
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

  @test
  aChangeOfTheLimitsApplies() {
    const service: any = new McpService("Limits", new McpServiceParameters().load({ url: false, maxCallerCalls: 1 }));
    const start = (caller: any) => service.calls.start({}, caller, "Test.Run", new AbortController().signal);
    return service
      .resolve()
      .init()
      .then(() => {
        start({ userId: "alice" });
        assert.throws(() => start({ userId: "alice" }), WebdaError.TooManyRequests);
        service.getParameters().load({ url: false, maxSessionCalls: 5, maxCallerCalls: 2, maxAnonymousCalls: 1 });
        start({ userId: "alice" });
        assert.throws(() => start({ userId: "alice" }), WebdaError.TooManyRequests);
        start({ address: "10.0.0.1" });
        assert.throws(() => start({ address: "10.0.0.2" }), WebdaError.TooManyRequests);
      })
      .finally(() => service.stop());
  }
}
