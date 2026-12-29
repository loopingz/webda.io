import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { useCore } from "@webda/core";
import { changeParameters, getStartReads, type TestApplication, WebdaApplicationTest } from "@webda/core/lib/test";
import PostgresPubSubService, { PostgresPubSubParameters } from "./postgrespubsub.service.js";
import PostgresQueueService, { PostgresQueueParameters } from "./postgresqueue.service.js";
import { PostgresParameters, PostgresStore } from "./postgresstore.service.js";

/** The connections opened instead of the ones of PostgreSQL: the changes of parameters are checked without a server */
const fakes = vi.hoisted(() => {
  class Pool {
    ended = false;
    released = 0;
    statements: string[] = [];
    constructor(
      public config: any,
      public shared: boolean
    ) {}
    async query(statement: any) {
      this.statements.push(typeof statement === "string" ? statement : statement.text);
      return { rows: [], rowCount: 0 };
    }
    async end() {
      this.ended = true;
    }
  }
  class Listener {
    connected = false;
    stopped = false;
    constructor(
      public config: any,
      public channel: string,
      public options: any
    ) {
      listeners.push(this);
    }
    async connect() {
      this.connected = true;
    }
    async stop() {
      this.connected = false;
      this.stopped = true;
    }
  }
  const pools: Pool[] = [];
  const listeners: Listener[] = [];
  return { Pool, Listener, pools, listeners };
});

vi.mock("./pgpool.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./pgpool.js")>()),
  acquirePool: (config: any) => {
    const pool = new fakes.Pool(config, true);
    fakes.pools.push(pool);
    return pool;
  },
  connectSingleConnectionPool: async (config: any) => {
    const pool = new fakes.Pool(config, false);
    fakes.pools.push(pool);
    return pool;
  },
  releasePool: async (config: any) => {
    fakes.pools.filter(pool => pool.shared && pool.config === config).forEach(pool => pool.released++);
  }
}));

vi.mock("./pglisten.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./pglisten.js")>()),
  PostgresListener: fakes.Listener
}));

const first = { host: "first", database: "webda.io" };
const second = { host: "second", database: "webda.io" };

