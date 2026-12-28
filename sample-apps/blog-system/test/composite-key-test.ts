import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import {
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  type OperationAuthorizer
} from "@webda/core/lib/core/operations.js";
import { useInstanceStorage } from "@webda/core/lib/core/instancestorage.js";
import { useRouter } from "@webda/core/lib/rest/hooks.js";
import { useApplication, useModel } from "@webda/core/lib/application/hooks.js";
import { useService } from "@webda/core/lib/core/hooks.js";
import { useCoreEvents } from "@webda/core/lib/events/events.js";
import { WebContext } from "@webda/core/lib/contexts/webcontext.js";
import { HttpContext } from "@webda/core/lib/contexts/httpcontext.js";
import { runAsSystem, runWithContext } from "@webda/core/lib/contexts/execution.js";
import { Router, RouterParameters } from "@webda/core/lib/rest/router.service.js";
import { Session } from "@webda/core/lib/session/session.js";
import * as WebdaError from "@webda/core/lib/errors/errors.js";
import { createMcpServer, ResourceRegistry, ToolRegistry } from "@webda/mcp";

const appDir = resolve(import.meta.dirname, "..");
const protoFile = join(mkdtempSync(join(tmpdir(), "blog-composite-")), "app.proto");

/**
 * Application class that loads the blog-system
 */
class BlogTestApplication extends TestApplication {
  /**
   * @returns the namespace of the application
   */
  getNamespace() {
    return "WebdaSample";
  }

  /**
   * @returns true: every module of the application is loaded
   */
  filterModule(): boolean {
    return true;
  }
}

/** What a transport answered: the object read, or the kind of refusal */
type Answer = { follower?: string; following?: string; error?: string };

/**
 * One model with a composite primary key (`UserFollow`: follower, following) read through every transport of the
 * application: each of them takes the key field by field, reaches the same object, and hands the operation
 * authorizers and the operation subject the same key under the same names
 */
@suite
class BlogSystemCompositeKeyTest extends WebdaApplicationTest {
  seen: any[] = [];
  subjects: any[] = [];
  grpcClient: any;
  unsubscribe?: () => void;
  authorizer: OperationAuthorizer = async (_context, id, _operation, options: any) => {
    if (id === "UserFollow.Get" && !options.probe) this.seen.push(options.input);
    return true;
  };

  /**
   * @returns the application folder
   */
  getTestConfiguration(): string {
    return appDir;
  }

  /**
   * @returns the blog application
   */
  getApplication() {
    return new BlogTestApplication(this.getTestConfiguration()) as any;
  }

  /**
   * Keep the test in memory and off the network, except the h2c listener gRPC needs
   * @param app - the application
   */
  async tweakApp(app: any) {
    const services = app.getCurrentConfiguration().services;
    services.Registry = { type: "Webda/MemoryStore" };
    for (const name of ["PostStore", "TagStore", "PostTagStore", "UserFollowStore"]) {
      delete services[name].persistence;
    }
    delete services.HttpServer;
    delete services.WebUI;
    delete services.Images;
    services.HttpServerH2c = { type: "Webda/HttpServer", port: 0, h2c: true };
    services.GRPCService = { type: "Webda/GrpcService", protoFile };
    services.Operations = { type: "Webda/OperationsTransport" };
  }

