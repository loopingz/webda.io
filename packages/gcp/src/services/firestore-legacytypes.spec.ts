import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import {
  WebdaApplicationTest,
  checkLegacyTypeLease,
  checkLegacyTypeMigration,
  checkLegacyTypeNormalization,
  checkLegacyTypeResume,
  checkLegacyTypeStartup,
  checkLegacyTypeVisibility,
  type LegacyTypesHarness
} from "@webda/core/lib/test";
import { randomUUID } from "node:crypto";
import { Query } from "@google-cloud/firestore";
import { readPageToken, useModel } from "@webda/core";
import { vi } from "vitest";
import FireStore, { FireStoreParameters } from "./firestore.service.js";

/**
 * The legacy types conformance suite of `@webda/core`, on Firestore: Webda 3 documents of a collection shared by
 * two models
 */
@suite
class FireStoreLegacyTypesTest extends WebdaApplicationTest {
  stores: FireStore[] = [];

  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  harness: LegacyTypesHarness = {
    // The models share one collection: the model of the untyped documents is named
    untypedModel: "Webda/V3Animal",
    createStore: async (name, models, parameters = {}) => {
      const collection = `legacy-${name.toLowerCase()}-${randomUUID()}`;
      const store = new FireStore(
        name,
        new FireStoreParameters().load({
          collection,
          // Firestore keeps each model in its own collection by default, subclasses included
          collections: Object.fromEntries(
            [...models, "Webda/V3Dog", "Webda/V3Puppy"].map(model => [model, collection])
          ),
          models,
          ...parameters
        })
      );
      this.registerService(store as any, name);
      await store.resolve().init();
      this.stores.push(store);
      return store as any;
    },
    seedRaw: async (store, table, rows) => {
      const collection = (store as FireStore).firestore.collection(table);
      for (const { key, data } of rows) {
        await collection.doc(key).set({ ...data });
      }
    }
  };

  async afterAll() {
    for (const store of this.stores) {
      await store.__clean();
      await store.stop();
    }
    await super.afterAll();
  }

  @test
  visibility() {
    return checkLegacyTypeVisibility(this.harness);
  }

  @test
  normalization() {
    return checkLegacyTypeNormalization(this.harness);
  }

  @test
  migration() {
    return checkLegacyTypeMigration(this.harness);
  }

  @test
  resume() {
    return checkLegacyTypeResume(this.harness);
  }

  @test
  lease() {
    return checkLegacyTypeLease(this.harness);
  }

  @test
  startup() {
    return checkLegacyTypeStartup(this.harness);
  }

  @test
  async rawAccess() {
    const store = (await this.harness.createStore("LegacyTypesRaw", ["Webda/V3Plant"])) as FireStore;
    const table = store.getRawTables()[0].name;
    const collection = store.firestore.collection(table);
    await collection.doc("k1").set({ uuid: "k1", __type: "V3Plant" });
    await collection.doc("k2").set({ uuid: "k2", name: "untyped" });
    await collection.doc("k3").set({ uuid: "k3", __type: "V3Plant" });
    const seen: string[] = [];
    let token: string | undefined;
    do {
      const page = await store.rawPages(table, 2, token);
      seen.push(...page.rows.map(row => row.key));
      token = page.continuationToken;
    } while (token);
    assert.deepStrictEqual(seen, ["k1", "k2", "k3"]);
    await store.rawPatch(table, "k1", { __type: "Webda/V3Plant", "a.b": 1 } as any);
    assert.deepStrictEqual((await collection.doc("k1").get()).data(), {
      uuid: "k1",
      __type: "Webda/V3Plant",
      "a.b": 1
    });
    await assert.rejects(() => store.rawPatch(table, "missing", { __type: "X" }), /not found/);
    await assert.rejects(() => store.rawPatch(table, "k1", {}));
    await assert.rejects(() => store.rawPages("other", 2), /Unknown table/);
    // A document written before the types were stamped stays without, even in the collection of a single model
    await store.getRepositories()[0].patch("k2", { name: "patched" });
    assert.strictEqual((await collection.doc("k2").get()).data()!.__type, undefined);
  }

