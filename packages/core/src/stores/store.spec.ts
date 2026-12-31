import { suite, test } from "@webda/test";
import * as assert from "assert";
import { stub } from "sinon";
import { LegacyIdentFixture } from "../test/legacyident.fixture.model.js";
import { MemoryStore, OperationContext, Store, User } from "../index.js";
import { WebdaApplicationTest } from "../test/application.js";
import { StoreNotFoundError, StoreParameters, UpdateConditionFailError } from "./store.js";
import { UuidModel, registerRepository, useRepository } from "@webda/models";
import {
  checkAggregation,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkIncrements,
  checkQueries,
  checkUpserts
} from "../test/index.js";
import { FatalInitError } from "../errors/errors.js";
import { useCore } from "../core/hooks.js";
import { queryModelWithPermissions } from "../models/permissions.js";
import { useApplication, useModelId, useParameters } from "../application/hooks.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { Counter, useMetric } from "../metrics/metrics.js";

export class IdentTest extends LegacyIdentFixture {
  _lastUpdate: Date;
  counter: number;
  counter2: number;
  counter3: number;
  status: string;
  bouzouf: string;
  test: string;
  details: {
    plop: string;
    clean: string;
    yop: string;
    blank: string;
    bouzouf: string;
  };
  empty: any[];
  cool: string;
  lastUsed: Date;
  arr: any[];
  plop: number;
  logs: any[];
  saveUpdateCompat: boolean;
  saveInnerMethod: boolean;
}

@suite
class StoreParametersTest {
  @test
  acceptsModelsArrayOnly() {
    const p = new StoreParameters().load({ models: ["MyApp/User", "MyApp/Task"] });
    assert.deepStrictEqual(p.models, ["MyApp/User", "MyApp/Task"]);
  }

  @test
  mapsLegacyModelToModelsArray() {
    const p = new StoreParameters().load({ model: "MyApp/User" });
    assert.deepStrictEqual(p.models, ["MyApp/User"]);
  }

  @test
  mapsModelPlusAdditionalToFlatArray() {
    const p = new StoreParameters().load({
      model: "MyApp/User",
      additionalModels: ["MyApp/Task", "MyApp/Order"]
    });
    assert.deepStrictEqual(p.models, ["MyApp/User", "MyApp/Task", "MyApp/Order"]);
  }

  @test
  throwsWhenBothModelAndModelsSet() {
    assert.throws(() => new StoreParameters().load({ model: "MyApp/User", models: ["MyApp/User"] }), /ambiguous/i);
  }

  @test
  defaultsToRegistryEntryWhenNeitherSet() {
    const p = new StoreParameters().load({});
    assert.deepStrictEqual(p.models, ["Webda/RegistryEntry"]);
  }

  @test
  mapsAdditionalModelsAloneToRegistryFallback() {
    const p = new StoreParameters().load({ additionalModels: ["MyApp/Task"] });
    assert.deepStrictEqual(p.models, ["Webda/RegistryEntry", "MyApp/Task"]);
  }

  @test
  throwsWhenModelsCombinedWithEmptyAdditionalModels() {
    assert.throws(() => new StoreParameters().load({ models: ["X"], additionalModels: [] }), /ambiguous/i);
  }

  /**
   * Capture the WARN logs emitted while running `fn` against the global WorkerOutput.
   */
  private captureWarnings(fn: () => void): string[] {
    const memoryLogger = new MemoryLogger(useWorkerOutput());
    try {
      fn();
    } finally {
      memoryLogger.close();
    }
    return memoryLogger
      .getLogs()
      .map(l => l.log)
      .filter(l => l?.level === "WARN")
      .map(l => (l?.args ?? []).join(" "));
  }

  @test
  throwsOnExposeParameter() {
    assert.throws(() => new StoreParameters().load({ expose: true }), /Expose is not supported/);
  }

  @test
  emitsDeprecationWarnOnLegacyModel() {
    const warnings = this.captureWarnings(() => new StoreParameters().load({ model: "MyApp/User" }));
    assert.ok(
      warnings.some(w => /deprecated/i.test(w)),
      `expected a deprecation WARN, got: ${JSON.stringify(warnings)}`
    );
  }

  @test
  emitsDeprecationWarnOnLegacyAdditionalModels() {
    const warnings = this.captureWarnings(() => new StoreParameters().load({ additionalModels: ["MyApp/Task"] }));
    assert.ok(
      warnings.some(w => /deprecated/i.test(w)),
      `expected a deprecation WARN, got: ${JSON.stringify(warnings)}`
    );
  }

