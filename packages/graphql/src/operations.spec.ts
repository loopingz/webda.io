import { suite, test } from "@webda/test";
import * as assert from "assert";
import { describe, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as any[][]);
// Records the log calls, still delegating to the real logger
vi.mock("@webda/workout", async importOriginal => {
  const original = await importOriginal<any>();
  return {
    ...original,
    useLog: (level: string, ...args: any[]) => {
      logged.push([level, ...args]);
      return original.useLog(level, ...args);
    }
  };
});
/**
 * @param text - text to look for in the logged arguments
 * @returns the ERROR log calls mentioning it
 */
const errorLogs = (text: string) =>
  logged.filter(call => call[0] === "ERROR" && call.some(arg => String(arg?.message ?? arg).includes(text)));
import {
  GraphQLBoolean,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
  graphql,
  parse,
  subscribe,
  type GraphQLSchema
} from "graphql";
import {
  HttpContext,
  Session,
  WebContext,
  WebdaError,
  registerOperationAuthorizer,
  registerUserResolver,
  unregisterOperationAuthorizer,
  useCoreEvents,
  useInstanceStorage,
  useRouter,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import {
  GRAPHQL_FIXTURE_SERVICES,
  GraphQLFixtureService,
  fixtureState,
  registerGraphQLFixture
} from "../test/fixture.js";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { Duplex } from "node:stream";
import WebSocket from "ws";
import { GraphQLService } from "./graphql.service.js";
import { GraphQLOperationContext, graphqlPlacement, operationFieldName } from "./operations.js";

/**
 * @param value - a GraphQL result (null-prototype objects)
 * @returns a plain copy
 */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/**
 * @param check - condition
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  if (!check()) throw new Error("timed out");
}

describe("operation placement", () => {
  it("names fields in lower camel case", () => {
    assert.strictEqual(operationFieldName("TaskService.Summary"), "taskServiceSummary");
    assert.strictEqual(operationFieldName("User.Follow"), "userFollow");
  });

  it("places by streaming mode, read-only flag and explicit names", () => {
    const op = (extra: any) => ({ id: "X.Y", input: "void", output: "void", method: "run", ...extra });
    assert.deepStrictEqual(graphqlPlacement("X.Y", op({})), { kind: "mutation", name: "xY" });
    assert.deepStrictEqual(graphqlPlacement("X.Y", op({ rest: { method: "get", path: "y" } })), {
      kind: "query",
      name: "xY"
    });
    assert.deepStrictEqual(graphqlPlacement("X.Y", op({ mcp: { readOnly: true } })), { kind: "query", name: "xY" });
    assert.deepStrictEqual(graphqlPlacement("X.Y", op({ streaming: "server" })), { kind: "subscription", name: "xY" });
    assert.deepStrictEqual(graphqlPlacement("X.Y", op({ graphql: { query: "why" } })), { kind: "query", name: "why" });
    assert.strictEqual(graphqlPlacement("X.Y", op({ streaming: "client" })), undefined);
    assert.strictEqual(graphqlPlacement("X.Y", op({ streaming: "bidi" })), undefined);
    assert.strictEqual(graphqlPlacement("X.Y", op({ method: "modelQuery" })), undefined);
    assert.strictEqual(graphqlPlacement("X.Y", op({ hidden: true })), undefined);
    assert.strictEqual(graphqlPlacement("X.Y", op({ graphql: false })), undefined);
    assert.throws(() => graphqlPlacement("X.Y", op({ streaming: "server", graphql: { query: "why" } })), /X\.Y/);
    assert.throws(() => graphqlPlacement("X.Y", op({ graphql: { subscription: "why" } })), /X\.Y/);
  });

  it("reuses the model type for a model output", () => {
    const svc: GraphQLService = Object.create(GraphQLService.prototype);
    const doc = new GraphQLObjectType({ name: "Doc", fields: { a: { type: GraphQLString } } });
    svc.modelsMap = { "Test/Doc": doc };
    (svc as any).app = { getSchema: () => undefined };
    assert.strictEqual(svc.operationOutputType({ output: "Test/Doc" } as any, "X"), doc);
    assert.strictEqual(svc.operationOutputType({ output: "void" } as any, "X"), GraphQLBoolean);
  });

  it("keeps an argument the converter cannot map, as the Object scalar", () => {
    const svc: GraphQLService = Object.create(GraphQLService.prototype);
    svc.namedTypes = new Map();
    const schema = {
      type: "object",
      properties: { nothing: { type: "null" }, name: { type: "string" }, maybe: { type: "null" } },
      required: ["nothing", "name"]
    };
    (svc as any).app = { getSchema: () => schema };
    const { args } = svc.operationArgs({ input: "X.input" } as any, "X");
    assert.deepStrictEqual(
      Object.entries(args).map(([name, arg]) => [name, String(arg.type)]),
      [
        ["nothing", "Object!"],
        ["name", "String!"],
        ["maybe", "Object"]
      ]
    );
    const singleInputSchema = {
      type: "object",
      properties: { "bad-key": { type: "string" } }
    };
    (svc as any).app = { getSchema: () => singleInputSchema };
    const single = svc.operationArgs({ input: "X.single" } as any, "XSingle");
    assert.deepStrictEqual(single.toInput({ input: { badKey: "v" } }), { "bad-key": "v" });
  });
});

describe("GraphQLOperationContext", () => {
  /**
   * @returns a streaming context over a GraphQL request context
   */
  const streaming = () => {
    const ctx = new GraphQLOperationContext(new WebContext(new HttpContext("localhost", "POST", "/graphql")), {});
    ctx.setExtension("operationStreaming", true);
    return ctx;
  };

  it("keeps a non-streamed result", async () => {
    const ctx = new GraphQLOperationContext(new WebContext(new HttpContext("localhost", "POST", "/graphql")), { a: 1 });
    assert.ok(ctx.write({ a: 1 }));
    assert.deepStrictEqual(ctx.result, { a: 1 });
    assert.strictEqual((await ctx.getRawInput()).toString(), '{"a":1}');
    assert.strictEqual(await ctx.getRawInputAsString(), '{"a":1}');
    // Cut, it would be another message
    await assert.rejects(() => ctx.getRawInput(4), /Request oversized/);
    await assert.rejects(() => ctx.getRawInputAsString(4), /Request oversized/);
  });

  it("queues chunks in their public form and ends on finish", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    // Like a model: sent as its public form
    ctx.write({ b: 2, toDTO: () => ({ a: 1 }) });
    ctx.finish();
    assert.deepStrictEqual(await chunks.next(), { value: { a: 1 }, done: false });
    assert.deepStrictEqual((await chunks.next()).done, true);
  });

  it("asks the operation to wait above the high water mark and resumes when consumed", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    let accepting = true;
    for (let i = 0; i < 20 && accepting; i++) accepting = ctx.write({ i });
    assert.strictEqual(accepting, false);
    let resumed = false;
    const waiting = ctx.drained().then(() => (resumed = true));
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(resumed, false);
    for (let i = 0; i < 5; i++) await chunks.next();
    await waiting;
    assert.ok(resumed);
  });

  it("throws on write and drained once cancelled, and wakes a waiting drained", async () => {
    const ctx = streaming();
    let accepting = true;
    for (let i = 0; i < 20 && accepting; i++) accepting = ctx.write({ i });
    const waiting = ctx.drained();
    ctx.cancel();
    await assert.rejects(waiting, WebdaError.OperationCancelledError);
    await assert.rejects(ctx.drained(), WebdaError.OperationCancelledError);
    assert.throws(() => ctx.write({}), WebdaError.OperationCancelledError);
    assert.ok(ctx.isCancelled);
  });

  it("does not leave listeners behind a drained() without back-pressure", async () => {
    const ctx = streaming();
    for (let i = 0; i < 100; i++) await ctx.drained();
    assert.strictEqual((ctx as any).wakers.length, 0);
  });

  it("throws on write once finished or failed", () => {
    const finished = streaming();
    finished.finish();
    assert.throws(() => finished.write({}), WebdaError.OperationCancelledError);
    const failed = streaming();
    failed.fail(new Error("x"));
    assert.throws(() => failed.write({}), WebdaError.OperationCancelledError);
  });

  it("cancels the operation when the subscriber leaves", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    ctx.write({ a: 1 });
    await chunks.return!();
    assert.ok(ctx.isCancelled);
    assert.throws(() => ctx.write({}), WebdaError.OperationCancelledError);
    assert.strictEqual((await chunks.next()).done, true);
  });

  it("reports an error after the queued chunks, and a cancellation of the operation itself as an error", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    ctx.write({ a: 1 });
    ctx.fail(new WebdaError.OperationCancelledError());
    assert.strictEqual((await chunks.next()).done, false);
    await assert.rejects(chunks.next(), /Internal server error/);
  });

  it("ignores the cancellation of an operation whose subscriber left", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    await chunks.return!();
    const before = logged.length;
    ctx.fail(new WebdaError.OperationCancelledError());
    assert.strictEqual((await chunks.next()).done, true);
    assert.strictEqual(logged.length, before);
  });

  it("still logs a genuine error that comes after the subscriber left", async () => {
    const ctx = streaming();
    const chunks = ctx.chunks();
    await chunks.return!();
    ctx.fail(new Error("late failure in finally"));
    assert.strictEqual((await chunks.next()).done, true); // nobody to tell
    assert.strictEqual(errorLogs("late failure in finally").length, 1);
  });
});