  @test
  async tablesWithoutModel() {
    const store = (await this.harness.createStore("LegacyTypesNone", [])) as FireStore;
    assert.deepStrictEqual(
      store.getRawTables().map(({ name, root }) => [name, root]),
      [[store.getParameters().collection, undefined]]
    );
  }

  @test
  async migrateCommand() {
    const store = (await this.harness.createStore("LegacyTypesMigrate", ["Webda/V3Plant"])) as FireStore;
    const ref = store.firestore.collection(store.getRawTables()[0].name).doc("m1");
    const typeOf = async () => (await ref.get()).data()!.__type;
    await ref.set({ uuid: "m1" });
    assert.strictEqual(await store.migrate(true, 10, true), 0);
    assert.strictEqual(await typeOf(), undefined, "a dry run writes nothing");
    assert.strictEqual(await store.migrate(), 0);
    assert.strictEqual(await typeOf(), "Webda/V3Plant");
  }

  /**
   * Several models share the collection, a subclass included: nothing tells which one wrote an untyped document
   */
  @test
  async untypedDocumentsOfASharedCollection() {
    for (const models of [["Webda/V3Animal", "Webda/V3Plant"], ["Webda/V3Animal"]]) {
      const store = (await this.harness.createStore(`LegacyTypesShared${models.length}`, models)) as FireStore;
      const other = models[1] ?? "Webda/V3Dog";
      const collection = store.firestore.collection(store.getRawTables()[0].name);
      const typeOf = async (key: string) => (await collection.doc(key).get()).data()!.__type;
      for (const key of ["one", "two"]) await collection.doc(key).set({ uuid: key, name: key });
      const logs: string[] = [];
      (store as any).log = (level: string, ...args: any[]) => logs.push(`${level} ${args.join(" ")}`);

      // Reported, never given to the first model
      const summary = (await store.checkStoredTypes())!;
      assert.strictEqual(summary.untyped, 2);
      assert.match(summary.message!, /untyped, model not known: 2.*--untyped-model/);
      assert.ok(!summary.message!.includes("→"), summary.message);
      assert.strictEqual(await store.migrate(), 1);
      assert.match(logs.join("\n"), /ERROR 2 rows .*--untyped-model/);
      assert.strictEqual(await store.migrate(false, 500, true), 0);
      assert.deepStrictEqual([await typeOf("one"), await typeOf("two")], [undefined, undefined]);

      // Each model reaches them by key and leaves them as they are
      const [owner, writer] = [models[0], other].map(id => store.getRepository(useModel(id)) as any);
      for (const repository of [owner, writer]) {
        await repository.patch("one", { name: "patched" });
        assert.strictEqual((await repository.get("one")).name, "patched");
        assert.strictEqual(await typeOf("one"), undefined);
      }
      await writer.update(await writer.get("one"));
      assert.strictEqual(await typeOf("one"), undefined);

      // The operator names a model of the collection
      await assert.rejects(
        () => store.migrate(false, 500, false, "Webda/User"),
        (err: any) => err.code === "UNKNOWN_UNTYPED_MODEL"
      );
      assert.strictEqual(await store.migrate(false, 500, false, other), 0);
      assert.deepStrictEqual([await typeOf("one"), await typeOf("two")], [undefined, undefined], "printed only");
      assert.strictEqual(await store.migrate(false, 500, false, other, true), 0);
      assert.deepStrictEqual([await typeOf("one"), await typeOf("two")], [other, other]);
      delete (store as any).log;
    }
  }