  @test
  noDeprecationWarnOnModelsArray() {
    const warnings = this.captureWarnings(() => new StoreParameters().load({ models: ["MyApp/User"] }));
    assert.strictEqual(
      warnings.filter(w => /deprecated/i.test(w)).length,
      0,
      `expected no deprecation WARN, got: ${JSON.stringify(warnings)}`
    );
  }
}

@suite
class StoreFieldsMigrationTest extends WebdaApplicationTest {
  @test
  async populatesModelsArrayAndMetadatas() {
    const store = new MemoryStore("multi", { models: ["WebdaTest/Ident", "Webda/User"] });
    store.resolve();
    assert.strictEqual((store as any)._models.length, 2);
    assert.strictEqual((store as any)._modelMetadatas.size, 2);
    assert.strictEqual((store as any)._modelsHierarchy["WebdaTest/Ident"], 0);
    assert.strictEqual((store as any)._modelsHierarchy["Webda/User"], 0);
    assert.strictEqual(store.getModels().length, 2);
  }

  @test
  async storeOfIsTheClaimingStoreOrTheRegistry() {
    const multi = new MemoryStore("multi", { models: ["WebdaTest/Ident", "Webda/User"] });
    const users = new MemoryStore("users", { models: ["Webda/SimpleUser"] });
    this.registerService(multi.resolve(), "multi");
    this.registerService(users.resolve(), "users");
    try {
      const simpleUser = useApplication().getModel("Webda/SimpleUser");
      assert.strictEqual(Store.storeOf(useApplication().getModel("WebdaTest/Ident")), multi);
      // The closest hierarchy depth wins: SimpleUser is a subclass of User in multi, listed by users
      assert.strictEqual(Store.storeOf(simpleUser), users);
      assert.strictEqual(Store.claimingStore(simpleUser, [multi]), multi);
      assert.strictEqual(Store.claimingStore(useApplication().getModel("WebdaTest/Task")), undefined);
      assert.strictEqual(Store.storeOf(useApplication().getModel("WebdaTest/Task")), useCore().getService("Registry"));
    } finally {
      delete useCore().getServices()["multi"];
      delete useCore().getServices()["users"];
    }
  }

  @test
  async walksSubclassHierarchyForNonStrictStore() {
    // Webda/User has Webda/SimpleUser as a subclass (verified via webda.module.json).
    // In non-strict mode the recursive walk should add the subclass at depth 1.
    const store = new MemoryStore("hierarchical", { models: ["Webda/User"] });
    store.resolve();
    assert.strictEqual((store as any)._modelsHierarchy["Webda/User"], 0);
    assert.strictEqual((store as any)._modelsHierarchy["Webda/SimpleUser"], 1);
  }

  @test
  async strictStoreSkipsSubclassWalk() {
    // Same Webda/User parent, but strict: true should not add SimpleUser.
    const store = new MemoryStore("strict", { models: ["Webda/User"], strict: true });
    store.resolve();
    assert.strictEqual((store as any)._modelsHierarchy["Webda/User"], 0);
    assert.strictEqual((store as any)._modelsHierarchy["Webda/SimpleUser"], undefined);
  }

  @test
  async refusesUnknownModelId() {
    // Its objects would go to the default store
    for (const models of [["DoesNot/Exist"], ["Webda/*"], ["*"], ["Webda/User", "DoesNot/Exist", "Webda/*"]]) {
      const store = new MemoryStore("unknown", { models });
      const wrong = models.filter(id => id !== "Webda/User").map(id => `"${id}"`);
      assert.throws(
        () => store.resolve(),
        (err: any) =>
          err instanceof FatalInitError &&
          err.message.startsWith(
            `Store unknown: \`models\` names no model of the application with ${wrong.join(", ")}:`
          )
      );
    }
    const legacy = (additionalModels: string[]) =>
      new MemoryStore("legacy", new StoreParameters().load({ model: "Webda/User", additionalModels }) as any).resolve();
    assert.strictEqual(legacy(["Webda/Ident"]).getModels().length, 2);
    assert.throws(() => legacy(["Gone/Model"]), /"Gone\/Model"/);
  }

