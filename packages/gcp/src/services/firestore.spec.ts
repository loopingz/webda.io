import { DocumentReference, FieldValue, Firestore, GeoPoint, Timestamp, VectorValue } from "@google-cloud/firestore";
import {
  EventRepository,
  InvalidPageTokenError,
  keyToken,
  ModelNotFoundError,
  readPageToken,
  runWithScanBudget,
  ScanBudget,
  StoreNotFoundError,
  UpdateConditionFailError,
  useModel,
  User,
  Ident,
  SimpleUser
} from "@webda/core";
import {
  checkAccountWrites,
  checkCompareAndSet,
  checkConditionalWrites,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkQueries,
  checkPagingUnderDeletes,
  checkPathPatches,
  checkProtectedWrites,
  checkCriticalAttributes,
  checkCreateWithoutPrimaryKey,
  checkModelIsolation,
  checkFormerKeys,
  checkSecondKeys,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  checkStoredTypes,
  checkTimestamps,
  WebdaApplicationTest
} from "@webda/core/lib/test";
import * as WebdaQL from "@webda/ql";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import FireStore, {
  FireStoreIndex,
  FireStoreParameters,
  FireStoreRepository,
  fromCursorValue,
  giveDatesBack,
  toCursorValue,
  toFirestore
} from "./firestore.service.js";

/**
 * Smoke tests for FireStore against the Firestore emulator
 *
 * The generic StoreTest harness is not usable from other packages yet (see the
 * PostgresStore spec), so the repository is exercised directly.
 */
@suite
class FireStoreTest extends WebdaApplicationTest {
  store: FireStore;
  repo: FireStoreRepository<any>;
  collection: string;

  async beforeEach() {
    await super.beforeEach();
    this.collection = `idents-${randomUUID()}`;
    this.store = this.createStore({ collection: this.collection, models: ["Webda/OwnerModel"] });
    this.repo = this.store.getRepositories()[0];
  }

  async afterEach() {
    vi.restoreAllMocks();
    const store = this.store;
    this.store = undefined;
    await store?.__clean();
    await store?.stop();
  }

  /**
   * Create and resolve a FireStore
   * @param params - store parameters
   * @returns the store
   */
  createStore(params: any): FireStore {
    return new FireStore("firestore", new FireStoreParameters().load({ strict: true, ...params })).resolve();
  }

  @test
  params() {
    const params = new FireStoreParameters().load({ collection: "test" });
    assert.deepStrictEqual(params.compoundIndexes, []);
    assert.deepStrictEqual(params.collections, {});
  }

  @test
  conversions() {
    const date = new Date();
    assert.deepStrictEqual(
      toFirestore({ a: undefined, b: () => {}, c: date, d: [{ toJSON: () => ({ e: 1 }) }], f: null, g: "g" }),
      { c: date, d: [{ e: 1 }], f: null, g: "g" }
    );
    assert.deepStrictEqual(giveDatesBack({ a: [1, "2"], b: { c: true } }), { a: [1, "2"], b: { c: true } });
  }

  @test
  resolveCollection() {
    const store = this.createStore({
      collection: "main",
      models: ["Webda/OwnerModel", "Webda/User"],
      collections: { "Webda/User": "people" }
    });
    assert.strictEqual(store.resolveCollection(useModel("Webda/OwnerModel")), "main");
    assert.strictEqual(store.resolveCollection(useModel("Webda/User")), "people");
    const store2 = this.createStore({ collection: "main", models: ["Webda/User", "Webda/OwnerModel"] });
    assert.strictEqual(store2.resolveCollection(useModel("Webda/OwnerModel")), "webda_ownermodel");
    // Each collection is its own keyspace for the key collision check
    assert.strictEqual(store.getKeyspace(useModel("Webda/User")), "people");
    assert.strictEqual(store2.getKeyspace(useModel("Webda/OwnerModel")), "webda_ownermodel");
    assert.ok(store2.getRepository(useModel("Webda/OwnerModel")) instanceof EventRepository);
  }

  @test
  async compareAndSet() {
    const model = useModel("Webda/OwnerModel");
    await checkCompareAndSet(this.store.getRepository(model), { uuid: "cas" });
  }

  @test
  async timestamps() {
    const model = useModel("Webda/OwnerModel");
    await checkTimestamps(this.store.getRepository(model), model, { data: i => ({ email: `dates${i}@webda.io` }) });
  }

  @test
  async createWithoutPrimaryKey() {
    // Check both the EventRepository returned by the store and the underlying FireStoreRepository
    const firestore: Firestore = this.store.firestore;
    await checkCreateWithoutPrimaryKey([this.store.getRepository(useModel("Webda/OwnerModel")), this.repo], {
      data: i => ({ email: `nokey${i}@webda.io` }),
      readStored: async key => {
        const snapshot = await firestore.doc(`${this.collection}/${key}`).get();
        return snapshot.exists ? snapshot.data() : undefined;
      }
    });
  }

