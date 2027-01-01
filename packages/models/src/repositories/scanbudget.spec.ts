import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import * as WebdaQL from "@webda/ql";
import { UuidModel } from "../model.model.js";
import { collect } from "./collect.js";
import { InvalidPageTokenError, keyToken } from "./pagetoken.js";
import { MemoryRepository } from "./memory.js";
import {
  DEFAULT_SCAN_LIMITS,
  scanBudget,
  ScanBudget,
  ScanLimitError,
  setScanBudgetProvider,
  setScanLimits
} from "./scanbudget.js";

/**
 * Schemaless model
 */
class Row extends UuidModel {
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }
}
Row.registerSerializer();
(Row as any).Metadata = { Identifier: "Test/ScanRow", Subclasses: [] };

/**
 * A repository without direct access to its storage, as the ones overriding `get`
 */
class RemoteRepository extends MemoryRepository<any> {
  /** @override */
  async get(key: any): Promise<any> {
    return super.get(key);
  }
}

@suite
class ScanBudgetTest {
  /**
   * Restore the process settings
   */
  async afterEach() {
    setScanBudgetProvider();
    setScanLimits();
  }

  /**
   * Run with a budget
   * @param budget - the budget
   * @param run - the function
   * @returns its result
   */
  async within<T>(budget: ScanBudget, run: () => Promise<T>): Promise<T> {
    setScanBudgetProvider(() => budget);
    try {
      return await run();
    } finally {
      setScanBudgetProvider();
    }
  }

  @test
  limits() {
    assert.strictEqual(scanBudget(), undefined);
    assert.deepStrictEqual({ ...setScanLimits({ maxItems: 5, maxTime: undefined }) }, { maxItems: 5, maxTime: 5000 });
    assert.deepStrictEqual({ ...setScanLimits() }, { ...DEFAULT_SCAN_LIMITS });
    for (const maxItems of [0, -1, 1.5, NaN, "5" as any]) {
      assert.throws(() => setScanLimits({ maxItems }), RangeError);
    }
    const budget = new ScanBudget({ maxItems: 2, maxTime: 60000 });
    budget.take(1);
    assert.strictEqual(budget.exhausted, false);
    budget.take(1);
    assert.strictEqual(budget.used, 2);
    assert.strictEqual(budget.exhausted, true);
    assert.strictEqual(new ScanBudget({ maxItems: 2, maxTime: 0 }).exhausted, true);
    const error = new ScanLimitError("Too long");
    assert.strictEqual(error.getResponseCode(), 400);
    assert.strictEqual(error.message, "Too long: use a narrower query");
  }

  @test
  async memoryStoresStopWithAToken() {
    for (const [Type, storage] of [
      [MemoryRepository],
      [RemoteRepository],
      // A storage without index of the types
      [MemoryRepository, new Map<string, string>()]
    ] as const) {
      const repo: any = new Type(Row as any, ["uuid"], undefined, storage as any);
      for (let i = 0; i < 1050; i++) {
        await repo.create({ uuid: `r${String(i).padStart(4, "0")}`, n: i });
      }
      const query = (q: string, maxItems: number) => {
        const budget = new ScanBudget({ maxItems, maxTime: 60000 });
        return this.within(budget, async () => ({ page: await repo.query(q), used: budget.used }));
      };
      // One result wanted, a hundred read, and the token goes on from there
      let { page, used } = await query("n = 150 LIMIT 1", 100);
      assert.strictEqual(used, 100);
      assert.deepStrictEqual(page.results, []);
      assert.ok(page.continuationToken);
      ({ page, used } = await query(`n = 150 LIMIT 1 OFFSET '${page.continuationToken}'`, 100));
      assert.strictEqual(used, 51);
      assert.deepStrictEqual(
        page.results.map((r: any) => r.n),
        [150]
      );
      // A sorted query has no page to continue from
      await assert.rejects(() => query("n >= 0 ORDER BY n DESC LIMIT 1", 1000), ScanLimitError);
      assert.strictEqual((await query("n >= 0 ORDER BY n DESC LIMIT 1", 1050)).page.results[0].n, 1049);
      // The application is not limited, but gets pages
      const all = await repo.query("n >= 0");
      assert.strictEqual(all.results.length, 1000);
      assert.strictEqual((await repo.query(`n >= 0 OFFSET '${all.continuationToken}'`)).results.length, 50);
      assert.strictEqual((await repo.query("n >= 0 ORDER BY n ASC")).results.length, 1000);
    }
  }

  @test
  async aStoreTellsWhatItSortsItself() {
    // A backend that cannot sort reads every match, which is not taken from the budget
    class Unsorted extends MemoryRepository<any> {
      /** @override */
      async query(query: any): Promise<any> {
        return this.sortedPage(WebdaQL.parse(query), async () => (await super.query("n >= 2")).results);
      }
    }
    const repo: any = new Unsorted(Row as any, ["uuid"]);
    for (let i = 0; i < 6; i++) await repo.create({ uuid: `s${i}`, n: i });
    const budget = new ScanBudget({ maxItems: 1000, maxTime: 60000 });
    assert.strictEqual(budget.sorted, 0);
    const page = await this.within(budget, () => repo.query("n >= 2 ORDER BY n DESC LIMIT 2"));
    assert.deepStrictEqual(
      page.results.map((row: any) => row.n),
      [5, 4]
    );
    assert.strictEqual(budget.sorted, 4);
    // The most of the reads, not their sum
    budget.noteSorted(3);
    assert.strictEqual(budget.sorted, 4);
    assert.strictEqual((await repo.query("n >= 2 ORDER BY n ASC")).results.length, 4);
  }