  @test
  async hierarchyOfIncompleteModels() {
    const models = useApplication().getModels() as any;
    // A subclass without metadata, and one whose metadata lists no subclasses
    class BareSub extends UuidModel {
      static Metadata: any = undefined;
    }
    class LeafSub extends UuidModel {
      static Metadata: any = { Identifier: "WebdaTest/LeafSub", PrimaryKey: ["uuid"] };
    }
    class Parent extends UuidModel {
      static Metadata: any = {
        Identifier: "WebdaTest/HierarchyParent",
        PrimaryKey: ["uuid"],
        Subclasses: ["WebdaTest/BareSub", LeafSub, "WebdaTest/NullSub"]
      };
    }
    models["WebdaTest/BareSub"] = BareSub;
    models["WebdaTest/LeafSub"] = LeafSub;
    models["WebdaTest/NullSub"] = null;
    models["WebdaTest/HierarchyParent"] = Parent;
    try {
      const store = new MemoryStore("incomplete", { models: ["WebdaTest/HierarchyParent", "WebdaTest/LeafSub"] });
      store.resolve();
      assert.deepStrictEqual((store as any)._modelsHierarchy, {
        "WebdaTest/HierarchyParent": 0,
        "WebdaTest/BareSub": 1,
        "WebdaTest/LeafSub": 0
      });
      assert.deepStrictEqual(store.getModels(), [Parent, LeafSub]);
      // A model the application could not load is not given a store
      assert.doesNotThrow(() => Store.computeStores());
      // Without models the store claims nothing
      store.getParameters().models = undefined;
      (store as any)._modelsHierarchy = {};
      (store as any).computeModels();
      assert.deepStrictEqual((store as any)._modelsHierarchy, {});
    } finally {
      for (const id of ["BareSub", "LeafSub", "NullSub", "HierarchyParent"]) delete models[`WebdaTest/${id}`];
      Store.computeStores();
    }
  }

  @test
  async warnsWhenUnrelatedNaturalKeysShareAKeyspace() {
    const models = useApplication().getModels() as any;
    class Article extends UuidModel {
      static Metadata: any = { Identifier: "WebdaTest/KeyArticle", PrimaryKey: ["slug"], Ancestors: [] };
    }
    class Label extends UuidModel {
      static Metadata: any = { Identifier: "WebdaTest/KeyLabel", PrimaryKey: ["slug"], Ancestors: [] };
    }
    class Featured extends UuidModel {
      static Metadata: any = {
        Identifier: "WebdaTest/KeyFeatured",
        PrimaryKey: ["slug"],
        Ancestors: ["WebdaTest/KeyArticle"]
      };
    }
    models["WebdaTest/KeyArticle"] = Article;
    models["WebdaTest/KeyLabel"] = Label;
    models["WebdaTest/KeyFeatured"] = Featured;
    const collisionWarnings = () => {
      const logger = new MemoryLogger(useWorkerOutput());
      try {
        Store.computeStores();
      } finally {
        logger.close();
      }
      return logger
        .getLogs()
        .map(l => l.log)
        .filter(l => l?.level === "WARN")
        .map(l => (l?.args ?? []).join(" "))
        .filter(w => w.includes("natural primary"));
    };
    try {
      // No store claims them: all three fall back to the Registry, whose storage is one keyspace
      const warnings = collisionWarnings();
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0], /^Store Registry: .* share the keyspace "Registry" with natural primary keys/);
      // Unrelated models are reported; a subclass shares its parent's keys on purpose
      assert.ok(warnings[0].includes("WebdaTest/KeyArticle, ") && warnings[0].includes("WebdaTest/KeyLabel"));
      assert.ok(!warnings[0].includes("WebdaTest/KeyFeatured"));
      // Framework models key on values nobody picks and are not reported
      assert.ok(!warnings[0].includes("Webda/"));
      // computeStores runs on every store init: the warning is only logged once
      assert.deepStrictEqual(collisionWarnings(), []);

      // A store giving each model its own keyspace has nothing to report
      const store = new MemoryStore("split", { models: ["WebdaTest/KeyArticle", "WebdaTest/KeyLabel"] });
      store.resolve();
      assert.strictEqual(store.checkKeys().length, 1);
      store.getKeyspace = model => useModelId(model)!;
      assert.deepStrictEqual(store.checkKeys(), []);

      // Models without a key list are skipped; missing ancestors read as none
      class NoKey extends UuidModel {
        static Metadata: any = { Identifier: "WebdaTest/KeyNone" };
      }
      class NoAncestors extends UuidModel {
        static Metadata: any = { Identifier: "WebdaTest/KeyBare", PrimaryKey: ["slug"] };
      }
      const shared = new MemoryStore("shared", {});
      assert.deepStrictEqual(shared.checkKeys([NoKey, NoAncestors, Article] as any), [
        { keyspace: "shared", models: ["WebdaTest/KeyArticle", "WebdaTest/KeyBare"] }
      ]);
    } finally {
      for (const id of ["KeyArticle", "KeyLabel", "KeyFeatured"]) delete models[`WebdaTest/${id}`];
      Store.computeStores();
    }
  }

  @test
  async setModelDefinitionHelperOverridesFirstModel() {
    const store = new MemoryStore("override", { models: ["Webda/User"] });
    store.resolve();
    store.setModelDefinitionHelper(IdentTest as any);
    assert.strictEqual(store.getModels()[0], IdentTest);
  }
}