@suite
class GraphQLOperationsTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      services: {
        ...GRAPHQL_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        GraphQL: {
          type: "Webda/GraphQLService",
          exposeMe: false,
          globalSubscription: false,
          exposeOperations: ["Fixture.*", "Thing.*", "!Fixture.Excluded"]
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/GraphQLFixtureService", GraphQLFixtureService);
    app.addModda("Webda/GraphQLService", GraphQLService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** @returns the service under test */
  get service(): GraphQLService {
    return useService("GraphQL" as any) as unknown as GraphQLService;
  }

  /** @returns the schema rebuilt with the fixture operations */
  schema(): GraphQLSchema {
    registerGraphQLFixture();
    this.service.generateSchema();
    return this.service.schema;
  }

  /**
   * @param user - logged user
   * @returns a GraphQL request context
   */
  context(user?: string): WebContext {
    const ctx = new WebContext(new HttpContext("localhost", "POST", "/graphql"));
    const session = new Session();
    if (user) session.login(user, user);
    ctx.setSession(session);
    ctx.setExtension("graphql", { count: 0 });
    return ctx;
  }

  /**
   * @param source - GraphQL document
   * @param user - logged user
   * @returns the execution result
   */
  run(source: string, user?: string) {
    return graphql({ schema: this.schema(), source, contextValue: this.context(user) });
  }

  @test
  async placesTheOperations() {
    const schema = this.schema();
    const names = (type?: GraphQLObjectType | null) => Object.keys(type?.getFields() ?? {}).sort();
    assert.deepStrictEqual(names(schema.getQueryType()), ["fixtureSecret", "fixtureSummary", "fixtureVersion"]);
    assert.deepStrictEqual(names(schema.getMutationType()), [
      "fixtureCrash",
      "fixtureFail",
      "fixtureRename",
      "thingFollow"
    ]);
    assert.deepStrictEqual(names(schema.getSubscriptionType()), [
      "fixtureBroken",
      "fixtureEndless",
      "fixtureGuarded",
      "fixtureLateFail",
      "fixtureSelfCancel",
      "fixtureTicks"
    ]);
    const follow = schema.getMutationType()!.getFields().thingFollow;
    assert.deepStrictEqual(
      follow.args.map(a => [a.name, String(a.type)]),
      [["uuid", "String!"]]
    );
    assert.ok(follow.args[0].type instanceof GraphQLNonNull);
  }

  @test
  async runsQueriesAndMutations() {
    const query = await this.run('{ fixtureSummary(project: "p1") { project open done } fixtureVersion }');
    assert.deepStrictEqual(query.errors, undefined);
    assert.deepStrictEqual(plain(query.data), {
      fixtureSummary: { project: "p1", open: 2, done: 1 },
      fixtureVersion: true
    });
    const mutation = await this.run(
      'mutation { fixtureRename(name: "doc") { name } thingFollow(uuid: "t1") { followed } }'
    );
    assert.deepStrictEqual(mutation.errors, undefined);
    assert.deepStrictEqual(plain(mutation.data), { fixtureRename: { name: "DOC" }, thingFollow: { followed: "t1" } });
  }

  @test
  async mapsErrors() {
    const denied = await this.run("{ fixtureSecret { secret } }");
    assert.strictEqual(denied.errors?.[0].extensions?.code, "PERMISSION_DENIED");
    const allowed = await this.run("{ fixtureSecret { secret } }", "alice");
    assert.deepStrictEqual(plain(allowed.data), { fixtureSecret: { secret: 42 } });
    const bad = await this.run("mutation { fixtureFail }");
    assert.strictEqual(bad.errors?.[0].extensions?.code, "BAD_USER_INPUT");
    assert.match(bad.errors![0].message, /Bad kind/);
  }

  @test
  async hidesUnexpectedErrors() {
    const crash = await this.run("mutation { fixtureCrash }");
    assert.strictEqual(crash.errors?.[0].message, "Internal server error");
    assert.strictEqual(crash.errors?.[0].extensions?.code, "INTERNAL_SERVER_ERROR");
    assert.ok(!JSON.stringify(crash).includes("secret internal detail"));
    assert.strictEqual(errorLogs("secret internal detail").length, 1, "logged at ERROR");
    const result = (await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureBroken { index } }"),
      contextValue: this.context()
    })) as AsyncIterableIterator<any>;
    assert.deepStrictEqual(plain((await result.next()).value.data), { fixtureBroken: { index: 1 } });
    // The source iterator fails: the transport (graphql-ws, SSE) reports the rejection
    await assert.rejects(result.next(), error => {
      assert.strictEqual((error as Error).message, "Internal server error");
      assert.strictEqual((error as any).extensions.code, "INTERNAL_SERVER_ERROR");
      return true;
    });
    assert.strictEqual(errorLogs("secret stream detail").length, 1, "logged at ERROR");
  }

  @test
  async reportsAStreamCancellingItself() {
    const result = (await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureSelfCancel { index } }"),
      contextValue: this.context()
    })) as AsyncIterableIterator<any>;
    assert.deepStrictEqual(plain((await result.next()).value.data), { fixtureSelfCancel: { index: 1 } });
    await assert.rejects(result.next(), /Internal server error/);
  }

  @test
  async streamsASubscriptionLive() {
    fixtureState.closed = false;
    const result = await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureTicks(n: 5) { index } }"),
      contextValue: this.context()
    });
    const it = result as AsyncIterableIterator<any>;
    assert.deepStrictEqual(plain((await it.next()).value.data), { fixtureTicks: { index: 1 } });
    const second = it.next();
    const raced = await Promise.race([second.then(() => "item"), new Promise(r => setTimeout(() => r("waiting"), 50))]);
    assert.strictEqual(raced, "waiting"); // the generator still waits at its gate
    fixtureState.open();
    assert.deepStrictEqual(plain((await second).value.data), { fixtureTicks: { index: 2 } });
    await it.return!();
    await until(() => fixtureState.closed);
  }

  @test({ timeout: 60000 })
  async aQuietStreamEndsWithTheRightToCallIt() {
    const parameters: any = useService("SessionManager").getParameters();
    const { connectionCheckInterval } = parameters;
    let current = ["admin"];
    registerUserResolver({
      resolve: async () => {
        const roles = current;
        return { getRoles: () => roles } as any;
      }
    });
    parameters.connectionCheckInterval = 1;
    try {
      const schema = this.schema();
      const operations: any = useInstanceStorage().operations;
      operations["Fixture.Ticks"].permission = "roles CONTAINS 'admin'";
      const result = (await subscribe({
        schema,
        document: parse("subscription { fixtureTicks(n: 5) { index } }"),
        contextValue: this.context("ticks-role")
      })) as AsyncIterableIterator<any>;
      assert.deepStrictEqual(plain((await result.next()).value.data), { fixtureTicks: { index: 1 } });
      current = [];
      await assert.rejects(result.next(), /Permission denied/);
    } finally {
      registerUserResolver(undefined);
      registerGraphQLFixture();
      parameters.connectionCheckInterval = connectionCheckInterval;
    }
  }

  @test
  async unsubscribingStopsAnEndlessGenerator() {
    fixtureState.closed = false;
    fixtureState.produced = 0;
    const result = (await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureEndless { index } }"),
      contextValue: this.context()
    })) as AsyncIterableIterator<any>;
    assert.deepStrictEqual(plain((await result.next()).value.data), { fixtureEndless: { index: 1 } });
    // Back-pressure holds the generator: 1 consumed + 16 queued (HIGH_WATER), it never runs away
    await until(() => fixtureState.produced >= 17);
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(fixtureState.produced, 17);
    assert.ok(!fixtureState.closed, "the generator is still alive while subscribed");
    await result.return!();
    await until(() => fixtureState.closed);
    const atCancel = fixtureState.produced;
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(fixtureState.produced, atCancel, "nothing is produced after the cancel");
    assert.ok(atCancel <= 17);
  }

  @test
  async reportsAnErrorOfTheGeneratorAfterUnsubscribe() {
    const result = (await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureLateFail { index } }"),
      contextValue: this.context()
    })) as AsyncIterableIterator<any>;
    await result.next();
    // The generator is blocked at its gate when the subscriber leaves
    await result.return!();
    assert.strictEqual(errorLogs("late secret failure").length, 0);
    fixtureState.open();
    await until(() => errorLogs("late secret failure").length > 0);
  }

  @test
  async refusesASubscriptionWithoutPermission() {
    fixtureState.started = false;
    const refused = await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureGuarded { index } }"),
      contextValue: this.context()
    });
    assert.ok(!(Symbol.asyncIterator in (refused as object)), "no stream for a refused subscription");
    assert.strictEqual((refused as any).errors[0].extensions.code, "PERMISSION_DENIED");
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(fixtureState.started, false, "the generator never starts");
    const allowed = (await subscribe({
      schema: this.schema(),
      document: parse("subscription { fixtureGuarded { index } }"),
      contextValue: this.context("alice")
    })) as AsyncIterableIterator<any>;
    assert.deepStrictEqual(plain((await allowed.next()).value.data), { fixtureGuarded: { index: 1 } });
    await allowed.return!();
  }

  @test
  async aSubscriptionIsOneCallOfItsOperation() {
    const events: string[] = [];
    const stops = (
      ["BeforeOperation", "OperationSuccess", "OperationFailure", "OperationRefused", "OperationDisabled"] as const
    ).map(name =>
      useCoreEvents(`Webda.${name}`, ({ operationId }) => {
        events.push(`${name} ${operationId}`);
      })
    );
    const asked: any[][] = [];
    const exact: any = async (_ctx: any, id: string, _op: any, { probe }: any) => {
      if (id !== "Fixture.Ticks") return true;
      // Another call starts meanwhile: it is not the one the subscription waits for
      await this.run("{ fixtureVersion }");
      return !!asked.push(["exact", id, probe]);
    };
    const reading: any = async (_ctx: any, id: string, _op: any, { probe, input }: any) =>
      id !== "Fixture.Ticks" || !!asked.push(["reading", id, probe, input]);
    registerOperationAuthorizer(exact, { needsInput: false });
    registerOperationAuthorizer(reading);
    const open = (source: string, user?: string) =>
      subscribe({ schema: this.schema(), document: parse(source), contextValue: this.context(user) }) as any;
    registerGraphQLFixture();
    useInstanceStorage().operations["Fixture.FlaggedSub"] = {
      ...useInstanceStorage().operations["Fixture.Guarded"],
      id: "Fixture.FlaggedSub",
      featureFlag: "sub-flag",
      permission: undefined,
      graphql: { subscription: "fixtureFlaggedSub" }
    } as any;
    this.service.generateSchema();
    try {
      // The authorizers are asked as for any call: once each before the input, once with it
      const stream = await open("subscription { fixtureTicks(n: 1) { index } }");
      assert.deepStrictEqual(plain((await stream.next()).value.data), { fixtureTicks: { index: 1 } });
      fixtureState.open();
      assert.strictEqual((await stream.next()).done, true);
      await until(() => events.length === 4);
      assert.deepStrictEqual(asked, [
        ["exact", "Fixture.Ticks", false],
        ["reading", "Fixture.Ticks", true, undefined],
        ["reading", "Fixture.Ticks", false, { n: 1 }]
      ]);
      assert.deepStrictEqual(events.splice(0), [
        "BeforeOperation Fixture.Version",
        "OperationSuccess Fixture.Version",
        "BeforeOperation Fixture.Ticks",
        "OperationSuccess Fixture.Ticks"
      ]);
      // A refusal is the refusal and the failure of one call
      assert.strictEqual(
        (await open("subscription { fixtureGuarded { index } }")).errors[0].extensions.code,
        "PERMISSION_DENIED"
      );
      assert.deepStrictEqual(events.splice(0), [
        "OperationRefused Fixture.Guarded",
        "OperationFailure Fixture.Guarded"
      ]);
      // A disabled operation is reported as one
      assert.strictEqual(
        (await open("subscription { fixtureFlaggedSub { index } }")).errors[0].extensions.code,
        "NOT_FOUND"
      );
      assert.deepStrictEqual(events.splice(0), ["OperationDisabled Fixture.FlaggedSub"]);
    } finally {
      stops.forEach(stop => stop());
      unregisterOperationAuthorizer(exact);
      unregisterOperationAuthorizer(reading);
      delete useInstanceStorage().operations["Fixture.FlaggedSub"];
      this.service.generateSchema();
    }
  }

  @test
  async refusesASubscriptionWhenFeatureFlagOff() {
    registerGraphQLFixture();
    useInstanceStorage().operations["Fixture.FlaggedSub"] = {
      ...useInstanceStorage().operations["Fixture.Guarded"],
      id: "Fixture.FlaggedSub",
      featureFlag: "sub-flag",
      permission: undefined,
      graphql: { subscription: "fixtureFlaggedSub" }
    } as any;
    this.service.generateSchema();
    try {
      const refused = await subscribe({
        schema: this.schema(),
        document: parse("subscription { fixtureFlaggedSub { index } }"),
        contextValue: this.context()
      });
      assert.ok(!(Symbol.asyncIterator in (refused as object)), "no stream for a disabled subscription");
      assert.strictEqual((refused as any).errors[0].extensions.code, "NOT_FOUND");
    } finally {
      delete useInstanceStorage().operations["Fixture.FlaggedSub"];
      this.service.generateSchema();
    }
  }

  @test
  async refusesToShadowTheAggregateSubscription() {
    registerGraphQLFixture();
    useInstanceStorage().operations["Fixture.Agg"] = {
      ...useInstanceStorage().operations["Fixture.Ticks"],
      id: "Fixture.Agg",
      graphql: { subscription: "Aggregate" }
    } as any;
    const parameters = this.service.parameters as any;
    try {
      assert.doesNotThrow(() => this.service.generateSchema(), "no global subscription: the name is free");
      parameters.globalSubscription = true;
      assert.throws(() => this.service.generateSchema(), /Aggregate.*Fixture\.Agg|Fixture\.Agg.*Aggregate/);
    } finally {
      parameters.globalSubscription = false;
      delete useInstanceStorage().operations["Fixture.Agg"];
    }
  }

  @test
  async anEmptyExposeOperationsExposesNoOperation() {
    registerGraphQLFixture();
    const parameters = this.service.parameters as any;
    const previous = parameters.exposeOperations;
    try {
      parameters.exposeOperations = [];
      this.service.generateSchema();
      const fields = [
        ...Object.keys(this.service.schema.getQueryType()?.getFields() ?? {}),
        ...Object.keys(this.service.schema.getMutationType()?.getFields() ?? {}),
        ...Object.keys(this.service.schema.getSubscriptionType()?.getFields() ?? {})
      ];
      assert.ok(!fields.some(f => /^(fixture|thing)/.test(f)), `no operation field, got ${fields.join(",")}`);
    } finally {
      parameters.exposeOperations = previous;
    }
  }

  @test
  async requestFiltersApplyToTheWebSocketUpgrade() {
    registerGraphQLFixture();
    useRouter().registerRequestFilter({
      checkRequest: async ctx => {
        if (ctx.getHttpContext().getUniqueHeader("x-throw") === "yes") {
          throw new Error("upgrade filter boom");
        }
        return ctx.getHttpContext().getUniqueHeader("x-block") !== "yes";
      }
    });
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    await until(() => http.server?.listening);
    const url = `ws://127.0.0.1:${http.server.address().port}/graphql`;
    const createConnection = () => {
      const clientSock: any = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          cb();
          setImmediate(() => {
            if (!serverSock.destroyed) {
              if (serverSock.isPaused()) serverSock.resume();
              serverSock.push(chunk);
            }
          });
        },
        final(cb) {
          cb();
          setImmediate(() => {
            if (!serverSock.destroyed) serverSock.push(null);
          });
        }
      });
      const serverSock: any = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          cb();
          setImmediate(() => {
            if (!clientSock.destroyed) {
              if (clientSock.isPaused()) clientSock.resume();
              clientSock.push(chunk);
            }
          });
        },
        final(cb) {
          cb();
          setImmediate(() => {
            if (!clientSock.destroyed) clientSock.push(null);
          });
        }
      });
      for (const s of [clientSock, serverSock]) {
        s.setTimeout = () => s;
        s.setNoDelay = () => s;
        s.setKeepAlive = () => s;
        s.address = () => ({ port: 0 });
        s.remoteAddress = "127.0.0.1";
      }
      clientSock.on("close", () => serverSock.destroy());
      serverSock.on("close", () => clientSock.destroy());
      http.server.emit("connection", serverSock);
      queueMicrotask(() => clientSock.emit("connect"));
      return clientSock;
    };
    try {
      const blocked = new WebSocket(url, "graphql-transport-ws", {
        headers: { "x-block": "yes" },
        createConnection: createConnection as any
      });
      const status = await new Promise<number>(resolve => {
        blocked.on("unexpected-response", (_req, res) => resolve(res.statusCode!));
        blocked.on("error", () => resolve(0));
      });
      assert.strictEqual(status, 403);
      const crashed = new WebSocket(url, "graphql-transport-ws", {
        headers: { "x-throw": "yes" },
        createConnection: createConnection as any
      });
      await new Promise<void>(resolve => {
        crashed.on("error", () => resolve());
        crashed.on("close", () => resolve());
      });
      const accepted = new WebSocket(url, "graphql-transport-ws", {
        createConnection: createConnection as any
      });
      await new Promise<void>((resolve, reject) => {
        accepted.on("open", () => resolve());
        accepted.on("error", reject);
      });
      const closedByProtocol = new Promise<number>(resolve => {
        accepted.on("close", code => resolve(code));
      });
      accepted.send("not-json");
      assert.strictEqual(await closedByProtocol, 4400);
      const calls: string[] = [];
      const socket: any = {
        on: () => socket,
        end: (data: string) => calls.push(`end ${data.split("\r\n")[0]}`),
        destroy: () => calls.push("destroy")
      };
      // Another URL is not a GraphQL socket: it is left alone
      http.server.emit("upgrade", { url: "/other", headers: {} }, socket, Buffer.alloc(0));
      await new Promise(r => setTimeout(r, 20));
      assert.deepStrictEqual(calls, []);
      // A request already carrying its Webda context is checked with that context
      const webdaContext = new WebContext(
        new HttpContext("localhost", "GET", "/graphql", "http", 80, { "x-block": "yes" })
      );
      http.server.emit("upgrade", { url: "/graphql", headers: {}, webdaContext }, socket, Buffer.alloc(0));
      await until(() => calls.length > 0);
      assert.deepStrictEqual(calls, ["end HTTP/1.1 403 Forbidden"]);
      // An upgrade that is still checked counts as a socket: the ones that come meanwhile do not pass the limit
      const limits = this.service.getParameters().limits;
      const sockets = limits.sockets;
      limits.sockets = this.service.wss.clients.size + 1;
      try {
        calls.length = 0;
        const upgrade = () =>
          http.server.emit("upgrade", { url: "/graphql", headers: {}, webdaContext }, socket, Buffer.alloc(0));
        upgrade();
        upgrade();
        assert.deepStrictEqual(calls, ["end HTTP/1.1 503 Service Unavailable"]);
        await until(() => calls.length > 1);
        // Once it is answered, its place is free
        upgrade();
        await until(() => calls.length > 2);
        assert.deepStrictEqual(calls.slice(1), ["end HTTP/1.1 403 Forbidden", "end HTTP/1.1 403 Forbidden"]);
      } finally {
        limits.sockets = sockets;
      }
    } finally {
      await http.stop?.();
    }
  }

  @test
  async modelOutputsAreNotCopied() {
    this.schema();
    const operations = useInstanceStorage().operations;
    const type = new GraphQLObjectType({ name: "Doc", fields: { project: { type: GraphQLString } } });
    // An output that is an exposed model is resolved by the model type: the object is handed over as it is
    this.service.modelsMap["Fixture.Summary.output"] = type;
    this.service.modelsMap["Fixture.Tick"] = type;
    try {
      const result: any = await this.service.runOperation(
        "Fixture.Summary",
        operations["Fixture.Summary"],
        { project: "p1" },
        this.context()
      );
      assert.deepStrictEqual(result, { project: "p1", open: 2, done: 1, __internal: "never sent" });
      const chunks = await this.service.subscribeOperation(
        "Fixture.Broken",
        operations["Fixture.Broken"],
        {},
        this.context()
      );
      assert.deepStrictEqual((await chunks.next()).value, { index: 1 });
      await chunks.return!();
    } finally {
      delete this.service.modelsMap["Fixture.Summary.output"];
      delete this.service.modelsMap["Fixture.Tick"];
    }
  }

  @test
  async whatFailsBeforeTheStreamIsTheErrorOfTheSubscription() {
    this.schema();
    const operations = useInstanceStorage().operations;
    const events: string[] = [];
    const stops = (["BeforeOperation", "OperationFailure", "OperationSuccess"] as const).map(name =>
      useCoreEvents(`Webda.${name}`, ({ operationId }) => {
        events.push(`${name} ${operationId}`);
      })
    );
    // As an object that cannot be loaded, or that its caller may not act on: after `Webda.BeforeOperation`, before
    // anything is streamed
    operations["Fixture.Missing"] = { ...operations["Fixture.Fail"], id: "Fixture.Missing", output: "Fixture.Tick" };
    // Answers without streaming
    operations["Fixture.Quiet"] = { ...operations["Fixture.Version"], id: "Fixture.Quiet" };
    const open = (id: string) => this.service.subscribeOperation(id, operations[id], {}, this.context());
    try {
      await assert.rejects(
        () => open("Fixture.Missing"),
        (err: any) => err.extensions.code === "BAD_USER_INPUT" && err.message === "Bad kind"
      );
      assert.deepStrictEqual(events.splice(0), ["BeforeOperation Fixture.Missing", "OperationFailure Fixture.Missing"]);
      assert.strictEqual((await (await open("Fixture.Quiet")).next()).done, true);
      assert.deepStrictEqual(events.splice(0), ["BeforeOperation Fixture.Quiet", "OperationSuccess Fixture.Quiet"]);
      // Once it streams, a failure ends the stream
      const chunks = await open("Fixture.Broken");
      assert.deepStrictEqual((await chunks.next()).value, { index: 1 });
      await assert.rejects(() => chunks.next());
    } finally {
      stops.forEach(stop => stop());
      delete operations["Fixture.Missing"];
      delete operations["Fixture.Quiet"];
    }
  }

  @test
  async refusesAClashingFieldName() {
    registerGraphQLFixture();
    useInstanceStorage().operations["Fixture.Clash"] = {
      ...useInstanceStorage().operations["Fixture.Version"],
      id: "Fixture.Clash",
      graphql: { query: "fixtureSummary" }
    } as any;
    try {
      assert.throws(() => this.service.generateSchema(), /fixtureSummary.*Fixture\.Summary.*Fixture\.Clash/);
    } finally {
      delete useInstanceStorage().operations["Fixture.Clash"];
    }
  }
}
