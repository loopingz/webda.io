import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import * as WebdaQL from "@webda/ql";
import { parse } from "@webda/ql";
import { Long, MongoClient, ObjectId } from "mongodb";
import {
  checkAggregation,
  checkConditionalWrites,
  checkPathPatches,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkPagingUnderDeletes,
  checkQueries,
  checkCountClassFilter,
  checkCreateWithoutPrimaryKey,
  checkCompareAndSet,
  checkModelIsolation,
  checkFormerKeys,
  checkSecondKeys,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  checkStoredTypes,
  checkTimestamps,
  WebdaApplicationTest,
  checkAccountWrites,
  checkProtectedWrites,
  checkCriticalAttributes,
  useSchemaDefaults
} from "@webda/core/lib/test";
import {
  EventRepository,
  keyToken,
  MemoryRepository,
  NotANumberError,
  runWithScanBudget,
  ScanBudget,
  ScanLimitError,
  StoreNotFoundError,
  UpdateConditionFailError,
  useModel,
  User,
  Ident,
  SimpleUser
} from "@webda/core";
import { MongoParameters, MongoRepository, MongoStore, likeToMongoRegex, mapExpression } from "./mongodb.service.js";

useSchemaDefaults();

/** A model without metadata */
class Row {
  uuid: string;
  [key: string]: any;
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/** Rows covering numbers, booleans, strings, missing fields, nulls and type mismatches (as the Postgres spec) */
const PARITY_ROWS = [
  { uuid: "r1", n: 1, s: "x", b: true, tags: ["x", 1] },
  { uuid: "r2", n: 5, s: "abc", b: false, tags: ["y"] },
  { uuid: "r3" },
  { uuid: "r4", n: "abc", s: 1, b: "true", tags: "x" },
  { uuid: "r5", s: null }
];
/** Queries whose results must be the same on every store */
const PARITY_QUERIES = [
  "n < 2",
  "n <= 1",
  "n = 1",
  "n != 1",
  "n > 1",
  "n >= 5",
  "n IN [1, 5]",
  "n = 'abc'",
  "b = TRUE",
  "b = FALSE",
  "b != TRUE",
  "s = 'x'",
  "s != 'x'",
  "s = 1",
  "s LIKE 'a%'",
  "s IS NULL",
  "n IS NOT NULL",
  "tags CONTAINS 'x'",
  "n < 2 OR b = TRUE"
];

const MONGO_URL = process.env.WEBDA_MONGO_URL || "mongodb://root:webda.io@localhost:37017";

/** Values and LIKE patterns MongoDB must read as the in-memory evaluation does */
const LIKE_VALUES = [
  "",
  "a",
  "ab",
  "abc",
  "ABC",
  "aab",
  "abab",
  "xabcx",
  "admin",
  "not-admin-at-all",
  "/users/42/x",
  "/evil/users/42/x",
  "a\nb",
  "abc\n",
  "a%b",
  "a_b",
  "a\\b",
  "100%",
  "1000",
  "a.b",
  "a(b)",
  "a*b",
  "[a]",
  "it's",
  "été",
  "😀",
  "a😀c"
];
const LIKE_PATTERNS = [
  "",
  "%",
  "_",
  "__",
  "a",
  "abc",
  "ABC",
  "a%",
  "%a",
  "%a%",
  "a%a",
  "a%b",
  "ab%bc",
  "%ab%ab%",
  "a_c",
  "_b_",
  "%_",
  "_%_",
  "%_b_%",
  "admin",
  "%admin%",
  "/users/42/%",
  "a\\%b",
  "a\\_b",
  "a\\\\b",
  "100\\%",
  "100%",
  "a.b",
  "a(b)",
  "a*b",
  "[a]",
  "[%]",
  "it's",
  "ét_",
  "😀",
  "😀_",
  "a_c",
  "a%b%c%d%e",
  "%a%b%a%b%",
  "a%\n"
];

/**
 * Simple model used to exercise the repository without the application metadata
 */
class Item {
  static Metadata = { Identifier: "Test/Item", Subclasses: [] as any[] };
  uuid: string;
  name?: string;
  count?: number;
  tags?: string[];
  items?: { id: string; value: number }[];
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/**
 * Subclass to verify the class filter
 */
class SubItem extends Item {
  static Metadata = { Identifier: "Test/SubItem", Subclasses: [] as any[] };
}
Item.Metadata.Subclasses.push(SubItem);

/**
 * Unit tests that do not require a MongoDB server
 */
@suite
export class MongoParametersTest {
  @test
  params() {
    const env = process.env["WEBDA_MONGO_URL"];
    delete process.env["WEBDA_MONGO_URL"];
    try {
      assert.throws(() => new MongoParameters().load({}), /An URL is required for MongoDB service/);
      process.env["WEBDA_MONGO_URL"] = "mongodb://env";
      assert.strictEqual(new MongoParameters().load({}).mongoUrl, "mongodb://env");
    } finally {
      if (env === undefined) {
        delete process.env["WEBDA_MONGO_URL"];
      } else {
        process.env["WEBDA_MONGO_URL"] = env;
      }
    }
    const params = new MongoParameters().load({ mongoUrl: "", collection: "c" });
    assert.deepStrictEqual(params.options, {});
  }

  @test
  async clientReadsHaveATimeLimit() {
    const timeouts: any[] = [];
    let failure: any;
    const answer = async (options: any, value: any) => {
      timeouts.push(options.maxTimeMS);
      if (failure) throw failure;
      return value;
    };
    const collection = {
      find: (_filter: any, options: any) => {
        const cursor: any = { toArray: () => answer(options, []) };
        cursor.sort = cursor.skip = cursor.limit = () => cursor;
        return cursor;
      },
      countDocuments: (_filter: any, options: any) => answer(options, 0)
    };
    const repo = new MongoRepository<any>(Item as any, ["uuid"], (async () => collection) as any);
    const reads = [() => repo.query("name = 'a'"), () => repo.count("name = 'a'")];
    for (const read of reads) {
      await read();
      await runWithScanBudget(new ScanBudget({ maxItems: 10, maxTime: 3000 }), read);
      // Out of time: the last page still gets a chance
      await runWithScanBudget(new ScanBudget({ maxItems: 10, maxTime: 0 }), read);
    }
    assert.strictEqual(timeouts[0], undefined);
    assert.ok(timeouts[1] > 0 && timeouts[1] <= 3000);
    assert.strictEqual(timeouts[2], 100);
    assert.strictEqual(timeouts[3], undefined);
    for (const [error, expected] of [
      [Object.assign(new Error("exceeded time limit"), { code: 50 }), ScanLimitError],
      [new Error("other"), /other/]
    ] as const) {
      failure = error;
      for (const read of reads) {
        await assert.rejects(() => runWithScanBudget(new ScanBudget(), read), expected as any);
      }
    }
  }

