import { suite, test } from "@webda/test";
import * as assert from "assert";
import { runWithScanBudget, ScanBudget, useApplication, useModel, UuidModel } from "@webda/core";
import { WEBDA_TEST } from "@webda/models";
import {
  checkPagingUnderDeletes,
  checkAggregation,
  checkCompareAndSet,
  checkConcurrentCreations,
  checkConditionalWrites,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkQueries,
  checkCountClassFilter,
  checkCreateWithoutPrimaryKey,
  checkCriticalAttributes,
  checkFormerKeys,
  checkModelIsolation,
  checkPathPatches,
  checkProtectedWrites,
  checkSecondKeys,
  checkSharedFormerKeys,
  checkStoredTypes,
  checkTimestamps,
  JoinedKeyRecord,
  WebdaApplicationTest
} from "@webda/core/lib/test";
import { ValkeyStore, ValkeyStoreParameters } from "./store.service.js";

const URL = process.env.VALKEY_URL ?? "valkey://localhost:6379";
const TABLE = "webda-test-store";

/** A model without schema */
class Item extends UuidModel {
  name?: string;
  count?: number;
  tags?: string[];
}
/** A subclass sharing the table */
class SubItem extends Item {}
/** A model sharing the table without extending the other one */
class Other extends UuidModel {
  name?: string;
}
const MODELS: [any, string, any[]][] = [
  [SubItem, "ValkeyTest/SubItem", []],
  [Item, "ValkeyTest/Item", [SubItem]],
  [Other, "ValkeyTest/Other", []]
];
for (const [model, name, subclasses] of MODELS) {
  model.Metadata = { Identifier: name, PrimaryKey: ["uuid"], Ancestors: [], Subclasses: subclasses };
  model.registerSerializer(true, name);
}

@suite
class ValkeyStoreTest extends WebdaApplicationTest {
  stores: ValkeyStore[] = [];
  store: ValkeyStore;

  async beforeEach() {
    await super.beforeEach();
    MODELS.forEach(([model, name]) => this.registerModel(model, name, model.Metadata));
    this.store = await this.makeStore();
    await this.store.__clean();
  }

  async afterEach() {
    const models = useApplication().getModels() as any;
    MODELS.forEach(([, name]) => delete models[name]);
    await Promise.all(this.stores.map(store => store.stop()));
    this.stores = [];
  }

  /**
   * Create a store service
   * @param params - extra parameters
   * @param name - name of the service
   * @returns the store, started
   */
  async makeStore(params: any = {}, name: string = "ValkeyStore"): Promise<ValkeyStore> {
    const store = this.registerService(
      new ValkeyStore(name, new ValkeyStoreParameters().load({ url: URL, table: TABLE, ...params }))
    );
    this.stores.push(store);
    return store.resolve().init();
  }

  /**
   * A repository on the table, without events
   * @param model - the model
   * @param pks - its primary key
   * @param store - the store
   * @returns the repository
   */
  repository(model: any = Item, pks: string[] = ["uuid"], store: ValkeyStore = this.store): any {
    return store.createRepository(model, pks);
  }

  /**
   * @param key - a field of the table
   * @returns the object stored there
   */
  async stored(key: string): Promise<any | undefined> {
    const raw = await this.store.client!.hget(TABLE, key);
    return raw ? JSON.parse(raw).value : undefined;
  }

  @test
  parameters() {
    const params = new ValkeyStoreParameters().load({ url: URL });
    assert.strictEqual(params.maxRetries, 10);
    assert.strictEqual(new ValkeyStoreParameters().load({ maxRetries: 2 }).maxRetries, 2);
    assert.strictEqual(new ValkeyStoreParameters().load().table, undefined);
  }

