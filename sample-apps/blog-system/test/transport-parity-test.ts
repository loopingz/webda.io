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
  callOperation,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  type OperationAuthorizer
} from "@webda/core/lib/core/operations.js";
import { SimpleOperationContext } from "@webda/core/lib/contexts/simplecontext.js";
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
// The build of graphql the application loads: a schema is only executed by the build that made it
import { parse, subscribe } from "../node_modules/@webda/graphql/node_modules/graphql/index.js";

const appDir = resolve(import.meta.dirname, "..");
const protoFile = join(mkdtempSync(join(tmpdir(), "blog-parity-")), "app.proto");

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

/** The ways an operation of the application is called */
const TRANSPORTS = ["rest", "operations", "graphql", "grpc", "mcpTool", "job"] as const;
type TransportName = (typeof TRANSPORTS)[number];

/** A refusal, whatever the transport words it */
type Refusal = "BadRequest" | "Forbidden" | "NotFound";

/** What a transport answered: the tags read, a value, the chunks of a stream, nothing, or the kind of refusal */
type Answer = { tags: string[] } | { value: any } | { chunks: any[] } | { done: true } | { error: Refusal | string };

/**
 * What one step did: what the client got, the operation events of the server, and what the events that end a call
 * carry (the transport and the address of the caller, the masked arguments and the subject)
 */
type Outcome = { answer: Answer; events: string[]; calls: string[] };

/** What `context.getTransport()` answers for the calls of each transport */
const TRANSPORT_NAMES: Record<string, string> = {
  rest: "http",
  operations: "http",
  graphql: "graphql",
  grpc: "grpc",
  mcpTool: "mcp",
  mcpResource: "mcp",
  job: "internal"
};

/** The address of the caller in the scenario, on the transports that have a request */
const ADDRESS = "127.0.0.1";

/** The input of the streaming operation of the scenario: `token` is a secret */
const CHANNEL = { name: "feed", token: "parity-secret" };

/** The password of the login of the scenario: an argument of its own, not the key of an object */
const PASSWORD = "parity-password";

/** The calls of the scenario, on one transport */
type Calls = {
  create(tag: { slug: string; name: string }): Promise<Answer>;
  get(slug: string): Promise<Answer>;
  query(query: string): Promise<Answer>;
  update(slug: string, name: string): Promise<Answer>;
  delete(slug: string): Promise<Answer>;
  /** A custom operation of a service: `Publisher.PublishPost` */
  publish(postId: string): Promise<Answer>;
  /** A streaming operation: `Publisher.Syndicate` */
  syndicate(postId: string): Promise<Answer>;
  /** An operation of a model that takes a secret as an argument: `User.Login` */
  login(email: string): Promise<Answer>;
};

/** The refusals, as each transport names them */
const REFUSALS: Record<Refusal, { http: number; graphql: string; grpc: number; mcp: RegExp }> = {
  BadRequest: { http: 400, graphql: "BAD_USER_INPUT", grpc: grpc.status.INVALID_ARGUMENT, mcp: /^BAD_REQUEST:/ },
  Forbidden: { http: 403, graphql: "PERMISSION_DENIED", grpc: grpc.status.PERMISSION_DENIED, mcp: /^FORBIDDEN:/ },
  NotFound: { http: 404, graphql: "NOT_FOUND", grpc: grpc.status.NOT_FOUND, mcp: /^NOT_FOUND:/ }
};

/**
 * @param by - the transport family
 * @param value - how it reported the refusal
 * @returns the refusal, or what was reported when it is none of them
 */
function refusal(by: "http" | "graphql" | "grpc" | "mcp", value: any): { error: string } {
  for (const [name, codes] of Object.entries(REFUSALS)) {
    const code: any = codes[by];
    if (code instanceof RegExp ? code.test(value) : code === value) return { error: name };
  }
  return { error: `${by} ${value}` };
}

/**
 * @param tags - tags, as a transport answered them
 * @returns what the scenario compares of them
 */
const seen = (...tags: any[]): Answer => ({ tags: tags.map(tag => `${tag.slug}: ${tag.name}`) });