  @test
  mapBooleanExpressions() {
    const scalar = { $not: { $type: "array" } };
    const name = new WebdaQL.ComparisonExpression("=", "name", "a");
    // Whole-filter constants
    assert.deepStrictEqual(mapExpression(new WebdaQL.BooleanExpression(false)), { $expr: false });
    assert.deepStrictEqual(mapExpression(new WebdaQL.BooleanExpression(true)), {});
    assert.deepStrictEqual(mapExpression(new WebdaQL.AndExpression([])), {});
    assert.deepStrictEqual(mapExpression(new WebdaQL.OrExpression([])), {});
    // FALSE merged inside an AND must not fail open
    assert.deepStrictEqual(mapExpression(new WebdaQL.QueryValidator("name = 'a'").merge("FALSE").getExpression()), {
      $expr: false
    });
    // TRUE inside an AND is neutral
    assert.deepStrictEqual(mapExpression(new WebdaQL.AndExpression([name, new WebdaQL.BooleanExpression(true)])), {
      name: { $eq: "a", ...scalar }
    });
    // Constants inside an OR
    assert.deepStrictEqual(mapExpression(new WebdaQL.OrExpression([name, new WebdaQL.BooleanExpression(false)])), {
      $or: [{ name: { $eq: "a", ...scalar } }, { $expr: false }]
    });
  }

  @test
  mapComparisons() {
    const map = (q: string) => mapExpression(WebdaQL.parse(q).filter);
    // A comparison is on the value itself: MongoDB would also compare each item of a list
    const scalar = { $not: { $type: "array" } };
    assert.deepStrictEqual(map("a = 1"), { a: { $eq: 1, ...scalar } });
    assert.deepStrictEqual(map("a.b CONTAINS 'x'"), { "a.b": { $elemMatch: { $eq: "x" } } });
    assert.deepStrictEqual(map("a < 1"), { a: { $lt: 1, ...scalar } });
    assert.deepStrictEqual(map("a > 1"), { a: { $gt: 1, ...scalar } });
    assert.deepStrictEqual(map("a <= 1"), { a: { $lte: 1, ...scalar } });
    assert.deepStrictEqual(map("a >= 1"), { a: { $gte: 1, ...scalar } });
    assert.deepStrictEqual(map("a != 1"), {
      $or: [{ a: { $type: "array" } }, { a: { $nin: [1, null], $not: { $type: "array" } } }]
    });
    assert.deepStrictEqual(map("a IN [1, 2]"), { a: { $in: [1, 2], ...scalar } });
    assert.deepStrictEqual(map("a LIKE 'b%'"), { a: { $regex: "^b.*\\z", $options: "s", $not: { $type: "array" } } });
    // Anchored, every `%` followed by text placed once, punctuation literal
    assert.strictEqual(likeToMongoRegex(""), "^\\z");
    assert.strictEqual(likeToMongoRegex("abc"), "^abc\\z");
    assert.strictEqual(likeToMongoRegex("%"), "^.*\\z");
    assert.strictEqual(likeToMongoRegex("a_c"), "^a.c\\z");
    assert.strictEqual(likeToMongoRegex("%a%b_%c"), "^(?>.*?a)(?>.*?b.).*c\\z");
    assert.strictEqual(likeToMongoRegex("a.b\\%(c)\\_é\\\\ \0"), "^a\\.b\\%\\(c\\)\\_é\\\\\\ \\x00\\z");
    assert.deepStrictEqual(map("a IS NULL"), { a: null });
    assert.deepStrictEqual(map("a.b IS NOT NULL"), { "a.b": { $ne: null } });
    // Two conditions on the same attribute must both apply
    assert.deepStrictEqual(map("a > 1 AND a < 5"), {
      $and: [{ a: { $gt: 1, ...scalar } }, { a: { $lt: 5, ...scalar } }]
    });
    const before = Date.now();
    const res = map("count < NOW('-1h')") as any;
    const after = Date.now();
    assert.ok(typeof res.count?.$lt === "number");
    assert.ok(res.count.$lt >= before - 3600000 && res.count.$lt <= after - 3600000);
  }
}

/**
 * Repository tests against a recording collection: no MongoDB server required
 */
@suite
export class MongoRepositoryOfflineTest {
  /**
   * Build a repository over a fake collection
   * @param model - the model class
   * @param answers - what the collection answers
   * @param answers.matchedCount - documents matched by updateOne
   * @param answers.deletedCount - documents removed by deleteOne
   * @param answers.docs - documents returned by find and aggregate
   * @returns the repository and the calls received by the collection
   */
  fake(model: any, answers: { matchedCount?: number; deletedCount?: number; docs?: any[] } = {}) {
    const calls: Record<string, any[]> = {};
    const record = (name: string, args: any[]) => (calls[name] ??= []).push(args);
    const cursor: any = {
      sort: (...args: any[]) => (record("sort", args), cursor),
      skip: (...args: any[]) => (record("skip", args), cursor),
      limit: (...args: any[]) => (record("limit", args), cursor),
      toArray: async () => answers.docs ?? []
    };
    const collection: any = {
      updateOne: async (...args: any[]) => (record("updateOne", args), { matchedCount: answers.matchedCount ?? 1 }),
      deleteOne: async (...args: any[]) => (record("deleteOne", args), { deletedCount: answers.deletedCount ?? 1 }),
      find: (...args: any[]) => (record("find", args), cursor),
      aggregate: (...args: any[]) => (record("aggregate", args), cursor)
    };
    const repo: any = new MongoRepository(model, ["uuid"], async () => collection);
    return { repo, calls };
  }

  @test
  async severalKeysAreReadTogether() {
    const { repo, calls } = this.fake(Item, { docs: [{ _id: "a", uuid: "a", counter: 1 }] });
    const items = await repo.getMany(["b", "a", "a"]);
    assert.strictEqual(items[0], undefined);
    assert.strictEqual(items[1].counter, 1);
    assert.notStrictEqual(items[1], items[2], "a key given twice is answered with two objects");
    assert.deepStrictEqual(items[1], items[2]);
    assert.strictEqual(calls.find.length, 1);
    const { $and, ...filter } = calls.find[0][0];
    assert.deepStrictEqual(filter, { _id: { $in: ["b", "a"] } });
    assert.ok(JSON.stringify($and).includes("Test/Item"), "the filter is restricted to the model");
    // Nothing is asked for no key
    assert.deepStrictEqual(await repo.getMany([]), []);
    assert.strictEqual(calls.find.length, 1);
    // A model without metadata has every document of the collection
    const rows = this.fake(Row, { docs: [{ _id: "r", uuid: "r", n: 1 }] });
    assert.deepStrictEqual(
      (await rows.repo.getMany(["r", "missing"])).map((row: any) => row?.n),
      [1, undefined]
    );
    assert.deepStrictEqual(rows.calls.find[0][0], { _id: { $in: ["r", "missing"] } });
  }