  @test
  async crud() {
    const repo: any = this.store.getRepository(Item as any);
    assert.strictEqual(repo, this.store.getRepository(Item as any));
    const events: string[] = [];
    repo.on("Created", (event: any) => events.push(event.object_id));
    const created = await repo.create({ uuid: "a", name: "first", count: 1 });
    assert.ok(created instanceof Item);
    assert.deepStrictEqual(events, ["a"]);
    assert.deepStrictEqual(await this.stored("a"), { uuid: "a", name: "first", count: 1 });
    assert.strictEqual(JSON.parse((await this.store.client!.hget(TABLE, "a"))!).__type, "ValkeyTest/Item");
    await assert.rejects(() => repo.create({ uuid: "a" }), /Already exists: a/);
    assert.strictEqual((await repo.get("a")).name, "first");
    assert.strictEqual(await repo.exists("a"), true);
    assert.strictEqual(await repo.exists("b"), false);
    await assert.rejects(() => repo.get("b"), /not found/i);
    await repo.patch("a", { name: "second" });
    assert.deepStrictEqual(await repo.incrementAttributes("a", [{ property: "count", value: 2 }]), { count: 3 });
    await repo.upsertItemToCollection("a", "tags", "x");
    assert.deepStrictEqual(await this.stored("a"), {
      uuid: "a",
      name: "second",
      count: 3,
      tags: ["x"]
    });
    await repo.delete("a");
    assert.strictEqual(await this.stored("a"), undefined);
    // Deleting what is not there writes nothing
    await repo.delete("a");
  }

  @test
  async queries() {
    const repo = this.repository();
    for (let i = 0; i < 25; i++) {
      await repo.create({ uuid: `q${i.toString().padStart(2, "0")}`, count: i, name: i % 2 ? "odd" : "even" });
    }
    await this.repository(SubItem).create({ uuid: "sub", count: 100, name: "odd" });
    assert.strictEqual((await repo.query("name = 'odd'")).results.length, 13);
    assert.strictEqual((await this.repository(SubItem).query("")).results.length, 1);
    // Pages follow each other
    const first = await repo.query("LIMIT 10");
    assert.deepStrictEqual([first.results.length, first.results[0].uuid], [10, "q00"]);
    const second = await repo.query(`LIMIT 10 OFFSET "${first.continuationToken}"`);
    assert.strictEqual(second.results[0].uuid, "q10");
    const sorted = await repo.query("count >= 20 ORDER BY count DESC LIMIT 2");
    assert.deepStrictEqual(
      sorted.results.map((item: Item) => item.count),
      [100, 24]
    );
    const seen: string[] = [];
    for await (const item of repo.iterate("name = 'even' LIMIT 5")) {
      seen.push(item.uuid);
    }
    assert.strictEqual(seen.length, 13);
    assert.strictEqual(await repo.updateMany("UPDATE SET name = 'big' WHERE count >= 20"), 6);
    assert.strictEqual((await this.stored("q24")).name, "big");
    assert.strictEqual(await repo.deleteMany("DELETE WHERE name = 'big'"), 6);
    assert.strictEqual(await this.store.client!.hlen(TABLE), 20);
    await repo[WEBDA_TEST].clear();
    assert.strictEqual(await this.store.client!.hlen(TABLE), 0);
  }