@suite
class StoreRepositoryEventsTest extends WebdaApplicationTest {
  @test
  async repositoryEmitsTypedCreatedEvent() {
    const store = new MemoryStore("evtCreated", { models: ["Webda/User"] });
    store.resolve();
    const repo = store.getRepository(User);
    const seen: any[] = [];
    repo.on("Created", payload => seen.push(payload));
    await repo.create({ uuid: "evt-user-1" } as any);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].object_id, "evt-user-1");
  }

  @test
  async useRepositoryListenerFiresOnModelCreate() {
    // The consumer contract: listen on the registered repository via
    // useRepository(Model) and receive typed events from Model.create().
    await this.addService(MemoryStore, { models: ["Webda/User"] }, "UserEvents");
    const seen: any[] = [];
    useRepository(User).on("Created", payload => seen.push(payload));
    await User.create({ uuid: "evt-int-user" } as any);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].object_id, "evt-int-user");
  }
}

/**
 * Schemaless model for the aggregation conformance dataset
 */
class AggregationRow extends UuidModel {
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }
}
AggregationRow.registerSerializer();
(AggregationRow as any).Metadata = { Identifier: "WebdaTest/AggregationRow", PrimaryKey: ["uuid"], Subclasses: [] };

/**
 * Model open to everyone, for the field list of client queries
 */
class SelectRow extends UuidModel {
  state: string;
  order: number;
  team: { id: number; name: string };

  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }

  static canAct(): boolean {
    return true;
  }
}
SelectRow.registerSerializer();
(SelectRow as any).Metadata = {
  Identifier: "WebdaTest/SelectRow",
  PrimaryKey: ["uuid"],
  Subclasses: [],
  Schemas: {
    Output: {
      properties: {
        uuid: { type: "string" },
        state: { type: "string" },
        order: { type: "number" },
        team: { type: "object", properties: { id: { type: "number" }, name: { type: "string" } } }
      }
    }
  }
};

@suite
class StoreSelectFieldsTest extends WebdaApplicationTest {
  /**
   * A field list (`SELECT f1, f2.g`) of a client query is applied after the store query: the store receives the
   * filter only and returns the same rows, projected on the selected fields plus the primary key
   */
  @test
  async clientFieldListNeverReachesTheStore() {
    const store = new MemoryStore("selectFields", { models: [] } as any);
    const repository: any = store.getRepository(SelectRow as any);
    registerRepository(SelectRow, repository);
    for (let i = 0; i < 6; i++) {
      await repository.create({
        uuid: `row${i}`,
        state: ["CA", "OR"][i % 2],
        order: i,
        team: { id: i, name: `t${i}` }
      });
    }
    const queries: string[] = [];
    const original = repository.query.bind(repository);
    const stubQuery = stub(repository, "query").callsFake(async (q: any, ...args: any[]) => {
      queries.push(String(q));
      return original(q, ...args);
    });
    try {
      const context: any = new OperationContext();
      const filter = 'state = "CA" ORDER BY order ASC LIMIT 2';
      const full = await queryModelWithPermissions(SelectRow, filter, context);
      const partial = await queryModelWithPermissions(SelectRow, `SELECT order, team.id WHERE ${filter}`, context);
      assert.deepStrictEqual(partial.results, [
        { uuid: "row0", order: 0, team: { id: 0 } },
        { uuid: "row2", order: 2, team: { id: 2 } }
      ]);
      assert.deepStrictEqual(
        partial.results.map(row => row.uuid),
        full.results.map(row => row.uuid)
      );
      // Same paging: the token of a page continues with another field list
      assert.ok(partial.continuationToken);
      const next = await queryModelWithPermissions(
        SelectRow,
        `SELECT order WHERE ${filter} OFFSET "${partial.continuationToken}"`,
        context
      );
      assert.deepStrictEqual(next.results, [{ uuid: "row4", order: 4 }]);
      // The store was asked for the filter, the same one with and without field list
      assert.strictEqual(queries.length, 3);
      assert.strictEqual(queries[0], queries[1]);
      queries.forEach(q => assert.doesNotMatch(q, /SELECT/));
    } finally {
      stubQuery.restore();
    }
    // Repositories still refuse a field list: objects are returned whole
    await assert.rejects(() => repository.query("SELECT order"), /field lists are not accepted/);
  }
}

@suite
class StoreAggregationTest extends WebdaApplicationTest {
  @test
  async aggregationConformance() {
    const store = new MemoryStore("aggregation", { models: [] } as any);
    await checkAggregation(store.getRepository(AggregationRow as any), { native: true });
  }