  @test
  async crud() {
    const repo = this.repo;
    const ident = await repo.create({ uuid: "id1", email: "test@webda.io", _failedLogin: 1 });
    assert.strictEqual(ident.uuid, "id1");
    await assert.rejects(() => repo.create({ uuid: "id1" }), /Already exists: id1/);
    assert.strictEqual(await repo.exists("id1"), true);
    assert.strictEqual(await repo.exists("id2"), false);
    let res = await repo.get("id1");
    assert.strictEqual(res.email, "test@webda.io");
    await assert.rejects(() => repo.get("id2"), ModelNotFoundError);

    // Update with condition
    await repo.update({ uuid: "id1", email: "test2@webda.io", _failedLogin: 2 }, "_failedLogin", 1);
    await assert.rejects(
      () => repo.update({ uuid: "id1", email: "test3@webda.io" }, "_failedLogin", 1),
      UpdateConditionFailError
    );
    await assert.rejects(() => repo.update({ uuid: "id2", email: "test3@webda.io" }), StoreNotFoundError);
    res = await repo.get("id1");
    assert.strictEqual(res.email, "test2@webda.io");

    // Patch keeps other fields
    const lastUsed = new Date();
    await repo.patch("id1", { provider: "google", _lastUsed: lastUsed });
    res = await repo.get("id1");
    assert.strictEqual(res.provider, "google");
    assert.strictEqual(res.email, "test2@webda.io");
    assert.strictEqual(new Date(res._lastUsed).getTime(), lastUsed.getTime());
    // Date condition
    await repo.patch("id1", { provider: "github" }, "_lastUsed", lastUsed);
    await assert.rejects(
      () => repo.patch("id1", { provider: "x" }, "_lastUsed", new Date(0)),
      UpdateConditionFailError
    );

    // Remove attribute
    await repo.removeAttribute("id1", "provider");
    assert.strictEqual((await repo.get("id1")).provider, undefined);
    // An absent field is expected with undefined
    await repo.patch("id1", { _sentAt: 1 }, "_sentAt", undefined);
    await assert.rejects(() => repo.patch("id1", { _sentAt: 2 }, "_sentAt", undefined), UpdateConditionFailError);
    await assert.rejects(() => repo.removeAttribute("id2", "provider"), StoreNotFoundError);
    await assert.rejects(() => repo.removeAttribute("id1", "email", "_failedLogin", 12), UpdateConditionFailError);

    // Increment
    await repo.incrementAttributes("id1", [{ property: "_failedLogin", value: 3 }, "counter"]);
    await repo.incrementAttributes("id1", { counter: 2 });
    res = await repo.get("id1");
    assert.strictEqual(res._failedLogin, 5);
    assert.strictEqual(res.counter, 3);
    await assert.rejects(() => repo.incrementAttributes("id2", ["counter"]), StoreNotFoundError);

    // Delete with condition
    await assert.rejects(() => repo.delete("id1", "_failedLogin", 1), UpdateConditionFailError);
    await repo.delete("id1", "_failedLogin", 5);
    assert.strictEqual(await repo.exists("id1"), false);
    // Deleting a missing object is a no-op
    await repo.delete("id1");
  }

  @test
  async collections() {
    const repo = this.repo;
    await repo.create({ uuid: "id1" });
    await repo.upsertItemToCollection("id1", "items", { name: "a" });
    await repo.upsertItemToCollection("id1", "items", { name: "b" });
    await repo.upsertItemToCollection("id1", "items", { name: "c" }, 1, "name", "b");
    await assert.rejects(
      () => repo.upsertItemToCollection("id1", "items", { name: "d" }, 1, "name", "b"),
      UpdateConditionFailError
    );
    assert.deepStrictEqual((await repo.get("id1")).items, [{ name: "a" }, { name: "c" }]);
    await assert.rejects(() => repo.upsertItemToCollection("id2", "items", { name: "a" }), StoreNotFoundError);
    await assert.rejects(() => repo.upsertItemToCollection("id2", "items", { name: "a" }, 0), StoreNotFoundError);

    await assert.rejects(() => repo.deleteItemFromCollection("id1", "items", 0, "name", "z"), UpdateConditionFailError);
    await repo.deleteItemFromCollection("id1", "items", 0, "name", "a");
    // Out of range index is ignored
    await repo.deleteItemFromCollection("id1", "items", 10);
    assert.deepStrictEqual((await repo.get("id1")).items, [{ name: "c" }]);
    await assert.rejects(() => repo.deleteItemFromCollection("id2", "items", 0), StoreNotFoundError);

    await assert.rejects(() => repo.upsertItemToCollection("id1", "items", {}, -1), /non-negative/);
    await repo.patch("id1", { items: "text" });
    await assert.rejects(() => repo.upsertItemToCollection("id1", "items", {}), /must be an array/);

    // Other errors are not translated
    vi.spyOn(this.store.firestore, "runTransaction").mockRejectedValue(new Error("FAKE"));
    await assert.rejects(() => repo.upsertItemToCollection("id1", "items", {}), /FAKE/);
    await assert.rejects(() => repo.incrementAttributes("id1", ["counter"]), /FAKE/);
    await assert.rejects(() => repo.delete("id1"), /FAKE/);
  }