/**
 * The operations of one model (`Tag`), a custom operation and a streaming one called through every way the application
 * serves them: its REST routes, the operations route, GraphQL, gRPC and MCP tools. Each call gives the same answer and
 * emits the same operation events, with the same payload, whether it succeeds, is refused, is disabled or runs dry
 */
@suite
class BlogSystemTransportParityTest extends WebdaApplicationTest {
  grpcClients: any[] = [];
  /** Operations the authorizer of the test refuses */
  refused = new Set<string>();
  authorizer: OperationAuthorizer = async (_context, id) => !this.refused.has(id);
  /** The permission rule of the sample for its tags */
  rule: any;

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
   * Register the authorizer of the test
   */
  async beforeEach() {
    await super.beforeEach();
    registerOperationAuthorizer(this.authorizer);
  }

  /**
   * Remove the authorizer of the test
   */
  async afterEach() {
    unregisterOperationAuthorizer(this.authorizer);
  }

  /**
   * Close the gRPC clients
   */
  async afterAll() {
    this.grpcClients.forEach(client => client.close());
    await super.afterAll?.();
  }

  /**
   * Run a request through the router
   * @param method - the HTTP method
   * @param url - the URL
   * @param body - the body
   * @returns the status and the parsed body
   */
  async http(
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    body?: any
  ): Promise<{ status: number; body: any; chunks?: any[] }> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, {
      "content-type": "application/json"
    });
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    // Without a socket the chunks of a stream are written one over the other: keep them as the operation wrote them.
    // How they are sent (NDJSON, server-sent events) is tested with the REST transport
    const chunks: any[] = [];
    const write = ctx.write.bind(ctx);
    ctx.write = (chunk: any, ...rest: any[]) => {
      if (ctx.getExtension("operationStreaming")) chunks.push(JSON.parse(JSON.stringify(chunk)));
      return (write as any)(chunk, ...rest);
    };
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
    return { status, body: parsed, ...(ctx.getExtension("operationStreaming") ? { chunks } : {}) };
  }

  /**
   * @param name - a service of the generated proto
   * @returns a gRPC client of it, on the h2c listener of the application
   */
  async grpc(name: string): Promise<any> {
    const service = useService("GRPCService" as any) as any;
    const server = useService("HttpServerH2c" as any) as any;
    if (!server.server?.listening) {
      await service.build();
      service.loadDefinitions();
      await server.start("127.0.0.1", 0);
      for (let i = 0; i < 1000 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
    }
    const definition = protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, oneofs: false });
    const pkg: any = grpc.loadPackageDefinition(definition).webda;
    const client = new pkg[name](`127.0.0.1:${server.server.address().port}`, grpc.credentials.createInsecure());
    this.grpcClients.push(client);
    return client;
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
      getSession: () => session,
      // The request of a call over HTTP, as the service gives it
      getRequest: () => ({
        hostname: "test.webda.io",
        protocol: "http",
        port: 80,
        uri: "/mcp",
        headers: {},
        clientIp: "127.0.0.1"
      })
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "transport-parity", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  /**
   * @param name - the transport
   * @returns the calls of the scenario over it
   */
  async calls(name: TransportName): Promise<Calls> {
    const segment = encodeURIComponent;
    /**
     * @param res - an HTTP answer
     * @param res.status - its status
     * @param res.body - its body
     * @param read - gives the answer of a success
     * @returns the answer
     */
    const overHttp = (res: { status: number; body: any }, read: (body: any) => Answer): Answer =>
      res.status >= 200 && res.status < 300 ? read(res.body) : refusal("http", res.status);
    const done = (): Answer => ({ done: true });
    const value = (body: any): Answer => ({ value: body });
    const channel = CHANNEL;
    const password = PASSWORD;
    switch (name) {
      case "rest":
        return {
          create: async tag => overHttp(await this.http("POST", "/tags", tag), seen),
          get: async slug => overHttp(await this.http("GET", `/tags/${segment(slug)}`), seen),
          query: async q => overHttp(await this.http("PUT", "/tags", { q }), body => seen(...body.results)),
          update: async (slug, tagName) =>
            overHttp(await this.http("PUT", `/tags/${segment(slug)}`, { slug, name: tagName }), seen),
          delete: async slug => overHttp(await this.http("DELETE", `/tags/${segment(slug)}`), done),
          publish: async postId => overHttp(await this.http("PUT", "/publisher/publishpost", { postId }), value),
          syndicate: async postId => {
            const res = await this.http("PUT", "/publisher/syndicate", { postId, channel });
            return overHttp(res, () => ({ chunks: res.chunks! }));
          },
          login: async email => overHttp(await this.http("PUT", "/users/login", { email, password }), value)
        };
      case "operations": {
        const call = (id: string, input: any) => this.http("POST", `/operations/${id}`, input);
        return {
          create: async tag => overHttp(await call("Tag.Create", tag), seen),
          get: async slug => overHttp(await call("Tag.Get", { slug }), seen),
          query: async query => overHttp(await call("Tags.Query", { query }), body => seen(...body.results)),
          update: async (slug, tagName) => overHttp(await call("Tag.Update", { slug, name: tagName }), seen),
          delete: async slug => overHttp(await call("Tag.Delete", { slug }), done),
          publish: async postId => overHttp(await call("Publisher.PublishPost", { postId }), value),
          syndicate: async postId => {
            const res = await call("Publisher.Syndicate", { postId, channel });
            return overHttp(res, () => ({ chunks: res.chunks! }));
          },
          login: async email => overHttp(await call("User.Login", { email, password }), value)
        };
      }
      case "graphql": {
        const gql = async (query: string, variables: any, read: (data: any) => Answer): Promise<Answer> => {
          const { body } = await this.http("POST", "/graphql", { query, variables });
          return body.errors ? refusal("graphql", body.errors[0].extensions?.code) : read(body.data);
        };
        return {
          create: tag =>
            gql(`mutation ($tag: TagInput) { createTag(Tag: $tag) { slug name } }`, { tag }, data =>
              seen(data.createTag)
            ),
          get: slug =>
            gql(`query ($slug: String) { Tag(slug: $slug) { slug name } }`, { slug }, data => seen(data.Tag)),
          query: query =>
            gql(`query ($query: String) { Tags(query: $query) { results { slug name } } }`, { query }, data =>
              seen(...data.Tags.results)
            ),
          update: (slug, tagName) =>
            gql(
              `mutation ($slug: String, $tag: TagInput) { updateTag(slug: $slug, Tag: $tag) { slug name } }`,
              { slug, tag: { slug, name: tagName } },
              data => seen(data.updateTag)
            ),
          delete: slug => gql(`mutation ($slug: String) { deleteTag(slug: $slug) { success } }`, { slug }, done),
          publish: postId =>
            gql(
              `mutation ($postId: String!) { publisherPublishPost(postId: $postId) { postId status } }`,
              { postId },
              data => value(data.publisherPublishPost)
            ),
          syndicate: async postId => {
            // A subscription has no HTTP route: it is executed as the WebSocket of the service does
            const context = new WebContext(
              new HttpContext("test.webda.io", "POST", "/graphql").setClientIp("127.0.0.1")
            );
            context.newSession();
            context.setExtension("graphql", { count: 0 });
            const stream: any = await runWithContext(context, () =>
              subscribe({
                schema: (useService("GraphQLService" as any) as any).schema,
                document: parse(
                  `subscription ($postId: String!, $channel: PublisherSyndicateInput_channel!) {
                    publisherSyndicate(postId: $postId, channel: $channel) { step channel }
                  }`
                ),
                variableValues: { postId, channel },
                contextValue: context
              })
            );
            if (stream.errors) return refusal("graphql", stream.errors[0].extensions?.code);
            const chunks: any[] = [];
            for await (const event of stream) chunks.push({ ...event.data.publisherSyndicate });
            return { chunks };
          },
          login: email =>
            gql(
              `mutation ($email: String!, $password: String!) { userLogin(email: $email, password: $password) }`,
              { email, password },
              data => value(data.userLogin)
            )
        };
      }
      case "grpc": {
        const [item, list] = [await this.grpc("TagService"), await this.grpc("TagsService")];
        const publisher = await this.grpc("PublisherService");
        const user = await this.grpc("UserService");
        const unary = (client: any, method: string, input: any, read: (res: any) => Answer) =>
          new Promise<Answer>(resolveCall =>
            client[method](input, (err: any, res: any) => resolveCall(err ? refusal("grpc", err.code) : read(res)))
          );
        return {
          create: tag => unary(item, "Create", tag, seen),
          get: slug => unary(item, "Get", { slug }, seen),
          query: query => unary(list, "Query", { query }, res => seen(...(res.results ?? []))),
          update: (slug, tagName) => unary(item, "Update", { slug, name: tagName }, seen),
          delete: slug => unary(item, "Delete", { slug }, done),
          publish: postId => unary(publisher, "PublishPost", { postId }, value),
          syndicate: postId =>
            new Promise<Answer>(resolveCall => {
              const chunks: any[] = [];
              publisher
                .Syndicate({ postId, channel })
                .on("data", (chunk: any) => chunks.push({ step: chunk.step, channel: chunk.channel }))
                .on("error", (err: any) => resolveCall(refusal("grpc", err.code)))
                .on("end", () => resolveCall({ chunks }));
            }),
          login: email => unary(user, "Login", { email, password }, value)
        };
      }
      case "job": {
        // As a cron, the command line or the runner of an async job call an operation: `callOperation` on a context of
        // their own, which holds the input and the session of the caller, and no request
        const call = async (id: string, input: any, read: (res: any) => Answer): Promise<Answer> => {
          const ctx = new SimpleOperationContext().setInput(Buffer.from(JSON.stringify(input)));
          ctx.setSession(new Session());
          const chunks: any[] = [];
          const write = ctx.write.bind(ctx);
          ctx.write = (chunk: any, ...rest: any[]) => {
            if (ctx.getExtension("operationStreaming")) chunks.push(JSON.parse(JSON.stringify(chunk)));
            return (write as any)(chunk, ...rest);
          };
          try {
            await callOperation(ctx, id);
          } catch (err) {
            if (!(err instanceof WebdaError.HttpError)) throw err;
            return refusal("http", err.getResponseCode());
          }
          if (ctx.getExtension("operationStreaming")) return read({ chunks });
          const output = ctx.getOutput();
          return read(output ? JSON.parse(output) : undefined);
        };
        return {
          create: tag => call("Tag.Create", tag, seen),
          get: slug => call("Tag.Get", { slug }, seen),
          query: query => call("Tags.Query", { query }, res => seen(...res.results)),
          update: (slug, tagName) => call("Tag.Update", { slug, name: tagName }, seen),
          delete: slug => call("Tag.Delete", { slug }, done),
          publish: postId => call("Publisher.PublishPost", { postId }, value),
          syndicate: postId => call("Publisher.Syndicate", { postId, channel }, res => res),
          login: email => call("User.Login", { email, password }, value)
        };
      }
      case "mcpTool": {
        const client = await this.mcp();
        const tool = async (id: string, input: any, read: (res: any) => Answer): Promise<Answer> => {
          let res: any;
          try {
            res = await client.callTool({ name: id, arguments: input });
          } catch (err: any) {
            // A tool its caller may not call is answered as a tool that does not exist
            return /Unknown tool/.test(err.message) ? { error: "Forbidden" } : { error: err.message };
          }
          return res.isError ? refusal("mcp", res.content?.[0]?.text ?? "") : read(res.structuredContent);
        };
        return {
          create: tag => tool("Tag.Create", tag, seen),
          get: slug => tool("Tag.Get", { slug }, seen),
          query: query => tool("Tags.Query", { query }, res => seen(...res.results)),
          update: (slug, tagName) => tool("Tag.Update", { slug, name: tagName }, seen),
          delete: slug => tool("Tag.Delete", { slug }, done),
          publish: postId => tool("Publisher.PublishPost", { postId }, value),
          syndicate: postId => tool("Publisher.Syndicate", { postId, channel }, res => ({ chunks: res.items })),
          login: email => tool("User.Login", { email, password }, value)
        };
      }
    }
  }

  /**
   * Run a step and record the operation events it emits
   * @param step - the step
   * @param transport - the transport, replaced in what is compared
   * @param expected - what `context.getTransport()` answers for a call of this transport
   * @returns what the client got and what the server emitted
   */
  async observe(
    step: () => Promise<Answer>,
    transport: string,
    expected: string = TRANSPORT_NAMES[transport]
  ): Promise<Outcome> {
    const events: string[] = [];
    const calls: string[] = [];
    const record = (name: string) => (evt: any) => {
      const status = evt.error?.getResponseCode?.();
      events.push(`${name} ${evt.operationId}${status ? ` ${status}` : ""}${evt.dryRun ? " dry" : ""}`);
      if (name === "BeforeOperation" || name === "OperationDisabled") return;
      // A call refused before its input is read has no subject, except on a REST route, which reads it in its path
      const refused = name === "OperationFailure" && events.includes(`OperationRefused ${evt.operationId} ${status}`);
      // What the audit and the rules that count the calls read on the event
      const via = evt.context.getTransport();
      // A job has no request: its caller has no address, which is all that tells its events from the ones of a request
      const address =
        transport === "job"
          ? (evt.context.getHttpContext?.() ?? ADDRESS)
          : evt.context
              .getHttpContext?.()
              ?.getClientIp?.()
              ?.replace(/^::ffff:/, "");
      calls.push(
        [
          name,
          evt.operationId,
          `via ${via === expected ? "its transport" : via}`,
          `from ${address}`,
          JSON.stringify(evt.arguments ?? null),
          JSON.stringify((!refused && evt.subject) || null)
        ].join(" ")
      );
    };
    const stops = (
      [
        "BeforeOperation",
        "OperationSuccess",
        "OperationFailure",
        "OperationRefused",
        "OperationDryRun",
        "OperationDisabled"
      ] as const
    ).map(name => useCoreEvents(`Webda.${name}`, record(name) as any));
    try {
      const answer = await step();
      return JSON.parse(JSON.stringify({ answer, events, calls }).replaceAll(transport.toLowerCase(), "<transport>"));
    } finally {
      stops.forEach(stop => stop());
    }
  }

  /**
   * The scenario, on one transport
   * @param name - the transport
   * @returns the outcome of each step, by name
   */
  async scenario(name: TransportName): Promise<Record<string, Outcome>> {
    const api = await this.calls(name);
    const Tag: any = useModel("WebdaSample/Tag");
    const slug = `parity-${name.toLowerCase()}`;
    const stored = async (key: string) =>
      (
        await runAsSystem(() =>
          Tag.ref(key)
            .get()
            .catch(() => undefined)
        )
      )?.name;
    const outcomes: Record<string, Outcome> = {};
    const run = async (steps: Record<string, () => Promise<Answer>>) => {
      for (const [step, call] of Object.entries(steps)) {
        outcomes[step] = await this.observe(call, name);
      }
    };
    const calls: Record<string, () => Promise<Answer>> = {
      create: () => api.create({ slug, name: "Created" }),
      get: () => api.get(slug),
      query: () => api.query(`slug = '${slug}'`),
      update: () => api.update(slug, "Updated"),
      getMissing: () => api.get(`${slug}-missing`),
      updateMissing: () => api.update(`${slug}-missing`, "Missing"),
      deleteMissing: () => api.delete(`${slug}-missing`),
      invalidCreate: () => api.create({ slug: `${slug}-invalid`, name: "x" }),
      invalidQuery: () => api.query("slug = ")
    };
    await run(calls);
    assert.strictEqual(await stored(slug), "Updated");

    // Refused by an authorizer: the same answer, and nothing runs
    for (const [operation, call] of Object.entries({
      "Tag.Get": calls.get,
      "Tags.Query": calls.query,
      "Tag.Create": () => api.create({ slug: `${slug}-refused`, name: "Refused" }),
      "Tag.Update": () => api.update(slug, "Refused"),
      "Tag.Delete": () => api.delete(slug)
    })) {
      this.refused.add(operation);
      try {
        await run({ [`refused ${operation}`]: call });
      } finally {
        this.refused.delete(operation);
      }
    }
    assert.deepStrictEqual([await stored(slug), await stored(`${slug}-refused`)], ["Updated", undefined]);

    // Refused by the model: the rule of the sample, tags are created by logged-in users and never changed
    const { canAct } = Tag;
    Tag.canAct = this.rule;
    try {
      await run({
        "model refuses create": () => api.create({ slug: `${slug}-model`, name: "Model" }),
        "model refuses update": () => api.update(slug, "Model"),
        "model refuses delete": () => api.delete(slug),
        "model allows get": calls.get
      });
    } finally {
      Tag.canAct = canAct;
    }
    assert.deepStrictEqual([await stored(slug), await stored(`${slug}-model`)], ["Updated", undefined]);

    // Dry: the writes are checked and not done, the reads run
    const parameters: any = useApplication().getConfiguration().parameters;
    const { dryRun } = parameters;
    parameters.dryRun = { enabled: true };
    try {
      await run({
        "dry get": calls.get,
        "dry query": calls.query,
        "dry create": () => api.create({ slug: `${slug}-dry`, name: "Dry" }),
        "dry update": () => api.update(slug, "Dry"),
        "dry delete": () => api.delete(slug),
        "dry update of a missing tag": calls.updateMissing
      });
    } finally {
      parameters.dryRun = dryRun;
    }
    // What a client receives for a write that did not run is the business of each transport
    for (const step of ["dry create", "dry update", "dry delete"]) {
      assert.ok(!("error" in outcomes[step].answer), `${step} over ${name}: ${JSON.stringify(outcomes[step].answer)}`);
      outcomes[step].answer = { done: true };
    }
    assert.deepStrictEqual([await stored(slug), await stored(`${slug}-dry`)], ["Updated", undefined]);

    await run({ delete: () => api.delete(slug), getDeleted: calls.get });
    assert.strictEqual(await stored(slug), undefined);

    // An operation of a service, and one that streams its answer
    const custom: Record<string, () => Promise<Answer>> = {
      publish: () => api.publish(slug),
      syndicate: () => api.syndicate(slug),
      // No account has this email: the call fails after its arguments are read
      login: () => api.login(`${slug}@webda.io`)
    };
    await run(custom);
    for (const [step, operation] of [
      ["publish", "Publisher.PublishPost"],
      ["syndicate", "Publisher.Syndicate"]
    ]) {
      this.refused.add(operation);
      try {
        await run({ [`refused ${step}`]: custom[step] });
      } finally {
        this.refused.delete(operation);
      }
      // Turned off by a feature flag nobody enables: the operation does not exist for the caller
      const definition: any = useInstanceStorage().operations![operation];
      definition.featureFlag = "parity-off";
      try {
        await run({ [`disabled ${step}`]: custom[step] });
      } finally {
        delete definition.featureFlag;
      }
    }
    parameters.dryRun = { enabled: true };
    try {
      await run({ "dry publish": custom.publish, "dry syndicate": custom.syndicate, "dry login": custom.login });
    } finally {
      parameters.dryRun = dryRun;
    }
    for (const step of ["dry publish", "dry syndicate"]) {
      assert.ok(!("error" in outcomes[step].answer), `${step} over ${name}: ${JSON.stringify(outcomes[step].answer)}`);
      outcomes[step].answer = { done: true };
    }
    // The login answers a boolean: GraphQL has no way to write the result of a dry run in its place and answers an
    // error, the events are the same
    assert.ok(!JSON.stringify(outcomes["dry login"].answer).includes(PASSWORD), `dry login over ${name}`);
    outcomes["dry login"].answer = { done: true };
    if (name === "mcpTool") {
      // MCP has one answer for a tool its caller cannot call, refused or disabled: it does not exist
      for (const step of ["disabled publish", "disabled syndicate"]) {
        assert.deepStrictEqual(outcomes[step].answer, { error: "Forbidden" }, step);
        outcomes[step].answer = { error: "NotFound" };
      }
    }
    return outcomes;
  }

  @test
  async tagOperationsAreTheSameOnEveryTransport() {
    const Tag: any = useModel("WebdaSample/Tag");
    // The sample lets nobody change a tag: opened for the scenario, the rule itself is one of its steps
    this.rule = Tag.canAct;
    Tag.canAct = () => true;
    const outcomes: Record<string, Record<string, Outcome>> = {};
    try {
      for (const name of TRANSPORTS) {
        outcomes[name] = await this.scenario(name);
      }
    } finally {
      Tag.canAct = this.rule;
    }
    const { rest } = outcomes;
    // The scenario is the expected one on REST
    const tag = '{"model":"WebdaSample/Tag","key":"parity-<transport>"}';
    const post = '{"model":"WebdaSample/Post","key":"parity-<transport>"}';
    const from = `via its transport from ${ADDRESS}`;
    assert.deepStrictEqual(rest.create, {
      answer: { tags: ["parity-<transport>: Created"] },
      events: ["BeforeOperation Tag.Create", "OperationSuccess Tag.Create"],
      calls: [`OperationSuccess Tag.Create ${from} [null,null,"Created","parity-<transport>"] ${tag}`]
    });
    assert.deepStrictEqual(rest.query, {
      answer: { tags: ["parity-<transport>: Created"] },
      events: ["BeforeOperation Tags.Query", "OperationSuccess Tags.Query"],
      calls: [`OperationSuccess Tags.Query ${from} ["slug = 'parity-<transport>'",null] null`]
    });
    assert.deepStrictEqual(rest.getMissing, {
      answer: { error: "NotFound" },
      events: ["BeforeOperation Tag.Get", "OperationFailure Tag.Get 404"],
      calls: [`OperationFailure Tag.Get ${from} ["parity-<transport>-missing"] ${tag.replace('"}', '-missing"}')}`]
    });
    assert.deepStrictEqual(rest.invalidCreate.answer, { error: "BadRequest" });
    assert.deepStrictEqual(rest.invalidCreate.events, ["OperationFailure Tag.Create 400"]);
    assert.deepStrictEqual(rest.invalidQuery.answer, { error: "BadRequest" });
    assert.deepStrictEqual(rest.invalidQuery.events, ["OperationFailure Tags.Query 400"]);
    assert.deepStrictEqual(rest["refused Tag.Delete"], {
      answer: { error: "Forbidden" },
      events: ["OperationRefused Tag.Delete 403", "OperationFailure Tag.Delete 403"],
      calls: [`OperationRefused Tag.Delete ${from} null null`, `OperationFailure Tag.Delete ${from} null null`]
    });
    assert.deepStrictEqual(rest["model refuses update"].answer, { error: "Forbidden" });
    assert.deepStrictEqual(rest["model refuses update"].events, [
      "BeforeOperation Tag.Update",
      "OperationFailure Tag.Update 403"
    ]);
    assert.deepStrictEqual(rest["dry delete"], {
      answer: { done: true },
      events: ["BeforeOperation Tag.Delete dry", "OperationDryRun Tag.Delete", "OperationSuccess Tag.Delete dry"],
      calls: [
        `OperationDryRun Tag.Delete ${from} ["parity-<transport>"] ${tag}`,
        `OperationSuccess Tag.Delete ${from} ["parity-<transport>"] ${tag}`
      ]
    });
    assert.deepStrictEqual(rest["dry update of a missing tag"].answer, { error: "NotFound" });
    assert.deepStrictEqual(rest["dry update of a missing tag"].events, [
      "BeforeOperation Tag.Update dry",
      "OperationFailure Tag.Update 404 dry"
    ]);
    assert.deepStrictEqual(rest.publish, {
      answer: { value: { postId: "parity-<transport>", status: "published" } },
      events: ["BeforeOperation Publisher.PublishPost", "OperationSuccess Publisher.PublishPost"],
      calls: [`OperationSuccess Publisher.PublishPost ${from} ["parity-<transport>"] ${post}`]
    });
    // Every chunk reaches the client, and the secret of the input is masked for who listens
    assert.deepStrictEqual(rest.syndicate, {
      answer: {
        chunks: [
          { step: "render", channel: "feed" },
          { step: "send", channel: "feed" }
        ]
      },
      events: ["BeforeOperation Publisher.Syndicate", "OperationSuccess Publisher.Syndicate"],
      calls: [
        `OperationSuccess Publisher.Syndicate ${from} ["parity-<transport>",{"name":"feed","token":"********"}] ${post}`
      ]
    });
    assert.deepStrictEqual(rest["refused syndicate"], {
      answer: { error: "Forbidden" },
      events: ["OperationRefused Publisher.Syndicate 403", "OperationFailure Publisher.Syndicate 403"],
      calls: [
        `OperationRefused Publisher.Syndicate ${from} null null`,
        `OperationFailure Publisher.Syndicate ${from} null null`
      ]
    });
    for (const [step, operation] of [
      ["disabled publish", "Publisher.PublishPost"],
      ["disabled syndicate", "Publisher.Syndicate"]
    ]) {
      assert.deepStrictEqual(rest[step], {
        answer: { error: "NotFound" },
        events: [`OperationDisabled ${operation}`],
        calls: []
      });
    }
    assert.deepStrictEqual(rest["dry syndicate"].events, [
      "BeforeOperation Publisher.Syndicate dry",
      "OperationDryRun Publisher.Syndicate",
      "OperationSuccess Publisher.Syndicate dry"
    ]);
    // A secret that is an argument of its own is masked like the key of an object, when the call fails and when it
    // runs dry
    const login = '["parity-<transport>@webda.io","********"]';
    assert.deepStrictEqual(rest.login, {
      answer: { error: "Forbidden" },
      events: ["BeforeOperation User.Login", "OperationFailure User.Login 403"],
      calls: [`OperationFailure User.Login ${from} ${login} null`]
    });
    assert.deepStrictEqual(rest["dry login"], {
      answer: { done: true },
      events: ["BeforeOperation User.Login dry", "OperationDryRun User.Login", "OperationSuccess User.Login dry"],
      calls: [`OperationDryRun User.Login ${from} ${login} null`, `OperationSuccess User.Login ${from} ${login} null`]
    });
    assert.ok(!JSON.stringify(outcomes).includes(PASSWORD), "the password is in what a transport answered or emitted");
    const differences: string[] = [];
    for (const name of TRANSPORTS.filter(transport => transport !== "rest")) {
      for (const step of Object.keys(rest)) {
        if (JSON.stringify(outcomes[name][step]) !== JSON.stringify(rest[step])) {
          differences.push(
            `${step} over ${name}: ${JSON.stringify(outcomes[name][step])}, REST: ${JSON.stringify(rest[step])}`
          );
        }
      }
    }
    assert.deepStrictEqual(differences, []);
  }

  /**
   * An MCP resource is the read of an object: the `Get` operation of its model
   */
  @test
  async anMcpResourceIsTheGetOperation() {
    const Tag: any = useModel("WebdaSample/Tag");
    await runAsSystem(() => Tag.create({ slug: "parity-resource", name: "Resource" }));
    const client = await this.mcp();
    const rest = await this.calls("rest");
    const read = async (slug: string): Promise<Answer> => {
      try {
        const resource = await client.readResource({ uri: `webda://Tag/${encodeURIComponent(slug)}` });
        return seen(JSON.parse((resource.contents[0] as any).text));
      } catch (err: any) {
        return {
          error: /not found/i.test(err.message)
            ? "NotFound"
            : /denied|forbidden/i.test(err.message)
              ? "Forbidden"
              : err.message
        };
      }
    };
    try {
      const steps: [string, string, boolean][] = [
        ["read", "parity-resource", false],
        ["missing", "parity-none", false],
        ["refused", "parity-resource", true]
      ];
      for (const [step, slug, refused] of steps) {
        if (refused) this.refused.add("Tag.Get");
        try {
          assert.deepStrictEqual(
            await this.observe(() => read(slug), "resource", "mcp"),
            await this.observe(() => rest.get(slug), "resource", "http"),
            step
          );
        } finally {
          this.refused.delete("Tag.Get");
        }
      }
    } finally {
      await client.close();
      await runAsSystem(() => Tag.ref("parity-resource").delete());
    }
  }
}
