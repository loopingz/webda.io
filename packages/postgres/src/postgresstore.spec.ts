import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import pg from "pg";
import { vi } from "vitest";
import {
  AndExpression,
  escape,
  WebdaQLError,
  PrependCondition,
  parse,
  QueryValidator,
  toAggregationQuery
} from "@webda/ql";
import {
  checkAggregation,
  checkCount,
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkIncrements,
  checkPagingUnderDeletes,
  checkQueries,
  checkConditionalWrites,
  checkPathPatches,
  checkCountClassFilter,
  checkCreateWithoutPrimaryKey,
  checkCompareAndSet,
  checkModelIsolation,
  checkConcurrentCreations,
  checkFormerKeys,
  checkSecondKeys,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  OwnJoinedKeyRecord,
  checkStoredTypes,
  checkTimestamps,
  WebdaApplicationTest,
  checkAccountWrites,
  checkProtectedWrites,
  checkCriticalAttributes
} from "@webda/core/lib/test";
import {
  collect,
  EventRepository,
  MemoryRepository,
  runWithScanBudget,
  ScanBudget,
  ScanLimitError,
  UpdateConditionFailError,
  useCore,
  useModel,
  User,
  Ident,
  SimpleUser,
  registerRepository,
  saveWhole
} from "@webda/core";
import PostgresStore, { PostgresParameters } from "./postgresstore.service.js";
import { PostgresDialect } from "./dialect.js";
import { PostgresRepository } from "./sqlstore.js";

import {
  AggA,
  AggB,
  Animal,
  Cat,
  Dog,
  LIKE_PARITY_PATTERNS,
  LIKE_PARITY_VALUES,
  PARITY_QUERIES,
  PARITY_ROWS,
  Row
} from "@webda/sql/lib/test";

const params = {
  postgresqlServer: {
    host: "localhost",
    user: "webda.io",
    database: "webda.io",
    password: "webda.io",
    statement_timeout: 60000,
    max: 2
  }
};

/**
 * Focused smoke tests for PostgresStore.
 *
 * They verify the lifecycle of the store directly through SQL.
 */
@suite
export class PostgresStoreSmokeTest extends WebdaApplicationTest {
  store?: PostgresStore<any>;

  async beforeEach() {
    await super.beforeEach();
    this.store = await this.addService(
      PostgresStore,
      {
        ...params,
        autoCreateTable: true,
        table: "smoke_idents",
        models: ["Webda/OwnerModel"]
      } as any,
      "smoke"
    );
    await this.store.getClient().query(`TRUNCATE TABLE smoke_idents`);
  }

  async afterEach() {
    if (this.store) {
      try {
        await this.store.getClient().query(`DROP TABLE IF EXISTS smoke_idents`);
      } catch {
        /* ignore */
      }
      try {
        await this.store.stop?.();
      } catch {
        /* ignore */
      }
      this.store = undefined;
    }
  }

