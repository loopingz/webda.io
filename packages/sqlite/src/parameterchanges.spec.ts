import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useCore, useModel } from "@webda/core";
import { changeParameters, getStartReads, type TestApplication, WebdaApplicationTest } from "@webda/core/lib/test";
import { __resetDatabases } from "./dbregistry.js";
import SQLitePubSubService, { SQLitePubSubParameters } from "./sqlitepubsub.service.js";
import SQLiteQueueService, { SQLiteQueueParameters } from "./sqlitequeue.service.js";
import { SQLiteRelationalParameters, SQLiteRelationalStore } from "./sqliterelationalstore.service.js";
import { SQLiteStore, SQLiteStoreParameters } from "./sqlitestore.service.js";

@suite
class SqliteParameterChangesTest extends WebdaApplicationTest {
  dir: string = mkdtempSync(join(tmpdir(), "webda-sqlite-parameters-"));

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Store: {
          type: "Webda/SQLiteStore",
          models: ["Webda/User"],
          persistence: { path: join(this.dir, "store.db") }
        },
        Relational: {
          type: "Webda/SQLiteRelationalStore",
          models: ["Webda/Ident"],
          persistence: { path: join(this.dir, "relational.db") }
        },
        Queue: { type: "Webda/SQLiteQueue", persistence: { path: join(this.dir, "queue.db") } },
        PubSub: { type: "Webda/SQLitePubSub", persistence: { path: join(this.dir, "bus.db") }, pollInterval: 20 }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    const services: [string, any, any][] = [
      ["Webda/SQLiteStore", SQLiteStore, SQLiteStoreParameters],
      ["Webda/SQLiteRelationalStore", SQLiteRelationalStore, SQLiteRelationalParameters],
      ["Webda/SQLiteQueue", SQLiteQueueService, SQLiteQueueParameters],
      ["Webda/SQLitePubSub", SQLitePubSubService, SQLitePubSubParameters]
    ];
    for (const [type, service, parameters] of services) {
      service.createConfiguration = (params: any = {}) => new parameters().load(params);
      app.addModda(type, service);
    }
  }

  /** @override */
  async afterAll() {
    await super.afterAll();
    __resetDatabases();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * What a service reads only at its start: its change is applied with a warning. A parameter that a service starts to
   * read in its constructor, its resolve() or its init() goes in a parameters.with() callback, or here
   */
  @test
  parametersReadOnlyAtTheStart() {
    // Given once to the repositories, to the models and to the transactions of the operations
    const store = ["aggregationFallback", "maxGroups", "models", "strict", "tables", "transaction", "typeCheck"];
    assert.deepStrictEqual(getStartReads("Store"), [...store, "table"].sort());
    // The schema plan is made once. `appVersion` and `schemaSync` are read while the store connects, so it connects
    // again when they change
    assert.deepStrictEqual(
      getStartReads("Relational"),
      [
        ...store,
        "allowIncompatible",
        "columnNaming",
        "extraColumn",
        "foreignKeys",
        "foreignKeysToJsonb",
        "numericAsDecimal",
        "versionHeartbeat",
        "versionTtl"
      ].sort()
    );
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.deepStrictEqual(getStartReads("PubSub"), []);
  }

  @test
  async storeFollowsItsDatabase() {
    const store: SQLiteStore = <any>useCore().getServices()["Store"];
    const User = useModel<any>("Webda/User");
    const former = store.getHandle()!;
    const moved = join(this.dir, "moved", "store.db");
    await User.create({ uuid: "first" });

    assert.deepStrictEqual(await changeParameters({ Store: { persistence: { path: moved } } }), []);
    assert.strictEqual(former.db.isOpen, false);
    assert.strictEqual(store.getHandle()!.path, moved);
    await User.create({ uuid: "second" });
    await assert.rejects(() => User.ref("first").get(), /Not found/);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(store.getHandle()!.path, former.path);
    assert.strictEqual((await User.ref("first").get()).uuid, "first");
    await assert.rejects(() => User.ref("second").get(), /Not found/);
  }

  @test
  async storeKeepsItsDatabaseWhenTheNewOneCannotOpen() {
    const store: SQLiteStore = <any>useCore().getServices()["Store"];
    const User = useModel<any>("Webda/User");
    await User.create({ uuid: "kept" });

    const logs = await changeParameters({
      Store: { persistence: { path: join(this.dir, "other.db"), key: "secret" } }
    });
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /ERROR Store refuses its new parameters and keeps the former ones: .*'key'/);
    assert.strictEqual(store.getHandle()!.path, join(this.dir, "store.db"));
    assert.strictEqual((await User.ref("kept").get()).uuid, "kept");
  }

  @test
  async relationalStoreFollowsItsDatabase() {
    const store: SQLiteRelationalStore = <any>useCore().getServices()["Relational"];
    const former = store.getHandle()!;
    const moved = join(this.dir, "moved", "relational.db");

    assert.deepStrictEqual(await changeParameters({ Relational: { persistence: { path: moved } } }), []);
    assert.strictEqual(former.db.isOpen, false);
    assert.strictEqual(store.getHandle()!.path, moved);
    const tables = await store.getClient()!.query("SELECT name FROM sqlite_master WHERE type = 'table'");
    assert.ok(tables.rows.length > 0);
  }

  @test
  async queueFollowsItsDatabase() {
    const queue: any = useCore().getServices()["Queue"];
    const former = queue.handle;
    await queue.sendMessage({ id: 1 });

    assert.deepStrictEqual(
      await changeParameters({ Queue: { persistence: { path: join(this.dir, "moved", "queue.db") }, table: "moved" } }),
      []
    );
    assert.strictEqual(former.db.isOpen, false);
    assert.strictEqual(await queue.size(), 0);
    await queue.sendMessage({ id: 2 });
    assert.strictEqual((await queue.handle.client.query("SELECT COUNT(*) AS count FROM moved")).rows[0].count, 1);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(await queue.size(), 1);
  }

  @test
  async pubSubFollowsItsDatabase() {
    const pubsub: any = useCore().getServices()["PubSub"];
    const former = pubsub.handle;
    const received: any[] = [];
    const subscription = pubsub.consume(async (event: any) => {
      received.push(event);
    });
    await pubsub.sendMessage({ id: 1 });
    assert.deepStrictEqual(received, [{ id: 1 }]);
    const timer = pubsub.timer;

    assert.deepStrictEqual(
      await changeParameters({
        PubSub: { persistence: { path: join(this.dir, "moved", "bus.db") }, pollInterval: 30 }
      }),
      []
    );
    assert.strictEqual(former.db.isOpen, false);
    assert.strictEqual(former.events.listenerCount("changed"), 0);
    assert.notStrictEqual(pubsub.timer, timer);
    assert.strictEqual(timer._destroyed, true);
    await pubsub.sendMessage({ id: 2 });
    assert.deepStrictEqual(received, [{ id: 1 }, { id: 2 }]);
    await subscription.cancel();
  }
}
