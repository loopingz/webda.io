import { WebdaError } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __setPositionalNumbered, __setSQLiteLoader, bindable, bindArguments, SQLiteClient } from "./connection.js";
import { __resetDatabases, acquireDatabase, databaseKey, releaseDatabase } from "./dbregistry.js";

@suite
class DbRegistryTest {
  dir = mkdtempSync(join(tmpdir(), "webda-sqlite-"));

  afterEach() {
    __resetDatabases();
    __setSQLiteLoader();
  }

  afterAll() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  @test
  keys() {
    assert.strictEqual(databaseKey({}, "store"), "memory:store");
    assert.strictEqual(databaseKey({ database: { name: "shared" } }, "store"), "name:shared");
    assert.ok(databaseKey({ persistence: { path: "./x.sqlite" } }, "store").startsWith("file:/"));
  }

  @test
  async sameKeySharesTheHandleAndRefCounts() {
    const a = await acquireDatabase({ database: { name: "t" } }, "a");
    const b = await acquireDatabase({ database: { name: "t" } }, "b");
    assert.strictEqual(a, b);
    assert.strictEqual(a.refCount, 2);
    a.db.exec("CREATE TABLE x (v)");
    releaseDatabase(a);
    const tables = await b.client.query("SELECT name FROM sqlite_master WHERE type='table'");
    assert.deepStrictEqual(
      tables.rows.map(r => r.name),
      ["x"]
    );
    releaseDatabase(b);
    const c = await acquireDatabase({ database: { name: "t" } }, "c");
    assert.notStrictEqual(c, a, "closed at the last release: a new database");
    assert.strictEqual((await c.client.query("SELECT name FROM sqlite_master WHERE type='table'")).rowCount, 0);
  }

  @test
  async inMemoryDatabasesAreIsolatedByName() {
    const a = await acquireDatabase({}, "a");
    const b = await acquireDatabase({}, "b");
    assert.notStrictEqual(a, b);
    a.db.exec("CREATE TABLE only_a (v)");
    assert.strictEqual((await b.client.query("SELECT name FROM sqlite_master WHERE name='only_a'")).rowCount, 0);
  }

  @test
  async createsMissingParentDirectory() {
    const path = join(this.dir, "deep", "er", "app.sqlite");
    const handle = await acquireDatabase({ persistence: { path } }, "s");
    assert.ok(existsSync(path));
    assert.strictEqual((await handle.client.query("PRAGMA journal_mode")).rows[0].journal_mode, "wal");
    releaseDatabase(handle);
  }

  @test
  async unsupportedPersistenceOptionsFailLoudly() {
    for (const extra of [{ key: "k" }, { cipher: "aes-256-ctr" }, { compressionLevel: 9 }]) {
      await assert.rejects(
        () => acquireDatabase({ persistence: { path: join(this.dir, "x.sqlite"), ...extra } as any }, "s"),
        (err: any) => err instanceof WebdaError.CodeError && err.getCode() === "SQLITE_UNSUPPORTED_PERSISTENCE"
      );
    }
  }

  @test
  async readOnlyRejectsWrites() {
    const path = join(this.dir, "ro.sqlite");
    const rw = await acquireDatabase({ persistence: { path } }, "rw");
    rw.db.exec("CREATE TABLE t (v)");
    releaseDatabase(rw);
    const ro = await acquireDatabase({ persistence: { path, readOnly: true }, database: { name: "ro" } }, "ro");
    await assert.rejects(
      () => ro.client.query("INSERT INTO t VALUES (1)"),
      (err: any) => err instanceof WebdaError.CodeError && err.getCode() === "SQLITE_READONLY"
    );
    releaseDatabase(ro);
  }

  @test
  async missingNodeSqliteIsAClearError() {
    __setSQLiteLoader(async () => {
      throw new Error("No such built-in module: node:sqlite");
    });
    await assert.rejects(
      () => acquireDatabase({}, "s"),
      (err: any) =>
        err instanceof WebdaError.CodeError &&
        err.getCode() === "SQLITE_UNAVAILABLE" &&
        /Node >= 22.13/.test(err.message)
    );
  }