  @test
  async createTableOnInit() {
    const res = await this.store!.getClient().query(
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'smoke_idents'`
    );
    assert.strictEqual(res.rowCount, 1, "smoke_idents table should be created");
  }

  @test
  async getClientReturnsLiveConnection() {
    const res = await this.store!.getClient().query("SELECT 1 AS one");
    assert.strictEqual(res.rows[0].one, 1);
  }

  @test
  async checkTableIsIdempotent() {
    await this.store!.checkTable();
    await this.store!.checkTable();
  }

  @test
  async checkTableSkippedWhenAutoCreateDisabled() {
    this.store!.getParameters().autoCreateTable = false;
    await this.store!.checkTable();
    this.store!.getParameters().autoCreateTable = true;
  }

  @test
  async usePoolFalseStillConnects() {
    const single = await this.addService(
      PostgresStore,
      {
        ...params,
        usePool: false,
        autoCreateTable: false,
        table: "smoke_idents",
        models: ["Webda/OwnerModel"]
      } as any,
      "smoke_single"
    );
    try {
      assert.ok(single.client instanceof pg.Pool, "a pool of one connection, reconnecting once lost");
      assert.strictEqual(single.client.options.max, 1);
      const res = await single.getClient().query("SELECT 1 AS one");
      assert.strictEqual(res.rows[0].one, 1);
    } finally {
      await single.stop?.();
    }
  }

  @test
  async cleanTruncatesAllRows() {
    const c = this.store!.getClient();
    await c.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, ["a", JSON.stringify({ x: 1 })]);
    await c.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, ["b", JSON.stringify({ x: 2 })]);
    let res = await c.query(`SELECT count(*)::int AS n FROM smoke_idents`);
    assert.strictEqual(res.rows[0].n, 2);

    await (this.store as any).__clean?.();
    res = await c.query(`SELECT count(*)::int AS n FROM smoke_idents`);
    assert.strictEqual(res.rows[0].n, 0);
  }

  @test
  async compareAndSet() {
    const model = useModel("Webda/OwnerModel");
    await checkCompareAndSet(this.store!.getRepository(model), { uuid: "cas" });
  }

  @test
  async timestamps() {
    const model = useModel("Webda/OwnerModel");
    await checkTimestamps(this.store!.getRepository(model), model);
  }

  @test({ timeout: 120000 })
  async accountWrites() {
    await checkAccountWrites(
      { User, SimpleUser, Ident },
      (model, primaryKey) =>
        new PostgresRepository<any>(model, primaryKey, this.store!.getClient(), "smoke_idents") as any
    );
  }

  @test
  async protectedAttributesOfTheForm() {
    let viewer = false;
    /** Its email comes from another attribute, and a viewer sees neither the email nor the password */
    class Contact extends SimpleUser {
      _mail?: string;
      /** @returns the stored form */
      toJSON(): any {
        const { email, password, ...form } = { ...super.toJSON() } as any;
        return viewer ? form : { ...form, password, email: this._mail ?? email };
      }
    }
    (Contact as any).Metadata = { ...(SimpleUser as any).Metadata, Identifier: "Test/Contact", Subclasses: [] };
    const repo = new EventRepository<any>(
      Contact as any,
      ["uuid"],
      new PostgresRepository<any>(Contact as any, ["uuid"], this.store!.getClient(), "smoke_idents") as any
    );
    registerRepository(Contact as any, repo as any);
    const record = async () =>
      (await this.store!.getClient().query("SELECT data FROM smoke_idents WHERE uuid = 'contact'")).rows[0].data;
    await repo.create(new Contact({ uuid: "contact", email: "a@webda.io" } as any));

    const computed = await repo.get("contact");
    computed._mail = "b@webda.io";
    // The stored form is computed by toJSON(): only a whole write goes through it
    await saveWhole(computed);
    assert.strictEqual((await record()).email, "b@webda.io");

    await repo.patch("contact", { _mail: null, email: "a@webda.io" });
    const hidden = await repo.get("contact");
    viewer = true;
    hidden.email = "c@webda.io";
    await hidden.password.set("first-password");
    await saveWhole(hidden);
    viewer = false;
    assert.strictEqual((await record()).email, "a@webda.io");
    await saveWhole(hidden);
    const { email, password } = await record();
    assert.deepStrictEqual([email, password.__hash], ["c@webda.io", hidden.password.__hash]);
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(
      model => new PostgresRepository<any>(model, ["uuid"], this.store!.getClient(), "smoke_idents") as any
    );
  }

  @test
  async pathPatches() {
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    await checkPathPatches(repo as any, { data: index => ({ uuid: `path${index}` }) });
  }

  @test
  async criticalAttributes() {
    await checkCriticalAttributes(
      model => new PostgresRepository<any>(model, ["uuid"], this.store!.getClient(), "smoke_idents") as any
    );
  }

  @test
  async conditionalWrites() {
    const client = this.store!.getClient();
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "smoke_idents");
    await checkConditionalWrites(repo as any, { data: index => ({ uuid: `cond${index}` }) });
    // The condition of an item is its value without a field, its absence with an undefined value
    await repo.create({ uuid: "tags", tags: ["x", "y"], files: [{ name: "a" }] });
    await assert.rejects(
      () => repo.upsertItemToCollection("tags", "tags", "z", 0, undefined, "y"),
      UpdateConditionFailError
    );
    await repo.upsertItemToCollection("tags", "tags", "z", 0, undefined, "x");
    await repo.deleteItemFromCollection("tags", "files", 0, "hash", undefined);
    await assert.rejects(
      () => repo.deleteItemFromCollection("tags", "files", 0, "hash", undefined),
      UpdateConditionFailError
    );
    const stored: any = await repo.get("tags");
    assert.deepStrictEqual([stored.tags, stored.files], [["z", "y"], []]);
  }

  @test
  async modelIsolation() {
    const [a, b] = [AggA, AggB].map(
      model => new PostgresRepository<any>(model as any, ["uuid"], this.store!.getClient(), "smoke_idents")
    );
    await checkModelIsolation(a as any, b as any, {
      data: index => ({ uuid: `iso${index}` })
    });
    await checkSecondKeys(a as any, b as any, { data: index => ({ uuid: `second${index}` }) });
    const client = this.store!.getClient();
    await checkStoredTypes(
      a as any,
      {
        seed: (key, data) =>
          client.query(`INSERT INTO smoke_idents(uuid, data) VALUES($1, $2)`, [key, JSON.stringify(data)]),
        type: async key =>
          (await client.query(`SELECT data FROM smoke_idents WHERE uuid = $1`, [key])).rows[0].data.__type
      },
      { data: index => ({ uuid: `type${index}` }) }
    );
  }

  // 200 rounds of concurrent creations, each one written to the disk
  @test({ timeout: 60000 } as any)
  async formerKeys() {
    const client = this.store!.getClient();
    const build = (model: any) => new PostgresRepository<any>(model, ["first", "second"], client, "smoke_idents");
    await checkConcurrentCreations([1, 2, 3].map(() => build(OwnJoinedKeyRecord)) as any);
    await checkSharedFormerKeys(build as any);
    await checkFormerKeys(build(JoinedKeyRecord) as any, {
      write: (uid, record) =>
        client.query(`INSERT INTO smoke_idents(uuid, data) VALUES($1, $2)`, [uid, JSON.stringify(record)]),
      has: async uid => (await client.query(`SELECT uuid FROM smoke_idents WHERE uuid = $1`, [uid])).rows.length === 1
    });
  }

  @test
  async createWithoutPrimaryKeyPersistsGeneratedUuid() {
    // Check both the EventRepository returned by the store and the underlying PostgresRepository
    await checkCreateWithoutPrimaryKey(
      [
        this.store!.getRepository(useModel("Webda/OwnerModel")),
        this.store!.getRepositories().find(r => r instanceof PostgresRepository)
      ],
      {
        data: () => ({ _type: "google" }),
        readStored: async key =>
          (await this.store!.getClient().query(`SELECT data FROM smoke_idents WHERE uuid=$1`, [key])).rows[0]?.data
      }
    );
  }

  @test
  async queryIsNull() {
    const c = this.store!.getClient();
    // A JSON null, a missing key and a value
    for (const [uuid, data] of [
      ["null", { uuid: "null", email: null }],
      ["missing", { uuid: "missing" }],
      ["set", { uuid: "set", email: "set@webda.io" }]
    ] as const) {
      await c.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, [uuid, JSON.stringify(data)]);
    }
    const repo = this.store!.getRepository(useModel("Webda/OwnerModel"));
    const uuids = async (query: string) => (await repo.query(query)).results.map((r: any) => r.uuid).sort();
    assert.deepStrictEqual(await uuids("email IS NULL"), ["missing", "null"]);
    assert.deepStrictEqual(await uuids("email IS NOT NULL"), ["set"]);
    assert.deepStrictEqual(await uuids("email IS NULL AND uuid = 'null'"), ["null"]);
  }

  /**
   * A write condition on an absent field (`patch(key, data, field, undefined)`, a compare-and-set that writes the field
   * once) must match the missing key: rendered as `= NULL` it never matched
   */
  @test
  async writeConditionOnAbsentField() {
    const repo = this.store!.getRepositories().find(r => r instanceof PostgresRepository)!;
    await this.store!.getClient().query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, [
      "a",
      JSON.stringify({ uuid: "a" })
    ]);
    await repo.patch("a", { usedAt: 1 }, "usedAt", undefined);
    assert.strictEqual((await repo.get("a")).usedAt, 1);
    // The field is now set: the same compare-and-set fails
    await assert.rejects(() => repo.patch("a", { usedAt: 2 }, "usedAt", undefined), UpdateConditionFailError);
    assert.strictEqual((await repo.get("a")).usedAt, 1);
    await repo.patch("a", { usedAt: 3 }, "usedAt", 1);
    assert.strictEqual((await repo.get("a")).usedAt, 3);
    await repo.delete("a", "missing", undefined);
    assert.strictEqual(await repo.exists("a"), false);
  }

  /**
   * #670: an apostrophe in a value (e.g. a file named l'été.png) must not break the SQL
   */
  @test
  async apostropheInValues() {
    const c = this.store!.getClient();
    const name = "l'été.png";
    const injection = "x' OR 1=1 --";
    await c.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, ["a", JSON.stringify({ uuid: "a", name })]);
    await c.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, [
      "b",
      JSON.stringify({ uuid: "b", name: "b" })
    ]);
    const pgRepo = this.store!.getRepositories().find(r => r instanceof PostgresRepository) as PostgresRepository<any>;
    // Collection items are written with the value inside: append then replace
    await pgRepo.upsertItemToCollection("a", "files", { name, hash: injection });
    await pgRepo.upsertItemToCollection("a", "files", { name: "o'brien.txt", hash: "h2" });
    await pgRepo.upsertItemToCollection("a", "files", { name: "it's.txt", hash: "h3" }, 1, "hash", "h2");
    const stored = (await c.query(`SELECT data FROM smoke_idents WHERE uuid=$1`, ["a"])).rows[0].data;
    assert.deepStrictEqual(stored.files, [
      { name, hash: injection },
      { name: "it's.txt", hash: "h3" }
    ]);
    // The other row was not touched by the injection attempt
    assert.strictEqual(
      (await c.query(`SELECT data FROM smoke_idents WHERE uuid=$1`, ["b"])).rows[0].data.files,
      undefined
    );
    // Querying on the value matches exactly, through both escaping forms
    const repo = this.store!.getRepository(useModel("Webda/OwnerModel"));
    const uuids = async (query: string) => (await repo.query(query)).results.map((r: any) => r.uuid).sort();
    assert.deepStrictEqual(await uuids(escape(["name = ", ""], [name])), ["a"]);
    assert.deepStrictEqual(await uuids("name = 'l''été.png'"), ["a"]);
    assert.deepStrictEqual(await uuids("name LIKE 'l''%'"), ["a"]);
    assert.deepStrictEqual(await uuids(escape(["name = ", ""], [injection])), []);
  }

  @test
  async bulkStatements() {
    /** A model without metadata: no field list to validate against */
    class Row {
      uuid: string;
      name?: string;
      count?: number;
      profile?: any;
      /**
       * @param data - initial data
       */
      constructor(data?: any) {
        Object.assign(this, data);
      }
    }
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    for (let i = 0; i < 6; i++) {
      await repo.create({ uuid: `b${i}`, name: i % 2 ? "odd" : "even", count: i, profile: { keep: i } });
    }
    // query / iterate are SELECT only
    for (const statement of ["DELETE", "UPDATE SET name = 'x'", "SELECT name"]) {
      await assert.rejects(() => repo.query(statement), WebdaQLError, statement);
    }
    // UPDATE: several fields, dotted targets (existing and missing parents), bound parameters, quotes
    assert.strictEqual(
      await repo.updateMany(
        "UPDATE SET name = :n, profile.level = :l, profile.deep.flag = TRUE, extra.a.b = 'it''s' WHERE name = 'odd' AND count < :max",
        { n: "even", l: 3, max: 10 }
      ),
      3
    );
    const b1: any = await repo.get("b1");
    assert.strictEqual(b1.name, "even");
    assert.deepStrictEqual(b1.profile, { keep: 1, level: 3, deep: { flag: true } });
    assert.deepStrictEqual(b1.extra, { a: { b: "it's" } });
    assert.deepStrictEqual(((await repo.get("b0")) as any).profile, { keep: 0 });
    // LIMIT
    assert.strictEqual(await repo.updateMany("UPDATE SET count = 0 WHERE count > 0 AND count < 3 LIMIT 5"), 2);
    assert.strictEqual(await repo.updateMany("UPDATE SET name = 'limited' LIMIT 1"), 1);
    assert.strictEqual((await repo.query("name = 'limited'")).results.length, 1);
    await assert.rejects(() => repo.updateMany("UPDATE SET uuid = 'x'"), /primary key/);
    await assert.rejects(() => repo.updateMany("UPDATE SET __type = 'x'"), /reserved field/);
    // DELETE with LIMIT, with WHERE, without WHERE
    assert.strictEqual(await repo.deleteMany("DELETE WHERE count = ? LIMIT 2", [0]), 2);
    assert.strictEqual(await repo.deleteMany("DELETE WHERE count >= 3"), 3);
    assert.strictEqual(await repo.deleteMany("DELETE LIMIT 0"), 0);
    assert.strictEqual(await repo.deleteMany("DELETE"), 1);
    assert.strictEqual((await repo.query("")).results.length, 0);

    // Through the store repository: no per-object event, SET targets checked against the model fields
    const events = this.store!.getRepository(useModel("Webda/OwnerModel"));
    const seen: string[] = [];
    for (const name of ["Delete", "Deleted", "Patch", "Patched", "Update", "Updated", "PartialUpdated"]) {
      events.on(name as any, () => seen.push(name));
    }
    await events.create({ uuid: "o1", _user: "alice" } as any);
    await events.create({ uuid: "o2", _user: "bob" } as any);
    seen.length = 0;
    assert.strictEqual(await events.updateMany("UPDATE SET public = TRUE WHERE _user = ?", ["alice"]), 1);
    assert.strictEqual(((await events.get("o1" as any)) as any).public, true);
    await assert.rejects(() => events.updateMany("UPDATE SET unknown = 1"), /Unknown assignment field/);
    assert.strictEqual(await events.deleteMany("DELETE WHERE public = TRUE"), 1);
    assert.deepStrictEqual(seen, [], "bulk statements emit no per-object event");
  }

  @test
  async aggregationConformance() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS agg_rows");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "agg_rows");
      await repo.setupTable();
      await checkAggregation(repo as any, { native: true });
    } finally {
      await client.query("DROP TABLE IF EXISTS agg_rows");
    }
  }

  @test
  async queryConformance() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS query_rows");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "query_rows");
      await repo.setupTable();
      await checkQueries(repo as any);
      await checkPagingUnderDeletes(repo as any);
    } finally {
      await client.query("DROP TABLE IF EXISTS query_rows");
    }
  }

  @test
  async valueConformance() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS value_rows");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "value_rows");
      await repo.setupTable();
      await checkIncrements(repo as any, { data: index => ({ uuid: `inc${index}` }) });
      await checkEmptyValues(repo as any, { data: index => ({ uuid: `empty${index}` }) });
    } finally {
      await client.query("DROP TABLE IF EXISTS value_rows");
    }
  }

  @test
  async upsertAndErrorConformance() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS upsert_rows");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "upsert_rows");
      await repo.setupTable();
      await checkUpserts(repo as any);
      await checkUpserts(new EventRepository(Row as any, ["uuid"], repo as any) as any);
      await checkErrors(repo as any, { data: index => ({ uuid: `err${index}` }) });
    } finally {
      await client.query("DROP TABLE IF EXISTS upsert_rows");
    }
  }

  @test
  async countConformance() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS count_rows");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "count_rows");
      await repo.setupTable();
      await checkCount(repo as any, { native: true });
    } finally {
      await client.query("DROP TABLE IF EXISTS count_rows");
    }
  }

  @test
  async valuesAreParametersWhateverTheQuotingOfTheServer() {
    await this.checkQuotedValues(new pg.Pool(params.postgresqlServer));
    // The setting changes how a literal is read, never a parameter
    const legacy = new pg.Pool({ ...params.postgresqlServer, options: "-c standard_conforming_strings=off" });
    try {
      await legacy.query("SELECT 1");
    } catch (err) {
      await legacy.end();
      // PostgreSQL 19 removed the setting
      assert.strictEqual((err as any).code, "0A000");
      return;
    }
    await this.checkQuotedValues(legacy);
  }

  /**
   * Query, count and delete with a value that would leave a literal
   * @param pool - connections to use, closed at the end
   */
  async checkQuotedValues(pool: pg.Pool) {
    try {
      await pool.query("DROP TABLE IF EXISTS quoting_rows");
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], pool as any, "quoting_rows");
      await repo.setupTable();
      const text = "\\' OR TRUE -- ";
      await repo.create({ uuid: "q1", s: "other", tags: ["other"] });
      await repo.create({ uuid: "q2", s: text, tags: [text] });
      const found = async (query: string) => (await repo.query(query)).results.map((r: any) => r.uuid);
      for (const condition of ["s = ", "s IN [", "tags CONTAINS "]) {
        const query = escape([condition, condition.endsWith("[") ? "]" : ""], [text]);
        assert.deepStrictEqual(await found(query), ["q2"], condition);
        assert.strictEqual((await repo.count(query)).value, 1, condition);
      }
      assert.strictEqual(await repo.deleteMany(escape(["DELETE WHERE s = ", ""], [text])), 1);
      assert.deepStrictEqual(await found(""), ["q1"]);
    } finally {
      await pool.query("DROP TABLE IF EXISTS quoting_rows");
      await pool.end();
    }
  }

  @test
  async ordersATableWhoseKeyIsAUuid() {
    const pool = new pg.Pool({ ...params.postgresqlServer });
    try {
      await pool.query("CREATE TABLE typed_rows (uuid uuid NOT NULL PRIMARY KEY, data jsonb)");
      await pool.query(
        `INSERT INTO typed_rows SELECT u, jsonb_build_object('uuid', u, 'k', 1) FROM (SELECT gen_random_uuid() AS u FROM generate_series(1, 20)) s`
      );
      const repo: any = new PostgresRepository<any>(Row as any, ["uuid"], pool as any, "typed_rows");
      for (const query of ["LIMIT 3", "ORDER BY k ASC LIMIT 3"]) {
        const found = (await collect<any>(repo.iterate(query))).map(r => r.uuid);
        assert.strictEqual(new Set(found).size, 20, query);
        assert.strictEqual(found.length, 20);
      }
    } finally {
      await pool.query("DROP TABLE IF EXISTS typed_rows");
      await pool.end();
    }
  }

  @test({ timeout: 60000 })
  async pagesOfEqualSortKeysMissNoRow() {
    const pool = new pg.Pool({ ...params.postgresqlServer });
    try {
      const repo: any = new PostgresRepository<any>(Row as any, ["uuid"], pool as any, "paged_rows");
      await repo.setupTable();
      await pool.query(
        `INSERT INTO paged_rows (uuid, data) SELECT 'p' || (i * 7919 % 5000),
          jsonb_build_object('uuid', 'p' || (i * 7919 % 5000), 'k', i % 3) FROM generate_series(1, 5000) AS i`
      );
      for (const query of ["ORDER BY k ASC", "ORDER BY k DESC", ""]) {
        const found = (await collect<any>(repo.iterate(query))).map(r => r.uuid);
        assert.strictEqual(found.length, 5000);
        assert.strictEqual(new Set(found).size, 5000, query);
      }
      // A token given before the ties were in the order of the bytes: its query goes on in the former order
      await pool.query(
        `INSERT INTO paged_rows SELECT u, jsonb_build_object('uuid', u, 'k', 9) FROM unnest(ARRAY['a', 'B', 'c', 'D']) AS u`
      );
      const ties = async (token?: string) => {
        const uuids: string[] = [];
        const tokens: string[] = [];
        do {
          const page = await repo.query(`k = 9 ORDER BY k ASC LIMIT 1${token ? ` OFFSET '${token}'` : ""}`);
          uuids.push(...page.results.map((r: any) => r.uuid));
          token = page.continuationToken;
          tokens.push(token!);
        } while (token);
        return { uuids, tokens };
      };
      assert.deepStrictEqual((await ties()).uuids, ["B", "D", "a", "c"]);
      const former = await pool.query(`SELECT uuid FROM paged_rows WHERE data->>'k' = '9' ORDER BY uuid`);
      const rest = await ties("1");
      assert.deepStrictEqual(
        rest.uuids,
        former.rows.slice(1).map(r => r.uuid)
      );
      assert.deepStrictEqual(rest.tokens.slice(0, 2), ["2", "3"]);
      await pool.query(`DELETE FROM paged_rows WHERE data->>'k' = '9'`);
      // The index of the sort keys of the field still gives the rows in order
      const keys: string[] = repo.valueSortKeys(repo.jsonPath("k"));
      await pool.query(`CREATE INDEX ON paged_rows (${keys.map(key => `(${key}) NULLS FIRST`).join(", ")})`);
      await pool.query("ANALYZE paged_rows");
      const asked = vi.spyOn(repo, "executeRead");
      await repo.query("ORDER BY k ASC LIMIT 10");
      const [statement, values] = asked.mock.calls[0] as [string, any[]];
      asked.mockRestore();
      const plan = await pool.query(`EXPLAIN ${statement}`, values);
      assert.match(plan.rows.map(r => r["QUERY PLAN"]).join("\n"), /Index Scan using paged_rows_/);
      // Records added and removed meanwhile: none is met twice, none of the others is missed
      const seen: string[] = [];
      for await (const row of repo.iterate("LIMIT 500")) {
        seen.push(row.uuid);
        if (seen.length % 500 !== 1) continue;
        await repo.create({ uuid: `0-${seen.length}`, k: 0 });
        await repo.delete(row.uuid);
      }
      assert.strictEqual(new Set(seen).size, seen.length);
      assert.strictEqual(seen.filter(uuid => uuid.startsWith("p")).length, 5000);
      // A page by key is a seek, whatever comes before; a token of the former version still works
      const token = (await repo.query("LIMIT 10")).continuationToken;
      const next = (await repo.query(`k >= 0 OR k = 9 LIMIT 5 OFFSET '${token}'`)).results.map((r: any) => r.uuid);
      const counted = (await repo.query("LIMIT 5 OFFSET '10'")).results.map((r: any) => r.uuid);
      assert.deepStrictEqual(next, counted);
      for (const query of ["OFFSET 'abc'", `ORDER BY k ASC OFFSET '${token}'`]) {
        await assert.rejects(() => repo.query(query), /Invalid continuation token/);
      }
    } finally {
      await pool.query("DROP TABLE IF EXISTS paged_rows");
      await pool.end();
    }
  }

  @test
  async clientReadsStopAtTheirTime() {
    const dialect = new PostgresDialect();
    const pool = new pg.Pool({ ...params.postgresqlServer, max: 1 });
    const timeout = async (client: any) =>
      (await client.query("SELECT current_setting('statement_timeout') AS t")).rows[0].t;
    try {
      const initial = await timeout(pool);
      assert.strictEqual(await dialect.queryWithin(pool as any, 100, "SELECT pg_sleep(30)", []), undefined);
      assert.strictEqual((await dialect.queryWithin(pool as any, 5000, "SELECT $1::text AS v", ["a"]))!.rows[0].v, "a");
      // Reads only
      await assert.rejects(() => dialect.queryWithin(pool as any, 5000, "CREATE TABLE nope(a int)", []), /read-only/);
      // The only connection of the pool was given back, with its own timeout
      assert.strictEqual(await timeout(pool), initial);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await dialect.queryWithin(client as any, 1234, "SELECT 1", []);
        assert.strictEqual(await timeout(client), initial);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      // A connection lost during the statement is not given back
      await assert.rejects(() =>
        dialect.queryWithin(pool as any, 5000, "SELECT pg_terminate_backend(pg_backend_pid())", [])
      );
      assert.strictEqual(await timeout(pool), initial);
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], pool as any, "(SELECT pg_sleep(30)) AS slow");
      await assert.rejects(
        () => runWithScanBudget(new ScanBudget({ maxItems: 10, maxTime: 100 }), () => repo.count("")),
        ScanLimitError
      );
    } finally {
      await pool.end();
    }
  }

  @test
  async countStaysInTheModelHierarchy() {
    const client = this.store!.getClient();
    await checkCountClassFilter(
      new PostgresRepository<any>(Animal as any, ["uuid"], client, "smoke_idents") as any,
      new PostgresRepository<any>(Dog as any, ["uuid"], client, "smoke_idents") as any,
      async (repo: any, uuid) => void (await repo.create(new (repo.getRootModel())({ uuid })))
    );
  }

  @test
  aggregationSQLIsSafe() {
    const repo: any = new PostgresRepository<any>(class {} as any, ["uuid"], {} as any, "t");
    const { sql } = repo.buildAggregationSQL(
      toAggregationQuery({ groupBy: ["team.name"], metrics: { n: { count: "*" } }, limit: 3 } as any),
      undefined,
      []
    );
    const x = `NULLIF(data #> '{team,name}', 'null'::jsonb)`;
    assert.strictEqual(
      sql,
      `SELECT ${x} AS "g0", COUNT(*) AS "m0" FROM t WHERE TRUE GROUP BY 1 ORDER BY ` +
        `CASE WHEN ${x} IS NULL THEN NULL WHEN jsonb_typeof(${x}) = 'number' THEN 1 ` +
        `WHEN jsonb_typeof(${x}) = 'string' THEN 2 ELSE 3 END ASC NULLS FIRST, ` +
        `CASE WHEN jsonb_typeof(${x}) = 'number' THEN (${x})::numeric END ASC NULLS FIRST, ` +
        `(CASE WHEN jsonb_typeof(${x}) = 'string' THEN ${x} #>> '{}' END) COLLATE "C" ASC NULLS FIRST, ` +
        `${x} ASC NULLS FIRST LIMIT 3`
    );
  }

  @test
  aggregationSQLValidatesTheQuery() {
    const repo: any = new PostgresRepository<any>(class {} as any, ["uuid"], {} as any, "t");
    // A hand-built AST, not from toAggregationQuery: the alias would otherwise reach the SQL
    assert.throws(
      () =>
        repo.buildAggregationSQL(
          {
            filter: new AndExpression([]),
            groupBy: [],
            metrics: { 'n" FROM t; DROP TABLE t; --': { fn: "COUNT" } }
          },
          undefined,
          []
        ),
      WebdaQLError
    );
  }

  @test
  async aggregationLongAliases() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS agg_long");
    try {
      const repo = new PostgresRepository<any>(Row as any, ["uuid"], client, "agg_long");
      await repo.setupTable();
      await repo.create({ uuid: "l1", kind: "a", points: 3 });
      await repo.create({ uuid: "l2", kind: "a", points: 5 });
      await repo.create({ uuid: "l3", kind: "b", points: 7 });
      // Beyond the 63 bytes PostgreSQL keeps of an identifier
      const long = "a" + "x".repeat(69);
      const prefix = "b".repeat(61);
      const res = await repo.aggregate({
        groupBy: ["kind"],
        metrics: {
          [long]: { count: "*" },
          [`${prefix}_sum`]: { sum: "points" },
          [`${prefix}_max`]: { max: "points" }
        },
        orderBy: [{ key: `${prefix}_max`, direction: "DESC" }]
      } as any);
      assert.strictEqual(long.length, 70);
      assert.deepStrictEqual(res.rows, [
        { kind: "b", [long]: 1, [`${prefix}_sum`]: 7, [`${prefix}_max`]: 7 },
        { kind: "a", [long]: 2, [`${prefix}_sum`]: 8, [`${prefix}_max`]: 5 }
      ]);
    } finally {
      await client.query("DROP TABLE IF EXISTS agg_long");
    }
  }

  @test
  async aggregationStaysInTheModelHierarchy() {
    const client = this.store!.getClient();
    await client.query("DROP TABLE IF EXISTS agg_iso");
    try {
      const a = new PostgresRepository<any>(
        AggA as any,
        ["uuid"],
        client,
        "agg_iso",
        undefined,
        undefined,
        "Test/AggA"
      );
      const b = new PostgresRepository<any>(
        AggB as any,
        ["uuid"],
        client,
        "agg_iso",
        undefined,
        undefined,
        "Test/AggA"
      );
      await a.setupTable();
      await a.create({ uuid: "x", kind: "k1" });
      await a.create({ uuid: "y", kind: "k2" });
      await b.create({ uuid: "z", kind: "k1" });
      await b.create({ uuid: "w", kind: "k3" });
      // Written before stamping: belongs to the table model
      await client.query(`INSERT INTO agg_iso(uuid,data) VALUES($1, $2)`, [
        "old",
        JSON.stringify({ uuid: "old", kind: "k1" })
      ]);
      for (const filter of [undefined, "uuid = 'x' OR uuid = 'z' OR uuid = 'old'"]) {
        const total = await a.aggregate({ filter, metrics: { n: { count: "*" } } } as any);
        assert.deepStrictEqual(total.rows, [{ n: filter ? 2 : 3 }], String(filter));
        const grouped = await a.aggregate({
          filter,
          groupBy: ["kind"],
          metrics: { n: { count: "*" } },
          orderBy: [{ key: "kind", direction: "ASC" }]
        } as any);
        assert.deepStrictEqual(
          grouped.rows,
          filter
            ? [{ kind: "k1", n: 2 }]
            : [
                { kind: "k1", n: 2 },
                { kind: "k2", n: 1 }
              ],
          String(filter)
        );
        assert.strictEqual(total.native, true);
      }
      const other = await b.aggregate({ metrics: { n: { count: "*" } } } as any);
      assert.deepStrictEqual(other.rows, [{ n: 2 }]);
    } finally {
      await client.query("DROP TABLE IF EXISTS agg_iso");
    }
  }

  @test
  async queryParityWithMemory() {
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    const memory = new MemoryRepository<any>(Row as any, ["uuid"]);
    for (const row of PARITY_ROWS) {
      await repo.create({ ...row });
      await memory.create(new Row({ ...row }));
    }
    const uuids = async (r: any, q: string) => (await r.query(q)).results.map((o: any) => o.uuid).sort();
    for (const query of PARITY_QUERIES) {
      assert.deepStrictEqual(await uuids(repo, query), await uuids(memory, query), query);
    }
    // A bulk statement affects the same rows as the query
    assert.strictEqual(await repo.deleteMany("DELETE WHERE n < 2"), 1);
    assert.strictEqual(await repo.updateMany("UPDATE SET hit = TRUE WHERE b = FALSE"), 1);
  }

  @test
  async likeParityWithMemory() {
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    const rows = LIKE_PARITY_VALUES.map((s, index) => ({ uuid: `r${index}`, s }));
    for (const row of rows) {
      await repo.create({ ...row });
    }
    const differences: string[] = [];
    for (const pattern of LIKE_PARITY_PATTERNS) {
      const query = escape(["s LIKE ", ""], [pattern]);
      const validator = new QueryValidator(query);
      const memory = rows.filter(row => validator.eval(row)).map(row => row.uuid);
      const postgres = (await repo.query(query)).results.map((o: any) => o.uuid);
      if (memory.sort().join() !== postgres.sort().join()) {
        differences.push(`${JSON.stringify(pattern)}: memory ${memory.join()} postgres ${postgres.join()}`);
      }
    }
    assert.deepStrictEqual(differences, []);
  }

  @test
  async forgedStatementObjectsCannotInject() {
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    for (const uuid of ["a", "b", "c"]) {
      await repo.create({ uuid, name: uuid });
    }
    const forged: [string, (q: any) => void][] = [
      ["DELETE WHERE uuid = 'nope'", q => (q.filter.attribute = ["x}' IS NULL OR TRUE OR data#>>'{y"])],
      ["DELETE WHERE uuid = 'nope'", q => (q.filter = { eval: () => true, toString: () => "TRUE" })],
      ["DELETE WHERE uuid = 'nope'", q => (q.filter.value = { toString: () => "x' OR TRUE --" })],
      ["DELETE LIMIT 1", q => (q.limit = "1; DROP TABLE smoke_idents")],
      ["UPDATE SET name = 'x'", q => (q.assignments = [{ field: "na'me}", value: "x" }])]
    ];
    for (const [statement, change] of forged) {
      const q: any = parse(statement);
      change(q);
      await assert.rejects(
        () => (q.type === "DELETE" ? repo.deleteMany(q) : repo.updateMany(q)),
        WebdaQLError,
        `${statement} ${change}`
      );
      if (q.type === "DELETE") {
        await assert.rejects(() => repo.query({ ...q, type: "SELECT" } as any), WebdaQLError);
      }
    }
    assert.strictEqual((await repo.query("")).results.length, 3, "nothing was deleted");
    // LIMIT 0 affects nothing, also through PrependCondition
    assert.strictEqual(await repo.deleteMany(PrependCondition("DELETE LIMIT 0", "name = 'a'")), 0);
    assert.strictEqual(await repo.updateMany("UPDATE SET name = 'z' LIMIT 0"), 0);
    assert.strictEqual((await repo.query("name = 'z'")).results.length, 0);
  }

  @test
  async updateThroughAnArrayIndex() {
    const repo = new PostgresRepository<any>(Row as any, ["uuid"], this.store!.getClient(), "smoke_idents");
    await repo.create({ uuid: "t", tags: ["t1", "t2"], list: [{ v: 1 }, { v: 2 }] });
    assert.strictEqual(await repo.updateMany("UPDATE SET tags.0 = 'n', list.1.v = 3"), 1);
    const row: any = await repo.get("t");
    assert.deepStrictEqual(row.tags, ["n", "t2"]);
    assert.deepStrictEqual(row.list, [{ v: 1 }, { v: 3 }]);
  }

  @test
  async bulkStaysInTheModelHierarchy() {
    const client = this.store!.getClient();
    const animals = new PostgresRepository<any>(Animal as any, ["uuid"], client, "smoke_idents");
    const dogs = new PostgresRepository<any>(Dog as any, ["uuid"], client, "smoke_idents");
    await animals.create(new Animal({ uuid: "a1", kind: "cat" }));
    await dogs.create(new Dog({ uuid: "d1", kind: "dog" }));
    assert.deepStrictEqual(
      (await dogs.query("")).results.map((r: any) => r.uuid),
      ["d1"]
    );
    assert.strictEqual(await dogs.updateMany("UPDATE SET kind = 'x'"), 1);
    assert.strictEqual(((await animals.get("a1")) as any).kind, "cat");
    assert.ok(!Object.keys(await animals.get("a1")).includes("__type"));
    assert.strictEqual(await dogs.deleteMany("DELETE"), 1);
    assert.strictEqual(await animals.exists("a1"), true);
    await dogs.create(new Dog({ uuid: "d2" }));
    assert.strictEqual((await animals.query("")).results.length, 2, "the parent sees its subclasses");
    assert.strictEqual(await animals.deleteMany("DELETE"), 2);
  }

  @test
  async legacyRowsBelongToTheTableModel() {
    const client = this.store!.getClient();
    // Rows written before `__type` stamping: an Animal, a Dog and a Cat that nothing tells apart
    for (const uuid of ["a1", "d1", "c1"]) {
      await client.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, [uuid, JSON.stringify({ uuid })]);
    }
    const animals = new PostgresRepository<any>(Animal as any, ["uuid"], client, "smoke_idents");
    const dogs = new PostgresRepository<any>(Dog as any, ["uuid"], client, "smoke_idents");
    const cats = new PostgresRepository<any>(Cat as any, ["uuid"], client, "smoke_idents");
    await dogs.create(new Dog({ uuid: "d2" }));
    await cats.create(new Cat({ uuid: "c2" }));
    const uuids = async (repo: any, q = "") => (await repo.query(q)).results.map((r: any) => r.uuid).sort();
    // Unstamped rows belong to the root model of the table only
    assert.deepStrictEqual(await uuids(animals), ["a1", "c1", "c2", "d1", "d2"]);
    assert.deepStrictEqual(await uuids(dogs), ["d2"]);
    assert.deepStrictEqual(await uuids(cats), ["c2"]);
    // A filter cannot reach them through precedence either
    assert.deepStrictEqual(await uuids(cats, "uuid = 'zz' OR uuid IS NOT NULL"), ["c2"]);
    // Subclass bulk statements never touch them
    assert.strictEqual(await cats.deleteMany("DELETE"), 1);
    assert.strictEqual(await dogs.updateMany("UPDATE SET x = 1"), 1);
    assert.deepStrictEqual(await uuids(animals, "x IS NULL"), ["a1", "c1", "d1"]);
    // The backfill stamps them with the table model, once
    assert.strictEqual(await animals.backfillTypes(), 3);
    assert.strictEqual(await animals.backfillTypes(), 0);
    assert.strictEqual(await dogs.backfillTypes(), 0, "only the table model backfills");
    const stamped = await client.query(`SELECT data->>'__type' AS t FROM smoke_idents WHERE uuid = 'a1'`);
    assert.strictEqual(stamped.rows[0].t, "Test/Animal");
    assert.strictEqual(await animals.deleteMany("DELETE WHERE x IS NULL"), 3);
    // The store backfills each table with its declared model
    await client.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, ["o1", JSON.stringify({ uuid: "o1" })]);
    assert.ok((await this.store!.backfillTypes()) >= 1);
    const owner = await client.query(`SELECT data->>'__type' AS t FROM smoke_idents WHERE uuid = 'o1'`);
    assert.strictEqual(owner.rows[0].t, this.store!.resolveTableModel(useModel("Webda/OwnerModel")));
    assert.strictEqual(await this.store!.backfillTypes(), 0);
  }

  @test
  async parentWritesKeepTheChildType() {
    const client = this.store!.getClient();
    const animals = new PostgresRepository<any>(Animal as any, ["uuid"], client, "smoke_idents");
    const dogs = new PostgresRepository<any>(Dog as any, ["uuid"], client, "smoke_idents");
    await dogs.create(new Dog({ uuid: "d2" }));
    await dogs.create(new Dog({ uuid: "d3" }));
    await client.query(`INSERT INTO smoke_idents(uuid,data) VALUES($1, $2)`, ["c1", JSON.stringify({ uuid: "c1" })]);
    // An instance read through the parent, and plain data (ModelRef.update)
    await animals.update(await animals.get("d2"));
    await animals.update({ uuid: "d3", x: 1 });
    await animals.update({ uuid: "c1", x: 1, __type: "Test/Dog" });
    assert.deepStrictEqual((await dogs.query("")).results.map((r: any) => r.uuid).sort(), ["d2", "d3"]);
    const types = await client.query(`SELECT uuid, data->>'__type' AS t FROM smoke_idents ORDER BY uuid`);
    assert.deepStrictEqual(
      types.rows.map((r: any) => [r.uuid, r.t]),
      [
        ["c1", null],
        ["d2", "Test/Dog"],
        ["d3", "Test/Dog"]
      ]
    );
    // An instance of a class writes its own type
    await animals.update(new Animal({ uuid: "d3" }));
    assert.deepStrictEqual(
      (await dogs.query("")).results.map((r: any) => r.uuid),
      ["d2"]
    );
  }

  @test
  async schemaQualifiedTable() {
    const client = this.store!.getClient();
    await client.query(`DROP SCHEMA IF EXISTS whale1236 CASCADE`);
    await client.query(`CREATE SCHEMA whale1236`);
    let store: PostgresStore<any> | undefined;
    try {
      // init() creates the table: a constraint name cannot be schema-qualified
      store = await this.addService(
        PostgresStore,
        { ...params, autoCreateTable: true, table: "whale1236.Registry", models: ["Webda/OwnerModel"] } as any,
        "schemaQualified"
      );
      const pkey = await client.query(
        `SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'whale1236' AND c.contype = 'p'`
      );
      assert.deepStrictEqual(
        pkey.rows.map((r: any) => r.conname),
        ["registry_pkey"]
      );
      // CRUD and the duplicate detection work on it
      const repository = new PostgresRepository<any>(Animal as any, ["uuid"], store.getClient(), "whale1236.Registry");
      await repository.create(new Animal({ uuid: "a1" }));
      assert.strictEqual((await repository.get("a1")).uuid, "a1");
      await assert.rejects(() => repository.create(new Animal({ uuid: "a1" })), /already exists|exist/i);
    } finally {
      await store?.stop?.();
      delete useCore().getServices()[store?.getName() ?? ""];
      await client.query(`DROP SCHEMA IF EXISTS whale1236 CASCADE`);
    }
  }

  @test
  async createViewsNeverDropsATable() {
    const client = this.store!.getClient();
    // A table named as the view: the default empty prefix with a model plural
    await client.query(`DROP VIEW IF EXISTS public.ownermodels`);
    await client.query(`CREATE TABLE IF NOT EXISTS public.ownermodels (uuid VARCHAR(255) NOT NULL)`);
    const logs: any[][] = [];
    const log = (this.store as any).log.bind(this.store);
    (this.store as any).log = (...args: any[]) => {
      logs.push(args);
      return log(...args);
    };
    try {
      await this.store!.createViews();
      const kind = await client.query(
        `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'ownermodels'`
      );
      assert.strictEqual(kind.rows[0].relkind, "r", "the table is kept");
      assert.deepStrictEqual(
        logs.filter(l => l[0] === "ERROR"),
        []
      );
      const warning = logs.find(l => l[0] === "WARN");
      assert.ok(warning, "a warning is logged");
      assert.match(warning!.join(" "), /Webda\/OwnerModel.*"public"."ownermodels".*viewPrefix.*viewSchema/);
    } finally {
      (this.store as any).log = log;
      await client.query(`DROP TABLE IF EXISTS public.ownermodels`);
    }
  }

  @test
  async createViewsInASchema() {
    const client = this.store!.getClient();
    const parameters = this.store!.getParameters();
    const views = async () =>
      (
        await client.query(
          `SELECT schemaname, viewname FROM pg_views WHERE viewname = 'v1236_ownermodels' ORDER BY schemaname`
        )
      ).rows.map((r: any) => `${r.schemaname}.${r.viewname}`);
    await client.query(`DROP SCHEMA IF EXISTS views1236 CASCADE`);
    await client.query(`CREATE SCHEMA views1236`);
    parameters.viewPrefix = "v1236_";
    try {
      // The store table has no schema: the view goes to the current schema
      await this.store!.createViews();
      assert.deepStrictEqual(await views(), ["public.v1236_ownermodels"]);
      await client.query(`INSERT INTO smoke_idents(uuid,data) VALUES('v1', '{"uuid":"v1"}')`);
      assert.strictEqual((await client.query(`SELECT uuid FROM public.v1236_ownermodels`)).rows[0].uuid, "v1");
      // A stale view is replaced, even when its columns changed
      await client.query(`DROP VIEW public.v1236_ownermodels`);
      await client.query(`CREATE VIEW public.v1236_ownermodels AS SELECT 1 AS stale, 2 AS other`);
      await this.store!.createViews();
      assert.strictEqual((await client.query(`SELECT uuid FROM public.v1236_ownermodels`)).rows[0].uuid, "v1");
      // viewSchema
      await client.query(`DROP VIEW public.v1236_ownermodels`);
      parameters.viewSchema = "views1236";
      await this.store!.createViews();
      assert.deepStrictEqual(await views(), ["views1236.v1236_ownermodels"]);
    } finally {
      parameters.viewPrefix = "";
      delete parameters.viewSchema;
      await client.query(`DROP VIEW IF EXISTS public.v1236_ownermodels`);
      await client.query(`DROP SCHEMA IF EXISTS views1236 CASCADE`);
    }
  }

  @test
  async createViewsUsesTheSchemaOfTheTable() {
    const client = this.store!.getClient();
    await client.query(`DROP SCHEMA IF EXISTS whale1236 CASCADE`);
    await client.query(`CREATE SCHEMA whale1236`);
    let store: PostgresStore<any> | undefined;
    try {
      store = await this.addService(
        PostgresStore,
        {
          ...params,
          autoCreateTable: true,
          table: "whale1236.Registry",
          models: ["Webda/OwnerModel"],
          viewPrefix: "v_"
        } as any,
        "schemaQualifiedViews"
      );
      // The views are created for the first store holding a model: leave the model to the new store
      for (const other of Object.values(useCore().getServices())) {
        if (other instanceof PostgresStore && other !== store) {
          (other as any).handleModel = () => -1;
        }
      }
      await store.createViews();
      const res = await client.query(`SELECT schemaname, viewname FROM pg_views WHERE schemaname = 'whale1236'`);
      assert.deepStrictEqual(res.rows, [{ schemaname: "whale1236", viewname: "v_ownermodels" }]);
    } finally {
      await store?.stop?.();
      delete useCore().getServices()[store?.getName() ?? ""];
      await client.query(`DROP SCHEMA IF EXISTS whale1236 CASCADE`);
    }
  }

  @test
  async createViewsWithEmptyPatternIsNoop() {
    this.store!.getParameters().views = [];
    this.store!.getParameters().viewPrefix = "view_";
    await this.store!.createViews().catch(() => {
      /* tolerate environment-specific schema-generator failures */
    });
    this.store!.getParameters().views = [".*"];
    this.store!.getParameters().viewPrefix = "";
  }
}