  @test
  async dateConditionIsComparedAsIsoString() {
    const date = new Date("2026-01-02T03:04:05.000Z");
    const { repo, calls } = this.fake(Item);
    await repo.delete("k", "updated", date);
    const { $and, ...filter } = calls.deleteOne[0][0];
    assert.deepStrictEqual(filter, { _id: "k", updated: { $eq: "2026-01-02T03:04:05.000Z" } });
    assert.ok(JSON.stringify($and).includes("Test/Item"), "the filter is restricted to the model");
    await repo.delete("k", "counter", 3);
    assert.deepStrictEqual(calls.deleteOne[1][0], { _id: "k", counter: { $eq: 3 }, $and });
    const none = this.fake(Item, { deletedCount: 0 });
    await assert.rejects(() => none.repo.delete("k", "updated", date), UpdateConditionFailError);
  }

  @test
  async compareAndSetIsOneConditionalUpdate() {
    const { repo, calls } = this.fake(Item);
    assert.strictEqual(await repo.compareAndSet("k", ["a", 0, "b"], "old", "new"), true);
    const [{ $and: type, ...filter }, update] = calls.updateOne[0];
    assert.deepStrictEqual([filter, update], [{ _id: "k", "a.0.b": { $eq: "old" } }, { $set: { "a.0.b": "new" } }]);
    assert.strictEqual(type.length, 1);
    const none = this.fake(Item, { matchedCount: 0 });
    assert.strictEqual(await none.repo.compareAndSet("k", ["a"], "old", "new"), false);
    // Names a dotted path cannot hold
    for (const segment of ["", "a.b", "$a"]) {
      assert.strictEqual(await none.repo.compareAndSet("k", [segment], "old", "new"), undefined);
    }
    assert.strictEqual(none.calls.updateOne.length, 1);
  }

  @test
  async incrementDefaultsToOne() {
    const { repo, calls } = this.fake(Item);
    await repo.incrementAttributes("k", ["a", { property: "b" }, { property: "c", value: 5 }]);
    assert.strictEqual(calls.updateOne[0][0]._id, "k");
    assert.deepStrictEqual(calls.updateOne[0][1].$inc, { a: 1, b: 1, c: 5 });
  }

  @test
  async absentConditionIsComparedWithNull() {
    const { repo, calls } = this.fake(Item);
    // With `ignoreUndefined` the driver drops an undefined value, and the filter left never matches
    await repo.patch("k", { sentAt: 1 }, "sentAt", undefined);
    // `$and` holds the restriction to the model
    const { $and, ...updated } = calls.updateOne[0][0];
    assert.ok(JSON.stringify($and).includes("Test/Item"));
    assert.deepStrictEqual(updated, { _id: "k", sentAt: { $eq: null } });
    await repo.delete("k", "sentAt", null);
    assert.deepStrictEqual(calls.deleteOne[0][0], { _id: "k", sentAt: { $eq: null }, $and });
  }

  @test
  async missingObjectNamesTheCollection() {
    const check = (name: string) => (err: any) => err instanceof StoreNotFoundError && err.message.includes(name);
    await assert.rejects(
      () => this.fake(Item, { matchedCount: 0 }).repo.incrementAttributes("k", ["a"]),
      check("Test/Item")
    );
    // A model without metadata falls back to a generic name
    await assert.rejects(
      () => this.fake(Row, { matchedCount: 0 }).repo.incrementAttributes("k", ["a"]),
      check("MongoDB")
    );
  }

  @test
  async aggregationFillsMissingGroupsAndMetrics() {
    const query = WebdaQL.toAggregationQuery({
      groupBy: ["team"],
      metrics: { n: { count: "*" }, total: { sum: "points" }, mean: { avg: "points" } }
    });
    const { repo } = this.fake(Item, {
      docs: [{ _id: { g0: "red" }, n: 2, total: 7, mean: 3.5 }, { _id: null }, { _id: {} }]
    });
    const result = await repo.executeAggregation(query);
    assert.strictEqual(result.native, true);
    assert.deepStrictEqual(result.rows, [
      { team: "red", n: 2, total: 7, mean: 3.5 },
      { team: null, n: 0, total: 0, mean: null },
      { team: null, n: 0, total: 0, mean: null }
    ]);
  }

  @test
  async queryWithoutOrderIsSortedByKey() {
    const { repo, calls } = this.fake(Item, { docs: [{ _id: "a", uuid: "a", __type: "Test/Item" }] });
    const res = await repo.query("");
    assert.deepStrictEqual(
      res.results.map((r: any) => r.uuid),
      ["a"]
    );
    assert.strictEqual(res.continuationToken, undefined);
    assert.deepStrictEqual(calls.sort[0], [{ _id: 1 }]);
    assert.deepStrictEqual(calls.skip[0], [0]);
    assert.deepStrictEqual(calls.limit[0], [1000]);
    await repo.query("ORDER BY name ASC, age DESC LIMIT 1 OFFSET '1'");
    assert.deepStrictEqual(calls.sort[1], [{ name: 1, age: -1, _id: 1 }]);
  }
}

/**
 * Tests against a live MongoDB (localhost:37017, as in CI)
 */
@suite
export class MongoStoreTest extends WebdaApplicationTest {
  store: MongoStore;
  repo: MongoRepository<any>;
  sub: MongoRepository<any>;

  async beforeEach() {
    await super.beforeEach();
    this.store = await this.registerService(
      new MongoStore(
        "mongo",
        new MongoParameters().load({ mongoUrl: MONGO_URL, collection: "webda_test", models: ["Webda/User"] })
      )
    )
      .resolve()
      .init();
    await this.store.__clean();
    const getCollection = () => this.store._connect();
    this.repo = new MongoRepository(Item as any, ["uuid"], getCollection);
    this.sub = new MongoRepository(SubItem as any, ["uuid"], getCollection);
  }

  async afterEach() {
    await this.store?.stop();
  }