  @test
  async clientQueryOnALargeTable() {
    const repo = this.repository();
    for (let i = 0; i < 5; i++) {
      await repo.create({ uuid: `q${i}`, count: i });
    }
    const warnings: string[] = [];
    (this.store as any).log = (level: string, message: string) => level === "WARN" && warnings.push(message);
    const within = (maxItems: number, query: string) =>
      runWithScanBudget(new ScanBudget({ maxItems, maxTime: 60_000 }), () => repo.query(query));
    // A query of the application, or of a client on a table within its budget
    await repo.query("count >= 0");
    assert.strictEqual((await within(5, "count >= 0")).results.length, 5);
    assert.deepStrictEqual(warnings, []);
    // The budget stops the evaluation, not the read of the hash: reported once
    const page = await within(3, "count >= 0");
    assert.deepStrictEqual(
      page.results.map((item: Item) => item.uuid),
      ["q0", "q1", "q2"]
    );
    assert.strictEqual((await within(3, `count >= 0 OFFSET "${page.continuationToken}"`)).results[0].uuid, "q3");
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /holds 5 objects, more than a client query reads \(3\)/);
  }

  @test
  async pagesSurviveDeletes() {
    await checkPagingUnderDeletes(this.repository());
  }

  @test
  async writesAcrossInstances() {
    // Two instances of an application on the same table
    const other = await this.makeStore({}, "Other");
    const repos = [this.repository(), this.repository(Item, ["uuid"], other)];
    await repos[0].create({ uuid: "counter", count: 0 });
    await Promise.all(Array.from({ length: 40 }, (_, i) => repos[i % 2].incrementAttributes("counter", ["count"])));
    assert.strictEqual((await this.stored("counter")).count, 40);
    // One of the two creates the object
    const outcomes = await Promise.allSettled(repos.map(repo => repo.create({ uuid: "once" })));
    assert.deepStrictEqual(outcomes.map(outcome => outcome.status).sort(), ["fulfilled", "rejected"]);
    // An object written by the other instance after it was read
    const table: any = (this.store as any).table;
    const commit = table.commit.bind(table);
    const stub = this.stub(table, "commit").callsFake(async (view: any) => {
      stub.restore();
      await repos[1].patch("counter", { name: "other" });
      return commit(view);
    });
    await repos[0].patch("counter", { count: 1 }, "count", 40);
    assert.deepStrictEqual(await this.stored("counter"), { uuid: "counter", count: 1, name: "other" });
  }

  @test
  async tooManyConflicts() {
    const store = await this.makeStore({ maxRetries: 1 }, "Contended");
    const repo = this.repository(Item, ["uuid"], store);
    await repo.create({ uuid: "busy", count: 0 });
    const table: any = (store as any).table;
    const commits = this.stub(table, "commit").callsFake(async () => false);
    await assert.rejects(() => repo.patch("busy", { count: 1 }), /Too many concurrent writes on the table/);
    assert.strictEqual(commits.callCount, 2);
    commits.restore();
    // The next write is not kept waiting
    await repo.patch("busy", { count: 2 });
    assert.strictEqual((await this.stored("busy")).count, 2);
  }

  @test
  async tableIsUsedByItsRepositories() {
    const table: any = (this.store as any).table;
    assert.throws(() => table.storage.get("a"), /only read by its repositories/);
    const repo = this.repository();
    // A method that is not asynchronous cannot use the table
    assert.throws(() => repo.getSync("a"), /only used by asynchronous methods/);
    assert.throws(() => repo.listKeysOfModel(), /only used by asynchronous methods/);
    assert.throws(() => repo.resolvePath({}, "__proto__.a"), /Invalid path segment/);
    // The others are untouched
    assert.strictEqual(repo.getPrimaryKey({ uuid: "a" }).toString(), "a");
    assert.strictEqual(repo.setTableRoot(Item), repo);
    assert.strictEqual(repo.getPrimaryKey, repo.getPrimaryKey);
    // The storage as a map, inside an operation
    await this.repository().create({ uuid: "m1" });
    const inside = { get: undefined as any, entries: [] as any[], deleted: [] as boolean[], written: [] as any[] };
    const operation = async function operation(this: any) {
      inside.entries = [...this.storage];
      inside.get = this.storage.get("m1");
      inside.deleted = [this.storage.delete("m1"), this.storage.delete("m2")];
      this.storage.set("m3", "{}");
      inside.written = [this.storage.get("m1"), this.storage.get("m3")];
      this.storage.clear();
      this.storage.set("m4", "{}");
    };
    Object.defineProperty(Object.getPrototypeOf(repo), "operation", { value: operation, configurable: true });
    try {
      await repo.operation();
    } finally {
      delete Object.getPrototypeOf(repo).operation;
    }
    assert.strictEqual(inside.entries.length, 1);
    assert.strictEqual(JSON.parse(inside.get).value.uuid, "m1");
    assert.deepStrictEqual(inside.deleted, [true, false]);
    assert.deepStrictEqual(inside.written, [undefined, "{}"]);
    assert.deepStrictEqual(await this.store.client!.hgetall(TABLE), { m4: "{}" });
  }

  @test
  async stoppedStore() {
    const store = new ValkeyStore("stopped", new ValkeyStoreParameters().load({ url: URL }));
    await assert.rejects(() => store.createRepository(Item as any, ["uuid"]).get("a"), /not connected/);
    // The table is named after the service
    const named = await this.makeStore({ table: undefined }, "webda-test-named");
    await named.__clean();
    await named.createRepository(Item as any, ["uuid"]).create({ uuid: "n" } as any);
    assert.strictEqual(await named.client!.hlen("webda-test-named"), 1);
    await named.__clean();
  }

  @test
  async aggregationConformance() {
    await checkAggregation(this.repository(), { native: true });
  }

  @test
  async countConformance() {
    await checkCount(this.repository(), { native: true });
    await this.store.__clean();
    await checkCountClassFilter(this.repository(), this.repository(SubItem), async (repo: any, uuid) => {
      await repo.create({ uuid });
    });
  }

  @test
  async queryConformance() {
    await checkQueries(this.repository());
  }

  @test
  async valueConformance() {
    await checkIncrements(this.repository(), { data: index => ({ uuid: `inc${index}` }) });
    await checkEmptyValues(this.repository(), { data: index => ({ uuid: `empty${index}` }) });
  }

  @test({ timeout: 30000 })
  async upsertAndErrorConformance() {
    await checkUpserts(this.repository());
    await checkErrors(this.repository(), { data: index => ({ uuid: `err${index}` }) });
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(model => this.repository(model));
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.repository(), { data: index => ({ uuid: `path${index}` }) });
  }

  @test
  async criticalAttributes() {
    await checkCriticalAttributes(model => this.repository(model));
  }

  @test({ timeout: 30000 })
  async conditionalWrites() {
    await checkConditionalWrites(this.repository(), { data: index => ({ uuid: `cond${index}` }) });
  }

  @test
  async modelIsolation() {
    const other = this.repository(Other);
    await checkModelIsolation(this.repository(), other, { data: index => ({ uuid: `iso${index}` }) });
    await checkSecondKeys(this.repository(), other, { data: index => ({ uuid: `second${index}` }) });
    await checkStoredTypes(
      other,
      {
        seed: (key, data) => this.store.client!.hset(TABLE, key, JSON.stringify(data)),
        type: async key => JSON.parse((await this.store.client!.hget(TABLE, key))!).__type
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
  }

  @test({ timeout: 60000 })
  async formerKeys() {
    const build = (model: any) => this.repository(model, ["first", "second"]);
    await checkSharedFormerKeys(build);
    await checkFormerKeys(build(JoinedKeyRecord), {
      write: (uid, record) => this.store.client!.hset(TABLE, uid, JSON.stringify(record)),
      has: async uid => (await this.store.client!.hexists(TABLE, uid)) === 1
    });
    const other = await this.makeStore({}, "Other");
    await checkConcurrentCreations(
      [build(JoinedKeyRecord), this.repository(JoinedKeyRecord, ["first", "second"], other)],
      50
    );
  }

  @test
  async compareAndSet() {
    await checkCompareAndSet(this.store.getRepository(useModel("Webda/User")), { uuid: "cas" });
  }

  @test
  async timestamps() {
    const User = useModel("Webda/User");
    await checkTimestamps(this.store.getRepository(User), User, { data: i => ({ displayName: `dates${i}@webda.io` }) });
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    const User = useModel("Webda/User");
    await checkCreateWithoutPrimaryKey([this.store.getRepository(User)], {
      data: i => ({ displayName: `gen${i}@webda.io` }),
      readStored: key => this.stored(key)
    });
  }
}

export { ValkeyStoreTest };