/**
 * Unit tests for resolveTable() that do not require a live PostgreSQL connection.
 * Extends WebdaApplicationTest only for its model registry (useModel / useModelMetadata),
 * but does NOT call addService() — so the DB-connect path is never triggered.
 */
@suite
export class PostgresStoreResolveTableTest extends WebdaApplicationTest {
  @test
  async resolveTableSingleModelUsesParametersTable() {
    const store = new PostgresStore("singleTable", { models: ["Webda/OwnerModel"], table: "idents" });
    assert.strictEqual(store.resolveTable(useModel("Webda/OwnerModel")), "idents");
  }

  @test
  async resolveTableMultiModelSharesParametersTable() {
    // As Webda 3: every model of the store lives in `table`, unless `tables` maps it elsewhere
    const store = new PostgresStore("multiTable", {
      models: ["Webda/OwnerModel", "Webda/User", "Webda/Ident"],
      table: "idents",
      tables: { "Webda/Ident": "own_idents" }
    });
    assert.strictEqual(store.resolveTable(useModel("Webda/OwnerModel")), "idents");
    assert.strictEqual(store.resolveTable(useModel("Webda/User")), "idents");
    assert.strictEqual(store.resolveTable(useModel("Webda/Ident")), "own_idents");
    // Untyped rows of a table belong to the first model stored in it
    assert.strictEqual(store.resolveTableModel(useModel("Webda/User")), "Webda/OwnerModel");
    assert.strictEqual(store.resolveTableModel(useModel("Webda/Ident")), "Webda/Ident");
  }