  @test
  async pagesFollowTheKeys() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    for (let i = 0; i < 300; i++) await this.repo.create({ uuid: `p${(i * 7) % 300}`, count: i % 3 } as any);
    const seen: string[] = [];
    for await (const item of this.repo.iterate("count >= 0 LIMIT 50")) {
      seen.push(item.uuid);
      if (seen.length % 50 !== 1) continue;
      await this.repo.create({ uuid: `0-${seen.length}`, count: 1 } as any);
      await this.repo.delete(item.uuid);
    }
    assert.strictEqual(new Set(seen).size, 300);
    assert.strictEqual(seen.length, 300);
    // A token of the former version still works
    const token = (await this.repo.query("LIMIT 10")).continuationToken;
    const uuids = async (query: string) => (await this.repo.query(query)).results.map((r: any) => r.uuid);
    assert.deepStrictEqual(await uuids(`LIMIT 5 OFFSET '${token}'`), await uuids("LIMIT 5 OFFSET '10'"));
    await assert.rejects(() => this.repo.query(`ORDER BY count ASC OFFSET '${token}'`), /Invalid continuation token/);
    await assert.rejects(() => this.repo.query("OFFSET 'abc'"), /Invalid continuation token/);
    await collection.deleteMany({});
  }

  @test
  async pagesFollowKeysOfEveryType() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    const ids = Array.from({ length: 30 }, () => new ObjectId());
    const texts = Array.from({ length: 28 }, (_, i) => `t${i}`);
    // A text that looks like an ObjectId, and one that looks like an operator
    const keys = [
      ...ids,
      ...texts,
      new ObjectId().toHexString(),
      "$count",
      '{"$oid":"' + ids[3] + '"}',
      Long.fromString("9007199254740993"),
      1,
      2.5,
      new Date()
    ];
    await collection.insertMany(keys.map((_id, i) => ({ _id, uuid: `n${i}`, __type: "Test/Item" })));
    for (const limit of [1, 7, 10, 30]) {
      const seen: string[] = [];
      for await (const item of this.repo.iterate(`LIMIT ${limit}`)) seen.push(item.uuid);
      assert.strictEqual(seen.length, keys.length, `pages of ${limit}`);
      assert.strictEqual(new Set(seen).size, keys.length);
    }
    for (const key of [["bson", "{"], ["bson", '{"$oid":"zz"}'], ["string", "a"], ["bson"]]) {
      await assert.rejects(() => this.repo.query(`OFFSET '${keyToken(key)}'`), /Invalid continuation token/);
    }
    // What the token holds is a value
    const forged = keyToken(["bson", '{"$add":[1,2]}']);
    assert.strictEqual((await this.repo.query(`OFFSET '${forged}'`)).results.length, ids.length + 1);
    await collection.deleteMany({});
  }

  @test
  async likeParityWithMemory() {
    const collection = await this.store._connect();
    const rows = LIKE_VALUES.map((name, index) => ({ uuid: `l${index}`, name }));
    // A value on which each wildcard has many places to go: refused after one pass per wildcard
    rows.push({ uuid: "long", name: `${"a".repeat(5000)}!` });
    await collection.insertMany(rows.map(row => ({ _id: <any>row.uuid, ...row })));
    const differences: string[] = [];
    for (const pattern of LIKE_PATTERNS) {
      const query = WebdaQL.escape(["name LIKE ", ""], [pattern]);
      const filter = WebdaQL.parse(query).filter;
      const memory = rows.filter(row => filter.eval(row)).map(row => row.uuid);
      const mongo = (await collection.find(mapExpression(filter)).toArray()).map(doc => doc.uuid);
      if (memory.sort().join() !== mongo.sort().join()) {
        differences.push(`${JSON.stringify(pattern)}: memory ${memory.join()} mongo ${mongo.join()}`);
      }
    }
    assert.deepStrictEqual(differences, []);
    const found = await collection
      .find(mapExpression(WebdaQL.parse("name LIKE '%a%a%a%a%a%a%a%a%!'").filter))
      .toArray();
    assert.deepStrictEqual(
      found.map(doc => doc.uuid),
      ["long"]
    );
  }