  /**
   * @returns the core, with a router
   */
  protected async buildWebda() {
    const core = await super.buildWebda();
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  /**
   * Two follows of the same follower, one of them holding the key separator in a field
   */
  async beforeEach() {
    await super.beforeEach();
    const UserFollow: any = useModel("WebdaSample/UserFollow");
    await runAsSystem(async () => {
      for (const following of ["alice", "a_b"]) {
        if (!(await UserFollow.ref({ follower: "bob", following }).exists())) {
          await UserFollow.create({ follower: "bob", following, createdAt: new Date() });
        }
      }
    });
    this.seen = [];
    this.subjects = [];
    registerOperationAuthorizer(this.authorizer);
    this.unsubscribe = useCoreEvents("Webda.OperationSuccess", (evt: any) => {
      if (evt.operationId === "UserFollow.Get") this.subjects.push(evt.subject);
    });
  }

  /**
   * Remove the listeners of the test
   */
  async afterEach() {
    unregisterOperationAuthorizer(this.authorizer);
    this.unsubscribe?.();
  }

  /**
   * Close the gRPC client
   */
  async afterAll() {
    this.grpcClient?.close();
    await super.afterAll?.();
  }

  /**
   * Run a request through the router
   * @param method - the HTTP method
   * @param url - the URL
   * @param body - the body
   * @returns the status and the parsed body
   */
  async http(method: "GET" | "POST", url: string, body?: any): Promise<{ status: number; body: any }> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, {
      "content-type": "application/json"
    });
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    let status = 0;
    await runWithContext(ctx, async () => {
      try {
        await useRouter().execute(ctx);
        status = ctx.statusCode || 200;
      } catch (err) {
        if (!(err instanceof WebdaError.HttpError)) throw err;
        status = err.getResponseCode();
      }
    });
    const raw = ctx.getResponseBody() as string;
    let parsed: any;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      // Not JSON
    }
    return { status, body: parsed };
  }

  /**
   * @param res - an HTTP answer
   * @param res.status - its status
   * @param res.body - its body
   * @returns the object read, or "NotFound"
   */
  answer(res: { status: number; body: any }): Answer {
    return res.status === 200
      ? { follower: res.body.follower, following: res.body.following }
      : { error: res.status === 404 ? "NotFound" : `HTTP ${res.status}` };
  }

  /**
   * @returns a gRPC client of the UserFollow service, on the h2c listener of the application
   */
  async grpc(): Promise<any> {
    if (this.grpcClient) return this.grpcClient;
    const service = useService("GRPCService" as any) as any;
    await service.build();
    service.loadDefinitions();
    const server = useService("HttpServerH2c" as any) as any;
    await server.start("127.0.0.1", 0);
    for (let i = 0; i < 1000 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
    const definition = protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, oneofs: false });
    const pkg: any = grpc.loadPackageDefinition(definition).webda;
    this.grpcClient = new pkg.UserFollowService(
      `127.0.0.1:${server.server.address().port}`,
      grpc.credentials.createInsecure()
    );
    return this.grpcClient;
  }

  /**
   * @returns an MCP client of the application, anonymous
   */
  async mcp(): Promise<Client> {
    const operations = useInstanceStorage().operations;
    const tools = new ToolRegistry(name => useApplication().getSchema(name));
    tools.build(operations);
    const resources = new ResourceRegistry(["*"]);
    resources.build(operations);
    const session = new Session();
    const server = createMcpServer({
      info: { name: "blog", version: "1.0.0" },
      tools,
      resources,
      maxOutputBytes: 65536,
      getSession: () => session
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "composite-key", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  /**
   * Read one follow through every transport
   * @param follower - first key field
   * @param following - second key field
   * @returns the answer of each transport, by name
   */
  async readEverywhere(follower: string, following: string): Promise<Record<string, Answer>> {
    const answers: Record<string, Answer> = {};
    const segment = encodeURIComponent;
    answers.rest = this.answer(await this.http("GET", `/userFollows/${segment(follower)}/${segment(following)}`));
    answers.operations = this.answer(await this.http("POST", "/operations/UserFollow.Get", { follower, following }));

    const gql = await this.http("POST", "/graphql", {
      query:
        "query ($follower: String!, $following: String!) { UserFollow(follower: $follower, following: $following) { createdAt } }",
      variables: { follower, following }
    });
    answers.graphql = gql.body?.errors
      ? { error: gql.body.errors[0].extensions?.code === "NOT_FOUND" ? "NotFound" : JSON.stringify(gql.body.errors) }
      : gql.body?.data?.UserFollow
        ? { follower, following }
        : { error: JSON.stringify(gql.body) };

    const grpcClient = await this.grpc();
    answers.grpc = await new Promise<Answer>(done =>
      grpcClient.Get({ follower, following }, (err: any, res: any) =>
        done(
          err
            ? { error: err.code === grpc.status.NOT_FOUND ? "NotFound" : `gRPC ${err.code} ${err.details}` }
            : { follower: res.follower, following: res.following }
        )
      )
    );

    const mcp = await this.mcp();
    try {
      const tool: any = await mcp.callTool({ name: "UserFollow.Get", arguments: { follower, following } });
      const text = tool.content?.[0]?.text ?? "";
      answers.mcpTool = tool.isError
        ? { error: /not found/i.test(text) ? "NotFound" : text }
        : { follower: tool.structuredContent.follower, following: tool.structuredContent.following };
      try {
        const resource = await mcp.readResource({
          uri: `webda://UserFollow/${segment(follower)}/${segment(following)}`
        });
        const record = JSON.parse((resource.contents[0] as any).text);
        answers.mcpResource = { follower: record.follower, following: record.following };
      } catch (err: any) {
        answers.mcpResource = { error: /not found/i.test(err.message) ? "NotFound" : err.message };
      }
    } finally {
      await mcp.close();
    }
    return answers;
  }

  @test
  async everyTransportReadsTheSameObjectAndShowsTheSameKey() {
    const transports = ["rest", "operations", "graphql", "grpc", "mcpTool", "mcpResource"];
    for (const following of ["alice", "a_b"]) {
      this.seen = [];
      this.subjects = [];
      const answers = await this.readEverywhere("bob", following);
      assert.deepStrictEqual(Object.keys(answers), transports);
      for (const transport of transports) {
        assert.deepStrictEqual(answers[transport], { follower: "bob", following }, transport);
      }
      // One call per transport, and the authorizers saw the same complete key on each
      assert.strictEqual(this.seen.length, transports.length, JSON.stringify(this.seen));
      for (const [i, input] of this.seen.entries()) {
        assert.deepStrictEqual({ ...input }, { follower: "bob", following }, transports[i]);
      }
      // The transports that run the operation report its subject (a GraphQL read is served by the model schema and
      // emits no operation event): the same canonical key on each
      assert.strictEqual(this.subjects.length, transports.length - 1);
      for (const subject of this.subjects) {
        assert.deepStrictEqual(subject, {
          model: "WebdaSample/UserFollow",
          key: JSON.stringify(["bob", following])
        });
      }
    }
  }

  @test
  async noTransportReadsAKeyFromOneJoinedField() {
    // The string form of (bob, alice), or of (bob, a_b), in the first field addresses nothing
    for (const [follower, following] of [
      ["bob_alice", "alice"],
      ["bob_alice", "anything"],
      ["bob_a", "b"],
      ["bob", "a"]
    ]) {
      const answers = await this.readEverywhere(follower, following);
      for (const [transport, answer] of Object.entries(answers)) {
        assert.deepStrictEqual(answer, { error: "NotFound" }, `${transport} ${follower}/${following}`);
      }
    }
  }

  @test
  async aKeyHoldingTheSeparatorDoesNotBreakTheCollection() {
    const query = await this.http("POST", "/operations/UserFollows.Query", { query: "" });
    assert.strictEqual(query.status, 200);
    assert.deepStrictEqual(query.body.results.map((r: any) => `${r.follower}>${r.following}`).sort(), [
      "bob>a_b",
      "bob>alice"
    ]);
  }
}