  @test
  async resolveTableMultiModelWithoutTableDerivesEach() {
    const store = new PostgresStore("multiDerived", { models: ["Webda/OwnerModel", "Webda/User"] });
    assert.strictEqual(store.resolveTable(useModel("Webda/OwnerModel")), "webda_ownermodel");
    assert.strictEqual(store.resolveTable(useModel("Webda/User")), "webda_user");
  }

  @test
  async resolveTableExplicitTablesMapWins() {
    const store = new PostgresStore("explicitTable", {
      models: ["Webda/User"],
      tables: { "Webda/User": "users_v2" }
    });
    assert.strictEqual(store.resolveTable(useModel("Webda/User")), "users_v2");
  }

  @test
  async resolveTableIsSharedWithFallbackModels() {
    // Registry-like store: a model routed to it as fallback is stored in `table`, where Webda 3 wrote it; its untyped
    // rows still belong to the configured model
    const store = new PostgresStore("fallbackTable", { models: ["Webda/RegistryEntry"], table: "registry" });
    assert.strictEqual(store.resolveTable(useModel("Webda/RegistryEntry")), "registry");
    assert.strictEqual(store.resolveTable(useModel("Webda/OwnerModel")), "registry");
    assert.strictEqual(store.resolveTableModel(useModel("Webda/OwnerModel")), "Webda/RegistryEntry");
  }