  @test
  async concurrentAcquiresShareOneDatabase() {
    const [a, b] = await Promise.all([
      acquireDatabase({ database: { name: "race" } }, "a"),
      acquireDatabase({ database: { name: "race" } }, "b")
    ]);
    assert.strictEqual(a, b);
    assert.strictEqual(a.refCount, 2);
  }

  @test
  async conflictingParametersOnASharedNameAreRefused() {
    const memory = await acquireDatabase({ database: { name: "conflict" } }, "a");
    await assert.rejects(
      () => acquireDatabase({ database: { name: "conflict" }, persistence: { path: join(this.dir, "c.sqlite") } }, "b"),
      (err: any) => err instanceof WebdaError.CodeError && err.getCode() === "SQLITE_CONFLICTING_DATABASE"
    );
    releaseDatabase(memory);
    const path = join(this.dir, "rw.sqlite");
    const rw = await acquireDatabase({ persistence: { path } }, "rw");
    await assert.rejects(
      () => acquireDatabase({ persistence: { path, readOnly: true } }, "ro"),
      (err: any) => err instanceof WebdaError.CodeError && err.getCode() === "SQLITE_CONFLICTING_DATABASE"
    );
    assert.strictEqual(await acquireDatabase({ persistence: { path } }, "rw2"), rw);
  }

  @test
  async conflictMessageDescribesBothSides() {
    const path = join(this.dir, "described.sqlite");
    releaseDatabase(await acquireDatabase({ persistence: { path } }, "create"));
    const ro = await acquireDatabase({ persistence: { path, readOnly: true }, database: { name: "described" } }, "ro");
    await assert.rejects(
      () => acquireDatabase({ database: { name: "described" } }, "memory"),
      (err: any) =>
        err.getCode() === "SQLITE_CONFLICTING_DATABASE" &&
        err.message.includes(`is already open on ${path} (read-only): memory asks for memory`)
    );
    releaseDatabase(ro);
  }

  @test
  async walCanBeDisabled() {
    const handle = await acquireDatabase({ persistence: { path: join(this.dir, "nowal.sqlite"), wal: false } }, "s");
    assert.notStrictEqual((await handle.client.query("PRAGMA journal_mode")).rows[0].journal_mode, "wal");
    // FULL is the default without write-ahead log
    assert.strictEqual((await handle.client.query("PRAGMA synchronous")).rows[0].synchronous, 2);
    releaseDatabase(handle);
  }

  @test
  async releasingTwiceIsIgnored() {
    const first = await acquireDatabase({ database: { name: "twice" } }, "a");
    releaseDatabase(first);
    const second = await acquireDatabase({ database: { name: "twice" } }, "b");
    // The stale handle of a closed database does not release the new one
    releaseDatabase(first);
    assert.strictEqual(second.refCount, 1);
    assert.strictEqual((await second.client.query("SELECT 1 AS one")).rows[0].one, 1);
    releaseDatabase(second);
    releaseDatabase(second);
  }

  @test
  async customPragmasAreValidated() {
    const handle = await acquireDatabase({ pragmas: { cache_size: -2000 } }, "s");
    assert.strictEqual((await handle.client.query("PRAGMA cache_size")).rows[0].cache_size, -2000);
    releaseDatabase(handle);
    await assert.rejects(() => acquireDatabase({ pragmas: { "x; DROP": 1 } }, "bad"), /Invalid pragma/);
    await assert.rejects(
      () => acquireDatabase({ persistence: { path: join(this.dir, "sync.sqlite"), synchronous: "NO" as any } }, "bad2"),
      /Invalid synchronous mode/
    );
  }

