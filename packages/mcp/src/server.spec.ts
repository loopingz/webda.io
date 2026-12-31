import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  FeatureFlagProvider,
  InputTimeout,
  registerFeatureFlagProvider,
  registerOperation,
  registerOperationAuthorizer,
  Session,
  MarkdownTimeout,
  unregisterFeatureFlagProvider,
  unregisterOperationAuthorizer,
  useApplication,
  useCoreEvents,
  useInstanceStorage,
  useService,
  WebdaError
} from "@webda/core";
import { withUncheckedOutputs } from "@webda/core/lib/test/validation.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { BrokenModel, GadgetModel, WideModel, McpFixtureTest, fixtureTrace, registerFixture } from "../test/fixture.js";
import { createMcpServer, toolAccess } from "./server.js";
import { sessionContext } from "./invoke.js";
import { ToolRegistry } from "./tools.js";
import { encodeCursor, ResourceRegistry } from "./resources.js";

@suite
class McpServerTest extends McpFixtureTest {
  /**
   * Connect an SDK client to a server built over all registered operations
   * @param user - logged-in user id, or undefined for anonymous
   * @param options - token scopes and roles on the session, listOutOfScopeTools
   * @param options.scopes - session token scopes
   * @param options.roles - session roles
   * @param options.listOutOfScopeTools - list out-of-scope tools
   * @returns connected client
   */
  async connect(
    user?: string,
    options: { scopes?: string[]; roles?: string[]; listOutOfScopeTools?: boolean } = {}
  ): Promise<Client> {
    registerFixture();
    const ops = useInstanceStorage().operations;
    const tools = new ToolRegistry(name => useApplication().getSchema(name));
    tools.build(ops);
    const resources = new ResourceRegistry(["*"]);
    resources.build(ops);
    const session = new Session();
    if (user) session.login(user, user);
    if (options.scopes) session.scopes = options.scopes;
    if (options.roles) session.roles = options.roles;
    const server = createMcpServer({
      info: { name: "test", version: "1.0.0" },
      tools,
      resources,
      maxOutputBytes: 1024,
      listOutOfScopeTools: options.listOutOfScopeTools,
      getSession: () => session
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "spec", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  @test
  async listsToolsFilteredByPermission() {
    const anonymous = (await (await this.connect()).listTools()).tools.map(t => t.name);
    assert.ok(anonymous.includes("Fixture.Echo"));
    assert.ok(!anonymous.includes("Fixture.Secret"));
    assert.ok(!anonymous.includes("Fixture.Hidden"));
    assert.ok(!anonymous.includes("Fixture.NoMcp"));
    const alice = (await (await this.connect("alice")).listTools()).tools.map(t => t.name);
    assert.ok(alice.includes("Fixture.Secret"));
  }

  @test
  async listsToolsFilteredByAuthorizers() {
    const authorizer = async (_ctx, operationId) => operationId !== "Fixture.Echo";
    registerOperationAuthorizer(authorizer as any);
    try {
      const client = await this.connect();
      const names = (await client.listTools()).tools.map(t => t.name);
      assert.ok(!names.includes("Fixture.Echo"));
      assert.ok(names.includes("Fixture.Version"));
      await assert.rejects(() => client.callTool({ name: "Fixture.Echo", arguments: { text: "hi" } }), /Unknown tool/);
    } finally {
      unregisterOperationAuthorizer(authorizer as any);
    }
  }

  @test
  async listsToolsFilteredByFeatureFlags() {
    registerOperation("Fixture.Flagged", {
      service: "Fixture",
      method: "echo",
      input: "void",
      output: "void",
      featureFlag: "mcp-test-flag"
    });
    const provider: FeatureFlagProvider = {
      isEnabled(flag, ctx) {
        if (flag === "mcp-test-flag") {
          return ctx.session?.roles?.includes("beta");
        }
        return undefined;
      }
    };
    registerFeatureFlagProvider(provider, 10);
    try {
      const anonClient = await this.connect();
      const anonTools = (await anonClient.listTools()).tools.map(t => t.name);
      assert.ok(!anonTools.includes("Fixture.Flagged"), "Disabled tool should not appear in listTools");
      const reported: string[] = [];
      const stops = (["Webda.OperationRefused", "Webda.OperationFailure", "Webda.OperationDisabled"] as const).map(
        name =>
          useCoreEvents(name, ({ operationId, context }) => {
            reported.push(`${name} ${operationId} ${context.getTransport()}`);
          })
      );
      try {
        await assert.rejects(() => anonClient.callTool({ name: "Fixture.Flagged", arguments: {} }), /Unknown tool/);
      } finally {
        stops.forEach(stop => stop());
      }
      // A disabled tool does not exist: calling it is no refusal, and is reported as on the other transports. The
      // listing reported nothing
      assert.deepStrictEqual(reported, ["Webda.OperationDisabled Fixture.Flagged mcp"]);

      const betaClient = await this.connect("alice", { roles: ["beta"] });
      const betaTools = (await betaClient.listTools()).tools.map(t => t.name);
      assert.ok(betaTools.includes("Fixture.Flagged"), "Enabled tool should appear in listTools");
    } finally {
      unregisterFeatureFlagProvider(provider);
      delete useInstanceStorage().operations["Fixture.Flagged"];
    }
  }

  @test
  async callsTools() {
    const client = await this.connect();
    const result = await client.callTool({ name: "Fixture.Echo", arguments: { text: "hi" } });
    assert.deepStrictEqual(result.structuredContent, { text: "hi" });
    const version = await client.callTool({ name: "Fixture.Version", arguments: {} });
    assert.deepStrictEqual(version.content, [{ type: "text", text: '{"value":"1.2.3"}' }]);
  }

  @test
  async toolsDeclareNoOutputSchemaSoLooseResultsPassClientValidation() {
    const client = await this.connect();
    const { tools } = await client.listTools();
    assert.ok(tools.every(t => t.outputSchema === undefined));
    // Its declared output requires `text`: an outputSchema would make the SDK client reject it
    const result = await withUncheckedOutputs(() => client.callTool({ name: "Fixture.Loose", arguments: {} }));
    assert.notStrictEqual(result.isError, true);
    assert.deepStrictEqual(result.structuredContent, { other: 1 });
    const noop = await client.callTool({ name: "Fixture.Noop", arguments: {} });
    assert.deepStrictEqual(noop.content, [{ type: "text", text: "" }]);
    assert.strictEqual(noop.structuredContent, undefined);
  }

  @test
  async resourceReadTruncatesOnACharacterBoundary() {
    registerFixture();
    registerOperation("Wide.Get", {
      service: "Fixture",
      method: "wide",
      input: "Thing.primaryKey",
      output: "void",
      context: { model: WideModel, pkFields: ["slug"] }
    });
    let read;
    try {
      const client = await this.connect();
      read = await client.readResource({ uri: "webda://Wide/w" });
    } finally {
      // operations are process-wide: keep the other resource tests unaffected
      delete useInstanceStorage().operations["Wide.Get"];
    }
    const text = (read.contents[0] as any).text as string;
    assert.ok(!text.includes("\uFFFD"));
    assert.match(text, /\n\[output truncated: \d+ bytes exceeds maxOutputBytes 1024\]$/);
    const kept = text.slice(0, text.indexOf("\n[output truncated"));
    assert.ok(Buffer.byteLength(kept) <= 1024);
    assert.ok(Buffer.byteLength(kept) >= 1022);
  }

  @test
  async reportsClientErrorsAsToolErrors() {
    const client = await this.connect();
    const bad = await client.callTool({ name: "Fixture.Fail", arguments: { kind: "client" } });
    assert.strictEqual(bad.isError, true);
    assert.deepStrictEqual(bad.content, [{ type: "text", text: "BAD_REQUEST: Kind is not supported" }]);
    const internal = await client.callTool({ name: "Fixture.Fail", arguments: { kind: "server" } });
    assert.deepStrictEqual(internal.content, [{ type: "text", text: "Internal error" }]);
    const invalid = await client.callTool({ name: "Fixture.Echo", arguments: {} });
    assert.strictEqual(invalid.isError, true);
  }

  @test
  async unknownOrForbiddenToolIsInvalidParams() {
    const client = await this.connect();
    await assert.rejects(client.callTool({ name: "Fixture.Nope", arguments: {} }), /Unknown tool/);
    await assert.rejects(client.callTool({ name: "Fixture.Secret", arguments: {} }), /Unknown tool/);
  }

  @test
  async outOfScopeToolIsInsufficientScope() {
    // stand-in for the token scope authorizer: probe refusals outside the session scopes
    const authorizer = async (ctx, operationId, _op, { probe }) =>
      !probe || ctx.getSession().scopes.includes(operationId) ? true : "insufficient_scope";
    registerOperationAuthorizer(authorizer as any);
    try {
      const client = await this.connect(undefined, { scopes: ["Fixture.Echo"] });
      const names = (await client.listTools()).tools.map(t => t.name);
      assert.deepStrictEqual(names, ["Fixture.Echo"]);
      const err: any = await client.callTool({ name: "Fixture.Version", arguments: {} }).catch(e => e);
      assert.strictEqual(err.code, -32001);
      assert.match(err.message, /insufficient_scope/);
      assert.deepStrictEqual(err.data, { error: "insufficient_scope", scope: "Fixture.Echo Fixture.Version" });
      // permission denied stays unknown
      await assert.rejects(client.callTool({ name: "Fixture.Secret", arguments: {} }), /Unknown tool/);
      const listing = await this.connect(undefined, { scopes: ["Fixture.Echo"], listOutOfScopeTools: true });
      const all = (await listing.listTools()).tools.map(t => t.name);
      assert.ok(all.includes("Fixture.Version"));
      assert.ok(!all.includes("Fixture.Secret"));
    } finally {
      unregisterOperationAuthorizer(authorizer as any);
    }
  }

  @test
  async toolAccessLeavesProxiedSessionUntouched() {
    registerFixture();
    const authorizer = async (ctx, operationId, _op, { probe }) =>
      !probe || ctx.getSession().scopes.includes(operationId) ? true : "insufficient_scope";
    registerOperationAuthorizer(authorizer as any);
    try {
      const original = new Session();
      original.login("bob", "bob");
      original.scopes = ["Fixture.Echo"];
      const proxy = original.getProxy();
      assert.strictEqual(proxy.isDirty(), false);
      assert.strictEqual(await toolAccess(sessionContext(proxy), "Fixture.Version"), "out_of_scope");
      assert.deepStrictEqual(proxy.scopes, ["Fixture.Echo"]);
      assert.deepStrictEqual(original.scopes, ["Fixture.Echo"]);
      assert.strictEqual(original.isDirty(), false);
      assert.strictEqual(await toolAccess(sessionContext(proxy), "Fixture.Version"), "out_of_scope");
    } finally {
      unregisterOperationAuthorizer(authorizer as any);
    }
  }

  @test
  async toolAccessCopiesProxiedSessionWithNullFields() {
    registerFixture();
    const authorizer = async (ctx, operationId, _op, { probe }) =>
      !probe || ctx.getSession().scopes.includes(operationId) ? true : "insufficient_scope";
    registerOperationAuthorizer(authorizer as any);
    try {
      const original = new Session();
      original.login("bob", "bob");
      original.scopes = ["Fixture.Echo"];
      // A null field: reading it through the session proxy would build `new Proxy(null)`
      (original as any).nullable = null;
      (original as any).transientAmr = null;
      const proxy = original.getProxy();
      assert.strictEqual(await toolAccess(sessionContext(proxy), "Fixture.Version"), "out_of_scope");
      assert.strictEqual((original as any).nullable, null);
      assert.deepStrictEqual(original.scopes, ["Fixture.Echo"]);
      assert.strictEqual(original.isDirty(), false);
    } finally {
      unregisterOperationAuthorizer(authorizer as any);
    }
  }

  @test
  async sendsProgressForStreamingOperations() {
    const client = await this.connect();
    const progress: any[] = [];
    const result = await client.callTool({ name: "Fixture.Count", arguments: { n: 3 } }, undefined, {
      onprogress: p => progress.push(p)
    });
    assert.deepStrictEqual(
      progress.map(p => p.progress),
      [1, 2, 3]
    );
    assert.deepStrictEqual(
      progress.map(p => p.total),
      [3, 3, 3]
    );
    assert.deepStrictEqual(JSON.parse(progress[0].message), { index: 1, total: 3 });
    assert.deepStrictEqual(JSON.parse((result.content[0] as any).text).items.length, 3);
  }

  @test
  async stopsAStreamPastTheOutputLimit() {
    const client = await this.connect();
    fixtureTrace.reset();
    const progress: any[] = [];
    const result = await client.callTool({ name: "Fixture.Endless", arguments: {} }, undefined, {
      onprogress: p => progress.push(p)
    });
    // {"items":[...]}: 9 chunks of 111 bytes with their separators fit in 1024 bytes, the tenth does not
    assert.strictEqual(fixtureTrace.produced, 10);
    assert.deepStrictEqual(fixtureTrace.steps, ["closed"]);
    // The progress counts as well: it stops first
    assert.ok(progress.length > 0 && progress.length < 5, `${progress.length}`);
    const sent = progress.reduce((size, { message }) => size + message.length, 0);
    assert.ok(sent < 1024, `${sent}`);
    assert.strictEqual(result.isError, true);
    const text = (result.content[0] as any).text as string;
    assert.ok(text.startsWith('{"items":[{"data":"xxx'));
    assert.match(
      text,
      /\n\[output truncated: 1131 bytes exceeds maxOutputBytes 1024\]\n\[the operation was stopped before its end and failed: .*do not count on any of its changes\]$/
    );
  }

  @test
  async stopsAStreamedResourcePastTheOutputLimit() {
    registerFixture();
    registerOperation("Wide.Get", {
      service: "Fixture",
      method: "endless",
      input: "Thing.primaryKey",
      output: "void",
      context: { model: WideModel, pkFields: ["slug"] }
    });
    fixtureTrace.reset();
    let read;
    try {
      const client = await this.connect();
      read = await client.readResource({ uri: "webda://Wide/w" });
    } finally {
      delete useInstanceStorage().operations["Wide.Get"];
    }
    assert.strictEqual(fixtureTrace.produced, 10);
    assert.deepStrictEqual(fixtureTrace.steps, ["closed"]);
    assert.match(
      (read.contents[0] as any).text,
      /maxOutputBytes 1024\]\n\[the operation was stopped before its end and failed: /
    );
  }

  @test
  async readsAndListsResources() {
    const client = await this.connect();
    const templates = await client.listResourceTemplates();
    assert.deepStrictEqual(
      templates.resourceTemplates.map(t => t.uriTemplate),
      ["webda://Thing/{slug}"]
    );
    const read = await client.readResource({ uri: "webda://Thing/a%2Fb%20c" });
    assert.deepStrictEqual(JSON.parse((read.contents[0] as any).text), { slug: "a/b c", label: "Encoded" });
    await assert.rejects(client.readResource({ uri: "webda://Thing/missing" }), /Resource not found/);
    await assert.rejects(client.readResource({ uri: "webda://Nope/x" }), /Resource not found/);
    const uris: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listResources(cursor ? { cursor } : {});
      uris.push(...page.resources.map(r => r.uri));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepStrictEqual(uris, ["webda://Thing/alpha", "webda://Thing/a%2Fb%20c", "webda://Thing/beta"]);
  }

  @test
  async listsTemplatesFilteredByGetPermission() {
    registerFixture();
    registerOperation("Gadget.Get", {
      service: "Fixture",
      method: "getThing",
      input: "Thing.primaryKey",
      output: "void",
      permission: "userId = 'alice'",
      context: { model: GadgetModel, pkFields: ["slug"] }
    });
    const templates = async (user?: string) =>
      (await (await this.connect(user)).listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate);
    try {
      assert.deepStrictEqual(await templates(), ["webda://Thing/{slug}"]);
      assert.deepStrictEqual(await templates("alice"), ["webda://Gadget/{slug}", "webda://Thing/{slug}"]);
      const authorizer = async (_ctx, operationId) => operationId !== "Thing.Get";
      registerOperationAuthorizer(authorizer as any);
      try {
        assert.deepStrictEqual(await templates("alice"), ["webda://Gadget/{slug}"]);
      } finally {
        unregisterOperationAuthorizer(authorizer as any);
      }
    } finally {
      // operations are process-wide: keep the other resource tests unaffected
      delete useInstanceStorage().operations["Gadget.Get"];
    }
  }

  @test
  async paginatesTools() {
    for (let i = 0; i < 105; i++) {
      registerOperation(`Bulk.Op${i}`, { service: "Fixture", method: "version", input: "void", output: "void" });
    }
    const client = await this.connect();
    const first = await client.listTools();
    assert.strictEqual(first.tools.length, 100);
    assert.ok(first.nextCursor);
    const names = first.tools.map(t => t.name);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await client.listTools({ cursor });
      names.push(...page.tools.map(t => t.name));
      cursor = page.nextCursor;
    }
    assert.strictEqual(new Set(names).size, names.length);
    for (let i = 0; i < 105; i++) {
      assert.ok(names.includes(`Bulk.Op${i}`));
    }
  }

  @test
  async streamingWithoutProgressToken() {
    const client = await this.connect();
    const result = await client.callTool({ name: "Fixture.Count", arguments: { n: 3 } });
    assert.notStrictEqual(result.isError, true);
    assert.strictEqual(JSON.parse((result.content[0] as any).text).items.length, 3);
  }

  @test
  async skipsModelsWhoseQueryIsForbidden() {
    registerFixture();
    const op = (id: string, method: string, extra: any = {}) =>
      registerOperation(id, { service: "Fixture", method, input: "searchRequest", output: "void", ...extra });
    op("Gadget.Get", "getThing", { input: "Thing.primaryKey", context: { model: GadgetModel, pkFields: ["slug"] } });
    op("Gadgets.Query", "queryThings", { permission: "userId = 'alice'", context: { model: GadgetModel } });
    const list = async (user?: string) => {
      const client = await this.connect(user);
      const uris: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listResources(cursor ? { cursor } : {});
        uris.push(...page.resources.map(r => r.uri));
        cursor = page.nextCursor;
      } while (cursor);
      return uris;
    };
    assert.ok(!(await list()).some(u => u.startsWith("webda://Gadget/")));
    assert.ok((await list("alice")).some(u => u.startsWith("webda://Gadget/")));
  }

  @test
  async masksFailingQuery() {
    registerFixture();
    registerOperation("Broken.Get", {
      service: "Fixture",
      method: "getThing",
      input: "Thing.primaryKey",
      output: "void",
      context: { model: BrokenModel, pkFields: ["slug"] }
    });
    registerOperation("Brokens.Query", {
      service: "Fixture",
      method: "brokenQuery",
      input: "searchRequest",
      output: "void",
      context: { model: BrokenModel }
    });
    const client = await this.connect();
    const failure = async () => {
      let cursor: string | undefined;
      try {
        do {
          const page = await client.listResources(cursor ? { cursor } : {});
          cursor = page.nextCursor;
        } while (cursor);
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    };
    const message = await failure();
    assert.match(message, /Internal error/);
    assert.ok(!/db password/.test(message));
    // A server too busy says so: the client can try again
    (useService("Fixture" as any) as any).brokenQuery = () => {
      throw new MarkdownTimeout("too slow");
    };
    assert.match(await failure(), /too slow/);
    (useService("Fixture" as any) as any).brokenQuery = () => {
      throw new WebdaError.SessionUnverified();
    };
    assert.match(await failure(), /Session cannot be verified/);
  }

  @test
  async handlesResourceErrorsAndEmptyOrInvalidCursors() {
    registerFixture();
    const fixture = useService("Fixture" as any) as any;
    const origGetThing = fixture.getThing;
    fixture.getThing = (slug: string) => {
      if (slug === "mcp_err") {
        throw new McpError(ErrorCode.InvalidParams, "Custom MCP error");
      }
      if (slug === "bad_req") {
        throw new WebdaError.BadRequest("Bad slug format");
      }
      if (slug === "late") {
        throw new InputTimeout("Too long to validate");
      }
      return origGetThing.call(fixture, slug);
    };
    try {
      const client = await this.connect();
      await assert.rejects(client.readResource({ uri: "webda://Thing/mcp_err" }), /Custom MCP error/);
      await assert.rejects(client.readResource({ uri: "webda://Thing/bad_req" }), /Bad slug format/);
      await assert.rejects(client.readResource({ uri: "webda://Thing/late" }), /Too long to validate/);
      await assert.rejects(client.listResources({ cursor: encodeCursor({ model: "UnknownModel" }) }), /Invalid cursor/);
    } finally {
      fixture.getThing = origGetThing;
    }

    // Also test server with empty resources registry and server without resources option
    const tools = new ToolRegistry(name => useApplication().getSchema(name));
    tools.build(useInstanceStorage().operations);
    const emptyResources = new ResourceRegistry(["*"]);
    emptyResources.build({});
    const serverWithEmptyResources = createMcpServer({
      info: { name: "test", version: "1.0.0" },
      tools,
      resources: emptyResources,
      maxOutputBytes: 1024,
      getSession: () => new Session()
    });
    const [cTrans1, sTrans1] = InMemoryTransport.createLinkedPair();
    await serverWithEmptyResources.connect(sTrans1);
    const client1 = new Client({ name: "spec", version: "1.0.0" });
    await client1.connect(cTrans1);
    assert.deepStrictEqual((await client1.listResources()).resources, []);

    const serverWithoutResources = createMcpServer({
      info: { name: "test", version: "1.0.0" },
      tools,
      maxOutputBytes: 1024,
      getSession: () => new Session()
    });
    const [cTrans2, sTrans2] = InMemoryTransport.createLinkedPair();
    await serverWithoutResources.connect(sTrans2);
    const client2 = new Client({ name: "spec", version: "1.0.0" });
    await client2.connect(cTrans2);
    assert.ok((await client2.listTools()).tools.length > 0);
  }

  @test
  async logsWarningWhenProgressNotificationRejects() {
    registerFixture();
    const tools = new ToolRegistry(name => useApplication().getSchema(name));
    tools.build(useInstanceStorage().operations);
    const server = createMcpServer({
      info: { name: "test", version: "1.0.0" },
      tools,
      maxOutputBytes: 1024,
      getSession: () => new Session()
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await server.connect(sTrans);
    const client = new Client({ name: "spec", version: "1.0.0" });
    await client.connect(cTrans);
    const origNotification = server.notification.bind(server);
    server.notification = async () => {
      throw new Error("notification transport failure");
    };
    try {
      const res = await client.callTool({ name: "Fixture.Count", arguments: { n: 2 } }, undefined, {
        onprogress: () => {}
      });
      assert.strictEqual(JSON.parse((res.content[0] as any).text).items.length, 2);
    } finally {
      server.notification = origNotification;
    }
  }
}