  @test
  async countConformance() {
    const store = new MemoryStore("count", { models: [] } as any);
    await checkCount(store.getRepository(AggregationRow as any), { native: true });
  }

  @test
  async queryConformance() {
    const store = new MemoryStore("queries", { models: [] } as any);
    await checkQueries(store.getRepository(AggregationRow as any));
  }

  @test
  async valueConformance() {
    const store = new MemoryStore("values", { models: [] } as any);
    await checkIncrements(store.getRepository(AggregationRow as any));
    await checkEmptyValues(store.getRepository(AggregationRow as any));
  }

  @test
  async upsertAndErrorConformance() {
    const store = new MemoryStore("upserts", { models: [] } as any);
    await checkUpserts(store.getRepository(AggregationRow as any));
    await checkErrors(store.getRepository(AggregationRow as any), { data: index => ({ uuid: `err${index}` }) });
  }

  @test
  async aggregationFallbackParameter() {
    const store = new MemoryStore("aggregationDeny", { models: [], aggregationFallback: "deny", maxGroups: 5 } as any);
    const repo: any = store.getRepository(AggregationRow as any);
    repo.configureAggregation(store.getAggregationOptions());
    assert.strictEqual(repo.repository.aggregationOptions.fallback, "deny");
    assert.strictEqual(repo.repository.aggregationOptions.maxGroups, 5);
  }

  @test
  async registrationToleratesRepositoriesWithoutAggregation() {
    // A third-party store may return a repository that predates configureAggregation
    const stores = Object.values(useCore().getServices()).filter(s => s instanceof Store) as Store[];
    const stubs = stores.map(store => {
      const original = store.getRepository.bind(store);
      return stub(store, "getRepository").callsFake((model: any) => {
        const repository: any = original(model);
        return new Proxy(repository, {
          get: (target, prop) => (prop === "configureAggregation" ? undefined : Reflect.get(target, prop))
        });
      });
    });
    try {
      assert.doesNotThrow(() => Store.computeStores());
    } finally {
      stubs.forEach(s => s.restore());
      Store.computeStores();
    }
  }