  @test
  async aDatabaseThatCannotBeSetUpIsClosed() {
    const path = join(this.dir, "damaged.sqlite");
    writeFileSync(path, "not a database, long enough to be read as the header of one".repeat(20));
    const opened: any[] = [];
    const { DatabaseSync } = await import("node:sqlite");
    __setSQLiteLoader(async () => ({
      DatabaseSync: class extends DatabaseSync {
        constructor(...args: [any, any]) {
          super(...args);
          opened.push(this);
        }
      } as any
    }));
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => acquireDatabase({ persistence: { path } }, "damaged"), /not a database/);
    }
    assert.deepStrictEqual(
      opened.map(db => db.isOpen),
      [false, false, false]
    );
  }

  @test
  async bindsBooleansDatesAndObjects() {
    assert.strictEqual(bindable(true), 1);
    assert.strictEqual(bindable(false), 0);
    assert.strictEqual(bindable(undefined), null);
    assert.strictEqual(bindable(new Date("2026-01-01T00:00:00.000Z")), "2026-01-01T00:00:00.000Z");
    assert.strictEqual(bindable({ a: 1 }), '{"a":1}');
    assert.strictEqual(bindable("s"), "s");
    const handle = await acquireDatabase({}, "s");
    const res = await handle.client.query("SELECT ?1 AS b, ?2 AS d", [true, new Date(0)]);
    assert.deepStrictEqual({ ...res.rows[0] }, { b: 1, d: "1970-01-01T00:00:00.000Z" });
  }

  @test
  async numberedParametersBindOnEveryNode() {
    const handle = await acquireDatabase({}, "s");
    const sql = "SELECT ?2 AS b, ?1 AS a, ?1 AS again, 'is ?9 it' AS text";
    try {
      // Node 22 only takes numbered parameters by name, the quoted ?9 is not one of them
      __setPositionalNumbered(false);
      assert.deepStrictEqual(bindArguments(handle.db, sql, ["x", true]), [{ 1: "x", 2: 1 }]);
      assert.deepStrictEqual(
        { ...(await handle.client.query(sql, ["x", true])).rows[0] },
        { b: 1, a: "x", again: "x", text: "is ?9 it" }
      );
      // A value that is not given is bound to NULL, anonymous parameters stay positional
      assert.deepStrictEqual(bindArguments(handle.db, "SELECT ?1, ?2", ["x"]), [{ 1: "x", 2: null }]);
      assert.deepStrictEqual(bindArguments(handle.db, "SELECT ?, ?", ["x", "y"]), ["x", "y"]);
      assert.deepStrictEqual({ ...(await handle.client.query("SELECT ? AS a", ["x"])).rows[0] }, { a: "x" });
      assert.deepStrictEqual(bindArguments(handle.db, sql, []), []);
      // Later versions bind by position
      __setPositionalNumbered(true);
      assert.deepStrictEqual(bindArguments(handle.db, sql, ["x", true]), ["x", 1]);
      // Probed on first use, whatever this Node does the statement runs
      __setPositionalNumbered();
      assert.deepStrictEqual(
        { ...(await handle.client.query(sql, ["x", true])).rows[0] },
        { b: 1, a: "x", again: "x", text: "is ?9 it" }
      );
      // A database that cannot run the probe means no positional binding
      __setPositionalNumbered();
      const broken: any = {
        prepare: () => {
          throw new Error("column index out of range");
        }
      };
      assert.deepStrictEqual(bindArguments(broken, "SELECT ?1", ["x"]), [{ 1: "x" }]);
    } finally {
      __setPositionalNumbered();
    }
  }

  @test
  async clientClassifiesStatements() {
    const handle = await acquireDatabase({}, "s");
    const client = new SQLiteClient(handle.db, 2);
    await client.query("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    assert.deepStrictEqual(await client.query("INSERT INTO t(v) VALUES (?1)", ["a"]), { rows: [], rowCount: 1 });
    assert.strictEqual((await client.rows("insert into t(v) values (?1) returning id", ["b"]))[0].id, 2);
    assert.strictEqual((await client.query("UPDATE t SET v = 'c'")).rowCount, 2);
    assert.strictEqual((await client.query("  SELECT v FROM t")).rowCount, 2);
    assert.strictEqual((await client.query("WITH x AS (SELECT 1 AS one) SELECT one FROM x")).rows[0].one, 1);
    assert.strictEqual((await client.query("  SELECT v FROM t")).rowCount, 2, "statement evicted and re-prepared");
    // The statement kind comes from its first keyword, never from a value
    assert.strictEqual((await client.query("UPDATE t SET v = 'returning' WHERE v = 'c'")).rowCount, 2);
    assert.strictEqual((await client.query("DELETE FROM t WHERE v = 'RETURNING' OR v = 'returning'")).rowCount, 2);
  }
}