  @test
  async sortedPagesReadTheStorageOnce() {
    for (const Type of [MemoryRepository, RemoteRepository]) {
      const repo: any = new Type(Row as any, ["uuid"]);
      // Three keys, stored in another order than theirs
      for (let i = 0; i < 300; i++) {
        await repo.create({ uuid: `r${String((i * 7) % 300).padStart(3, "0")}`, n: i % 3 });
      }
      const expected = repo.storage.size;
      let read = 0;
      const deserialize = repo.deserializeParsed;
      repo.deserializeParsed = function counted(...args: any[]) {
        read++;
        return deserialize.apply(this, args);
      };
      const budget = new ScanBudget({ maxItems: 1000, maxTime: 60000 });
      const found: any[] = [];
      let token: string | undefined;
      await this.within(budget, async () => {
        do {
          const page = await repo.query(`n >= 0 ORDER BY n DESC LIMIT 7${token ? ` OFFSET '${token}'` : ""}`);
          found.push(...page.results);
          token = page.continuationToken;
        } while (token);
        // Another query is not taken for it
        assert.strictEqual((await repo.query("n = 1 ORDER BY n DESC")).results.length, 100);
        assert.strictEqual((await repo.query("n = 1 ORDER BY n ASC LIMIT 5")).results.length, 5);
      });
      assert.strictEqual(read, 3 * expected);
      // What is read does not depend on what matches: nothing to learn from the budget
      assert.strictEqual(budget.used, 0);
      // What the store read to sort is told apart, as the most of one read
      assert.strictEqual(budget.sorted, expected);
      // Equal sort keys are in the order of the primary key
      const order = (a: any, b: any) => b.n - a.n || (a.uuid < b.uuid ? -1 : 1);
      assert.deepStrictEqual(
        found.map(r => r.uuid),
        [...found].sort(order).map(r => r.uuid)
      );
      assert.strictEqual(new Set(found.map(r => r.uuid)).size, 300);
      // A write between two queries of the application is seen
      await repo.create({ uuid: "new", n: 9 });
      assert.strictEqual((await repo.query("n >= 0 ORDER BY n DESC LIMIT 1")).results[0].uuid, "new");
    }
  }

  @test
  async pagesFollowTheLastEntry() {
    for (const storage of [undefined, new Map<string, string>()]) {
      const repo: any = new MemoryRepository(Row as any, ["uuid"], undefined, storage as any);
      for (let i = 0; i < 300; i++) await repo.create({ uuid: `r${i}`, n: i });
      const seen: number[] = [];
      let first = true;
      for await (const row of repo.iterate("LIMIT 50")) {
        seen.push(row.n);
        if (first) await repo.create({ uuid: "0-new", n: 300 });
        first = false;
        // Without places a page counts the entries before it
        if (!storage) await repo.delete(row.uuid);
      }
      assert.deepStrictEqual(
        seen,
        Array.from({ length: 301 }, (_, i) => i)
      );
      // A token of a former version is a number of entries
      await repo.create({ uuid: "a", n: 1 });
      await repo.create({ uuid: "b", n: 2 });
      const rest = (await repo.query("n < 3 LIMIT 10 OFFSET '1'")).results;
      assert.strictEqual(rest.at(-1).uuid, "b");
      for (const query of ["LIMIT 1 OFFSET 'abc'", `ORDER BY n ASC OFFSET '${keyToken(["a", 1, "x"])}'`]) {
        await assert.rejects(() => repo.query(query), InvalidPageTokenError);
      }
    }
    const repo: any = new MemoryRepository(Row as any, ["uuid"]);
    await assert.rejects(() => repo.query(`OFFSET '${keyToken(["gone", 1, "x"])}'`), InvalidPageTokenError);
  }

  @test
  async collectFollowsEveryPage() {
    const repo: any = new MemoryRepository(Row as any, ["uuid"]);
    for (let i = 0; i < 1050; i++) await repo.create({ uuid: `r${i}`, n: i % 2 });
    assert.strictEqual((await repo.query("n = 1 OR n = 0")).results.length, 1000);
    assert.strictEqual((await collect(repo.iterate("n = 1 OR n = 0"))).length, 1050);
  }

  @test
  async countsAreALowerBoundPastTheBudget() {
    const repo: any = new RemoteRepository(Row as any, ["uuid"]);
    for (let i = 0; i < 1200; i++) {
      await repo.create({ uuid: `r${i}`, n: i });
    }
    const count = (maxItems: number, max?: number) =>
      this.within(new ScanBudget({ maxItems, maxTime: 60000 }), () =>
        repo.countInMemory({ toString: () => "n >= 0" }, max)
      );
    assert.deepStrictEqual(await count(100), { value: 100, relation: "gte" });
    assert.deepStrictEqual(await count(5000), { value: 1200, relation: "eq" });
    assert.deepStrictEqual(await count(5000, 1100), { value: 1100, relation: "gte" });
  }
}
