import { suite, test, timeout } from "@webda/test";
import * as assert from "assert";
import { createClient } from "graphql-ws";
import WebSocket from "ws";
import {
  CoreModel,
  EventRepository,
  MemoryRepository,
  registerOperationAuthorizer,
  registerRepository,
  unregisterOperationAuthorizer,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { GraphQLService } from "./graphql.service.js";
import { keyInputOf, loadForAction, sameKey } from "./mutations.js";

/** The primary key symbol of `@webda/models`, which this package does not depend on */
const PRIMARY_KEY: symbol = Object.getOwnPropertySymbols(new CoreModel()).find(s => s.description === "Primary key")!;

/** A model with a composite primary key, open to everyone */
class Pair extends CoreModel {
  [PRIMARY_KEY] = ["a", "b"];
  a: string;
  b: string;
  note?: string;
  /** @returns true */
  static canAct(): boolean {
    return true;
  }
}
Pair.registerSerializer(true, "GraphQLCompositePair");

/** A model keyed by a natural key, open to everyone */
class Page extends CoreModel {
  [PRIMARY_KEY] = ["slug"];
  slug: string;
  note?: string;
  /** @returns true */
  static canAct(): boolean {
    return true;
  }
}
Page.registerSerializer(true, "GraphQLCompositePage");

const TEXT = { type: "string" };

/**
 * @param id - the model identifier
 * @param keys - its primary key fields
 * @returns the metadata of a model registered at runtime
 */
function metadata(id: string, keys: string[]): any {
  const schema = {
    type: "object",
    properties: { ...Object.fromEntries(keys.map(key => [key, TEXT])), note: TEXT }
  };
  return {
    Identifier: id,
    Ancestors: [],
    Subclasses: [],
    Relations: {},
    PrimaryKey: keys,
    Events: ["test"],
    Schemas: { Input: schema, Output: schema },
    Actions: {},
    Import: "",
    Plural: id.split("/").pop() + "s",
    Reflection: {}
  };
}

/**
 * GraphQL addresses an object by every field of its primary key, and hands the authorizers the key under the names
 * of the key fields, as the other transports do
 */
@suite
class GraphQLCompositeKeyTest extends WebdaApplicationTest {
  port: number;
  seen: { id: string; input: any }[] = [];
  authorizer: OperationAuthorizer = async (_context, id, _operation, options: any) => {
    if (!options.probe && options.input !== undefined) this.seen.push({ id, input: options.input });
    return true;
  };

  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        GraphQL: { type: "Webda/GraphQLService", exposeMe: false }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GraphQLService", GraphQLService).addModda("Webda/HttpServer", HttpServer);
    for (const [id, model, keys] of [
      ["WebdaDemo/Pair", Pair, ["a", "b"]],
      ["WebdaDemo/Page", Page, ["slug"]]
    ] as [string, any, string[]][]) {
      const meta = metadata(id, keys);
      app.getSchemas()[id] = meta.Schemas.Input;
      app.addModel(id, model, meta);
    }
  }

  /** Start the server */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    registerRepository(Pair, new EventRepository(Pair, ["a", "b"], new MemoryRepository(Pair, ["a", "b"])) as any);
    registerRepository(Page, new EventRepository(Page, ["slug"], new MemoryRepository(Page, ["slug"])) as any);
    await Pair.create({ a: "x", b: "y", note: "plain" } as any);
    await Pair.create({ a: "x", b: "y_z", note: "odd" } as any);
    await Page.create({ slug: "home", note: "page" } as any);
    if (!this.port) {
      (useService("GraphQL" as any) as unknown as GraphQLService).generateSchema();
      const server = useService("HttpServer" as any) as any;
      await server.start("127.0.0.1", 0);
      for (let i = 0; i < 500 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
      this.port = server.server.address().port;
    }
    this.seen = [];
    registerOperationAuthorizer(this.authorizer);
  }

  /** Remove the authorizer of the test */
  async afterEach(): Promise<void> {
    unregisterOperationAuthorizer(this.authorizer);
    await super.afterEach();
  }

  /**
   * @param query - the document
   * @returns the answer
   */
  async gql(query: string): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.port}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query })
    });
    return res.json();
  }

  /**
   * @param query - the subscription
   * @returns the first answer
   */
  async first(query: string): Promise<any> {
    const client = createClient({
      url: `ws://127.0.0.1:${this.port}/graphql`,
      webSocketImpl: WebSocket,
      retryAttempts: 0
    });
    try {
      for await (const answer of client.iterate({ query })) return answer;
    } catch (err) {
      return { errors: err };
    } finally {
      await client.dispose();
    }
  }

  /**
   * @param id - an operation id
   * @returns the inputs the authorizers received for it
   */
  inputs(id: string): any[] {
    return this.seen.filter(s => s.id === id).map(s => s.input);
  }

  @test
  async readsTakeEveryKeyField() {
    const odd = await this.gql(`{ Pair(a: "x", b: "y_z") { note } }`);
    assert.deepStrictEqual(odd.data, { Pair: { note: "odd" } });
    assert.deepStrictEqual(this.inputs("Pair.Get").at(-1), { a: "x", b: "y_z" });
    // The joined form in the first field is not a key, and both fields are required
    const joined = await this.gql(`{ Pair(a: "x_y", b: "z") { note } }`);
    assert.strictEqual(joined.errors?.[0].extensions?.code, "NOT_FOUND");
    assert.ok((await this.gql(`{ Pair(a: "x_y") { note } }`)).errors, "a missing key field is refused");
    // A single key is handed under the name of its field
    assert.deepStrictEqual((await this.gql(`{ Page(slug: "home") { note } }`)).data, { Page: { note: "page" } });
    assert.deepStrictEqual(this.inputs("Page.Get").at(-1), { slug: "home" });
  }

  @test
  async everyFormOfAKeyGivesTheSameInput() {
    const context: any = { getCurrentUserId: () => "alice", getSession: () => ({ isLogged: () => true }) };
    const expected = { a: "x", b: "y_z" };
    for (const key of [expected, Pair.getRepository().getPrimaryKey(expected), "x_y%5Fz"]) {
      assert.strictEqual((await loadForAction(Pair, key, context, "get")).note, "odd");
      assert.deepStrictEqual(this.inputs("Pair.Get").at(-1), expected);
    }
    // Not a key of the model: answered like a missing object
    await assert.rejects(
      () => loadForAction(Pair, "x_y_z", context, "get"),
      (err: any) => err.extensions?.code === "NOT_FOUND"
    );
    assert.deepStrictEqual(this.inputs("Pair.Get").at(-1), {});
    assert.deepStrictEqual(keyInputOf(Pair, "x_y_z"), {});
    assert.deepStrictEqual({ ...keyInputOf(Pair, "x_y%5Fz") }, expected);
    assert.ok(sameKey(Pair, expected, "x_y%5Fz"));
    assert.ok(!sameKey(Pair, expected, "x_y"));
    // A model without repository has no object to compare
    assert.ok(!sameKey(class {}, "a", "a"));
  }

  @test
  async mutationsTakeEveryKeyField() {
    const updated = await this.gql(`mutation { updatePair(a: "x", b: "y_z", Pair: { note: "changed" }) { note } }`);
    assert.deepStrictEqual(updated.data, { updatePair: { note: "changed" } });
    const input = this.inputs("Pair.Update").at(-1);
    assert.deepStrictEqual([input.a, input.b], ["x", "y_z"]);
    // The canonical form of the key in `uuid` is still accepted
    const canonical = JSON.stringify(JSON.stringify(["x", "y"]));
    const byUuid = await this.gql(`mutation { updatePair(uuid: ${canonical}, Pair: { note: "again" }) { note } }`);
    assert.deepStrictEqual(byUuid.data, { updatePair: { note: "again" } });
    // The two forms together must be the same key
    const both = await this.gql(
      `mutation { updatePair(uuid: ${canonical}, a: "x", b: "y", Pair: { note: "both" }) { note } }`
    );
    assert.deepStrictEqual(both.data, { updatePair: { note: "both" } });
    for (const key of [`uuid: ${canonical}, b: "y_z"`, `uuid: "x", a: "x", b: "y"`]) {
      const refused = await this.gql(`mutation { deletePair(${key}) { success } }`);
      assert.match(refused.errors?.[0]?.message, /'uuid' and the key fields are not the same key/);
    }
    assert.strictEqual(await Pair.getRepository().exists({ a: "x", b: "y" } as any), true);
    const removed = await this.gql(`mutation { deletePair(a: "x", b: "y_z") { success } }`);
    assert.deepStrictEqual(removed.data, { deletePair: { success: true } });
    assert.deepStrictEqual(this.inputs("Pair.Delete").at(-1), { a: "x", b: "y_z" });
    assert.ok(!(await Pair.ref({ a: "x", b: "y_z" } as any).exists()));
    assert.ok(await Pair.ref({ a: "x", b: "y" } as any).exists());
    // `uuid` alone still names the object
    // A single key field with another name: by its name as the query takes it, or as `uuid`
    const page = await this.gql(`mutation { updatePage(slug: "home", Page: { note: "by slug" }) { slug note } }`);
    assert.deepStrictEqual(page.data, { updatePage: { slug: "home", note: "by slug" } });
    const same = await this.gql(`mutation { updatePage(uuid: "home", slug: "home", Page: { note: "both" }) { note } }`);
    assert.deepStrictEqual(same.data, { updatePage: { note: "both" } });
    const other = await this.gql(`mutation { deletePage(uuid: "home", slug: "other") { success } }`);
    assert.match(other.errors?.[0]?.message, /'uuid' and the key fields are not the same key/);
    await Page.create({ slug: "second", note: "page" } as any);
    assert.deepStrictEqual((await this.gql(`mutation { deletePage(slug: "second") { success } }`)).data, {
      deletePage: { success: true }
    });
    assert.ok(!(await Page.ref("second" as any).exists()));
    assert.deepStrictEqual((await this.gql(`mutation { deletePage(uuid: "home") { success } }`)).data, {
      deletePage: { success: true }
    });
  }

  @test
  async subscriptionsTakeEveryKeyField() {
    const first = await this.first(`subscription { Pair(a: "x", b: "y_z") { note } }`);
    assert.deepStrictEqual(first.data, { Pair: { note: "odd" } });
    assert.deepStrictEqual(this.inputs("Pair.Get").at(-1), { a: "x", b: "y_z" });
    const missing = await this.first(`subscription { Pair(a: "x_y", b: "z") { note } }`);
    assert.strictEqual(missing.errors?.[0].extensions?.code, "NOT_FOUND");
    const events = await this.first(`subscription { PairEvents(a: "x_y", b: "z") { test } }`);
    assert.strictEqual(events.errors?.[0].extensions?.code, "NOT_FOUND");
  }

  @test
  @timeout(60000)
  async subscriptionFollowsItsObjectOnly() {
    const client = createClient({
      url: `ws://127.0.0.1:${this.port}/graphql`,
      webSocketImpl: WebSocket,
      retryAttempts: 0
    });
    try {
      const answers = client.iterate({ query: `subscription { Pair(a: "x", b: "y_z") { note } }` });
      assert.deepStrictEqual(((await answers.next()).value as any).data, { Pair: { note: "odd" } });
      // The change of another object is not delivered, the one of the object is
      await (await Pair.ref({ a: "x", b: "y" } as any).get()).patch({ note: "other" } as any);
      await (await Pair.ref({ a: "x", b: "y_z" } as any).get()).patch({ note: "mine" } as any);
      assert.deepStrictEqual(((await answers.next()).value as any).data, { Pair: { note: "mine" } });
      await (await Pair.ref({ a: "x", b: "y_z" } as any).get()).delete();
      assert.deepStrictEqual(((await answers.next()).value as any).data, { Pair: null });
    } finally {
      await client.dispose();
    }
  }
}
