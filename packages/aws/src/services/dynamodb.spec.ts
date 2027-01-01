import {
  BatchWriteItemCommand,
  CreateTableCommandInput,
  DescribeTableCommand,
  DynamoDB,
  DynamoDBClient,
  ScanCommand
} from "@aws-sdk/client-dynamodb";
import {
  InvalidPageTokenError,
  ModelNotFoundError,
  runWithScanBudget,
  ScanBudget,
  StoreNotFoundError,
  UpdateConditionFailError,
  User,
  useRepository,
  Ident,
  SimpleUser
} from "@webda/core";
import {
  checkPagingUnderDeletes,
  QUERY_DATASET,
  checkCompareAndSet,
  checkConditionalWrites,
  checkPathPatches,
  checkCreateWithoutPrimaryKey,
  checkModelIsolation,
  checkFormerKeys,
  checkSecondKeys,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  checkStoredTypes,
  checkTimestamps,
  checkAccountWrites,
  checkProtectedWrites,
  checkCriticalAttributes,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkQueries
} from "@webda/core/lib/test/index.js";
import { NotANumberError } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { suite, test } from "@webda/test";
import { WorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { mockClient } from "aws-sdk-client-mock";
import { localstackParams, WebdaAwsTest } from "../../test/fixture.js";
import { AWSCommands } from "./awscommands.service.js";
import { cleanObject, DynamoRepository, DynamoStore, DynamoStoreParameters } from "./dynamodb.service.js";

/**
 * Create a table if it does not exist
 * @param TableName - the table
 * @param GlobalSecondaryIndexes - indexes to create
 * @param attrs - additional attribute definitions
 */
async function install(TableName: string, GlobalSecondaryIndexes?: any[], attrs: any[] = []) {
  const dynamodb = new DynamoDB(localstackParams);
  try {
    await dynamodb.describeTable({ TableName });
  } catch (err) {
    if (err.name !== "ResourceNotFoundException") {
      throw err;
    }
    const createTable: CreateTableCommandInput = {
      TableName,
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5
      },
      GlobalSecondaryIndexes,
      KeySchema: [
        {
          AttributeName: "uuid",
          KeyType: "HASH"
        }
      ],
      AttributeDefinitions: [
        {
          AttributeName: "uuid",
          AttributeType: "S"
        },
        ...attrs
      ]
    };
    await dynamodb.createTable(createTable);
  }
}

@suite
class DynamoDBTest extends WebdaAwsTest {
  store: DynamoStore;
  repo: DynamoRepository<typeof User>;