  /**
   * @param identifier - the model identifier
   * @param indexes - compound indexes of the collection
   * @returns a repository of a new model on the collection of the store
   */
  sharedRepository(identifier: string, indexes?: FireStoreIndex[]): FireStoreRepository<any> {
    /** Model without schema */
    class Shared {
      static Metadata = { Identifier: identifier, Subclasses: [] as any[] };
      uuid: string;
      /**
       * @param data - initial data
       */
      constructor(data?: any) {
        Object.assign(this, data);
      }
    }
    return new FireStoreRepository(Shared as any, ["uuid"], this.store.firestore, this.collection, indexes);
  }

  @test({ timeout: 120000 })
  async accountWrites() {
    await checkAccountWrites(
      { User, SimpleUser, Ident },
      (model, primaryKey) => new FireStoreRepository(model, primaryKey, this.store.firestore, this.collection) as any
    );
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(
      model => new FireStoreRepository(model, ["uuid"], this.store.firestore, this.collection) as any
    );
  }

  @test
  async queryConformance() {
    // Firestore sorts the documents with the same values by key in the direction of the last field
    await checkQueries(this.sharedRepository("Test/Queries"), { ties: "direction" });
  }

  @test
  async pagingUnderDeletes() {
    await checkPagingUnderDeletes(this.sharedRepository("Test/Paging"));
    const alone = this.sharedRepository("Test/Paging");
    alone.isShared = () => false;
    await checkPagingUnderDeletes(alone);
  }

  @test
  cursorValues() {
    const firestore: Firestore = this.store.firestore;
    const values = [
      null,
      true,
      "text",
      1.5,
      NaN,
      -Infinity,
      new Timestamp(1700000000, 123456789),
      Buffer.from("bytes"),
      new GeoPoint(45, -73),
      firestore.doc("others/one"),
      FieldValue.vector([1, 2]),
      ["a", new Timestamp(1, 2)],
      { $t: "a field", nested: { at: new Timestamp(3, 4) } }
    ];
    const written = JSON.parse(JSON.stringify(values.map(toCursorValue)));
    assert.deepStrictEqual(written.slice(0, 7), [
      null,
      true,
      "text",
      1.5,
      { $n: "NaN" },
      { $n: "-Infinity" },
      { $t: [1700000000, 123456789] }
    ]);
    const read: any[] = written.map((value: any) => fromCursorValue(value, firestore));
    assert.deepStrictEqual(read.slice(0, 9), values.slice(0, 9));
    assert.ok(read[9] instanceof DocumentReference);
    assert.strictEqual(read[9].path, "others/one");
    assert.ok(read[10] instanceof VectorValue);
    assert.deepStrictEqual(read[10].toArray(), [1, 2]);
    assert.deepStrictEqual(read.slice(11), values.slice(11));
    for (const value of [{}, { $x: 1 }, { $t: ["a", 1] }, { $m: null }, { $r: "" }]) {
      assert.throws(() => fromCursorValue(value, firestore), undefined, JSON.stringify(value));
    }
  }

