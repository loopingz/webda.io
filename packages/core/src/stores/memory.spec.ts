import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  Ident,
  MemoryStore,
  OperationContext,
  RevokedAccess,
  runAsSystem,
  runWithContext,
  runWithTransaction,
  shareReadGroup,
  Store,
  StoreParameters,
  TokenService,
  TokenServiceParameters,
  useApplication,
  useModel,
  useModelInPlaceOf,
  User
} from "../index.js";
import { registerRepository, UuidModel } from "@webda/models";
import { WebdaApplicationTest } from "../test/application.js";
import {
  changeParameters,
  checkConditionalWrites,
  checkModelIsolation,
  checkPathPatches,
  checkSecondKeys
} from "../test/index.js";

/**
 * MemoryStore model wiring and the Webda 3 → 4 types migration
 *
 * The former tests of this file exercised the Webda 3 store API (`_get`, `put`, `getAll`, `setModel`,
 * `forceModel`, `defaultModel`, `cleanModelAliases`) that Webda 4 removed.
 */
@suite
class MemoryStoreModelsTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return "../../sample-app/webda.config.jsonc";
  }

  @test
  async additionalModels() {
    const subProject = useModel("WebdaDemo/SubProject");
    const project = useModel("WebdaDemo/Project");
    let store = new MemoryStore(
      "additionalModel",
      new StoreParameters().load({ model: "WebdaDemo/SubProject" })
    ).resolve();
    assert.strictEqual(store.handleModel(project), -1);
    assert.strictEqual(store.handleModel(subProject), 0);
    assert.strictEqual(store.handleModel(useModel("WebdaDemo/AnotherSubProject")), -1);
    store = new MemoryStore(
      "additionalModel",
      new StoreParameters().load({
        model: "WebdaDemo/SubProject",
        additionalModels: ["WebdaDemo/Project"]
      })
    ).resolve();
    assert.strictEqual(store.handleModel(project), 0);
    assert.strictEqual(store.handleModel(subProject), 0);
    assert.strictEqual(store.handleModel(useModel("WebdaDemo/AnotherSubProject")), 1);
    assert.strictEqual(store.handleModel(useModel("WebdaDemo/SubSubProject")), 2);
    store = new MemoryStore(
      "additionalModel",
      new StoreParameters().load({
        model: "WebdaDemo/SubProject",
        additionalModels: ["WebdaDemo/Project"],
        strict: true
      })
    ).resolve();
    // Strict only drops the subclasses: the explicitly listed Project is still handled
    assert.strictEqual(store.handleModel(project), 0);
    assert.strictEqual(store.handleModel(subProject), 0);
    assert.strictEqual(store.handleModel(useModel("WebdaDemo/AnotherSubProject")), -1);
  }

  /**
   * Models of an application sharing one store with the framework ones
   */
  @test
  async sharedStore() {
    const models = useApplication().getModels() as any;
    /** A model without schema */
    class First extends UuidModel {
      static Metadata: any = {
        Identifier: "WebdaTest/SharedFirst",
        PrimaryKey: ["uuid"],
        Ancestors: [],
        Subclasses: []
      };
    }
    /** Another one, not related */
    class Second extends UuidModel {
      static Metadata: any = { ...First.Metadata, Identifier: "WebdaTest/SharedSecond" };
    }
    First.registerSerializer(true, "WebdaTest/SharedFirst");
    Second.registerSerializer(true, "WebdaTest/SharedSecond");
    this.registerModel(First, "WebdaTest/SharedFirst", First.Metadata);
    this.registerModel(Second, "WebdaTest/SharedSecond", Second.Metadata);
    try {
      const store = new MemoryStore("shared", new StoreParameters().load({ models: Object.keys(models) })).resolve();
      const [first, second] = [First, Second].map(model => store.getRepository(model as any));
      await checkConditionalWrites(first);
      await checkPathPatches(first);
      await first.deleteMany("DELETE");
      await checkModelIsolation(first, second);

      await checkSecondKeys(first, second, { data: index => ({ uuid: `second${index}` }) });
      const registry = store.getRepository(useModel("Webda/RegistryEntry"));
      await first.create({ uuid: "keys", secret: "application" } as any);
      await registry.create({ uuid: "keys", secret: "framework" } as any);
      assert.strictEqual(((await registry.get("keys")) as any).secret, "framework");
      assert.strictEqual(((await first.get("keys")) as any).secret, "application");
      await assert.rejects(
        () => first.create({ uuid: "$Webda.RegistryEntry$other" } as any),
        (err: any) => err.code === "RESERVED_KEY"
      );
    } finally {
      delete models["WebdaTest/SharedFirst"];
      delete models["WebdaTest/SharedSecond"];
    }
  }

  /**
   * The references read together are one read of the store, for the callers of one context and one transaction
   */
  @test
  async groupedReads() {
    const repository: any = User.getRepository();
    const store: Store = repository._store;
    for (const uuid of ["g1", "g2", "g3", "g4"]) await User.create({ uuid } as any);
    const reads: string[][] = [];
    const getMany = repository.getMany;
    repository.getMany = (keys: string[]) => (reads.push([...keys]), getMany.call(repository, keys));
    const read = async (...keys: string[]) =>
      (await Promise.all(keys.map(key => User.ref(key).get()))).map(user => user.getUUID());
    try {
      assert.deepStrictEqual(await read("g1", "g2", "g3"), ["g1", "g2", "g3"]);
      assert.deepStrictEqual(reads.splice(0), [["g1", "g2", "g3"]]);
      // Two contexts, then two transactions
      await Promise.all([read("g1", "g2"), runAsSystem(() => read("g3", "g4")), read("g3")]);
      assert.deepStrictEqual(reads.splice(0), [
        ["g1", "g2", "g3"],
        ["g3", "g4"]
      ]);
      await Promise.all([read("g1", "g2"), runWithTransaction(() => read("g3", "g4"), []), read("g4")]);
      assert.deepStrictEqual(reads.splice(0), [
        ["g1", "g2", "g4"],
        ["g3", "g4"]
      ]);
      // The contexts of the operations of one request share the reads of the request
      const request = new OperationContext();
      const first = new OperationContext();
      const second = new OperationContext();
      shareReadGroup(first, request);
      // Shared through a context that shares already
      shareReadGroup(second, first);
      await Promise.all([
        runWithContext(first, () => read("g1")),
        runWithContext(second, () => read("g2")),
        runWithContext(request, () => read("g3")),
        runWithContext(new OperationContext(), () => read("g3", "g4"))
      ]);
      assert.deepStrictEqual(reads.splice(0), [
        ["g1", "g2", "g3"],
        ["g3", "g4"]
      ]);
      // Turned off, and on again, while the application runs
      assert.deepStrictEqual(await changeParameters({ [store.getName()]: { groupReads: false } }), []);
      assert.deepStrictEqual(await read("g1", "g2", "g3"), ["g1", "g2", "g3"]);
      assert.deepStrictEqual(reads, []);
      Store.computeStores();
      await read("g1", "g2");
      assert.deepStrictEqual(reads, []);
      assert.deepStrictEqual(await changeParameters({}), []);
      await read("g1", "g2");
      assert.deepStrictEqual(reads.splice(0), [["g1", "g2"]]);
    } finally {
      await changeParameters({});
      repository.getMany = getMany;
    }
  }

  /**
   * A client choosing the keys of an application model blocks neither its revocation nor the identity of someone else
   */
  @test
  async revocationOfATakenKey() {
    const tokens: any = new TokenService("tokens", new TokenServiceParameters().load({ revocationCheck: true } as any));
    const store: any = new MemoryStore(
      "tokens",
      new StoreParameters().load({ models: ["Webda/User", "Webda/RevokedAccess", "Webda/Ident"] })
    ).resolve();
    const models = [User, RevokedAccess, Ident] as any[];
    const previous = models.map(model => model.getRepository());
    models.forEach(model => registerRepository(model, store.getRepository(model)));
    try {
      const claims = { sub: "mallory", fam: "f", iat: Math.floor(Date.now() / 1000) - 60 };
      // Without collision, the entry is where the earlier versions look for it
      await tokens.denylist("fam:f");
      assert.deepStrictEqual([...store.storage.keys()], ["fam:f"]);
      store.storage.clear();
      tokens.revocationHits.clear();
      await User.create({ uuid: "user:mallory" } as any);
      await User.create({ uuid: "victim@x.com:email" } as any);
      assert.strictEqual(await tokens.isRevoked(claims), false);
      tokens.revocationMisses.clear();
      await tokens.denylist("user:mallory", Date.now());
      tokens.revocationHits.clear();
      assert.strictEqual(await tokens.isRevoked(claims), true);
      // Both keys taken before this version reserved the second one: the revocation replaces the row, and says it
      const occupant = JSON.parse(store.storage.get("user:mallory"));
      const second = "$Webda.RevokedAccess$user:mallory";
      for (const row of [occupant, { ...occupant, __type: undefined }]) {
        store.storage.set(second, JSON.stringify(row));
        tokens.revocationHits.clear();
        assert.strictEqual(await tokens.isRevoked(claims), false);
        const warnings: string[] = [];
        store.log = (level: string, message: string) => warnings.push(`${level} ${message}`);
        store.getRepository(RevokedAccess).configureMonitoring(store.getQueryMonitorOptions());
        tokens.revocationMisses.clear();
        await tokens.denylist("user:mallory", Date.now());
        delete store.log;
        assert.match(warnings.join(), /^WARN The key kept for the Webda\/RevokedAccess 'user:mallory' held a row/);
        tokens.revocationHits.clear();
        assert.strictEqual(await tokens.isRevoked(claims), true);
        assert.strictEqual(JSON.parse(store.storage.get(second)).__type, "Webda/RevokedAccess");
      }
      await Ident.create({ ...Ident.key("victim@x.com", "email"), email: "victim@x.com" } as any);
      assert.strictEqual((await Ident.ref(Ident.key("victim@x.com", "email")).get()).email, "victim@x.com");
      assert.strictEqual((await User.ref("user:mallory").get()).uuid, "user:mallory");
    } finally {
      models.forEach((model, i) => registerRepository(model, previous[i]));
    }
  }

  /**
   * The model an application configures in place of a framework one reaches its records, another subclass does not
   */
  @test
  async modelInPlaceOfAFrameworkOne() {
    const models = useApplication().getModels() as any;
    /** The ident of the application */
    class OwnIdent extends Ident {}
    /** Another subclass */
    class OtherIdent extends Ident {}
    try {
      for (const [clazz, id] of [
        [OwnIdent, "WebdaTest/OwnIdent"],
        [OtherIdent, "WebdaTest/OtherIdent"]
      ] as [any, string][]) {
        const metadata = { ...(Ident as any).Metadata, Identifier: id, Ancestors: ["Webda/Ident"], Subclasses: [] };
        this.registerModel(clazz, id, metadata);
        clazz.registerSerializer(true, id);
      }
      const store: any = new MemoryStore("own", new StoreParameters().load({ models: ["Webda/Ident"] })).resolve();
      const [ident, own, other] = [Ident, OwnIdent, OtherIdent].map(model => store.getRepository(model as any));
      await ident.create({ ...Ident.key("a@x.com", "email"), email: "a@x.com" });
      assert.strictEqual(await own.exists("a@x.com:email"), false);
      assert.strictEqual(useModelInPlaceOf("WebdaTest/OwnIdent", Ident), OwnIdent);
      const found = await own.get("a@x.com:email");
      assert.ok(found instanceof OwnIdent);
      assert.strictEqual((await own.query("email = 'a@x.com'")).results.length, 1);
      assert.strictEqual(await other.exists("a@x.com:email"), false);
      // Written with the type of the application, which the framework model and an earlier version read
      await own.patch("a@x.com:email", { email: "b@x.com" });
      assert.strictEqual(JSON.parse(store.storage.get("a@x.com:email")).__type, "WebdaTest/OwnIdent");
      assert.strictEqual((await ident.get("a@x.com:email")).email, "b@x.com");
    } finally {
      delete models["WebdaTest/OwnIdent"];
      delete models["WebdaTest/OtherIdent"];
    }
  }

  @test
  removedParameters() {
    const parameters: any = new StoreParameters().load({ models: ["Webda/User"] });
    assert.strictEqual(parameters.defaultModel, undefined);
    assert.strictEqual(parameters.forceModel, undefined);
    assert.strictEqual(parameters.modelAliases, undefined);
    assert.deepStrictEqual(parameters.typeCheck, { enabled: true, maxRows: 10000 });
  }

  /**
   * Webda 3 rows of Webda/User stamped with the forms Webda 3 wrote: the short `User` resolves to the application
   * WebdaDemo/User first, the lower-case `webda/user` to the framework Webda/User
   */
  @test
  async migration() {
    const store: MemoryStore = await this.addService(MemoryStore, { models: ["Webda/User"] } as any, "LegacyUsers");
    for (let i = 0; i < 1200; i++) {
      const __type = i % 10 === 0 ? "webda/user" : i % 2 === 0 ? "User" : "Webda/User";
      store.storage.set(`id_${i}`, JSON.stringify({ uuid: `id_${i}`, __type, email: `u${i}@x.com` }));
    }
    const report = await store.migrateTypes({ batchSize: 500 });
    assert.deepStrictEqual(report.tables.LegacyUsers, {
      scanned: 1200,
      updated: 600,
      byChange: { "webda/user → Webda/User": 120, "User → WebdaDemo/User": 480 },
      unknown: {}
    });
    for (let i = 0; i < 1200; i++) {
      const expected = i % 10 === 0 || i % 2 === 1 ? "Webda/User" : "WebdaDemo/User";
      assert.strictEqual(JSON.parse(store.storage.get(`id_${i}`)!).__type, expected, `id_${i}`);
    }
    const progress = (await store.getMigrationProgress("types"))!;
    assert.strictEqual(progress.done, true);
    assert.strictEqual(progress.scanned, 1200);
    await store.deleteMigrationProgress("types");
    assert.strictEqual(await store.getMigrationProgress("types"), undefined);
    const again = await store.migrateTypes({ batchSize: 500 });
    assert.strictEqual(again.tables.LegacyUsers.updated, 0);
  }
}
