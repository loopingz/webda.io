import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { createClient } from "graphql-ws";
import WebSocket from "ws";

const seen = vi.hoisted(() => ({ sanitized: [] as unknown[] }));
vi.mock("@webda/core", async importOriginal => {
  const original = await importOriginal<any>();
  return {
    ...original,
    sanitizeInput: (value: unknown, ...args: any[]) => {
      seen.sanitized.push(value);
      return original.sanitizeInput(value, ...args);
    },
    sanitizeModelText: (model: any, value: unknown) => {
      seen.sanitized.push(value);
      return original.sanitizeModelText(model, value);
    }
  };
});

import {
  CoreModel,
  MemoryRepository,
  OperationContext,
  Service,
  ServiceParameters,
  registerOperation,
  registerOperationAuthorizer,
  registerRepository,
  registerSchema,
  unregisterOperationAuthorizer,
  useApplication,
  useCoreEvents,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { GraphQLService } from "./graphql.service.js";
import { createFromInput, updateFromInput } from "./mutations.js";

/** A model open to everyone: only the authorizers of the test refuse */
class Memo extends CoreModel {
  name: string;
  /** @returns true */
  static canAct(): boolean {
    return true;
  }
}
Memo.registerSerializer(true, "GraphQLOrderMemo");

/** Operations called over GraphQL */
class OrderService extends Service {
  /**
   * @param params - the raw parameters
   * @returns the parameters
   */
  loadParameters(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  /**
   * @param code - the code
   * @returns it
   */
  run(code: string) {
    return { code };
  }

  /**
   * @param code - the code
   * @yields it
   */
  async *feed(code: string) {
    yield { code };
  }
}

const input = { type: "object", properties: { code: { type: "string", maxLength: 5 } }, required: ["code"] };
const HUGE = "<i>".repeat(100_000);

@suite
class GraphQLAuthorizationOrderTest extends WebdaApplicationTest {
  port: number;
  authorizer?: OperationAuthorizer;

  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      services: {
        Order: { type: "Webda/OrderService" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        GraphQL: { type: "Webda/GraphQLService", exposeMe: false, exposeOperations: ["Order.*"] }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app
      .addModda("Webda/OrderService", OrderService)
      .addModda("Webda/GraphQLService", GraphQLService)
      .addModda("Webda/HttpServer", HttpServer);
    const schema: any = { type: "object", properties: { uuid: { type: "string" }, name: { type: "string" } } };
    app.getSchemas()["WebdaDemo/Memo"] = schema;
    app.addModel("WebdaDemo/Memo", Memo, {
      Identifier: "WebdaDemo/Memo",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: ["test"],
      Schemas: { Input: schema, Output: schema },
      Actions: {},
      Import: "",
      Plural: "Memos",
      Reflection: {}
    });
  }

  /** Start the server */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    if (!this.port) {
      for (const [name, value] of Object.entries({
        "Order.Input": input,
        "Order.Output": { type: "object", properties: { code: { type: "string" } } },
        "Order.Chunk": { type: "object", properties: { code: { type: "string" } }, "x-webda-stream": true }
      })) {
        (useApplication().getSchemas() as any)[name] = value;
        registerSchema(name, value as any);
      }
      const op = (id: string, method: string, output: string) =>
        registerOperation(id, { service: "Order", method, input: "Order.Input", output });
      op("Order.Run", "run", "Order.Output");
      op("Order.Feed", "feed", "Order.Chunk");
      registerRepository(Memo, new MemoryRepository(Memo, ["uuid"]) as any);
      (useService("GraphQL" as any) as unknown as GraphQLService).generateSchema();
      const server = useService("HttpServer" as any) as any;
      await server.start("127.0.0.1", 0);
      for (let i = 0; i < 500 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
      this.port = server.server.address().port;
    }
    seen.sanitized = [];
  }

  /** Remove the authorizer of the test */
  async afterEach(): Promise<void> {
    if (this.authorizer) unregisterOperationAuthorizer(this.authorizer);
    this.authorizer = undefined;
    await super.afterEach();
  }

  /** Refuse every operation, whatever its input */
  refuse(): void {
    this.authorizer = async (_context, _id, _operation, { probe }) => (probe ? "never" : true);
    registerOperationAuthorizer(this.authorizer);
  }

  /**
   * @param query - the document
   * @param variables - its variables
   * @returns the answer
   */
  async gql(query: string, variables: any = {}): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.port}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables })
    });
    return res.json();
  }

  /**
   * @param query - the subscription
   * @param variables - its variables
   * @returns the first answer
   */
  async first(query: string, variables: any = {}): Promise<any> {
    const client = createClient({
      url: `ws://127.0.0.1:${this.port}/graphql`,
      webSocketImpl: WebSocket,
      retryAttempts: 0
    });
    try {
      for await (const answer of client.iterate({ query, variables })) return answer;
    } catch (err) {
      return { errors: err };
    } finally {
      await client.dispose();
    }
  }

  @test
  async refusesTheRequestsOfAnotherSite() {
    const own = `http://127.0.0.1:${this.port}`;
    const post = async (headers: Record<string, string>) =>
      (
        await fetch(`${own}/graphql`, {
          method: "POST",
          headers,
          body: JSON.stringify({ query: "{ __typename }" })
        })
      ).status;
    const upgrade = (origin: string) =>
      new Promise<number>(resolve => {
        const ws = new WebSocket(`ws://127.0.0.1:${this.port}/graphql`, "graphql-transport-ws", { origin });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!));
        ws.on("open", () => {
          ws.close();
          resolve(101);
        });
      });
    for (const type of ["application/json", "text/plain"]) {
      assert.strictEqual(await post({ "content-type": type, origin: "https://other.example.net" }), 403);
    }
    assert.strictEqual(await post({ "content-type": "application/json", "sec-fetch-site": "cross-site" }), 403);
    assert.strictEqual(await post({ "content-type": "application/json", origin: own }), 200);
    assert.strictEqual(await post({ "content-type": "application/json" }), 200);
    assert.strictEqual(await upgrade("https://other.example.net"), 403);
    assert.strictEqual(await upgrade(own), 101);
    // A GET never runs a document
    const get = await fetch(`${own}/graphql?query=${encodeURIComponent("mutation { __typename }")}`);
    assert.strictEqual(get.status, 404);
  }

  @test
  async refusesBeforeAnySanitizationOrValidation() {
    this.refuse();
    const read = vi.spyOn(OperationContext.prototype, "getInput");
    const v = "($v: String!)";
    const k = "($v: String)";
    try {
      for (const value of ["ok", "too long to be valid", HUGE]) {
        for (const query of [
          `mutation ${v} { orderRun(code: $v) { code } }`,
          `mutation ${k} { createMemo(Memo: { name: $v }) { uuid } }`,
          `mutation ${k} { updateMemo(uuid: $v, Memo: { name: $v }) { uuid } }`,
          `mutation ${k} { deleteMemo(uuid: $v) { success } }`,
          `query ${k} { Memo(uuid: $v) { name } }`,
          `query ${k} { Memos(query: $v) { results { name } } }`
        ]) {
          const answer = await this.gql(query, { v: value });
          // The limits of a request come first and are the same for every caller: a filter of this size is not read
          const refusedByLimits = value === HUGE && query.includes("Memos(query:");
          assert.strictEqual(
            answer.errors?.[0].extensions?.code,
            refusedByLimits ? "QUERY_TOO_COMPLEX" : "PERMISSION_DENIED",
            JSON.stringify([query, answer]).slice(0, 500)
          );
        }
        for (const query of [
          `subscription ${v} { orderFeed(code: $v) { code } }`,
          `subscription ${k} { Memo(uuid: $v) { name } }`,
          `subscription ${k} { MemoEvents(uuid: $v) { test } }`
        ]) {
          const answer = await this.first(query, { v: value });
          assert.strictEqual(
            answer.errors?.[0].extensions?.code,
            "PERMISSION_DENIED",
            JSON.stringify([query, answer]).slice(0, 500)
          );
        }
      }
      assert.deepStrictEqual(seen.sanitized, []);
      assert.strictEqual(read.mock.calls.length, 0, "no operation input was read");
    } finally {
      read.mockRestore();
    }
  }

  @test
  async anAuthorizedCallerGetsTheSameAnswers() {
    const run = (code: string) => this.gql("mutation ($v: String!) { orderRun(code: $v) { code } }", { v: code });
    assert.deepStrictEqual((await run("<b>a</b>")).data, { orderRun: { code: "a" } });
    assert.strictEqual((await run("too long")).errors[0].extensions.code, "BAD_USER_INPUT");
    const created = await this.gql(`mutation { createMemo(Memo: { name: "<b>one</b>" }) { uuid name } }`);
    const { uuid, name } = created.data.createMemo;
    assert.strictEqual(name, "one");
    // The key is sanitized as before
    assert.deepStrictEqual((await this.gql(`{ Memo(uuid: "<i>${uuid}</i>") { name } }`)).data, { Memo: { name } });
    const updated = await this.gql(`mutation { updateMemo(uuid: "<i>${uuid}</i>", Memo: { name: "two" }) { name } }`);
    assert.deepStrictEqual(updated.data, { updateMemo: { name: "two" } });
    assert.deepStrictEqual((await this.gql(`{ Memos(query: "name = 'two'") { results { uuid } } }`)).data, {
      Memos: { results: [{ uuid }] }
    });
    const feed = `subscription ($v: String!) { orderFeed(code: $v) { code } }`;
    assert.deepStrictEqual((await this.first(feed, { v: "a" })).data, { orderFeed: { code: "a" } });
    assert.strictEqual((await this.first(feed, { v: "too long" })).errors[0].extensions.code, "BAD_USER_INPUT");
    assert.deepStrictEqual((await this.first(`subscription { Memo(uuid: "${uuid}") { name } }`)).data, {
      Memo: { name: "two" }
    });
    assert.deepStrictEqual((await this.gql(`mutation { deleteMemo(uuid: "<i>${uuid}</i>") { success } }`)).data, {
      deleteMemo: { success: true }
    });
  }

  @test
  async theMutationHelpersAuthorizeFirst() {
    const context: any = { getCurrentUserId: () => "u", getSession: () => ({ userId: "u" }) };
    const asked: any[] = [];
    const early: OperationAuthorizer = Object.assign(
      async (_context: any, _id: string, _operation: any, options: any) => {
        asked.push(["early", options.probe]);
        return true as const;
      },
      { needsInput: false }
    );
    registerOperationAuthorizer(early);
    try {
      await createFromInput(Memo, { name: "helper" }, context);
      assert.deepStrictEqual(asked, [["early", false]], "asked once");
    } finally {
      unregisterOperationAuthorizer(early);
    }
    // A wrong declaration: reading the input refuses
    const wrong: OperationAuthorizer = Object.assign(
      async (_context: any, _id: string, _operation: any, options: any) => options.input?.name !== "bad",
      { needsInput: false }
    );
    registerOperationAuthorizer(wrong);
    try {
      await assert.rejects(() => createFromInput(Memo, { name: "bad" }, context), /cannot read the input/);
    } finally {
      unregisterOperationAuthorizer(wrong);
    }
    this.refuse();
    const refused: string[] = [];
    const off = useCoreEvents("Webda.OperationRefused", ({ operationId }) => {
      refused.push(operationId);
    });
    seen.sanitized = [];
    for (const call of [
      () => createFromInput(Memo, { name: HUGE }, context),
      () => updateFromInput(Memo, "m1", { uuid: "another", name: HUGE }, context)
    ]) {
      await assert.rejects(call, (err: any) => err.extensions.code === "PERMISSION_DENIED");
    }
    off();
    assert.deepStrictEqual(seen.sanitized, []);
    assert.deepStrictEqual(refused, ["Memo.Create", "Memo.Update"]);
  }
}