  async beforeAll() {
    await super.beforeAll();
    await install("webda-test-users");
    await install(
      "webda-test-query",
      [
        {
          IndexName: "States",
          KeySchema: [
            {
              AttributeName: "state",
              KeyType: "HASH"
            },
            {
              AttributeName: "order",
              KeyType: "RANGE"
            }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: {
            ReadCapacityUnits: 5,
            WriteCapacityUnits: 5
          }
        }
      ],
      [
        {
          AttributeName: "state",
          AttributeType: "S"
        },
        {
          AttributeName: "order",
          AttributeType: "N"
        }
      ]
    );
  }

  async beforeEach() {
    await super.beforeEach();
    this.store = await this.getStore("webda-test-users");
    await this.store.__clean();
    this.repo = this.getRepository(this.store);
  }

  /**
   * Create a DynamoStore managing the User model
   * @param table - the table to use
   * @param params - additional parameters
   * @returns the store
   */
  async getStore(table: string, params: any = {}): Promise<DynamoStore> {
    const store = this.registerService(
      new DynamoStore(
        "Users",
        new DynamoStoreParameters().load({
          ...localstackParams,
          table,
          scanPage: 2,
          models: ["Webda/User"],
          ...params
        })
      )
    ).resolve();
    await store.init();
    return store;
  }

  /**
   * @param store - the store
   * @returns the inner DynamoRepository for User
   */
  getRepository(store: DynamoStore): DynamoRepository<typeof User> {
    const repo: any = store.getRepository(User);
    return repo.repository ?? repo;
  }

  @test
  async compareAndSet() {
    await checkCompareAndSet(this.store.getRepository(User), { uuid: "cas" });
  }

  @test
  async timestamps() {
    await checkTimestamps(this.store.getRepository(User), User, { data: i => ({ displayName: `dates${i}` }) });
  }

  /**
   * @param identifier - the model identifier
   * @param table - the table, the one of the store by default
   * @param globalIndexes - the global indexes of the table
   * @returns a repository of a new model on the table
   */
  sharedRepository(identifier: string, table: string = "webda-test-users", globalIndexes?: any): any {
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
    return new DynamoRepository(Shared as any, ["uuid"], (<any>this.store)._client, table, globalIndexes);
  }

  @test
  async formerKeys() {
    const client = (<any>this.store)._client;
    const TableName = "webda-test-users";
    const build = (model: any) => new DynamoRepository(model, ["first", "second"], client, TableName);
    await checkSharedFormerKeys(build as any);
    await checkFormerKeys(build(JoinedKeyRecord) as any, {
      write: (uuid, record) => client.put({ TableName, Item: { ...record, uuid } }),
      has: async uuid => (await client.get({ TableName, Key: { uuid } })).Item !== undefined
    });
  }

  @test({ timeout: 120000 })
  async accountWrites() {
    await checkAccountWrites(
      { User, SimpleUser, Ident },
      (model, primaryKey) =>
        new DynamoRepository(model, primaryKey, (<any>this.store)._client, "webda-test-users") as any
    );
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(
      model => new DynamoRepository(model, ["uuid"], (<any>this.store)._client, "webda-test-users") as any
    );
  }

  @test
  async pathPatches() {
    await checkPathPatches(this.sharedRepository("Test/Paths"), { data: index => ({ uuid: `path${index}` }) });
  }

  @test
  async queryConformance() {
    await checkQueries(this.sharedRepository("Test/Queries"));
  }

  @test
  async emptyTextComparedWithTheSortKeyOfAnIndex() {
    await install(
      "webda-test-change-log",
      [
        {
          IndexName: "Log",
          KeySchema: [
            { AttributeName: "subjectModel", KeyType: "HASH" },
            { AttributeName: "seq", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      [
        { AttributeName: "subjectModel", AttributeType: "S" },
        { AttributeName: "seq", AttributeType: "S" }
      ]
    );
    const repo = this.sharedRepository("Test/ChangeLog", "webda-test-change-log", {
      Log: { key: "subjectModel", sort: "seq" }
    });
    await repo.__clean();
    for (const [uuid, subjectModel, seq] of [
      ["c1", "Note", "002"],
      ["c2", "Note", "001"],
      ["c3", "Tag", "003"]
    ]) {
      await repo.create({ uuid, subjectModel, seq });
    }
    const client = repo["client"];
    const conditions: string[] = [];
    const { query } = client;
    client.query = (...args: any[]) => (conditions.push(args[0].KeyConditionExpression), query.call(client, ...args));
    const uuids = async (q: string) => (await repo.query(q)).results.map((r: any) => r.uuid);
    try {
      // DynamoDB refuses an empty text in a key condition: the index is read on its hash key and the comparison is
      // applied to its items, which all have a sort key
      assert.deepStrictEqual(await uuids("subjectModel = 'Note' AND seq > '' ORDER BY seq ASC"), ["c2", "c1"]);
      assert.deepStrictEqual(await uuids("subjectModel = 'Note' AND seq >= '' ORDER BY seq DESC"), ["c1", "c2"]);
      assert.deepStrictEqual(await uuids("subjectModel = 'Note' AND seq < '' ORDER BY seq ASC"), []);
      assert.deepStrictEqual(await uuids("subjectModel = 'Note' AND seq = ''"), []);
      assert.deepStrictEqual(await uuids("subjectModel = 'Note' AND seq > '' AND seq > '001' ORDER BY seq ASC"), [
        "c1"
      ]);
      assert.deepStrictEqual(conditions.slice(0, 4), Array(4).fill("#subjectModel = :subjectModel"));
      assert.match(conditions[4], /^#subjectModel = :subjectModel AND #a\d+ > :a\d+$/);
    } finally {
      client.query = query;
      await repo.__clean();
    }
  }

  @test
  async queryConformanceWithIndex() {
    await install(
      "webda-test-query-kinds",
      [
        {
          IndexName: "Kinds",
          KeySchema: [
            { AttributeName: "kind", KeyType: "HASH" },
            { AttributeName: "score", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      [
        { AttributeName: "kind", AttributeType: "S" },
        { AttributeName: "score", AttributeType: "N" }
      ]
    );
    const repo = this.sharedRepository("Test/IndexedQueries", "webda-test-query-kinds", {
      Kinds: { key: "kind", sort: "score" }
    });
    await repo.__clean();
    await checkQueries(repo);

    for (const row of QUERY_DATASET) {
      await repo.create(structuredClone(row));
    }
    const client = repo["client"];
    const requests: string[] = [];
    const { scan, query } = client;
    client.scan = (...args: any[]) => (requests.push("scan"), scan.call(client, ...args));
    client.query = (...args: any[]) => (requests.push(`query ${args[0].IndexName}`), query.call(client, ...args));
    const uuids = async (q: string) => {
      requests.length = 0;
      return (await repo.query(q)).results.map((r: any) => r.uuid);
    };
    try {
      // An item without the sort key is not in the index: the index is not read for a query that may match it
      assert.deepStrictEqual((await uuids("kind = 'bug'")).sort(), ["q01", "q02", "q07", "q10"]);
      assert.deepStrictEqual(requests, ["scan"]);
      assert.deepStrictEqual(await uuids("kind = 'bug' ORDER BY score ASC"), ["q07", "q01", "q02", "q10"]);
      assert.deepStrictEqual(await uuids("kind = 'bug' ORDER BY score DESC"), ["q10", "q02", "q01", "q07"]);
      assert.deepStrictEqual(await uuids("kind = 'bug' AND score IS NULL"), ["q07"]);
      assert.deepStrictEqual(requests, ["scan"]);
      // A comparison of the sort key matches no item without it: the index holds every match
      assert.deepStrictEqual(await uuids("kind = 'bug' AND score > 9 ORDER BY score DESC"), ["q10", "q02"]);
      assert.deepStrictEqual(requests, ["query Kinds"]);
      assert.deepStrictEqual(await uuids("kind = 'bug' AND score <= 10 ORDER BY score ASC"), ["q01", "q02"]);
      assert.deepStrictEqual(requests, ["query Kinds"]);
      // The pages of the index continue after its keys
      const first = await repo.query("kind = 'bug' AND score >= 9 ORDER BY score ASC LIMIT 2");
      assert.deepStrictEqual(
        first.results.map((r: any) => r.uuid),
        ["q01", "q02"]
      );
      assert.deepStrictEqual(
        await uuids(`kind = 'bug' AND score >= 9 ORDER BY score ASC LIMIT 2 OFFSET "${first.continuationToken}"`),
        ["q10"]
      );
      assert.deepStrictEqual(requests, ["query Kinds"]);
      assert.deepStrictEqual(await uuids("kind = 'bug' AND score IN [9, 10] ORDER BY score DESC"), ["q02", "q01"]);
      assert.deepStrictEqual(requests, ["query Kinds"]);
      assert.deepStrictEqual((await uuids("kind = 'feature' AND score IS NOT NULL")).sort(), ["q03", "q04", "q09"]);
      assert.deepStrictEqual(requests, ["query Kinds"]);
    } finally {
      client.scan = scan;
      client.query = query;
    }
    // A null is not a value of the key of an index either: the attribute is not stored
    await repo.patch("q01", { score: null });
    assert.strictEqual((await repo.get("q01")).score, undefined);
    assert.deepStrictEqual((await uuids("kind = 'bug' AND score IS NULL")).sort(), ["q01", "q07"]);
    await repo.__clean();
  }

  @test
  async pagesSurviveDeletes() {
    await checkPagingUnderDeletes(this.sharedRepository("Test/Pages"));
  }

  @test
  indexOfAQuery() {
    const repo = this.sharedRepository("Test/Indexes", "webda-test-users", {
      ByDate: { key: "project", sort: "createdAt" },
      ByProject: { key: "project" },
      ByOwner: { key: "owner", sort: "rank" }
    });
    const index = (query: string) => repo["keyCondition"](WebdaQL.parse(query).filter)?.index;
    // Every item with the hash key is in the index without sort key
    assert.strictEqual(index("project = 'p1'"), "ByProject");
    assert.strictEqual(index("project = 'p1' AND createdAt IS NULL"), "ByProject");
    assert.strictEqual(index("project = 'p1' AND other.createdAt > 'a'"), "ByProject");
    // A comparison of the sort key is a key condition of its index
    assert.strictEqual(index("project = 'p1' AND createdAt > 'a'"), "ByDate");
    assert.strictEqual(index("createdAt IS NOT NULL AND project = 'p1'"), "ByDate");
    // No index holds every match: a Scan
    assert.strictEqual(repo["keyCondition"](WebdaQL.parse("owner = 'o1'").filter), undefined);
    assert.strictEqual(index("owner = 'o1' AND rank != 3"), "ByOwner");
    assert.strictEqual(repo["sortsNatively"](WebdaQL.parse("owner = 'o1' ORDER BY rank ASC")), false);
    assert.strictEqual(repo["sortsNatively"](WebdaQL.parse("owner = 'o1' AND rank > 1 ORDER BY rank ASC")), true);
    assert.strictEqual(repo["sortsNatively"](WebdaQL.parse("project = 'p1' ORDER BY createdAt ASC")), false);
  }

  @test
  async valueConformance() {
    await checkIncrements(this.sharedRepository("Test/Increments"), { data: index => ({ uuid: `inc${index}` }) });
    await checkEmptyValues(this.sharedRepository("Test/Empty"), { data: index => ({ uuid: `empty${index}` }) });
  }

  @test
  async upsertAndErrorConformance() {
    await checkUpserts(this.sharedRepository("Test/Upserts"));
    await checkErrors(this.sharedRepository("Test/Errors"), { data: index => ({ uuid: `err${index}` }) });
    // An increment that is not a number is refused before DynamoDB, another error of DynamoDB is not hidden
    const repo = this.sharedRepository("Test/Nulls");
    await repo.create({ uuid: "nulls", score: null, label: "text" });
    await assert.rejects(() => repo.incrementAttributes("nulls", { score: "1" }), NotANumberError);
    await assert.rejects(
      () => repo.incrementAttributes("nulls", { "label.x": 1 }),
      (err: any) => err.name === "ValidationException"
    );
    // The null is replaced by another write once it is read: the increment adds to the number
    const client = repo.client;
    const get = client.get;
    client.get = async (...args: any[]) => {
      client.get = get;
      const read = await get.apply(client, args);
      await repo.patch("nulls", { score: 5 });
      return read;
    };
    await repo.incrementAttributes("nulls", { score: 2 });
    assert.strictEqual((await repo.get("nulls")).score, 7);
    // Increments of a stored null started together: one replaces it, the others add to its number
    await repo.patch("nulls", { score: null, other: null });
    await Promise.all(Array.from({ length: 12 }, () => repo.incrementAttributes("nulls", { score: 1, other: 2 })));
    assert.deepStrictEqual([(await repo.get("nulls")).score, (await repo.get("nulls")).other], [12, 24]);
    // And with a condition that holds
    await repo.patch("nulls", { score: null });
    await Promise.all(
      Array.from({ length: 12 }, () => repo.incrementAttributes("nulls", { score: 1 }, "label", "text"))
    );
    assert.strictEqual((await repo.get("nulls")).score, 12);
    await repo.delete("nulls");
  }

  @test
  async criticalAttributes() {
    await checkCriticalAttributes(
      model => new DynamoRepository(model, ["uuid"], (<any>this.store)._client, "webda-test-users") as any
    );
  }

  @test
  async conditionalWrites() {
    const repo = this.sharedRepository("Test/Conditions");
    await checkConditionalWrites(repo, { data: index => ({ uuid: `cond${index}` }) });
    // A nested field, the condition of an item is its value without a field, its absence with an undefined value
    const at = new Date();
    await repo.create({ uuid: "tags", team: { id: 1 }, tags: ["x", "y"], items: [{ id: "a" }, { id: "b", at }] });
    await repo.patch("tags", { name: "named" }, "team.id", 1);
    await assert.rejects(() => repo.patch("tags", {}, "team.id", 2), UpdateConditionFailError);
    await repo.patch("tags", {}, "team.id", 1);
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
    const stored = await repo.get("tags");
    assert.deepStrictEqual([stored.tags, stored.items, stored.name], [["y"], [], "named"]);
  }

  @test
  async modelIsolation() {
    await checkModelIsolation(this.sharedRepository("Test/Owner"), this.sharedRepository("Test/Other"), {
      data: index => ({ uuid: `iso${index}` })
    });
    await checkSecondKeys(this.sharedRepository("Test/Owner"), this.sharedRepository("Test/Other"), {
      data: index => ({ uuid: `second${index}` })
    });
    const client = (<any>this.store)._client;
    const TableName = "webda-test-users";
    await checkStoredTypes(
      this.sharedRepository("Test/Typed"),
      {
        seed: (_key, Item) => client.put({ TableName, Item }),
        type: async uuid => (await client.get({ TableName, Key: { uuid } })).Item.__type
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
    // Another error of the database is not a refused write
    const failing: any = this.sharedRepository("Test/Failing");
    failing.getClient = () => ({
      delete: async () => {
        throw new Error("Unavailable");
      }
    });
    await assert.rejects(() => failing.delete("x"), /Unavailable/);
    await assert.rejects(() => failing.discardRow("x", null), /Unavailable/);
    // Many subclasses: a condition takes 100 types at most
    const wide = this.sharedRepository("Test/Wide");
    const Wide = wide.getRootModel();
    for (let i = 0; i < 120; i++) {
      Wide.Metadata.Subclasses.push(this.sharedRepository(`Test/Wide${i}`).getRootModel());
    }
    const last = new DynamoRepository(
      Wide.Metadata.Subclasses[119],
      ["uuid"],
      (<any>this.store)._client,
      "webda-test-users"
    );
    await last.create({ uuid: "wide" } as any);
    await wide.patch("wide", { name: "x" });
    await wide.update({ uuid: "wide", name: "y" });
    assert.strictEqual(((await last.get("wide")) as any).name, "y");
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    // Check both the EventRepository returned by the store and the underlying DynamoRepository
    await checkCreateWithoutPrimaryKey([this.store.getRepository(User), this.repo], {
      data: i => ({ displayName: `gen${i}` }),
      readStored: async key =>
        (await (<any>this.repo).client.get({ TableName: this.repo.getTable(), Key: { uuid: key } })).Item
    });
  }

  @test
  async writeConditionOnAbsentField() {
    await this.repo.create({ uuid: "absent", empty: null, sub: {} } as any);
    const patch = (data: any, field: string, expected?: any) => this.repo.patch("absent", data, field as any, expected);
    // Nobody wrote the field yet: a single one of simultaneous writes takes it
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => patch({ sentAt: i + 1 }, "sentAt", undefined))
    );
    const refused = results.filter(r => r.status === "rejected") as PromiseRejectedResult[];
    assert.strictEqual(refused.length, 11);
    refused.forEach(r => assert.ok(r.reason instanceof UpdateConditionFailError, String(r.reason)));
    const { sentAt } = (await this.repo.get("absent")) as any;
    await assert.rejects(() => patch({ sentAt: 20 }, "sentAt", null), UpdateConditionFailError);
    await patch({ sentAt: 20 }, "sentAt", sentAt);
    // A null value, and a nested field, absent then set
    await patch({ empty: 1 }, "empty", undefined);
    await patch({ sub: { at: 1 } }, "sub.at", undefined);
    await assert.rejects(() => patch({ sub: { at: 2 } }, "sub.at", undefined), UpdateConditionFailError);
    await patch({ sub: { at: 2 } }, "sub.at", 1);
    await this.repo.delete("absent", "missing" as any, undefined);
    assert.strictEqual(await this.repo.exists("absent"), false);
  }

  @test
  async crud() {
    // The store is registered as the User repository
    assert.strictEqual((useRepository(User) as any).repository ?? useRepository(User), this.repo);
    const user = await this.repo.create({ uuid: "user1", displayName: "User 1", email: "", locale: undefined } as any);
    assert.strictEqual(user.displayName, "User 1");
    await assert.rejects(() => this.repo.create({ uuid: "user1" } as any), /Already exists: user1/);
    assert.ok(await this.repo.exists("user1"));
    assert.ok(!(await this.repo.exists("user2")));
    let item: any = await this.repo.get("user1");
    assert.ok(item instanceof User);
    assert.strictEqual(item.displayName, "User 1");
    // An empty string is a value
    assert.strictEqual(item.email, "");
    await assert.rejects(() => this.repo.get("user2"), ModelNotFoundError);

    // Patch
    await this.repo.patch("user1", { displayName: "User 1 patched", locale: "fr" } as any);
    item = await this.repo.get("user1");
    assert.strictEqual(item.displayName, "User 1 patched");
    assert.strictEqual(item.locale, "fr");
    // Nothing to patch
    await this.repo.patch("user1", { uuid: "user1" } as any);
    await assert.rejects(() => this.repo.patch("user2", { displayName: "plop" } as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.patch("user1", { displayName: "plop" } as any, "locale" as any, "en"),
      UpdateConditionFailError
    );
    await this.repo.patch("user1", { displayName: "conditional" } as any, "locale" as any, "fr");

    // Update
    await this.repo.update({ uuid: "user1", displayName: "Updated", counter: 1 } as any);
    item = await this.repo.get("user1");
    assert.strictEqual(item.displayName, "Updated");
    assert.strictEqual(item.locale, undefined);
    await assert.rejects(() => this.repo.update({ uuid: "user2" } as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.update({ uuid: "user1" } as any, "displayName" as any, "Other"),
      UpdateConditionFailError
    );

    // Increment
    await this.repo.incrementAttributes("user1", { counter: 2 } as any);
    // DynamoDB requires the parent map to exist for nested paths
    await this.repo.patch("user1", { stats: {} } as any);
    await this.repo.incrementAttributes("user1", ["counter", { property: "stats.views", value: 3 }] as any);
    await this.repo.incrementAttributes("user1", []);
    item = await this.repo.get("user1");
    assert.strictEqual(item.counter, 4);
    assert.strictEqual(item.stats.views, 3);
    await assert.rejects(() => this.repo.incrementAttributes("user2", ["counter"] as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.incrementAttributes("user1", ["counter"] as any, "displayName" as any, "Other"),
      UpdateConditionFailError
    );
    await this.repo.incrementAttributes("user1", ["counter"] as any, "displayName" as any, "Updated");

    // Remove attribute
    await this.repo.removeAttribute("user1", "counter" as any);
    item = await this.repo.get("user1");
    assert.strictEqual(item.counter, undefined);
    await assert.rejects(() => this.repo.removeAttribute("user2", "counter" as any), StoreNotFoundError);
    await assert.rejects(
      () => this.repo.removeAttribute("user1", "displayName" as any, "displayName" as any, "Other"),
      UpdateConditionFailError
    );

    // Collections
    await this.repo.upsertItemToCollection("user1", "idents" as any, { id: "i1", date: new Date(0) } as any);
    await this.repo.upsertItemToCollection("user1", "idents" as any, { id: "i2" } as any);
    await this.repo.upsertItemToCollection("user1", "idents" as any, { id: "i3" } as any, 1, "id", "i2");
    item = await this.repo.get("user1");
    assert.deepStrictEqual(item.idents, [{ id: "i1", date: new Date(0).toISOString() }, { id: "i3" }]);
    await assert.rejects(
      () => this.repo.upsertItemToCollection("user1", "idents" as any, { id: "i4" } as any, 1, "id", "i2"),
      UpdateConditionFailError
    );
    await assert.rejects(
      () => this.repo.upsertItemToCollection("user2", "idents" as any, { id: "i4" } as any),
      StoreNotFoundError
    );
    await assert.rejects(
      () => this.repo.deleteItemFromCollection("user1", "idents" as any, 0, "id", "i3"),
      UpdateConditionFailError
    );
    await this.repo.deleteItemFromCollection("user1", "idents" as any, 0, "id", "i1");
    item = await this.repo.get("user1");
    assert.deepStrictEqual(item.idents, [{ id: "i3" }]);
    await this.repo.deleteItemFromCollection("user1", "idents" as any, 0);
    await assert.rejects(() => this.repo.deleteItemFromCollection("user2", "idents" as any, 0), StoreNotFoundError);

    // Delete
    await assert.rejects(() => this.repo.delete("user1", "displayName" as any, "Other"), UpdateConditionFailError);
    await this.repo.delete("user1", "displayName" as any, "Updated");
    assert.ok(!(await this.repo.exists("user1")));
    // Delete an unknown item is a noop
    await this.repo.delete("user1");
    // Create without saving
    const unsaved = await this.repo.create({ uuid: "unsaved" } as any, false);
    assert.strictEqual(unsaved.getUUID(), "unsaved");
    assert.ok(!(await this.repo.exists("unsaved")));
  }

  @test
  async queryIsNull() {
    await this.repo.create({ uuid: "set", displayName: "Set" } as any);
    const client = (<any>this.repo).client;
    const TableName = this.repo.getTable();
    const stored = (await client.get({ TableName, Key: { uuid: "set" } })).Item;
    // Same item without the attribute and with a NULL typed attribute, written raw
    const { displayName: _, ...missing } = stored;
    await client.put({ TableName, Item: { ...missing, uuid: "missing" } });
    await client.put({ TableName, Item: { ...stored, uuid: "null", displayName: null } });
    const uuids = async (query: string) => (await this.repo.query(query)).results.map(r => r.getUUID()).sort();
    assert.deepStrictEqual(await uuids("displayName IS NULL"), ["missing", "null"]);
    assert.deepStrictEqual(await uuids("displayName IS NOT NULL"), ["set"]);
    // On the hash key (Query) with a filter
    assert.deepStrictEqual(await uuids('uuid = "null" AND displayName IS NULL'), ["null"]);
    assert.deepStrictEqual(await uuids('uuid = "null" AND displayName IS NOT NULL'), []);
  }

  @test
  async queryScan() {
    await Promise.all(
      [...Array(20).keys()].map(i =>
        this.repo.create({
          uuid: `user${i}`,
          displayName: `User ${i}`,
          order: i,
          state: ["CA", "OR", "NY", "FL"][i % 4],
          states: [["CA", "OR", "NY", "FL"][i % 4]],
          team: { id: i % 5 }
        } as any)
      )
    );
    const queries = {
      'state = "CA"': 5,
      "team.id > 3": 4,
      'state IN ["CA", "NY"]': 10,
      'state != "CA"': 15,
      'missing != "CA"': 0,
      'states CONTAINS "OR"': 5,
      'displayName LIKE "User 1%"': 11,
      'state = "CA" AND displayName LIKE "User 1%"': 2,
      'uuid = "user3"': 1,
      'uuid = "user3" AND order > 5': 0,
      "TRUE AND order < 3": 3,
      'state = "CA" AND FALSE': 0,
      "": 20
    };
    for (const query in queries) {
      assert.strictEqual((await this.repo.query(query)).results.length, queries[query], `Query: ${query}`);
    }
    // Pagination: the scanPage limit is not used for queries but the LIMIT is
    let res = await this.repo.query("LIMIT 7");
    assert.strictEqual(res.results.length, 7);
    assert.notStrictEqual(res.continuationToken, undefined);
    const seen = new Set(res.results.map(r => r.getUUID()));
    res = await this.repo.query(`LIMIT 20 OFFSET "${res.continuationToken}"`);
    assert.strictEqual(res.results.length, 13);
    assert.strictEqual(res.continuationToken, undefined);
    res.results.forEach(r => seen.add(r.getUUID()));
    assert.strictEqual(seen.size, 20);
    // Residual filter with pagination
    res = await this.repo.query('displayName LIKE "User 1%" LIMIT 5');
    assert.strictEqual(res.results.length, 5);
    // Iterate
    let count = 0;
    for await (const _item of this.repo.iterate('state = "CA"')) {
      count++;
    }
    assert.strictEqual(count, 5);
    count = 0;
    for await (const _item of this.repo.iterate("LIMIT 3")) {
      count++;
    }
    assert.strictEqual(count, 20);
  }

  @test
  async queryIndex() {
    const store = await this.getStore("webda-test-query", {
      globalIndexes: {
        States: {
          key: "state",
          sort: "order"
        }
      }
    });
    await store.__clean();
    const repo = this.getRepository(store);
    await Promise.all(
      [...Array(40).keys()].map(i =>
        repo.create({
          uuid: `q${i}`,
          order: i,
          state: ["CA", "OR", "NY", "FL"][i % 4],
          team: { id: i % 5 }
        } as any)
      )
    );
    // IS NULL / IS NOT NULL on the sort key cannot be a key condition: filtered in memory
    assert.strictEqual((await repo.query('state = "CA" AND order IS NOT NULL')).results.length, 10);
    assert.strictEqual((await repo.query('state = "CA" AND order IS NULL')).results.length, 0);
    let res = await repo.query('state = "CA" AND order < 20 ORDER BY order DESC');
    assert.deepStrictEqual(
      res.results.map((r: any) => r.order),
      [16, 12, 8, 4, 0]
    );
    res = await repo.query('state = "CA" AND order < 20 ORDER BY order ASC');
    assert.strictEqual((res.results[0] as any).order, 0);
    res = await repo.query('state = "CA" AND team.id = 0');
    assert.deepStrictEqual(
      res.results.map((r: any) => r.order).sort((a, b) => a - b),
      [0, 20]
    );
    // IN is not usable on a sort key condition
    res = await repo.query('state = "CA" AND order IN [4, 8]');
    assert.strictEqual(res.results.length, 2);
    // Pagination on a query
    res = await repo.query('state = "OR" LIMIT 4');
    assert.strictEqual(res.results.length, 4);
    res = await repo.query(`state = "OR" LIMIT 10 OFFSET "${res.continuationToken}"`);
    assert.strictEqual(res.results.length, 6);
    // More than 100 values in IN are filtered after
    const set = ["CA"];
    for (let i = 1; i < 150; i++) {
      set.push(i.toString(16));
    }
    assert.strictEqual((await repo.query(`state IN [${set.map(e => `"${e}"`).join(",")}]`)).results.length, 10);
  }

  @test
  async queryOrderWithoutIndex() {
    const store = await this.getStore("webda-test-query", {
      globalIndexes: { States: { key: "state", sort: "order" } }
    });
    await store.__clean();
    const repo = this.getRepository(store);
    await Promise.all(
      [...Array(40).keys()].map(i =>
        repo.create({
          uuid: `q${String(i).padStart(2, "0")}`,
          order: i,
          state: ["CA", "OR", "NY", "FL"][i % 4],
          team: { id: i % 5 },
          tags: [`t${i % 3}`],
          label: `t${i % 3}`
        } as any)
      )
    );
    const orders = async (query: string) => (await repo.query(query)).results.map((r: any) => r.order);
    const client = repo["client"];
    const requests: string[] = [];
    const { scan, query } = client;
    client.scan = (...args: any[]) => (requests.push("scan"), scan.call(client, ...args));
    client.query = (...args: any[]) => (requests.push("query"), query.call(client, ...args));
    try {
      // The sort key of the index, alone: DynamoDB sorts
      assert.deepStrictEqual(await orders('state = "CA" AND order >= 28 ORDER BY order DESC'), [36, 32, 28]);
      assert.deepStrictEqual(requests, ["query"]);
      // An IN is a Scan: the matches are sorted here, none is skipped
      assert.deepStrictEqual(await orders('state IN ["CA", "OR"] AND order > 30 ORDER BY order ASC'), [32, 33, 36, 37]);
      // Another attribute than the sort key, then the key
      assert.deepStrictEqual(await orders('state = "CA" AND order < 24 ORDER BY team.id DESC'), [4, 8, 12, 16, 0, 20]);
      // More than the sort key
      assert.deepStrictEqual(
        await orders('state = "CA" AND order < 24 ORDER BY order DESC, team.id ASC'),
        [20, 16, 12, 8, 4, 0]
      );
      // The pages of a query sorted here count its results
      const first = await repo.query("order < 5 ORDER BY order DESC LIMIT 2");
      assert.strictEqual(first.continuationToken, "2");
      assert.deepStrictEqual(await orders(`order < 5 ORDER BY order DESC LIMIT 2 OFFSET "2"`), [2, 1]);
      await assert.rejects(() => repo.query(`order < 5 ORDER BY order DESC OFFSET "abc"`), InvalidPageTokenError);
      // A client query is refused when it would sort more than its budget reads
      await assert.rejects(
        () =>
          runWithScanBudget(new ScanBudget({ maxItems: 10, maxTime: 60_000 }), () => repo.query("ORDER BY order ASC")),
        /ORDER BY on more than 10 objects/
      );
      const budget = new ScanBudget({ maxItems: 100, maxTime: 60_000 });
      assert.strictEqual(
        (await runWithScanBudget(budget, () => repo.query("ORDER BY order ASC LIMIT 3"))).results.length,
        3
      );

      // A token that is not one of this store
      for (const token of ["abc", Buffer.from("[1]").toString("base64"), Buffer.from("null").toString("base64")]) {
        await assert.rejects(() => repo.query(`LIMIT 2 OFFSET "${token}"`), InvalidPageTokenError);
      }
      // CONTAINS is for the items of a list, not for a part of a text
      assert.strictEqual((await repo.query('label CONTAINS "t"')).results.length, 0);
      assert.strictEqual((await repo.query('tags CONTAINS "t1"')).results.length, 13);
      // Other conditions on a key of the request
      assert.deepStrictEqual(await orders('uuid = "q03" AND uuid != "q04"'), [3]);
      assert.deepStrictEqual(await orders('uuid = "q03" AND uuid != "q03"'), []);
      assert.deepStrictEqual(await orders('state = "CA" AND state != "OR" AND order = 4'), [4]);
      assert.deepStrictEqual(await orders('state = "CA" AND order > 30 AND order < 36'), [32]);
      assert.deepStrictEqual(await orders('state = "CA" AND order != 0 AND order <= 4'), [4]);
      assert.deepStrictEqual(await orders('state = "CA" AND order CONTAINS "4"'), []);
      // The name of an attribute every object has by its prototype
      assert.deepStrictEqual(await orders('constructor = "x"'), []);
      // A key is never an empty string
      assert.deepStrictEqual(await orders('state = ""'), []);
      assert.deepStrictEqual(await orders('uuid = ""'), []);
    } finally {
      client.scan = scan;
      client.query = query;
    }

    // An empty string is not a value of the key of an index: the attribute is not stored
    await repo.create({ uuid: "empty", state: "", order: 99, label: "" } as any);
    let item: any = await repo.get("empty");
    assert.deepStrictEqual([item.state, item.label], [undefined, ""]);
    await repo.patch("empty", { state: "CA" } as any);
    assert.deepStrictEqual(await orders('state = "CA" AND order = 99'), [99]);
    await repo.patch("empty", { state: "", label: "" } as any);
    item = await repo.get("empty");
    assert.deepStrictEqual([item.state, item.label], [undefined, ""]);
    assert.deepStrictEqual(await orders('state = "CA" AND order = 99'), []);
  }

  @test
  async findBooleanConstants() {
    const calls = [];
    const scan = this.repo["client"].scan;
    this.repo["client"].scan = (...args) => {
      calls.push(args);
      return scan.call(this.repo["client"], ...args);
    };
    try {
      // FALSE matches nothing, whether alone or merged inside an AND, without calling DynamoDB
      for (const q of ["FALSE", 'state = "CA" AND FALSE']) {
        const filter =
          q === "FALSE"
            ? new WebdaQL.BooleanExpression(false)
            : new WebdaQL.QueryValidator('state = "CA"').merge("FALSE").getExpression();
        const res = await this.repo.find({ filter, limit: 1000 } as any);
        assert.deepStrictEqual(res.results, []);
      }
      assert.strictEqual(calls.length, 0);
    } finally {
      this.repo["client"].scan = scan;
    }
  }

  @test
  async dateHandling() {
    const date = new Date();
    await this.repo.create({
      uuid: "testUpdate",
      subobject: {
        empty: "",
        t: {
          plop: ""
        },
        date
      }
    } as any);
    const user: any = await this.repo.get("testUpdate");
    assert.strictEqual(user.subobject.date, date.toISOString());
    assert.deepStrictEqual(user.subobject.t, { plop: "" });
    assert.strictEqual(user.subobject.empty, "");
  }

  @test
  bodyCleaning() {
    const clean = cleanObject({
      arr: [
        {
          value: "",
          test: "oki"
        },
        {
          value: ""
        },
        {
          value: "Test"
        }
      ],
      sub: {
        value: ""
      },
      fct: () => {},
      undef: undefined,
      list: ["a", undefined, "", () => {}, "b"],
      date: new Date(0),
      nested: { toJSON: () => ({ json: true }) }
    });
    assert.strictEqual(clean.sub.value, "");
    assert.strictEqual(clean.arr instanceof Array, true);
    assert.strictEqual(clean.arr[0].value, "");
    assert.strictEqual(clean.arr[1].value, "");
    assert.strictEqual(clean.arr[2].value, "Test");
    // What a list cannot hold leaves a null: the items after it keep their index
    assert.deepStrictEqual(clean.list, ["a", null, "", null, "b"]);
    assert.ok(!("fct" in clean));
    assert.ok(!("undef" in clean));
    assert.strictEqual(clean.date, new Date(0).toISOString());
    assert.deepStrictEqual(clean.nested, { json: true });
    assert.strictEqual(cleanObject(null), null);
  }

  @test
  ARNPolicy() {
    this.store.getParameters().region = "eu-west-1";
    assert.strictEqual(
      this.store.getARNPolicy("666").Resource[0],
      "arn:aws:dynamodb:eu-west-1:666:table/webda-test-users"
    );
    this.store.getParameters().region = undefined;
    this.store.getParameters().tables = { "Webda/Other": "other-table" };
    assert.deepStrictEqual(this.store.getARNPolicy("777").Resource, [
      "arn:aws:dynamodb:us-east-1:777:table/webda-test-users",
      "arn:aws:dynamodb:us-east-1:777:table/other-table"
    ]);
    assert.deepStrictEqual(this.store.getCloudFormation({ getDefaultTags: tags => tags ?? [] }), {
      UsersDynamoTable: {
        Type: "AWS::DynamoDB::Table",
        Properties: {
          BillingMode: "PAY_PER_REQUEST",
          TableName: "webda-test-users",
          KeySchema: [{ KeyType: "HASH", AttributeName: "uuid" }],
          AttributeDefinitions: [{ AttributeName: "uuid", AttributeType: "S" }],
          Tags: []
        }
      }
    });
    this.store.getParameters().CloudFormationSkip = true;
    assert.deepStrictEqual(this.store.getCloudFormation(undefined), {});
  }

  @test
  async tables() {
    const store = await this.getStore("webda-test-other", { tables: { "Webda/User": "webda-test-users" } });
    assert.strictEqual(store.resolveTable(User), "webda-test-users");
    assert.strictEqual(this.getRepository(store).getTable(), "webda-test-users");
  }

  @test
  params() {
    assert.throws(() => new DynamoStoreParameters().load({}), /Need to define a table at least/);
  }

  @test
  async errors() {
    const client = this.repo["client"];
    const faulty = async () => {
      throw new Error("Unknown");
    };
    const originals = {};
    for (const method of ["update", "delete", "put"]) {
      originals[method] = client[method];
      client[method] = faulty;
    }
    try {
      await assert.rejects(() => this.repo.removeAttribute("plop", "test" as any), /Unknown/);
      await assert.rejects(() => this.repo.deleteItemFromCollection("plop", "test" as any, 1, "plop", 2), /Unknown/);
      await assert.rejects(() => this.repo.upsertItemToCollection("plop", "test" as any, "plop" as any), /Unknown/);
      await assert.rejects(
        () => this.repo.upsertItemToCollection("plop", "test" as any, "plop" as any, -1),
        /Invalid collection index/
      );
      await assert.rejects(
        () => this.repo.deleteItemFromCollection("plop", "test" as any, -1),
        /Invalid collection index/
      );
      await assert.rejects(() => this.repo.delete("plop"), /Unknown/);
      await assert.rejects(() => this.repo.patch("plop", { t: "l" } as any), /Unknown/);
      await assert.rejects(() => this.repo.update(new User({ uuid: "plop" } as any) as any), /Unknown/);
      await assert.rejects(() => this.repo.create({ uuid: "plop" } as any), /Unknown/);
      await assert.rejects(() => this.repo.incrementAttributes("plop", ["t"] as any), /Unknown/);
    } finally {
      Object.assign(client, originals);
    }
  }

  @test
  async compareAndSetIsOneConditionalUpdate() {
    const calls: any[] = [];
    let fails = false;
    const update = this.stub((this.repo as any).client, "update").callsFake(async (params: any) => {
      calls.push(params);
      if (fails) throw new Error("Unavailable");
      return {};
    });
    assert.strictEqual(await this.repo.compareAndSet("k", ["a", 0, "b.c"], "old", "new"), true);
    assert.strictEqual(calls[0].UpdateExpression, "SET #p0[0].#p2 = :value");
    assert.ok(calls[0].ConditionExpression.startsWith("#p0[0].#p2 = :expected AND (#type IN ("));
    assert.deepStrictEqual(calls[0].ExpressionAttributeNames, { "#p0": "a", "#p2": "b.c", "#type": "__type" });
    const { ":value": value, ":expected": expected } = calls[0].ExpressionAttributeValues;
    assert.deepStrictEqual([value, expected], ["new", "old"]);
    fails = true;
    await assert.rejects(() => this.repo.compareAndSet("k", ["a"], "old", "new"), /Unavailable/);
    update.restore();
  }

  @test
  async copyTable() {
    const mock = mockClient(DynamoDBClient);
    try {
      mock.on(DescribeTableCommand).resolves({
        Table: {
          ItemCount: 50
        }
      });
      const results = [];
      const output = new WorkerOutput();
      for (let i = 0; i < 50; i++) {
        results.push({ uuid: { S: `Title ${i}` } });
      }
      mock.on(ScanCommand).callsFake(async p => {
        const offset = p.ExclusiveStartKey ? parseInt(p.ExclusiveStartKey.offset.N) : 0;
        return {
          Items: results.slice(offset, offset + 35),
          LastEvaluatedKey: offset + 35 < results.length ? { offset: { N: (offset + 35).toString() } } : undefined
        };
      });
      mock.on(BatchWriteItemCommand).resolves({});
      await new AWSCommands("AWSCommands", {} as any).copyTable("table1", "table2");
      await DynamoStore.copyTable(output, "table1", "table2");
      // Pages of 35 + 15 items written in batches of 25: 3 batches per copy
      assert.strictEqual(mock.commandCalls(BatchWriteItemCommand).length, 6);
      assert.strictEqual(mock.commandCalls(BatchWriteItemCommand)[0].args[0].input.RequestItems["table2"].length, 25);
    } finally {
      mock.restore();
    }
  }
}