  /**
   * The store named `Registry` keeps the models no store lists: the one it lists does not own their documents
   */
  @test
  async untypedDocumentsOfTheFallbackModels() {
    const store = (await this.harness.createStore("LegacyTypesFallback", ["Webda/V3Plant"])) as FireStore;
    store._fallbackModels = ["Webda/RegistryEntry", "Webda/User", "Webda/Ident", "Webda/RefreshToken"].map(
      id => useModel(id) as any
    );
    const idents: any = store.getRepository(useModel("Webda/Ident"));
    const users: any = store.getRepository(useModel("Webda/User"));
    const key = idents.getPrimaryKey({ providerUid: "a@b.c", provider: "email" }).toString();
    const documents: Record<string, any> = {
      user: { uuid: "user", displayName: "User" },
      [key]: { providerUid: "a@b.c", provider: "email", _user: "user", tokens: {} },
      token: { hash: "token", family: "f", identId: key, userId: "user", expiresAt: 1 }
    };
    const collection = store.firestore.collection(store.getParameters().collection);
    for (const [id, document] of Object.entries(documents)) await collection.doc(id).set(document);
    const types = async () =>
      Promise.all(Object.keys(documents).map(async id => (await collection.doc(id).get()).data()!.__type));
    const none = [undefined, undefined, undefined];

    await idents.patch(key, { _lastUsed: new Date() });
    await users.update(await users.get("user"));
    assert.strictEqual((await idents.get(key))._user.toString(), "user");
    assert.deepStrictEqual(await types(), none);
    assert.match((await store.checkStoredTypes())!.message!, /untyped, model not known: 3/);
    await store.migrate(false, 500, true);
    await store.migrate(false, 500, true, "Webda/V3Plant", true);
    assert.deepStrictEqual(await types(), none);
    // Recognized one by one
    await store.migrate(false, 500, true, "Webda/Ident", true);
    assert.deepStrictEqual(await types(), [undefined, "Webda/Ident", undefined]);
    assert.strictEqual((await idents.get(key)).provider, "email");
  }

  @test
  async unknownModelsAndManyTypes() {
    const store = (await this.harness.createStore("LegacyTypesMany", ["Webda/V3Animal", "Webda/V3Plant"])) as FireStore;
    (store as any)._modelsHierarchy["Gone/Model"] = 0;
    const known = store.getRepositories().map(repository => (repository.getRootModel() as any).Metadata.Identifier);
    assert.ok(known.includes("Webda/V3Plant") && !known.includes("Gone/Model"), known.join());
    // More types than an `in` accepts: nothing to filter on
    const plants: any = (store.getRepository(useModel("Webda/V3Plant") as any) as any).repository;
    plants.buildClassFilterIdentifiers = () => Array.from({ length: 31 }, (_, i) => `Webda/Plant${i}`);
    await plants.create({ uuid: "p", name: "rose" });
    assert.deepStrictEqual(
      (await plants.query("LIMIT 1")).results.map((plant: any) => plant.name),
      ["rose"]
    );
  }