  @test
  async pagingByKey() {
    const firestore: Firestore = this.store.firestore;
    const build = (identifier: string) => this.sharedRepository(identifier, [{ group: "asc", rank: "desc" }]);
    const repo = build("Test/Keyed");
    const other = build("Test/Unrelated");
    const day = (index: number) => new Date(Date.UTC(2026, 0, 1 + index));
    const fill = async () => {
      // Several objects have the same value, on each side of the pages of 2 and 3
      for (let i = 0; i < 12; i++) {
        await repo.create({
          uuid: `key${String(i).padStart(2, "0")}`,
          rank: Math.floor(i / 5),
          group: i % 2 ? "odd" : "even",
          at: day(Math.floor(i / 4)),
          label: `label${i % 3}`
        });
        await other.create({
          uuid: `foreign${i}`,
          rank: Math.floor(i / 5),
          group: "even",
          at: day(0),
          label: "label0"
        });
      }
    };
    const uuids = (items: any[]) => items.map(item => item.uuid);
    const walk = async (query: string, limit: number, remove: boolean) => {
      const walked: string[] = [];
      let token: string | undefined;
      do {
        const page = await repo.query(`${query} LIMIT ${limit}${token ? ` OFFSET '${token}'` : ""}`);
        const keys = uuids(page.results);
        walked.push(...keys);
        token = page.continuationToken;
        assert.ok(walked.length <= 12, `${query}: pages should end`);
        if (token) {
          // The place of a page is not a number of documents
          assert.strictEqual(readPageToken(token, 2).after?.length, 2, query);
        }
        if (remove) {
          // The first and the last object of a page, which its token points at
          for (const key of new Set([keys[0], keys[keys.length - 1]])) {
            if (key !== undefined) await repo.delete(key);
          }
        }
      } while (token);
      return walked;
    };
    await fill();
    for (const query of [
      "",
      "ORDER BY rank ASC",
      "ORDER BY rank DESC",
      "ORDER BY at ASC",
      "ORDER BY at DESC",
      "ORDER BY group ASC, rank DESC",
      "rank <= 1 ORDER BY group ASC, rank DESC",
      "rank > 0",
      "rank >= 1 ORDER BY rank DESC",
      "rank != 1",
      "rank IS NOT NULL AND group = 'odd'",
      "group = 'even' ORDER BY rank DESC",
      "label LIKE 'label%' ORDER BY rank ASC",
      "label LIKE '%1' ORDER BY at DESC",
      "group IN ['even', 'odd'] AND label LIKE 'label%'"
    ]) {
      const expected = uuids((await repo.query(query)).results);
      assert.ok(expected.length >= 4, query);
      for (const limit of [2, 3]) {
        assert.deepStrictEqual(await walk(query, limit, false), expected, `${query}: pages of ${limit}`);
        assert.deepStrictEqual(await walk(query, limit, true), expected, `${query}: pages of ${limit} under deletes`);
        for (let i = 0; i < 12; i++) {
          await repo.delete(`key${String(i).padStart(2, "0")}`);
          await other.delete(`foreign${i}`);
        }
        await fill();
      }
    }
    // An object created after the place of a token is read, one created before it is not
    const first = await repo.query("ORDER BY rank ASC LIMIT 5");
    assert.deepStrictEqual(uuids(first.results), ["key00", "key01", "key02", "key03", "key04"]);
    await repo.create({ uuid: "key000", rank: 0 });
    await repo.create({ uuid: "key045", rank: 0 });
    await repo.create({ uuid: "key99", rank: 1 });
    assert.deepStrictEqual(
      uuids((await repo.query(`ORDER BY rank ASC LIMIT 3 OFFSET '${first.continuationToken}'`)).results),
      ["key045", "key05", "key06"]
    );
    // A token of the versions paging by offset is a number of documents, of the query filtered on the type with `t`
    assert.deepStrictEqual(uuids((await repo.query("ORDER BY rank ASC LIMIT 2 OFFSET 't2'")).results), [
      "key01",
      "key02"
    ]);
    const skipped = await repo.query("rank = 0 LIMIT 2 OFFSET '3'");
    assert.strictEqual(skipped.results.length, 2);
    assert.strictEqual(readPageToken(skipped.continuationToken, 2).after?.length, 2);
    // A token that is not a place in the query
    const place = (part: string, ...values: unknown[]) => keyToken([part, JSON.stringify(values)]);
    for (const [query, token] of [
      ["ORDER BY rank ASC", place("", "key01")],
      ["ORDER BY rank ASC", place("", 0, "key01", "key02")],
      ["ORDER BY rank ASC", place("", 0, 1)],
      ["ORDER BY rank ASC", place("", 0, "")],
      ["ORDER BY rank ASC", place("", 0, "a/b")],
      ["ORDER BY rank ASC", place("x", 0, "key01")],
      ["ORDER BY rank ASC", place("", { $x: 1 }, "key01")],
      ["ORDER BY rank ASC", keyToken(["", "{"])],
      ["ORDER BY rank ASC", keyToken(["", 12])],
      ["rank >= 1 ORDER BY rank ASC", place("v", 1, "key05")],
      ["", place("", 0, "key01")]
    ]) {
      await assert.rejects(() => repo.query(`${query} LIMIT 2 OFFSET '${token}'`), InvalidPageTokenError, token);
    }
  }

  @test
  async valueConformance() {
    await checkIncrements(this.sharedRepository("Test/Increments"), { data: index => ({ uuid: `inc${index}` }) });
    await checkEmptyValues(this.sharedRepository("Test/Empty"), { data: index => ({ uuid: `empty${index}` }) });
  }

