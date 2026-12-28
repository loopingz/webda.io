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
    const store = (await this.harness.createStore("LegacyTypesRaw", ["Webda/V3Animal"])) as FireStore;
    const table = store.getRawTables()[0].name;
    const collection = store.firestore.collection(table);
    await collection.doc("k1").set({ uuid: "k1", __type: "V3Animal" });
    await collection.doc("k2").set({ uuid: "k2", name: "untyped" });
    await collection.doc("k3").set({ uuid: "k3", __type: "V3Animal" });
    const seen: string[] = [];
    let token: string | undefined;
    do {
      const page = await store.rawPages(table, 2, token);
      seen.push(...page.rows.map(row => row.key));
      token = page.continuationToken;
    } while (token);
    assert.deepStrictEqual(seen, ["k1", "k2", "k3"]);
    await store.rawPatch(table, "k1", { __type: "Webda/V3Animal", "a.b": 1 } as any);
    assert.deepStrictEqual((await collection.doc("k1").get()).data(), {
      uuid: "k1",
      __type: "Webda/V3Animal",
      "a.b": 1
    });
    await assert.rejects(() => store.rawPatch(table, "missing", { __type: "X" }), /not found/);
    await assert.rejects(() => store.rawPatch(table, "k1", {}));
    await assert.rejects(() => store.rawPages("other", 2), /Unknown table/);
    // A document written before the types were stamped gets the one of the model owning the collection
    await store.getRepositories()[0].patch("k2", { name: "patched" });
    assert.strictEqual((await collection.doc("k2").get()).data()!.__type, "Webda/V3Animal");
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
    const store = (await this.harness.createStore("LegacyTypesMigrate", ["Webda/V3Animal"])) as FireStore;
    const ref = store.firestore.collection(store.getRawTables()[0].name).doc("m1");
    const typeOf = async () => (await ref.get()).data()!.__type;
    await ref.set({ uuid: "m1" });
    assert.strictEqual(await store.migrate(true, 10, true), 0);
    assert.strictEqual(await typeOf(), undefined, "a dry run writes nothing");
    assert.strictEqual(await store.migrate(), 0);
    assert.strictEqual(await typeOf(), "Webda/V3Animal");
  }
}