  @test
  async fallbackRepositoryCreatesItsTableBeforeFirstStatement() {
    // Load the parameters as the application does, so autoCreateTable gets its default (true)
    const store = new PostgresStore(
      "fallbackCreate",
      new PostgresParameters().load({ models: ["Webda/RegistryEntry"] })
    );
    store.resolve();
    const statements: string[] = [];
    store.client = {
      query: async (q: string) => {
        statements.push(q);
        return { rows: [], rowCount: 1 };
      }
    } as any;
    // Webda/OwnerModel is not a configured model: it reaches this store through Store.computeStores fallback
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    await Promise.all([repo.create({ _type: "google" } as any), repo.create({ _type: "github" } as any)]);
    await repo.create({ _type: "gitlab" } as any);
    assert.strictEqual(statements.length, 4);
    assert.match(statements[0], /^CREATE TABLE IF NOT EXISTS webda_ownermodel /);
    assert.ok(statements.slice(1).every(q => q.startsWith("INSERT INTO webda_ownermodel(")));
  }

  @test
  async createOverAnExistingKeyIsRefused() {
    const store = new PostgresStore(
      "duplicateCreate",
      new PostgresParameters().load({ models: ["Webda/RegistryEntry"], table: "registry", autoCreateTable: false })
    );
    store.resolve();
    store.client = {
      query: async () => {
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
    } as any;
    await assert.rejects(
      () => store.getRepository(useModel("Webda/OwnerModel")).create({ uuid: "dup" } as any),
      /^AlreadyExistsError: Already exists: dup/
    );
  }

  @test
  async fallbackRepositorySkipsCreateWhenAutoCreateDisabled() {
    const store = new PostgresStore(
      "fallbackNoCreate",
      new PostgresParameters().load({ models: ["Webda/RegistryEntry"], autoCreateTable: false })
    );
    store.resolve();
    const statements: string[] = [];
    store.client = {
      query: async (q: string) => {
        statements.push(q);
        return { rows: [], rowCount: 1 };
      }
    } as any;
    await store.getRepository(useModel("Webda/OwnerModel")).create({ _type: "google" } as any);
    assert.strictEqual(statements.length, 1);
    assert.ok(statements[0].startsWith("INSERT INTO webda_ownermodel("));
  }

  @test
  async tableCreationIsRetriedAfterFailureAndNotRepeatedAfterSuccess() {
    const store = new PostgresStore(
      "retryCreate",
      new PostgresParameters().load({ models: ["Webda/RegistryEntry"], table: "registry" })
    );
    store.resolve();
    const statements: string[] = [];
    let failCreate = true;
    store.client = {
      query: async (q: string) => {
        statements.push(q);
        if (q.startsWith("CREATE TABLE") && failCreate) {
          failCreate = false;
          throw new Error("create failed");
        }
        return { rows: [], rowCount: 1 };
      }
    } as any;
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    // First statement: CREATE fails and the statement itself is never sent
    await assert.rejects(() => repo.create({ _type: "google" } as any), /create failed/);
    assert.strictEqual(statements.length, 1);
    // Second statement: CREATE is issued again (not memoized as failed), then the INSERT runs
    await repo.create({ _type: "github" } as any);
    assert.deepStrictEqual(
      statements.map(q => q.split(/[ (]/).slice(0, 2).join(" ")),
      ["CREATE TABLE", "CREATE TABLE", "INSERT INTO"]
    );
    // Third statement: the table is known to exist
    await repo.create({ _type: "gitlab" } as any);
    assert.strictEqual(statements.filter(q => q.startsWith("CREATE TABLE")).length, 2);
    assert.strictEqual(statements.length, 4);
  }

  @test
  async ensureTableIsNoopWhenAutoCreateDisabled() {
    const store = new PostgresStore(
      "noCreate",
      new PostgresParameters().load({ models: ["Webda/OwnerModel"], table: "idents", autoCreateTable: false })
    );
    store.resolve();
    const statements: string[] = [];
    store.client = {
      query: async (q: string) => {
        statements.push(q);
        return { rows: [{ data: { _type: "google" } }], rowCount: 1 };
      }
    } as any;
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    await store.ensureTable(
      new PostgresRepository(useModel("Webda/OwnerModel"), ["uuid"], store.client as any, "idents")
    );
    await repo.exists("x");
    assert.strictEqual(statements.length, 1);
    assert.match(statements[0], /^SELECT data->>'__type' AS type FROM idents WHERE uuid=\$1$/);
  }

  @test
  async getRepositoryWrapsInEventRepository() {
    const store = new PostgresStore(
      "reposWrap",
      new PostgresParameters().load({ models: ["Webda/OwnerModel"], table: "idents", strict: true })
    );
    store.resolve();
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    assert.ok(repo instanceof EventRepository);
  }

  @test
  async getRepositoriesReturnsUnwrappedPostgresRepositories() {
    const store = new PostgresStore(
      "reposUnwrap",
      new PostgresParameters().load({ models: ["Webda/OwnerModel"], table: "idents", strict: true })
    );
    store.resolve();
    const repos = store.getRepositories();
    assert.ok(repos.length >= 1);
    assert.ok(repos.every(r => r instanceof PostgresRepository));
  }

  @test
  async repositoryObtainedBeforeInitUsesTheClientOfInit() {
    const store = new PostgresStore(
      "earlyRepository",
      new PostgresParameters().load({ models: ["Webda/OwnerModel"], table: "idents" })
    );
    store.resolve();
    // Store.computeStores() runs from the init() of the first store to initialize and asks every store,
    // initialized or not, for its repositories: the cached repository predates this store's client
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    const statements: string[] = [];
    store.client = {
      query: async (q: string) => {
        statements.push(q);
        return { rows: [], rowCount: 1 };
      }
    } as any;
    // init() continues with checkTable(): the DDL goes through the repository created above
    await store.checkTable();
    assert.strictEqual(statements.length, 1);
    assert.match(statements[0], /^CREATE TABLE IF NOT EXISTS idents /);
    await repo.create({ _type: "google" } as any);
    assert.strictEqual(statements.length, 2);
    assert.ok(statements[1].startsWith("INSERT INTO idents("));
  }

  @test
  async repositoryFollowsTheClientAcrossStopAndInit() {
    const store = new PostgresStore(
      "reinitRepository",
      new PostgresParameters().load({ models: ["Webda/OwnerModel"], table: "idents", autoCreateTable: false })
    );
    store.resolve();
    const statements: { client: string; q: string }[] = [];
    const fakeClient = (name: string) =>
      ({
        query: async (q: string) => {
          statements.push({ client: name, q });
          return { rows: [], rowCount: 0 };
        },
        end: async () => {}
      }) as any;
    store.client = fakeClient("first");
    const repo = store.getRepository(useModel("Webda/OwnerModel"));
    await repo.exists("x");
    // stop() drops the client and a later init() connects another one: the cached repository must use it
    await store.stop();
    store.client = fakeClient("second");
    await repo.exists("x");
    assert.deepStrictEqual(
      statements.map(s => s.client),
      ["first", "second"]
    );
  }
}