  @test({ timeout: 120000 })
  async upsertAndErrorConformance() {
    // Transactions on one document are run again when they conflict, after a delay: half a minute on the emulator
    await checkUpserts(this.sharedRepository("Test/Upserts"));
    await checkErrors(this.sharedRepository("Test/Errors"), { data: index => ({ uuid: `err${index}` }) });
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.sharedRepository("Test/Paths"), { data: index => ({ uuid: `path${index}` }) });
  }

  @test
  async criticalAttributes() {
    await checkCriticalAttributes(
      model => new FireStoreRepository(model, ["uuid"], this.store.firestore, this.collection) as any
    );
  }

  @test
  async conditionalWrites() {
    // Transactions on one document are run again when they conflict, after a delay
    await checkConditionalWrites(this.sharedRepository("Test/Conditions"), {
      data: index => ({ uuid: `cond${index}` }),
      concurrency: 2
    });
  }

  @test
  async formerKeys() {
    const documents = this.store.firestore.collection(this.collection);
    const build = (model: any) =>
      new FireStoreRepository<any>(model, ["first", "second"], this.store.firestore, this.collection);
    await checkSharedFormerKeys(build as any);
    await checkFormerKeys(build(JoinedKeyRecord) as any, {
      write: (uid, record) => documents.doc(uid).set({ ...record }),
      has: async uid => (await documents.doc(uid).get()).exists
    });
  }

  @test
  async modelWithoutMetadata() {
    /** A model of its own: nothing to stamp */
    class Plain {
      uuid: string;
    }
    const repo: any = new FireStoreRepository(Plain as any, ["uuid"], this.store.firestore, this.collection);
    await repo.create({ uuid: "plain", name: "a", __type: "Test/Other" });
    await repo.patch("plain", { name: "b", __type: "Test/Other" });
    const stored = async () => (await repo.getDocumentRef("plain").get()).data();
    assert.deepStrictEqual(await stored(), { uuid: "plain", name: "b" });
    // A type the application does not know is kept
    await repo.getDocumentRef("plain").update({ __type: "Test/Unknown" });
    await repo.patch("plain", { name: "c" });
    assert.deepStrictEqual(await stored(), { uuid: "plain", name: "c", __type: "Test/Unknown" });
  }

  @test
  async modelIsolation() {
    const owner = this.sharedRepository("Test/Owner");
    const other = this.sharedRepository("Test/Other");
    await checkModelIsolation(owner, other, { data: index => ({ uuid: `iso${index}` }) });
    await checkSecondKeys(owner, other, { data: index => ({ uuid: `second${index}` }) });
    await checkStoredTypes(
      owner,
      {
        seed: (key, data) => owner.getDocumentRef(key).set(data),
        type: async key => (await owner.getDocumentRef(key).get()).data()!.__type
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
    await owner.getDocumentRef("free").set({ uuid: "free" });
    await owner.discardRow("free", "Test/Owner");
    assert.strictEqual(await owner.storedTypeAt("free"), null);
    await owner.discardRow("free", null);
    await owner.discardRow("free", null);
    assert.strictEqual(await owner.storedTypeAt("free"), undefined);
    // The pages are filled with the documents of the model, whatever the other ones in between
    for (let i = 0; i < 6; i++) {
      await (i % 2 ? owner : other).create({ uuid: `page${i}`, note: "page", order: i });
    }
    const orders: number[][] = [];
    let token: string | undefined;
    do {
      const page = await other.query(`note = 'page' ORDER BY order ASC LIMIT 2${token ? ` OFFSET '${token}'` : ""}`);
      orders.push(page.results.map((item: any) => item.order));
      token = page.continuationToken;
    } while (token);
    assert.deepStrictEqual(orders, [[0, 2], [4]]);
  }

  /**
   * Fill a query store
   * @returns the repository filled with 1000 documents
   */
  async fillForQuery(): Promise<FireStoreRepository<any>> {
    const store = this.createStore({
      collection: `query-${randomUUID()}`,
      models: ["Webda/OwnerModel"],
      compoundIndexes: [{ state: "asc", "team.id": "asc" }]
    });
    const repo = store.getRepositories()[0];
    const firestore: Firestore = store.firestore;
    const batch = firestore.batch();
    for (let i = 0; i < 1000; i++) {
      batch.set(firestore.doc(`${repo.getCollection()}/q${i}`), {
        uuid: `q${i}`,
        state: ["CA", "OR", "NY", "FL"][i % 4],
        states: [["CA", "OR", "NY", "FL"][i % 4], ["CA", "OR", "NY", "FL"][(i + 1) % 4]],
        order: i,
        team: {
          id: i % 20
        },
        role: i % 10
      });
    }
    await batch.commit();
    // Ensure the store is cleaned with the test
    const previous = this.store;
    this.store = store;
    await previous.__clean();
    await previous.stop();
    return repo;
  }

  /**
   * Find helper
   * @param repo - the repository
   * @param query - the WebdaQL query
   * @returns the find result
   */
  find(repo: FireStoreRepository<any>, query: string) {
    return repo.find(WebdaQL.parse(query));
  }

  @test
  async queryIsNull() {
    const repo: any = this.repo;
    // A null field, a missing field and a value, written raw
    for (const data of [{ uuid: "null", email: null }, { uuid: "missing" }, { uuid: "set", email: "set@webda.io" }]) {
      await repo.firestore.collection(repo.collection).doc(data.uuid).set(data);
    }
    const uuids = (res: any) => res.results.map((r: any) => r.uuid).sort();
    // Firestore `== null` misses absent fields: IS NULL is filtered in memory
    let res = await this.find(repo, "email IS NULL");
    assert.notStrictEqual(res.filter, true);
    assert.deepStrictEqual(uuids(res), ["missing", "null"]);
    // IS NOT NULL maps natively to `!= null`
    res = await this.find(repo, "email IS NOT NULL");
    assert.strictEqual(res.filter, true);
    assert.deepStrictEqual(uuids(res), ["set"]);
    assert.deepStrictEqual(uuids(await repo.query("email IS NULL AND uuid = 'null'")), ["null"]);
  }

  @test
  async query() {
    const repo = await this.fillForQuery();
    let res = await this.find(repo, 'state = "CA" AND role = 4 LIMIT 1000');
    assert.strictEqual(res.filter, true, `Should not have any post filter ${res.filter.toString()}`);
    assert.strictEqual(res.results.length, 50);
    res = await this.find(repo, 'state = "CA" AND team.id < 5 LIMIT 1000');
    assert.strictEqual(res.filter, true, `Should not have post filter ${res.filter.toString()}`);
    assert.strictEqual(res.results.length, 100);
    res = await this.find(repo, 'state = "CA" AND team.id < 5 AND role >= 4 LIMIT 1000');
    assert.notStrictEqual(res.filter, true, "Should have post filter");
    assert.strictEqual(res.results.length, 50);
    res = await this.find(repo, 'state = "CA" AND role <= 4 LIMIT 1000');
    assert.notStrictEqual(res.filter, true, "Should have post filter");
    assert.strictEqual(res.results.length, 150);
    const items = ["CA", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
    res = await this.find(repo, `state IN [${items.map(i => `"${i}"`).join(",")}] LIMIT 1000`);
    // Should be post filtered
    assert.notStrictEqual(res.filter, true);
    assert.strictEqual(res.results.length, 250);
    res = await this.find(repo, `state IN ["CA", "OR"] AND team.id IN [4,8] LIMIT 1000`);
    assert.strictEqual(res.results.length, 100);
    // Range on two attributes: the second one is post filtered
    res = await this.find(repo, `team.id < 5 AND state > "CA" LIMIT 1000`);
    assert.notStrictEqual(res.filter, true);
    assert.strictEqual(res.results.length, 150);
    res = await this.find(repo, `state LIKE "C%" OR role = 1 LIMIT 1000`);
    assert.notStrictEqual(res.filter, true);
    res = await this.find(repo, `state LIKE "C%" AND role = 1 LIMIT 1000`);
    assert.notStrictEqual(res.filter, true);
    assert.strictEqual(res.results.length, 0);
    // Test double CONTAINS
    res = await this.find(repo, 'states CONTAINS "CA" AND states CONTAINS "OR" LIMIT 1000');
    assert.notStrictEqual(res.filter, true, `Should have post filter as CONTAINS cannot be used twice`);
    assert.strictEqual(res.results.length, 250);
    // FALSE matches nothing, TRUE is neutral
    res = await repo.find({ filter: new WebdaQL.BooleanExpression(false), limit: 1000 } as any);
    assert.deepStrictEqual(res.results, []);
    res = await this.find(repo, 'state = "CA" AND TRUE LIMIT 1000');
    assert.strictEqual(res.results.length, 250);

    // Pagination through query/iterate
    const page = await repo.query("role = 1 LIMIT 40");
    assert.strictEqual(page.results.length, 40);
    assert.deepStrictEqual(readPageToken(page.continuationToken, 2).after, ["", JSON.stringify(["q441"])]);
    let count = 0;
    for await (const _item of repo.iterate("role = 1")) {
      count++;
    }
    assert.strictEqual(count, 100);
  }

  @test
  async queryOrderWithoutValue() {
    const shared = this.sharedRepository("Test/Sparse");
    const alone = this.sharedRepository("Test/Sparse");
    alone.isShared = () => false;
    const rows = [
      { uuid: "s1", rank: 2, group: "a" },
      { uuid: "s2", rank: null, group: "a" },
      { uuid: "s3", group: "b" },
      { uuid: "s4", rank: 2, group: "b" },
      { uuid: "s5", rank: 1, group: "a" },
      { uuid: "s6", group: "a" },
      { uuid: "s7", rank: 3, group: "b" }
    ];
    for (const row of rows) {
      await shared.create(row);
    }
    const walk = async (repo: FireStoreRepository<any>, query: string, limit: number) => {
      const uuids: string[] = [];
      const tokens: string[] = [];
      let token: string | undefined;
      do {
        const page = await repo.query(`${query} LIMIT ${limit}${token ? ` OFFSET '${token}'` : ""}`);
        uuids.push(...page.results.map((item: any) => item.uuid));
        token = page.continuationToken;
        if (token) tokens.push(readPageToken(token, 2).after![0]);
      } while (token);
      return { uuids, tokens };
    };
    // The documents without a value are read in the order of the keys, before the other ones when ascending
    assert.deepStrictEqual(await walk(alone, "ORDER BY rank ASC", 2), {
      uuids: ["s2", "s3", "s6", "s5", "s1", "s4", "s7"],
      tokens: ["n", "v", "v"]
    });
    assert.deepStrictEqual(await walk(shared, "ORDER BY rank ASC", 2), {
      uuids: ["s2", "s3", "s6", "s5", "s1", "s4", "s7"],
      tokens: ["n", "v", "v"]
    });
    // And after them when descending, the documents with the same value by descending key as Firestore sorts them
    assert.deepStrictEqual(await walk(alone, "ORDER BY rank DESC", 3), {
      uuids: ["s7", "s4", "s1", "s5", "s6", "s3", "s2"],
      tokens: ["v", "n"]
    });
    assert.deepStrictEqual(await walk(shared, "ORDER BY rank DESC", 3), {
      uuids: ["s7", "s4", "s1", "s5", "s6", "s3", "s2"],
      tokens: ["v", "n"]
    });
    // Firestore has no descending scan of the keys: the last part of a client query is read within its budget
    await assert.rejects(
      () =>
        runWithScanBudget(new ScanBudget({ maxItems: 2, maxTime: 60_000 }), () =>
          alone.query("ORDER BY rank DESC LIMIT 3 OFFSET 'v3'")
        ),
      /ORDER BY on more than 2 objects/
    );
    // With the part of the filter applied here, and the one Firestore applies
    assert.deepStrictEqual((await walk(alone, "group LIKE 'a%' ORDER BY rank ASC", 3)).uuids, ["s2", "s6", "s5", "s1"]);
    assert.deepStrictEqual((await walk(shared, "group LIKE 'a%' ORDER BY rank DESC", 1)).uuids, [
      "s1",
      "s5",
      "s6",
      "s2"
    ]);
    assert.deepStrictEqual((await walk(alone, "group = 'b' ORDER BY rank DESC", 2)).uuids, ["s7", "s4", "s3"]);
    assert.deepStrictEqual((await walk(alone, "group = 'a' AND uuid LIKE 's%' ORDER BY rank DESC", 3)).uuids, [
      "s1",
      "s5",
      "s6",
      "s2"
    ]);
    // Every document has the field, or the filter of Firestore is on it: one query, nothing is read twice
    assert.deepStrictEqual(await walk(alone, "ORDER BY group DESC", 4), {
      uuids: ["s7", "s4", "s3", "s6", "s5", "s2", "s1"],
      tokens: [""]
    });
    const counted = vi.spyOn(alone as any, "readDocuments");
    assert.deepStrictEqual(await walk(alone, "rank >= 2 ORDER BY rank DESC", 2), {
      uuids: ["s7", "s4", "s1"],
      tokens: [""]
    });
    assert.strictEqual(counted.mock.calls.length, 2);
    counted.mockRestore();
    // A token of the versions paging by offset is a number of documents of its part
    const legacy = async (query: string) => (await alone.query(query)).results.map((item: any) => item.uuid);
    assert.deepStrictEqual(await legacy("ORDER BY rank ASC LIMIT 2 OFFSET 'n3'"), ["s6", "s5"]);
    assert.deepStrictEqual(await legacy("ORDER BY rank DESC LIMIT 3 OFFSET 'n2'"), ["s2"]);
    // The place of the last part of a descending order is a key
    const keys = keyToken(["n", JSON.stringify([2, "s3"])]);
    await assert.rejects(() => alone.query(`ORDER BY rank DESC LIMIT 3 OFFSET '${keys}'`), InvalidPageTokenError);
    // Each part is read after the last document of the page before, whatever is deleted meanwhile
    for (const [query, expected] of [
      ["ORDER BY rank ASC", ["s2", "s3", "s6", "s5", "s1", "s4", "s7"]],
      ["ORDER BY rank DESC", ["s7", "s4", "s1", "s5", "s6", "s3", "s2"]]
    ] as [string, string[]][]) {
      for (const repo of [alone, shared]) {
        const walked: string[] = [];
        let token: string | undefined;
        do {
          const page = await repo.query(`${query} LIMIT 2${token ? ` OFFSET '${token}'` : ""}`);
          const read = page.results.map((item: any) => item.uuid);
          walked.push(...read);
          token = page.continuationToken;
          for (const key of read) {
            await repo.delete(key);
          }
        } while (token);
        assert.deepStrictEqual(walked, expected, query);
        for (const row of rows) {
          await shared.create(row);
        }
      }
    }
    // The token of a part is the one of such a query only
    for (const query of [
      "LIMIT 2 OFFSET 'n2'",
      "rank >= 2 ORDER BY rank DESC LIMIT 2 OFFSET 'v1'",
      "ORDER BY group ASC, rank ASC LIMIT 2 OFFSET 'nt1'"
    ]) {
      await assert.rejects(() => alone.query(query), InvalidPageTokenError, query);
    }
    // Without the index of an order, the query is sorted here the same way, and it is reported once
    const logs: string[] = [];
    (alone as any).log = (level: string, message: string) => logs.push(`${level} ${message}`);
    const refuse = (error: any) => vi.spyOn(alone as any, "readDocuments").mockRejectedValueOnce(error);
    const missing = () => Object.assign(new Error("The query requires an index"), { code: 9 });
    for (let i = 0; i < 2; i++) {
      refuse(missing());
      assert.deepStrictEqual(
        (await alone.query("ORDER BY rank DESC")).results.map((item: any) => item.uuid),
        ["s7", "s4", "s1", "s5", "s6", "s3", "s2"]
      );
    }
    assert.deepStrictEqual(
      logs.map(message => message.replace(/ from collection .*/, "")),
      ["WARN ORDER BY rank DESC is applied on the documents read"]
    );
    refuse(missing());
    await assert.rejects(() => alone.query("LIMIT 2"), /requires an index/);
    refuse(new Error("unavailable"));
    await assert.rejects(() => alone.query("ORDER BY rank DESC"), /unavailable/);
  }

  @test
  async queryOrderSeveralWithoutValue() {
    const repo = await this.fillForQuery();
    const uuids = async (query: string) => (await repo.query(query)).results.map((item: any) => item.uuid);
    const first = await uuids("ORDER BY state ASC, team.id ASC LIMIT 3");
    // A document without one of the fields is not left out: the query is sorted here, on each of its pages
    await repo.create({ uuid: "none", state: "CA" });
    assert.deepStrictEqual(await uuids("ORDER BY state ASC, team.id ASC LIMIT 3"), ["none", ...first.slice(0, 2)]);
    assert.deepStrictEqual(await uuids("ORDER BY state ASC, team.id ASC LIMIT 2 OFFSET '1'"), first.slice(0, 2));
  }

  @test
  async queryOrder() {
    const repo = await this.fillForQuery();
    let res = await repo.query("order > 900 ORDER BY order DESC LIMIT 10");
    assert.strictEqual((<any>res.results.shift()).order, 999);
    res = await repo.query("ORDER BY order ASC LIMIT 10");
    assert.strictEqual((<any>res.results.shift()).order, 0);
    res = await repo.query("ORDER BY order DESC LIMIT 10");
    assert.strictEqual((<any>res.results.shift()).order, 999);
    res = await repo.query("ORDER BY state ASC, team.id ASC LIMIT 10");
    res.results.forEach((c: any) => {
      assert.deepStrictEqual({ teamId: 0, state: "CA" }, { teamId: c.team.id, state: c.state });
    });
    // An order Firestore cannot apply (no index, another direction, a range on another attribute) is applied on the
    // documents read: it is never skipped
    const all: any[] = (await repo.query("LIMIT 1000")).results;
    const sorted = (keys: [(item: any) => any, 1 | -1][], filter: (item: any) => boolean = () => true) =>
      all
        .filter(filter)
        .sort((a, b) => {
          for (const [key, direction] of keys) {
            if (key(a) !== key(b)) return (key(a) < key(b) ? -1 : 1) * direction;
          }
          // As Firestore: by key in the direction of the last field
          return (a.uuid < b.uuid ? -1 : 1) * keys[keys.length - 1][1];
        })
        .map(item => item.uuid);
    const uuids = async (query: string) => (await repo.query(query)).results.map((item: any) => item.uuid);
    const state = (item: any) => item.state;
    const team = (item: any) => item.team.id;
    const order = (item: any) => item.order;
    assert.deepStrictEqual(
      await uuids("ORDER BY state ASC, team.id DESC LIMIT 10"),
      sorted([
        [state, 1],
        [team, -1]
      ]).slice(0, 10)
    );
    assert.deepStrictEqual(
      await uuids("ORDER BY state ASC, order DESC LIMIT 10"),
      sorted([
        [state, 1],
        [order, -1]
      ]).slice(0, 10)
    );
    assert.deepStrictEqual(
      await uuids("order > 900 ORDER BY team.id ASC LIMIT 10"),
      sorted([[team, 1]], item => item.order > 900).slice(0, 10)
    );
    assert.deepStrictEqual(
      await uuids("ORDER BY team.id ASC, order DESC LIMIT 10"),
      sorted([
        [team, 1],
        [order, -1]
      ]).slice(0, 10)
    );
    // Its pages count the results, and are iterated
    const second = await repo.query("order > 900 ORDER BY team.id ASC LIMIT 10 OFFSET '10'");
    assert.deepStrictEqual(
      second.results.map((item: any) => item.uuid),
      sorted([[team, 1]], item => item.order > 900).slice(10, 20)
    );
    assert.strictEqual(second.continuationToken, "20");
    const iterated: string[] = [];
    for await (const item of repo.iterate("order > 900 ORDER BY team.id ASC")) {
      iterated.push((item as any).uuid);
    }
    assert.deepStrictEqual(
      iterated,
      sorted([[team, 1]], item => item.order > 900)
    );
    // A client query is refused when it would sort more than its budget reads
    await assert.rejects(
      () =>
        runWithScanBudget(new ScanBudget({ maxItems: 100, maxTime: 60_000 }), () =>
          repo.query("ORDER BY team.id ASC, order DESC LIMIT 10")
        ),
      /ORDER BY on more than 100 objects/
    );
    await assert.rejects(
      () =>
        runWithScanBudget(new ScanBudget({ maxItems: 100, maxTime: 60_000 }), () =>
          repo.query("state LIKE 'C%' ORDER BY team.id ASC, order DESC LIMIT 10")
        ),
      /ORDER BY on more than 100 objects/
    );
    assert.deepStrictEqual(
      (
        await runWithScanBudget(new ScanBudget({ maxItems: 5000, maxTime: 60_000 }), () =>
          repo.query("state LIKE 'C%' ORDER BY team.id ASC, order DESC LIMIT 10")
        )
      ).results.map((item: any) => item.uuid),
      sorted(
        [
          [team, 1],
          [order, -1]
        ],
        item => item.state === "CA"
      ).slice(0, 10)
    );
    // A token that is not one of this store
    for (const token of ["abc", "-5", "t", "k%5B1%5D"]) {
      await assert.rejects(() => repo.query(`LIMIT 2 OFFSET "${token}"`), InvalidPageTokenError);
    }
    // A text that only looks like a date is compared as a text
    assert.deepStrictEqual(await uuids("state = '2026-13-45T10:00:00.000Z'"), []);
    // A key that is not a document id is refused as a key, before the database is reached
    for (const key of ["a/b", "/", ".", "..", "__name__", "____"]) {
      for (const operation of [() => repo.exists(key), () => repo.get(key), () => repo.delete(key)]) {
        await assert.rejects(
          operation,
          (err: any) => err.getResponseCode?.() === 400 && /Invalid primary key: not a document id/.test(err.message),
          key
        );
      }
    }
    // Dots and underscores are otherwise part of an id
    for (const key of ["...", "a.b", "__a", "a__", "_"]) {
      assert.strictEqual(await repo.exists(key), false, key);
    }
  }
}