@suite
class PostgresParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Store: { type: "Webda/PostgresStore", models: ["Webda/User"], table: "users", postgresqlServer: first },
        Pooled: {
          type: "Webda/PostgresStore",
          models: ["Webda/Ident"],
          table: "idents",
          postgresqlServer: first,
          usePool: true
        },
        Queue: { type: "Webda/PostgresQueue", postgresqlServer: first, table: "Jobs", usePool: false },
        PubSub: { type: "Webda/PostgresPubSub", postgresqlServer: first, channel: "news" }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    const services: [string, any, any][] = [
      ["Webda/PostgresStore", PostgresStore, PostgresParameters],
      ["Webda/PostgresQueue", PostgresQueueService, PostgresQueueParameters],
      ["Webda/PostgresPubSub", PostgresPubSubService, PostgresPubSubParameters]
    ];
    for (const [type, service, parameters] of services) {
      service.createConfiguration = (params: any = {}) => new parameters().load(params);
      app.addModda(type, service);
    }
  }

  /**
   * @param name - a service
   * @returns the service
   */
  service(name: string): any {
    return useCore().getServices()[name];
  }

  /**
   * What a service reads only at its start: its change is applied with a warning. A parameter that a service starts to
   * read in its constructor, its resolve() or its init() goes in a parameters.with() callback, or here.
   *
   * PostgresRelationalStore needs a database to start: its own suites run it
   */
  @test
  parametersReadOnlyAtTheStart() {
    // Given once to the repositories, to the models and to the transactions of the operations
    const store = [
      "aggregationFallback",
      "autoCreateTable",
      "maxGroups",
      "models",
      "strict",
      "table",
      "tables",
      "transaction",
      "typeCheck"
    ];
    assert.deepStrictEqual(getStartReads("Store"), store);
    // A shared pool is there at once: the tables are checked before the callback that connects waits
    assert.deepStrictEqual(
      getStartReads("Pooled"),
      store.filter(name => name !== "autoCreateTable")
    );
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.deepStrictEqual(getStartReads("PubSub"), []);
  }

  @test
  async storeFollowsItsServer() {
    const store = this.service("Store");
    const former = store.getClient();
    assert.deepStrictEqual([former.config, former.shared], [first, false]);

    assert.deepStrictEqual(await changeParameters({ Store: { postgresqlServer: second } }), []);
    const client = store.getClient();
    assert.notStrictEqual(client, former);
    assert.strictEqual(former.ended, true);
    assert.deepStrictEqual([client.config, client.shared, client.ended], [second, false, false]);
    // The tables of the store are created in the database it moved to
    assert.ok(client.statements.some((statement: string) => /CREATE TABLE IF NOT EXISTS "?users/.test(statement)));

    assert.deepStrictEqual(await changeParameters({ Store: { usePool: true } }), []);
    assert.strictEqual(client.ended, true);
    assert.deepStrictEqual([store.getClient().config, store.getClient().shared], [first, true]);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.deepStrictEqual([store.getClient().config, store.getClient().shared], [first, false]);
    const last = store.getClient();
    await store.stop();
    assert.strictEqual(last.ended, true);
    assert.strictEqual(store.getClient(), undefined);
  }

  @test
  async sharedPoolIsReleasedWithItsServer() {
    const store = this.service("Pooled");
    const former = store.getClient();
    assert.deepStrictEqual([former.shared, former.released], [true, 0]);

    assert.deepStrictEqual(await changeParameters({ Pooled: { postgresqlServer: second } }), []);
    assert.strictEqual(former.released, 1);
    assert.deepStrictEqual([store.getClient().config, store.getClient().released], [second, 0]);

    assert.deepStrictEqual(await changeParameters({ Pooled: { transactionIsolation: "SERIALIZABLE" } }), []);
    assert.strictEqual(store.getIsolationLevel(), "SERIALIZABLE");
    const logs = await changeParameters({ Pooled: { transactionIsolation: "NONE" } });
    assert.match(logs.join("\n"), /Invalid transactionIsolation NONE/);
    assert.strictEqual(store.getIsolationLevel(), "SERIALIZABLE");
  }

  @test
  async queueFollowsItsServer() {
    const queue = this.service("Queue");
    const former = queue.client;
    const consumer = queue.consume(async () => {});
    const listener = queue.listener;
    assert.deepStrictEqual([listener.config, listener.channel], [first, "jobs"]);

    assert.deepStrictEqual(await changeParameters({ Queue: { postgresqlServer: second, table: "Tasks" } }), []);
    assert.strictEqual(former.ended, true);
    assert.deepStrictEqual([queue.client.config, queue.client.ended], [second, false]);
    assert.ok(
      queue.client.statements.some((statement: string) => statement.includes("CREATE TABLE IF NOT EXISTS Tasks"))
    );
    assert.strictEqual(listener.stopped, true);
    assert.deepStrictEqual([queue.listener.config, queue.listener.channel], [second, "tasks"]);

    assert.match((await changeParameters({ Queue: { table: "no table" } })).join("\n"), /Invalid table name/);
    assert.strictEqual(queue.getParameters().table, "Tasks");
    assert.deepStrictEqual([queue.client.config, queue.client.ended], [second, false]);
    await consumer.cancel();
  }

  @test
  async pubSubFollowsItsServer() {
    const pubsub = this.service("PubSub");
    const former = pubsub.listener;
    let missed = 0;
    pubsub.on("PubSub.MessagesMissed", () => missed++);
    await pubsub.sendMessage({ id: 1 });
    const pool = pubsub.publishPool;
    assert.deepStrictEqual([former.config, former.channel, pool.config], [first, "news", first]);

    assert.deepStrictEqual(await changeParameters({ PubSub: { postgresqlServer: second, channel: "moved" } }), []);
    assert.deepStrictEqual([former.stopped, pool.released], [true, 1]);
    assert.deepStrictEqual([pubsub.listener.config, pubsub.listener.channel], [second, "moved"]);
    assert.strictEqual(pubsub.isConnected(), true);
    assert.strictEqual(missed, 1);
    await pubsub.sendMessage({ id: 2 });
    assert.deepStrictEqual(pubsub.publishPool.config, second);
  }
}