  @test
  async additionalStoreAndMemoryCoverage() {
    // 1. StoreNotFoundError and UpdateConditionFailError
    const notFoundErr = new StoreNotFoundError("u1", "MyStore");
    assert.strictEqual(notFoundErr.getCode(), "STORE_NOTFOUND");
    const condErr1 = new UpdateConditionFailError("u1", "ver", "1");
    assert.strictEqual(condErr1.getCode(), "STORE_UPDATE_CONDITION_FAILED");
    const condErr2 = new UpdateConditionFailError("u1", "ver", new Date(0));
    assert.ok(condErr2.message.includes("1970-01-01"));

    // 2. getAggregationOptions().warn
    const memStore = new MemoryStore("aggWarnStore", {} as any);
    memStore.resolve();
    await memStore.init();
    memStore.getAggregationOptions().warn?.("test warn");

    // 3. computeStores with model missing Metadata/PrimaryKey and relation pointing to unstored/unknown model
    const app = useApplication();
    const models = app.getModels() as any;
    class NoPkModel extends UuidModel {
      static Metadata: any = { Identifier: "WebdaTest/NoPkModel" };
    }
    class RelModel extends UuidModel {
      static Metadata: any = {
        Identifier: "WebdaTest/RelModel",
        PrimaryKey: ["uuid"],
        Relations: {
          links: [
            { attribute: "nopk", model: "WebdaTest/NoPkModel", type: "LINK" },
            { attribute: "missing", model: "WebdaTest/DoesNotExist", type: "LINK" }
          ]
        }
      };
    }
    models["WebdaTest/NoPkModel"] = NoPkModel;
    models["WebdaTest/RelModel"] = RelModel;
    try {
      Store.computeStores();
    } finally {
      delete models["WebdaTest/NoPkModel"];
      delete models["WebdaTest/RelModel"];
      Store.computeStores();
    }

    // 4. computeModels with string Subclasses (known and unknown) and model without Metadata
    class NoMetaModel extends UuidModel {
      static Metadata: any = undefined;
    }
    class ParentWithStringSubs extends UuidModel {
      static Metadata: any = {
        Identifier: "WebdaTest/ParentWithStringSubs",
        PrimaryKey: ["uuid"],
        Subclasses: ["Webda/User", "WebdaTest/UnknownSub"]
      };
    }
    models["WebdaTest/NoMetaModel"] = NoMetaModel;
    models["WebdaTest/ParentWithStringSubs"] = ParentWithStringSubs;
    try {
      const s = new MemoryStore("subStore", {
        models: ["WebdaTest/NoMetaModel", "WebdaTest/ParentWithStringSubs"],
        strict: false
      } as any);
      (s as any).computeModels();
    } finally {
      delete models["WebdaTest/NoMetaModel"];
      delete models["WebdaTest/ParentWithStringSubs"];
    }

    // 5. MemoryStore persistence edge cases (clearTimeout in persist, stop(), persist error, persistencePromise wait)
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmpDir = mkdtempSync(join(tmpdir(), "webda-memstore-"));
    try {
      const pFile = join(tmpDir, "mem.dat");
      // A store does not start on a file it cannot read: starting empty would overwrite it
      writeFileSync(pFile, 'k1\t{"uuid":"k1"}\n');
      const pStore = new MemoryStore("pStore", {
        persistence: { path: pFile, delay: 20 }
      } as any);
      pStore.resolve();
      const origLoad = pStore.load.bind(pStore);
      pStore.load = async () => {
        throw new Error("load error");
      };
      await assert.rejects(
        () => pStore.init(),
        (err: any) => err.code === "PERSISTENCE_UNREADABLE" && /load error/.test(err.message)
      );
      pStore.load = origLoad;
      await pStore.init();
      assert.strictEqual(pStore.storage.get("k1"), '{"uuid":"k1"}');

      // Trigger storage.set while persistencePromise is active (line 340-342)
      pStore.persistencePromise = new Promise(resolve => setTimeout(resolve, 60));
      pStore.storage.set("k2", '{"uuid":"k2"}');
      await new Promise(resolve => setTimeout(resolve, 35));
      await pStore.persistencePromise;
      pStore.persistencePromise = null;

      // Clear persistenceTimeout and trigger storage.set when persistencePromise is null so timeout() executes persist() (lines 344-346)
      pStore.persistenceTimeout = undefined;
      pStore.storage.set("k2b", '{"uuid":"k2b"}');
      await new Promise(resolve => setTimeout(resolve, 45));
      await pStore.stop();

      // A plain file is not read by a store configured with a key
      const pStoreMixed = new MemoryStore("pStoreMixed", {
        persistence: { path: pFile, delay: 500, key: "secret-key" }
      } as any);
      pStoreMixed.resolve();
      await assert.rejects(() => pStoreMixed.init(), /not encrypted with the configured key/);
      rmSync(pFile);

      // Encrypt and stop with active persistenceTimeout
      const pStoreEnc = new MemoryStore("pStoreEnc", {
        persistence: { path: pFile, delay: 500, key: "secret-key" }
      } as any);
      pStoreEnc.resolve();
      await pStoreEnc.init();
      pStoreEnc.storage.set("k3", '{"uuid":"k3"}');
      await pStoreEnc.stop();

      // Reload encrypted file with key
      const pStore2 = new MemoryStore("pStore2", {
        persistence: { path: pFile, delay: 0, key: "secret-key" }
      } as any);
      pStore2.resolve();
      await pStore2.init();
      assert.ok(pStore2.storage.get("k3"));

      // Reload plain legacy JSON file without key
      const legacyFile = join(tmpDir, "legacy.json");
      writeFileSync(legacyFile, JSON.stringify({ leg1: '{"uuid":"leg1"}' }));
      const legacyStore = new MemoryStore("legacyStore", {
        persistence: { path: legacyFile, delay: 0 }
      } as any);
      legacyStore.resolve();
      await legacyStore.init();
      assert.strictEqual(legacyStore.storage.get("leg1"), '{"uuid":"leg1"}');

      // Persist error when path is a directory
      const errStore = new MemoryStore("errStore", {
        persistence: { path: tmpDir, delay: 0 }
      } as any);
      errStore.resolve();
      errStore["loaded"] = true;
      await assert.rejects(() => errStore.persist());
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

@suite
class StoreSlowQueryTest extends WebdaApplicationTest {
  @test
  disabledMetricsAcceptLabeledQueries() {
    const parameters = useParameters();
    const previous = parameters.metrics;
    parameters.metrics = false;
    try {
      const metric = useMetric(Counter, {
        name: "disabled_query_test",
        help: "Disabled query metric",
        labelNames: ["operation", "model"]
      });
      const labeled = metric.labels({ operation: "query", model: "Post" });
      assert.strictEqual(labeled, metric);
      assert.doesNotThrow(() => labeled.inc());
    } finally {
      parameters.metrics = previous;
    }
  }

  @test
  async slowQueryLogIncludesSingleResultPaginationAndError() {
    const store = new MemoryStore("detailsStore", { models: [] } as any);
    store.resolve();
    await store.init();
    const events: any[] = [];
    store.on("Store.SlowQuery", event => events.push(event));
    const logger = new MemoryLogger(useWorkerOutput());
    try {
      store.logSlowQuery({
        operation: "query",
        model: "WebdaTest/AggregationRow",
        query: "uuid = 'one'",
        duration: 12.5,
        count: 1,
        paginated: true,
        error: new Error("backend timeout")
      });
      store.logSlowQuery({
        operation: "query",
        model: "WebdaTest/AggregationRow",
        query: "uuid = 'two'",
        duration: 15
      });
      store.parameters.slowQueryMaxLength = undefined;
      store.parameters.slowQueryLogLevel = undefined;
      store.logSlowQuery({
        operation: "query",
        model: "WebdaTest/AggregationRow",
        query: "uuid = 'defaults'",
        duration: 16
      });
    } finally {
      logger.close();
    }
    assert.strictEqual(events.length, 3);
    assert.strictEqual(events[0].query, "uuid = 'one'");
    const messages = logger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => (l.log?.args ?? []).join(" "));
    assert.ok(messages.some(message => message.includes("1 result, paginated, error: backend timeout")));
    assert.ok(messages.some(message => message.includes("uuid = 'two'") && !message.includes("[")));
    assert.ok(messages.some(message => message.includes("uuid = 'defaults'")));
  }

  @test
  async slowQueryThresholdZeroDoesNotEmitEventOrLog() {
    const store = new MemoryStore("zeroThreshold", {
      models: [],
      slowQueryThreshold: 0
    } as any);
    store.resolve();
    await store.init();
    const repo: any = store.getRepository(AggregationRow as any);
    repo.configureMonitoring(store.getQueryMonitorOptions());

    let observedDuration: number | undefined;
    const origLabels = store.metrics.queries.labels.bind(store.metrics.queries);
    const stubLabels = stub(store.metrics.queries, "labels").callsFake((labels: any) => {
      const bound = origLabels(labels);
      return {
        ...bound,
        observe: (duration: number) => {
          observedDuration = duration;
          bound.observe(duration);
        }
      } as any;
    });

    let slowEvent: any;
    store.on("Store.SlowQuery", evt => (slowEvent = evt));

    const memoryLogger = new MemoryLogger(useWorkerOutput());
    try {
      await repo.query("uuid = 'test'");
    } finally {
      stubLabels.restore();
      memoryLogger.close();
    }

    assert.ok(observedDuration !== undefined, "histogram should be observed");
    assert.strictEqual(slowEvent, undefined, "Store.SlowQuery event should not fire");
    const warnLogs = memoryLogger.getLogs().filter(l => l.log?.level === "WARN");
    assert.strictEqual(warnLogs.length, 0, "No WARN log should be emitted");
  }

  @test
  async thresholdBehaviorEmitsEventLogsAndIncrementsCounter() {
    const store = new MemoryStore("thresholdStore", {
      models: [],
      slowQueryThreshold: 50
    } as any);
    store.resolve();
    await store.init();
    const repo: any = store.getRepository(AggregationRow as any);
    repo.configureMonitoring(store.getQueryMonitorOptions());

    const slowEvents: any[] = [];
    store.on("Store.SlowQuery", evt => slowEvents.push(evt));

    let slowCounterInc = 0;
    const origSlowLabels = store.metrics.slow_queries_total.labels.bind(store.metrics.slow_queries_total);
    const stubSlowLabels = stub(store.metrics.slow_queries_total, "labels").callsFake((labels: any) => {
      const bound = origSlowLabels(labels);
      return {
        ...bound,
        inc: () => {
          slowCounterInc++;
          bound.inc();
        }
      } as any;
    });

    // 1. Below threshold (fast query)
    await repo.query("uuid = 'fast'");
    assert.strictEqual(slowEvents.length, 0);
    assert.strictEqual(slowCounterInc, 0);

    // 2. Above threshold (stub inner repo query with delay > 50ms)
    const innerRepo = repo.repository;
    const origQuery = innerRepo.query.bind(innerRepo);
    const stubQuery = stub(innerRepo, "query").callsFake(async (q: any) => {
      await new Promise(resolve => setTimeout(resolve, 60));
      return origQuery(q);
    });

    const memoryLogger = new MemoryLogger(useWorkerOutput());
    try {
      await repo.query("uuid = 'slow'");
    } finally {
      stubQuery.restore();
      stubSlowLabels.restore();
      memoryLogger.close();
    }

    assert.strictEqual(slowEvents.length, 1);
    assert.strictEqual(slowEvents[0].store, "thresholdStore");
    assert.strictEqual(slowEvents[0].model, "WebdaTest/AggregationRow");
    assert.strictEqual(slowEvents[0].query, "uuid = 'slow'");
    assert.strictEqual(slowCounterInc, 1);

    const warnLogs = memoryLogger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => (l.log?.args ?? []).join(" "));
    assert.ok(
      warnLogs.some(
        log =>
          log.includes("thresholdStore") && log.includes("WebdaTest/AggregationRow") && log.includes("uuid = 'slow'")
      ),
      `Expected slow query warning log, got: ${JSON.stringify(warnLogs)}`
    );
  }

  @test
  async truncatesLongQueriesInLogAndEvent() {
    const store = new MemoryStore("truncStore", {
      models: [],
      slowQueryThreshold: 10,
      slowQueryMaxLength: 20
    } as any);
    store.resolve();
    await store.init();
    const repo: any = store.getRepository(AggregationRow as any);
    repo.configureMonitoring(store.getQueryMonitorOptions());

    const innerRepo = repo.repository;
    const origQuery = innerRepo.query.bind(innerRepo);
    const stubQuery = stub(innerRepo, "query").callsFake(async (q: any) => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return origQuery(q);
    });

    let slowEvent: any;
    store.on("Store.SlowQuery", evt => (slowEvent = evt));

    const longQuery = "uuid = '123456789012345678901234567890'";
    const memoryLogger = new MemoryLogger(useWorkerOutput());
    try {
      await repo.query(longQuery);
    } finally {
      stubQuery.restore();
      memoryLogger.close();
    }

    assert.ok(slowEvent);
    assert.strictEqual(slowEvent.query, longQuery.slice(0, 20) + "...");

    const warnLogs = memoryLogger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => (l.log?.args ?? []).join(" "));
    assert.ok(
      warnLogs.some(log => log.includes(longQuery.slice(0, 20) + "...")),
      `Expected truncated query in log, got: ${JSON.stringify(warnLogs)}`
    );
  }

  @test
  async computeStoresConfiguresMonitoringOnAllRepositories() {
    Store.computeStores();
    const app = useApplication();
    const models = Object.values(app.getModels());
    let checked = 0;
    for (const model of models) {
      if (!model?.Metadata?.PrimaryKey) continue;
      const repo: any = useRepository(model);
      assert.ok(
        typeof repo.monitorOptions?.onQuery === "function",
        `Repository for ${model.name} should have onQuery configured`
      );
      checked++;
    }
    assert.ok(checked > 0, "At least one model repository should be verified");
  }

  @test
  async computeStoresToleratesRepositoriesWithoutMonitoring() {
    const stores = Object.values(useCore().getServices()).filter(s => s instanceof Store) as Store[];
    const stubs = stores.map(store => {
      const original = store.getRepository.bind(store);
      return stub(store, "getRepository").callsFake((model: any) => {
        const repository: any = original(model);
        return new Proxy(repository, {
          get: (target, prop) => (prop === "configureMonitoring" ? undefined : Reflect.get(target, prop))
        });
      });
    });
    try {
      assert.doesNotThrow(() => Store.computeStores());
    } finally {
      stubs.forEach(s => s.restore());
      Store.computeStores();
    }
  }

  @test
  async memoryStorePersistCreatesMissingDirectoryAtomically() {
    const { mkdtempSync, readdirSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { MemoryStore, MemoryStoreParameters } = await import("./memory.service.js");
    const dir = mkdtempSync(join(tmpdir(), "webda-mem-persist-"));
    try {
      const target = join(dir, "nested", "sub", "data.ndjson");
      const store = new MemoryStore(
        "memPersist",
        new MemoryStoreParameters().load({ persistence: { path: target, delay: 10000 } })
      );
      await store.init();
      (store as any).storage.set("k1", JSON.stringify({ uuid: "k1" }));
      await store.persist();
      assert.strictEqual(existsSync(target), true);
      const files = readdirSync(join(dir, "nested", "sub"));
      assert.deepStrictEqual(files, ["data.ndjson"]);

      // If rename fails (e.g. target is a directory), persist rejects and cleans up the tmp file
      const dirTarget = join(dir, "nested", "as-dir");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(dirTarget, { recursive: true });
      const badStore = new MemoryStore(
        "memPersistFail",
        new MemoryStoreParameters().load({ persistence: { path: dirTarget, delay: 10000 } })
      );
      (badStore as any).storage.set("k1", JSON.stringify({ uuid: "k1" }));
      badStore["loaded"] = true;
      await assert.rejects(() => badStore.persist());
      const parentFiles = readdirSync(join(dir, "nested"));
      assert.strictEqual(
        parentFiles.some(f => f.endsWith(".tmp")),
        false
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