  @test
  async aggregationConformance() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    await checkAggregation(new MongoRepository(Item as any, ["uuid"], () => this.store._connect()) as any, {
      native: true
    });
    await collection.deleteMany({});
  }

  @test
  async queryConformance() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    const repo = new MongoRepository(Item as any, ["uuid"], () => this.store._connect()) as any;
    await checkQueries(repo);
    await checkPagingUnderDeletes(repo);
  }

  @test
  async valueConformance() {
    const repo = new MongoRepository(Item as any, ["uuid"], () => this.store._connect()) as any;
    await checkIncrements(repo, { data: index => ({ uuid: `inc${index}` }) });
    await checkEmptyValues(repo, { data: index => ({ uuid: `empty${index}` }) });
  }

  @test
  async upsertAndErrorConformance() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    const repo = new MongoRepository(Item as any, ["uuid"], () => this.store._connect()) as any;
    await checkUpserts(repo);
    await checkUpserts(new EventRepository(Item as any, ["uuid"], repo) as any);
    await checkErrors(repo, { data: index => ({ uuid: `err${index}` }) });
    // An increment that is not a number is refused before MongoDB, another error of MongoDB is not hidden
    await repo.create({ uuid: "inc", counter: 1 });
    await assert.rejects(() => repo.incrementAttributes("inc", { counter: "1" }), NotANumberError);
    await assert.rejects(
      () => repo.incrementAttributes("inc", { "a..b": 1 }),
      (err: any) => !(err instanceof NotANumberError)
    );
    assert.strictEqual((await repo.get("inc")).counter, 1);
    await repo.delete("inc");
  }

  @test({ timeout: 120000 })
  async accountWrites() {
    await checkAccountWrites(
      { User, SimpleUser, Ident },
      (model, primaryKey) => new MongoRepository(model, primaryKey, () => this.store._connect()) as any
    );
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(model => new MongoRepository(model, ["uuid"], () => this.store._connect()) as any);
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.repo as any, { data: index => ({ uuid: `path${index}` }) });
  }

  @test
  async criticalAttributes() {
    await checkCriticalAttributes(model => new MongoRepository(model, ["uuid"], () => this.store._connect()) as any);
  }

  @test
  async conditionalWrites() {
    await checkConditionalWrites(this.repo as any, { data: index => ({ uuid: `cond${index}` }) });
    // The condition of an item is its value without a field, its absence with an undefined value
    const repo: any = this.repo;
    const at = new Date();
    await repo.create({ uuid: "tags", tags: ["x", "y"], items: [{ id: "a" }, { id: "b", at }] });
    await assert.rejects(
      () => repo.deleteItemFromCollection("tags", "tags", 0, undefined, "y"),
      UpdateConditionFailError
    );
    await repo.deleteItemFromCollection("tags", "tags", 0, undefined, "x");
    await assert.rejects(
      () => repo.deleteItemFromCollection("tags", "items", 1, "at", undefined),
      UpdateConditionFailError
    );
    await repo.deleteItemFromCollection("tags", "items", 1, "at", at);
    await repo.deleteItemFromCollection("tags", "items", 0, "at", undefined);
    // The condition of the write does not replace the one on the model
    await assert.rejects(() => this.sub.patch("tags", { name: "x" }, "__type", "Test/Item"), UpdateConditionFailError);
    const stored = await repo.get("tags");
    assert.deepStrictEqual([stored.tags, stored.items, stored.name], [["y"], [], undefined]);
  }

  @test
  async modelIsolation() {
    /** A model sharing the collection without extending the other one */
    class Other extends Item {
      static Metadata = { Identifier: "Test/Other", Subclasses: [] as any[] };
    }
    const other = new MongoRepository(Other as any, ["uuid"], () => this.store._connect());
    await checkModelIsolation(this.repo as any, other as any, { data: index => ({ uuid: `iso${index}` }) });
    await checkSecondKeys(this.repo as any, other as any, { data: index => ({ uuid: `second${index}` }) });
    const collection = (await this.store._connect()) as any;
    await checkStoredTypes(
      other as any,
      {
        seed: (_id, data) => collection.insertOne({ _id, ...data }),
        type: async _id => (await collection.findOne({ _id })).__type
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
  }

  @test
  async formerKeys() {
    const collection = (await this.store._connect()) as any;
    const build = (model: any) => new MongoRepository(model, ["first", "second"], () => this.store._connect());
    await checkSharedFormerKeys(build as any);
    await checkFormerKeys(build(JoinedKeyRecord) as any, {
      write: (_id, record) => collection.insertOne({ ...record, _id }),
      has: async _id => (await collection.countDocuments({ _id })) === 1
    });
  }

  @test
  async rowsTellingNoModel() {
    // Any model may have written them: each one reaches them by key
    const collection = (await this.store._connect()) as any;
    const sub: any = this.sub;
    const root = sub.getTableRoot();
    sub.setTableRoot(this.repo.getRootModel());
    try {
      await collection.insertMany([
        { _id: "old", uuid: "old" },
        { _id: "base", uuid: "base", __type: "Webda/CoreModel" },
        { _id: "item", uuid: "item", __type: "Test/Item" }
      ]);
      for (const uuid of ["old", "base"]) {
        assert.strictEqual((await sub.get(uuid)).uuid, uuid);
        await sub.patch(uuid, { name: "patched" });
        assert.strictEqual((await sub.get(uuid)).name, "patched");
      }
      assert.strictEqual(await sub.exists("item"), false, "a document of the parent stays out");
      assert.strictEqual((await sub.query("")).results.length, 0);
    } finally {
      sub.setTableRoot(root);
    }
  }

  @test
  async countConformance() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    await checkCount(new MongoRepository(Item as any, ["uuid"], () => this.store._connect()) as any, { native: true });
    await collection.deleteMany({});
  }

  @test
  async countStaysInTheModelHierarchy() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    await checkCountClassFilter(this.repo as any, this.sub as any, async (repo: any, uuid) => {
      await repo.create(new (repo.getRootModel())({ uuid }));
    });
    await collection.deleteMany({});
  }

  @test
  async countUsesCountDocuments() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    const calls: any[][] = [];
    const repo = new MongoRepository(Item as any, ["uuid"], async () => {
      const real = await this.store._connect();
      return new Proxy(real, {
        get: (target: any, prop) =>
          prop === "countDocuments"
            ? (...args: any[]) => (calls.push(args), target.countDocuments(...args))
            : Reflect.get(target, prop)
      });
    });
    for (const uuid of ["a", "b", "c"]) {
      await repo.create(new Item({ uuid, name: "x" }) as any);
    }
    assert.deepStrictEqual(await repo.count("name = 'x'"), { value: 3, relation: "eq", native: true });
    assert.deepStrictEqual(await repo.count("name = 'x'", undefined, { max: 2 }), {
      value: 2,
      relation: "gte",
      native: true
    });
    assert.strictEqual(calls.length, 2, "one countDocuments per count");
    assert.deepStrictEqual(calls[0][1], {});
    assert.deepStrictEqual(calls[1][1], { limit: 3 });
    // The class filter is part of the filter
    assert.ok(JSON.stringify(calls[0][0]).includes("Test/SubItem"));
    await collection.deleteMany({});
  }

  @test
  async aggregationMissingAndNullGroupTogether() {
    const collection = (await this.store._connect()) as any;
    await collection.deleteMany({});
    const repo: any = new MongoRepository(Item as any, ["uuid"], () => this.store._connect());
    for (const [uuid, extra] of [
      ["a", { name: null }],
      ["b", {}],
      ["c", {}],
      ["d", { name: "x" }]
    ] as const) {
      await repo.create({ uuid, ...extra });
    }
    const result = await repo.aggregate({ groupBy: ["name"], metrics: { n: { count: "*" } } });
    assert.deepStrictEqual(result.rows, [
      { name: null, n: 3 },
      { name: "x", n: 1 }
    ]);
    await collection.deleteMany({});
  }

  @test
  aggregationPipeline() {
    const repo: any = new MongoRepository(Item as any, ["uuid"], async () => undefined as any);
    assert.deepStrictEqual(
      repo.buildAggregationPipeline(
        WebdaQL.toAggregationQuery({
          groupBy: ["team.name"],
          metrics: { n: { count: "*" }, d: { countDistinct: "label" } },
          orderBy: [{ key: "n", direction: "DESC" }],
          limit: 2
        })
      ),
      [
        { $match: { $or: [{ __type: { $in: ["Test/Item", "Test/SubItem"] } }, { __type: null }, { __type: "" }] } },
        { $group: { _id: { g0: { $ifNull: ["$team.name", null] } }, n: { $sum: 1 }, d: { $addToSet: "$label" } } },
        { $addFields: { d: { $size: { $filter: { input: "$d", cond: { $ne: ["$$this", null] } } } } } },
        { $sort: { n: -1 } },
        { $limit: 2 }
      ]
    );
  }

  @test
  aggregationPipelineValidatesTheQuery() {
    const repo: any = new MongoRepository(Item as any, ["uuid"], async () => undefined as any);
    const query = (over: any) => ({
      filter: new WebdaQL.AndExpression([]),
      groupBy: [],
      metrics: { n: { fn: "COUNT" } },
      ...over
    });
    // Hand-built ASTs, not from toAggregationQuery: operator-like aliases or paths must not reach MongoDB
    for (const over of [{ metrics: { $where: { fn: "COUNT" } } }, { groupBy: ["$expr"] }, { groupBy: ["tags.0"] }]) {
      assert.throws(() => repo.buildAggregationPipeline(query(over)), WebdaQL.WebdaQLError, JSON.stringify(over));
    }
  }

  @test
  async crud() {
    const item = await this.repo.create({ uuid: "i1", name: "first", count: 1 });
    assert.ok(item instanceof Item);
    await assert.rejects(() => this.repo.create({ uuid: "i1" }), /Already exists: i1/);
    // create without save does not persist
    await this.repo.create({ uuid: "i2" }, false);
    assert.strictEqual(await this.repo.exists("i2"), false);
    assert.strictEqual(await this.repo.exists("i1"), true);

    const got = await this.repo.get("i1");
    assert.ok(got instanceof Item);
    assert.strictEqual(got.name, "first");
    assert.strictEqual(got.__type, "Test/Item");
    assert.ok(!Object.keys(got).includes("__type"));
    await assert.rejects(() => this.repo.get("unknown"), /Not found: unknown/);

    await this.repo.update({ uuid: "i1", name: "second", count: 1 }, "name", "first");
    assert.strictEqual((await this.repo.get("i1")).name, "second");
    await assert.rejects(
      () => this.repo.update({ uuid: "i1", name: "third" }, "name", "first"),
      UpdateConditionFailError
    );

    await this.repo.patch("i1", { count: 5, _id: "ignored" } as any);
    await this.repo.patch("i1", { name: "patched" }, "count", 5);
    let current = await this.repo.get("i1");
    assert.strictEqual(current.count, 5);
    assert.strictEqual(current.name, "patched");
    await assert.rejects(() => this.repo.patch("i1", { name: "no" }, "count", 3), UpdateConditionFailError);

    await this.repo.removeAttribute("i1", "name");
    assert.strictEqual((await this.repo.get("i1")).name, undefined);
    await assert.rejects(() => this.repo.removeAttribute("i1", "count", "count", 1), UpdateConditionFailError);
    await assert.rejects(() => this.repo.removeAttribute("unknown", "count"), StoreNotFoundError);

    await this.repo.incrementAttributes("i1", ["count", { property: "count", value: 2 }] as any);
    assert.strictEqual((await this.repo.get("i1")).count, 7);
    await this.repo.incrementAttributes("i1", { count: -2 } as any);
    current = await this.repo.get("i1");
    assert.strictEqual(current.count, 5);
    await assert.rejects(() => this.repo.incrementAttributes("unknown", ["count"] as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.incrementAttributes("i1", ["count"] as any, "count", 0),
      UpdateConditionFailError
    );

    await assert.rejects(() => this.repo.delete("i1", "count", 0), UpdateConditionFailError);
    await this.repo.delete("i1", "count", 5);
    assert.strictEqual(await this.repo.exists("i1"), false);
    // Deleting an unknown item without condition is silent
    await this.repo.delete("i1");
  }

  @test
  async collections() {
    await this.repo.create({ uuid: "c1" });
    await this.repo.upsertItemToCollection("c1", "items", { id: "a", value: 1 });
    await this.repo.upsertItemToCollection("c1", "items", { id: "b", value: 2 });
    await this.repo.upsertItemToCollection("c1", "items", { id: "b2", value: 3 }, 1, "id", "b");
    assert.deepStrictEqual((await this.repo.get("c1")).items, [
      { id: "a", value: 1 },
      { id: "b2", value: 3 }
    ]);
    await this.repo.upsertItemToCollection("c1", "items", { id: "a2", value: 4 }, 0);
    await assert.rejects(
      () => this.repo.upsertItemToCollection("c1", "items", { id: "x", value: 0 }, 1, "id", "b"),
      UpdateConditionFailError
    );
    await assert.rejects(
      () => this.repo.upsertItemToCollection("unknown", "items", { id: "x", value: 0 }),
      StoreNotFoundError
    );

    await assert.rejects(
      () => this.repo.deleteItemFromCollection("c1", "items", 0, "id", "a"),
      UpdateConditionFailError
    );
    await this.repo.deleteItemFromCollection("c1", "items", 0, "id", "a2");
    assert.deepStrictEqual((await this.repo.get("c1")).items, [{ id: "b2", value: 3 }]);
    await this.repo.deleteItemFromCollection("c1", "items", 0);
    assert.deepStrictEqual((await this.repo.get("c1")).items, []);
    await assert.rejects(() => this.repo.deleteItemFromCollection("unknown", "items", 0), StoreNotFoundError);
  }

  @test
  async queryIsNull() {
    const collection = await this.store._connect();
    // A null field, a missing field and a value
    await collection.insertMany(<any[]>[
      { _id: "null", uuid: "null", name: null },
      { _id: "missing", uuid: "missing" },
      { _id: "set", uuid: "set", name: "set" }
    ]);
    const uuids = async (query: string) => (await this.repo.query(query)).results.map(r => r.uuid).sort();
    assert.deepStrictEqual(await uuids("name IS NULL"), ["missing", "null"]);
    assert.deepStrictEqual(await uuids("name IS NOT NULL"), ["set"]);
    assert.deepStrictEqual(await uuids("name IS NULL AND uuid = 'null'"), ["null"]);
  }

  @test
  async bulkStatements() {
    for (let i = 0; i < 6; i++) {
      await this.repo.create({ uuid: `b${i}`, name: i % 2 ? "odd" : "even", count: i });
    }
    await this.sub.create({ uuid: "s1", name: "odd", count: 100 });
    const events = new EventRepository(Item as any, ["uuid"], this.repo as any);
    const seen: string[] = [];
    for (const name of ["Delete", "Deleted", "Patch", "Patched", "Update", "Updated", "PartialUpdated"]) {
      events.on(name as any, () => seen.push(name));
    }
    // query / iterate are SELECT only
    for (const statement of ["DELETE", "UPDATE SET name = 'x'", "SELECT name"]) {
      await assert.rejects(() => this.repo.query(statement), WebdaQL.WebdaQLError, statement);
    }
    // UPDATE: several fields, dotted target, bound parameters; the WHERE field changes
    assert.strictEqual(
      await events.updateMany("UPDATE SET name = :n, profile.level = :l WHERE name = 'odd' AND count < :max", {
        n: "even",
        l: 3,
        max: 10
      }),
      3
    );
    const b1: any = await this.repo.get("b1");
    assert.strictEqual(b1.name, "even");
    assert.deepStrictEqual(b1.profile, { level: 3 });
    // The subclass row is reached through the parent repository (class filter), only by the WHERE
    assert.strictEqual(((await this.sub.get("s1")) as any).name, "odd");
    // LIMIT
    assert.strictEqual(await events.updateMany("UPDATE SET count = 0 WHERE count > 0 AND count < 3 LIMIT 5"), 2);
    assert.strictEqual(await events.updateMany("UPDATE SET name = 'limited' WHERE count < 100 LIMIT 1"), 1);
    assert.strictEqual((await this.repo.query("name = 'limited'")).results.length, 1);
    assert.strictEqual((await this.repo.query("count = 0")).results.length, 3);
    await assert.rejects(() => events.updateMany("UPDATE SET uuid = 'x'"), /primary key/);
    await assert.rejects(() => events.updateMany("UPDATE SET __type = 'x'"), /reserved field/);
    // DELETE with LIMIT, with WHERE, without WHERE (the subclass repository only sees its own rows)
    assert.strictEqual(await events.deleteMany("DELETE WHERE count = ? LIMIT 2", [0]), 2);
    assert.strictEqual(await events.deleteMany("DELETE WHERE count >= 3 AND count < 100"), 3);
    assert.strictEqual(await this.sub.deleteMany("DELETE"), 1);
    assert.strictEqual((await this.repo.query("")).results.length, 1);
    assert.strictEqual(await events.deleteMany("DELETE LIMIT 0"), 0);
    assert.deepStrictEqual(seen, [], "bulk statements emit no per-object event");
  }

  @test
  async writesWithoutMetadataKeepTheStoredType() {
    // A model without Metadata rewrites no type: patch and plain-data update keep whatever the document carries
    const repo = new MongoRepository(Row as any, ["uuid"], () => this.store._connect());
    const collection = await this.store._connect();
    await collection.insertMany([
      { _id: <any>"r1", uuid: "r1", __type: "Other/Thing", n: 1 },
      { _id: <any>"r2", uuid: "r2", n: 1 }
    ]);
    await repo.patch("r1", { n: 2 });
    await repo.update({ uuid: "r2", n: 3 });
    assert.deepStrictEqual(await collection.findOne({ _id: <any>"r1" }), {
      _id: "r1",
      uuid: "r1",
      __type: "Other/Thing",
      n: 2
    });
    assert.deepStrictEqual(await collection.findOne({ _id: <any>"r2" }), { _id: "r2", uuid: "r2", n: 3 });
  }

  @test
  async queryParityWithMemory() {
    const getCollection = () => this.store._connect();
    const repo = new MongoRepository(Row as any, ["uuid"], getCollection);
    const memory = new MemoryRepository<any>(Row as any, ["uuid"]);
    for (const row of PARITY_ROWS) {
      await repo.create({ ...row });
      await memory.create(new Row({ ...row }));
    }
    const uuids = async (r: any, q: string) => (await r.query(q)).results.map((o: any) => o.uuid).sort();
    for (const query of PARITY_QUERIES) {
      assert.deepStrictEqual(await uuids(repo, query), await uuids(memory, query), query);
    }
  }

  @test
  async forgedStatementObjectsCannotInject() {
    for (const uuid of ["a", "b", "c"]) {
      await this.repo.create({ uuid, name: uuid });
    }
    const forged: [string, (q: any) => void][] = [
      ["DELETE WHERE uuid = 'nope'", q => ((q.filter.attribute = ["$where"]), (q.filter.value = "true"))],
      ["DELETE WHERE uuid = 'nope'", q => (q.filter.value = { $ne: "nope" })],
      ["DELETE WHERE uuid IN ['nope']", q => (q.filter.value = [{ $ne: "nope" }])],
      ["DELETE WHERE uuid = 'nope'", q => (q.filter.attribute = ["name", "$"])],
      ["UPDATE SET name = 'x'", q => (q.assignments = [{ field: "$inc", value: 1 }])],
      ["UPDATE SET name = 'x'", q => (q.assignments = [{ field: "name", value: { $gt: "" } }])]
    ];
    for (const [statement, change] of forged) {
      const q: any = parse(statement);
      change(q);
      await assert.rejects(
        () => (q.type === "DELETE" ? this.repo.deleteMany(q) : this.repo.updateMany(q)),
        WebdaQL.WebdaQLError,
        `${statement} ${change}`
      );
      if (q.type === "DELETE") {
        await assert.rejects(() => this.repo.query({ ...q, type: "SELECT" }), WebdaQL.WebdaQLError, statement);
      }
    }
    assert.strictEqual((await this.repo.query("")).results.length, 3, "nothing was deleted");
    // LIMIT 0 affects nothing, also through PrependCondition
    assert.strictEqual(await this.repo.deleteMany(WebdaQL.PrependCondition("DELETE LIMIT 0", "name = 'a'")), 0);
    assert.strictEqual(await this.repo.updateMany("UPDATE SET name = 'z' LIMIT 0"), 0);
    // A child repository never reaches its parent's rows
    await this.sub.create({ uuid: "s1", name: "a" });
    assert.strictEqual(await this.sub.updateMany("UPDATE SET name = 'sub'"), 1);
    assert.strictEqual(((await this.repo.get("a")) as any).name, "a");
    assert.strictEqual(await this.sub.deleteMany("DELETE WHERE name = 'sub' LIMIT 5"), 1);
    assert.strictEqual((await this.repo.query("")).results.length, 3);
    // Arrays are indexed
    await this.repo.create({ uuid: "t", tags: ["t1", "t2"] });
    assert.strictEqual(await this.repo.updateMany("UPDATE SET tags.0 = 'n' WHERE uuid = 't'"), 1);
    assert.deepStrictEqual(((await this.repo.get("t")) as any).tags, ["n", "t2"]);
  }

  @test
  async parentWritesKeepTheChildType() {
    await this.sub.create({ uuid: "s1", name: "a" });
    await this.sub.create({ uuid: "s2", name: "b" });
    await this.sub.create({ uuid: "s3", name: "c" });
    // Plain data (ModelRef.update), with a forged `__type` key, and an instance read through the parent
    await this.repo.update({ uuid: "s1", name: "plain" });
    await this.repo.update({ uuid: "s2", name: "forged", __type: "Test/Item" });
    await this.repo.update(await this.repo.get("s3"));
    assert.deepStrictEqual((await this.sub.query("")).results.map((r: any) => r.uuid).sort(), ["s1", "s2", "s3"]);
    assert.strictEqual(((await this.sub.get("s1")) as any).name, "plain");
    const docs = await (await this.store._connect()).find({}).toArray();
    assert.deepStrictEqual(
      docs.map(d => d.__type),
      ["Test/SubItem", "Test/SubItem", "Test/SubItem"]
    );
    // A legacy document stays unstamped, a `$` value stays data
    await (await this.store._connect()).insertOne({ _id: <any>"legacy", uuid: "legacy" });
    await this.repo.update({ uuid: "legacy", name: "$name" });
    const legacy: any = await (await this.store._connect()).findOne({ _id: <any>"legacy" });
    assert.strictEqual(legacy.__type, undefined);
    assert.strictEqual(legacy.name, "$name");
    await (await this.store._connect()).deleteOne({ _id: <any>"legacy" });
    // An instance of a class writes its own type
    await this.repo.update(new Item({ uuid: "s1" }));
    assert.deepStrictEqual((await this.sub.query("")).results.map((r: any) => r.uuid).sort(), ["s2", "s3"]);
  }

  @test
  async query() {
    for (let i = 0; i < 10; i++) {
      await this.repo.create({ uuid: `q${i}`, name: `name${i}`, count: i, tags: i % 2 ? ["odd"] : ["even"] });
    }
    await this.sub.create({ uuid: "s1", name: "sub", count: 100 });
    // Legacy document without __type is considered as the repository model
    await (await this.store._connect()).insertOne({ _id: <any>"legacy", uuid: "legacy", count: 200 });

    let res = await this.repo.query("count >= 5 AND count < 8");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["q5", "q6", "q7"]);
    res = await this.repo.query("tags CONTAINS 'odd' ORDER BY count DESC LIMIT 2");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q9", "q7"]
    );
    assert.strictEqual(res.continuationToken, "2");
    res = await this.repo.query(`tags CONTAINS 'odd' ORDER BY count DESC LIMIT 2 OFFSET '${res.continuationToken}'`);
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q5", "q3"]
    );
    res = await this.repo.query("name LIKE 'name1%'");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q1"]
    );
    // The whole value must match
    res = await this.repo.query("name LIKE 'name1'");
    assert.deepStrictEqual(
      res.results.map(r => r.uuid),
      ["q1"]
    );
    res = await this.repo.query("name LIKE 'ame1'");
    assert.strictEqual(res.results.length, 0);
    res = await this.repo.query("FALSE");
    assert.strictEqual(res.results.length, 0);
    // Parent sees subclasses and legacy documents
    res = await this.repo.query("count >= 100");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["legacy", "s1"]);
    assert.ok(res.results.find(r => r.uuid === "s1") instanceof Item);
    // Subclass only sees its own documents (and legacy ones)
    res = await this.sub.query("");
    assert.deepStrictEqual(res.results.map(r => r.uuid).sort(), ["legacy", "s1"]);

    // Iterate goes through all pages
    const all = [];
    for await (const item of this.repo.iterate("count < 10 LIMIT 3")) {
      all.push(item.uuid);
    }
    assert.strictEqual(all.length, 10);
  }

  @test
  async storeIntegration() {
    const User = useModel("Webda/User");
    const repo = this.store.getRepository(User);
    assert.ok(repo instanceof EventRepository);
    assert.strictEqual(this.store.getRepository(User), repo, "repository should be cached");
    const user = await repo.create(<any>{ uuid: "u1", email: "u1@webda.io" });
    assert.strictEqual((await repo.get("u1" as any)).email, "u1@webda.io");
    assert.strictEqual(user.uuid, "u1");
    const res = await repo.query("email = 'u1@webda.io'");
    assert.strictEqual(res.results.length, 1);
  }

  @test
  async compareAndSet() {
    const User = useModel("Webda/User");
    await checkCompareAndSet(this.store.getRepository(User), { uuid: "cas" });
  }

  @test
  async timestamps() {
    const User = useModel("Webda/User");
    await checkTimestamps(this.store.getRepository(User), User, { data: i => ({ email: `dates${i}@webda.io` }) });
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    // Check both the EventRepository returned by the store and the underlying MongoRepository
    const User = useModel("Webda/User");
    await checkCreateWithoutPrimaryKey(
      [this.store.getRepository(User), new MongoRepository(User, ["uuid"], () => this.store._connect())],
      {
        data: i => ({ email: `gen${i}@webda.io` }),
        readStored: async key => (await (await this.store._connect()).findOne({ _id: <any>key })) ?? undefined
      }
    );
  }

  @test
  async stoppedWhileConnecting() {
    const clients: any[] = [];
    const { connect } = MongoClient.prototype;
    MongoClient.prototype.connect = function recordClient(this: MongoClient) {
      clients.push(this);
      return connect.call(this);
    };
    const store = new MongoStore("Stopped", this.store.getParameters());
    try {
      const connecting = store._connect().catch(() => undefined);
      await store.stop();
      await connecting;
      // As the Core does once the service it stopped ends its init()
      await store.stop();
      assert.strictEqual(clients.length, 1);
      assert.strictEqual(clients[0].topology, undefined);
      assert.strictEqual(store._client, undefined);
    } finally {
      MongoClient.prototype.connect = connect;
    }
  }

  @test
  async stopAndReconnect() {
    await this.store.stop();
    assert.strictEqual(this.store._client, undefined);
    // Stop twice is safe
    await this.store.stop();
    // Repository reconnects lazily
    await this.repo.create({ uuid: "r1" });
    assert.ok(await this.repo.exists("r1"));
    // Data is in the configured database
    const client = await new MongoClient(MONGO_URL).connect();
    try {
      assert.strictEqual(
        await client
          .db()
          .collection("webda_test")
          .countDocuments({ _id: <any>"r1" }),
        1
      );
    } finally {
      await client.close();
    }
    await assert.rejects(() => this.repo.patch("r1", { name: "x" }, "$where" as any, "1"), /Invalid condition field/);
    await assert.rejects(
      () => this.repo.upsertItemToCollection("r1", "bad.prop" as any, "v"),
      /Invalid collection property name/
    );
    await assert.rejects(
      () => this.repo.upsertItemToCollection("r1", "items" as any, "v", -1),
      /Invalid collection index/
    );
    await assert.rejects(
      () => this.repo.deleteItemFromCollection("r1", "bad.prop" as any, 0),
      /Invalid collection parameters/
    );
    assert.deepStrictEqual(mapExpression({} as any), {});
    assert.strictEqual((this.repo as any).declaredType(null), undefined);
    const errRepo = new MongoRepository(
      Row as any,
      ["uuid"],
      async () =>
        ({
          insertOne: async () => {
            throw new Error("db error");
          },
          aggregate: () => ({ toArray: async () => [{}, {}] })
        }) as any
    );
    await assert.rejects(() => errRepo.create({ uuid: "x" }), /db error/);
    (errRepo as any).aggregationOptions = { maxGroups: 1 };
    await assert.rejects(
      () => (errRepo as any).executeAggregation({ groupBy: ["a"], metrics: { c: { fn: "COUNT" } }, limit: undefined }),
      /exceeds 1 groups/
    );
  }
}
