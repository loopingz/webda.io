import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { useCore } from "@webda/core";
import { changeParameters, getStartReads, type TestApplication, WebdaApplicationTest } from "@webda/core/lib/test";
import { MongoParameters, MongoStore } from "./mongodb.service.js";

/** The clients created instead of the ones of MongoDB: the changes of parameters are checked without a server */
const fakes = vi.hoisted(() => {
  const clients: any[] = [];
  class MongoClient {
    closed = false;
    constructor(
      public url: string,
      public options: any
    ) {
      if (url.includes("refused")) throw new Error("connection refused");
      clients.push(this);
    }
    async connect() {}
    async close() {
      this.closed = true;
    }
    db(database: string, databaseOptions: any) {
      return { database, databaseOptions, collection: (name: string) => ({ client: this, database, name }) };
    }
  }
  return { MongoClient, clients };
});

vi.mock("mongodb", async importOriginal => ({
  ...(await importOriginal<typeof import("mongodb")>()),
  MongoClient: fakes.MongoClient
}));

@suite
class MongodbParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Mongo: {
          type: "Webda/MongoStore",
          models: ["Webda/User"],
          mongoUrl: "mongodb://first",
          database: "main",
          collection: "users",
          typeCheck: false
        }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    (<any>MongoStore).createConfiguration = (params: any = {}) => new MongoParameters().load(params);
    app.addModda("Webda/MongoStore", MongoStore);
  }

  /**
   * What the store reads only at its start: its change is applied with a warning. A parameter that it starts to read
   * in its constructor, its resolve() or its init() goes in a parameters.with() callback, or here
   */
  @test
  parametersReadOnlyAtTheStart() {
    // Given once to the repositories and to the models
    assert.deepStrictEqual(getStartReads("Mongo"), [
      "aggregationFallback",
      "maxGroups",
      "models",
      "strict",
      "typeCheck"
    ]);
  }

  @test
  async storeFollowsItsConnection() {
    const store: any = useCore().getServices()["Mongo"];
    const former = store._client;
    assert.deepStrictEqual(
      [former.url, store._collection.database, store._collection.name],
      ["mongodb://first", "main", "users"]
    );

    assert.deepStrictEqual(
      await changeParameters({ Mongo: { mongoUrl: "mongodb://second", collection: "people" } }),
      []
    );
    assert.strictEqual(former.closed, true);
    // What the repositories write to
    const collection = await store._connect();
    assert.deepStrictEqual(
      [collection.client.url, collection.client.closed, collection.database, collection.name],
      ["mongodb://second", false, "main", "people"]
    );
    assert.strictEqual(collection.client, store._client);
    assert.deepStrictEqual(
      store.getRawTables().map(table => table.name),
      ["people"]
    );

    const second = store._client;
    assert.deepStrictEqual(await changeParameters({ Mongo: { database: "other" } }), []);
    assert.strictEqual(second.closed, true);
    assert.deepStrictEqual(
      [store._client.url, store._collection.database, store._collection.name],
      ["mongodb://first", "other", "users"]
    );
  }

  @test
  async storeKeepsItsConnectionWhenTheNewOneFails() {
    const store: any = useCore().getServices()["Mongo"];
    await changeParameters({});

    const logs = await changeParameters({ Mongo: { mongoUrl: "mongodb://refused" } });
    assert.match(
      logs.join("\n"),
      /ERROR Mongo refuses its new parameters and keeps the former ones: connection refused/
    );
    const collection = await store._connect();
    assert.deepStrictEqual([collection.client.url, collection.client.closed], ["mongodb://first", false]);
    assert.strictEqual(fakes.clients.filter(client => !client.closed).length, 1);
  }
}