  @test
  async sharedCollectionCost() {
    const store = (await this.harness.createStore("LegacyTypesCost", ["Webda/V3Animal", "Webda/V3Plant"])) as FireStore;
    const table = store.getRawTables()[0].name;
    const count = 450;
    const batch = store.firestore.batch();
    for (let i = 0; i < count; i++) {
      const uuid = `a${String(i).padStart(4, "0")}`;
      batch.set(store.firestore.collection(table).doc(uuid), { uuid, order: i, __type: "Webda/V3Animal" });
    }
    await batch.commit();
    const plants: any = store.getRepository(useModel("Webda/V3Plant") as any);
    const animals: any = store.getRepository(useModel("Webda/V3Animal") as any);
    for (const uuid of ["z1", "z2", "z3"]) await plants.create({ uuid, name: "last", order: 1000 });

    let read = 0;
    const get = Query.prototype.get;
    const spy = vi.spyOn(Query.prototype, "get").mockImplementation(async function countedGet(this: any) {
      const snapshot = await get.call(this);
      read += (this._queryOptions.offset ?? 0) + snapshot.docs.length;
      return snapshot;
    } as any);
    const cost = async (repository: any, query: string) => {
      read = 0;
      const result = await repository.query(query);
      // The place of the next page: the values of the last document read
      const token = result.continuationToken && JSON.parse(readPageToken(result.continuationToken, 2).after![1]);
      return { read, keys: result.results.map((item: any) => item.uuid), token, next: result.continuationToken };
    };
    try {
      // One document per type stored, then the ones returned
      const { next, ...first } = await cost(plants, "LIMIT 1");
      assert.deepStrictEqual(first, { read: 3, keys: ["z1"], token: ["z1"] });
      const { read: sorted, keys, token } = await cost(plants, "ORDER BY order DESC LIMIT 1");
      assert.deepStrictEqual({ sorted, keys, token }, { sorted: 1, keys: ["z3"], token: [1000, "z3"] });
      // The documents of the pages before are not read again
      const second = await cost(plants, `LIMIT 2 OFFSET '${next}'`);
      assert.deepStrictEqual([second.read, second.keys, second.token], [2, ["z2", "z3"], ["z3"]]);
      // They are by a token of the versions paging by offset
      const skipped = await cost(plants, "LIMIT 2 OFFSET 't1'");
      assert.deepStrictEqual([skipped.read, skipped.keys, skipped.token], [3, ["z2", "z3"], ["z3"]]);

      // Without the index, each document is read once at most, whatever the limit
      const where = Query.prototype.where;
      const refused = vi.spyOn(Query.prototype, "where").mockImplementation(function refusedWhere(
        this: any,
        ...args: any[]
      ) {
        const query = (where as any).apply(this, args);
        if (args[0] === "__type") {
          query.get = async () => {
            throw Object.assign(new Error("The query requires an index"), { code: 9 });
          };
          query.limit = () => query;
          query.offset = () => query;
          query.orderBy = () => query;
          query.startAfter = () => query;
        }
        return query;
      } as any);
      const logs: string[] = [];
      const backend = plants.repository;
      const log = backend.log;
      backend.log = (level: string, message: string) => logs.push(`${level} ${message}`);
      try {
        for (let i = 0; i < 2; i++) {
          const { read: all, keys } = await cost(plants, "LIMIT 1");
          assert.deepStrictEqual(keys, ["z1"]);
          assert.ok(all <= count + 3, `${all} documents read`);
        }
        assert.strictEqual(logs.filter(message => /WARN .*index/.test(message)).length, 1, "reported once");
        assert.deepStrictEqual((await cost(plants, "ORDER BY order DESC LIMIT 1")).keys, ["z3"]);
        assert.match(logs.at(-1)!, /composite index \(__type, order DESC/);
        // The offset of a filtered page cannot go on without the filter, the place of a document can
        await assert.rejects(() => plants.query("LIMIT 1 OFFSET 't1'"), /requires an index/);
        assert.deepStrictEqual((await cost(plants, `LIMIT 1 OFFSET '${next}'`)).keys, ["z2"]);
      } finally {
        refused.mockRestore();
        backend.log = log;
      }

      // Untyped documents are listed by the first model: it reads the collection, without the filter
      await store.firestore.collection(table).doc("a0000x").set({ uuid: "a0000x", order: 0 });
      animals.repository.types = plants.repository.types = undefined;
      const listed = await cost(animals, "LIMIT 2");
      assert.deepStrictEqual([listed.keys, listed.token], [["a0000", "a0000x"], ["a0000x"]]);
      assert.deepStrictEqual((await cost(animals, "LIMIT 1 OFFSET '2'")).keys, ["a0001"]);
      assert.deepStrictEqual((await cost(plants, "LIMIT 1")).token, ["z1"]);
      // Neither does a type that is not a text tell the model
      await store.firestore.collection(table).doc("a0000x").update({ __type: 12 });
      animals.repository.types = undefined;
      assert.deepStrictEqual((await cost(animals, "LIMIT 1")).token, ["a0000"]);
      // A failed reading of the types is not kept
      animals.repository.types = undefined;
      spy.mockRejectedValueOnce(new Error("Unavailable"));
      await assert.rejects(() => animals.query("LIMIT 1"), /Unavailable/);
      assert.strictEqual((await cost(animals, "LIMIT 1")).keys[0], "a0000");
    } finally {
      spy.mockRestore();
    }
  }
}
