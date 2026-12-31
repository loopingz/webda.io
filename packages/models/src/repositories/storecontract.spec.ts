import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { UuidModel } from "../model.model.js";
import { MemoryRepository, TypeIndexedMap } from "./memory.js";
import { EventRepository } from "./event.js";
import {
  checkEmptyValues,
  checkErrors,
  checkIncrements,
  checkQueries,
  checkUpserts,
  QUERY_DATASET
} from "./conformance.js";
import {
  AlreadyExistsError,
  ModelNotFoundError,
  NotANumberError,
  StoreNotFoundError,
  UpdateConditionFailError
} from "../errors.js";
import * as WebdaQL from "@webda/ql";

/**
 * Schemaless model for the conformance datasets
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
(Row as any).Metadata = { Identifier: "Test/ContractRow", Subclasses: [] };

/**
 * A backend that filters and pages but does not sort: its ordered queries are sorted by the repository
 */
class UnsortedRepository extends MemoryRepository<any> {
  /** Order of the keys of the results with the same values */
  ties: "ascending" | "direction" = "ascending";

  /** @override */
  async query(query: any): Promise<{ results: any[]; continuationToken?: string }> {
    const parsed = typeof query === "string" ? WebdaQL.parse(query) : query;
    if (!parsed.orderBy?.length) {
      return super.query(query);
    }
    return this.sortedPage(
      parsed,
      async () => {
        const all: any[] = [];
        let token: string | undefined;
        do {
          const page = await super.query(`${parsed.filter.toString()} LIMIT 3${token ? ` OFFSET "${token}"` : ""}`);
          // In the order of the backend, which is not the one asked
          all.unshift(...page.results);
          token = page.continuationToken;
        } while (token);
        return all;
      },
      this.ties
    );
  }
}

/**
 * A backend that refuses what it cannot do, and one that skips it
 */
class LimitedRepository extends MemoryRepository<any> {
  /** Skip the ORDER BY where it should be refused */
  silent = false;

  /** @override */
  async query(query: any): Promise<{ results: any[]; continuationToken?: string }> {
    const parsed = typeof query === "string" ? WebdaQL.parse(query) : query;
    if ((parsed.orderBy?.length ?? 0) < 2) {
      return super.query(query);
    }
    if (!this.silent) {
      throw new Error("ORDER BY on several attributes is not supported");
    }
    parsed.orderBy = undefined;
    return super.query(parsed);
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any): Promise<any> {
    const item: any = await this.get(primaryKey).catch(() => ({}));
    const text = Array.isArray(info) ? undefined : Object.keys(info).find(name => typeof item[name] === "string");
    if (!this.silent || !text) {
      return super.incrementAttributes(primaryKey, info);
    }
    // As a store appending to a text
    await super.patch(primaryKey, { [text]: item[text] + info[text] } as any);
  }

  /** @override */
  async patch(primaryKey: any, data: any, ...condition: any[]): Promise<void> {
    // As a store that does not write an empty text
    const kept = this.silent ? Object.fromEntries(Object.entries(data).filter(([, value]) => value !== "")) : data;
    return super.patch(primaryKey, kept, ...condition);
  }
}

@suite
class StoreContractTest {
  /**
   * @returns the repositories a store is built from
   */
  repositories(): any[] {
    return [
      new MemoryRepository(Row, ["uuid"]),
      new EventRepository(Row, ["uuid"], new MemoryRepository(Row, ["uuid"], "_", new TypeIndexedMap())),
      new UnsortedRepository(Row, ["uuid"])
    ];
  }

  @test
  async queries() {
    for (const repo of this.repositories()) {
      await checkQueries(repo);
    }
  }

  @test
  async tiesInTheDirectionOfTheOrder() {
    // As a database sorting the results with the same values by descending key after a descending attribute
    const repo = new UnsortedRepository(Row, ["uuid"]);
    repo.ties = "direction";
    await checkQueries(repo, { ties: "direction" });
    await assert.rejects(() => checkQueries(repo), /ORDER BY a number descending/);
    for (const row of QUERY_DATASET) await repo.delete(row.uuid);
    // And the other way round
    repo.ties = "ascending";
    await assert.rejects(() => checkQueries(repo, { ties: "direction" }), /ORDER BY a number descending/);
  }

  @test
  async increments() {
    for (const repo of this.repositories()) {
      await checkIncrements(repo);
    }
  }

  @test
  async emptyValues() {
    for (const repo of this.repositories()) {
      await checkEmptyValues(repo);
    }
  }

  @test
  async upserts() {
    for (const repo of this.repositories()) {
      await checkUpserts(repo);
    }
  }

  @test
  async errors() {
    for (const repo of this.repositories()) {
      await checkErrors(repo, { data: index => ({ uuid: `err${index}` }) });
    }
  }

  @test
  async checksCanBeSkipped() {
    const repo = new MemoryRepository<any>(Row, ["uuid"]);
    await checkIncrements(repo, { skip: ["null"] });
    await checkUpserts(repo, { skip: ["sequence", "concurrent", "deletion"] });
    await checkUpserts(repo, { skip: ["events"] });
    const data = (index: number) => ({ uuid: `skipped${index}` });
    await checkErrors(repo, { data, skip: ["get", "create", "delete", "patch", "missing"] });
    await checkErrors(repo, { data, skip: ["missing"] });
    assert.deepStrictEqual((await repo.query("")).results, []);
  }

  @test
  async errorsOfTheStores() {
    const repo = new MemoryRepository<any>(Row, ["uuid"]);
    const failure = async (run: () => Promise<unknown>) => run().then(assert.fail, (err: any) => err);
    const refused = await failure(() => repo.patch("none", { label: "a" }, "label", "b"));
    assert.ok(refused instanceof UpdateConditionFailError);
    assert.deepStrictEqual([refused.getCode(), refused.getResponseCode()], ["STORE_UPDATE_CONDITION_FAILED", 412]);
    await repo.create({ uuid: "taken" });
    const taken = await failure(() => repo.create({ uuid: "taken" }));
    assert.ok(taken instanceof AlreadyExistsError);
    assert.deepStrictEqual(
      [taken.getCode(), taken.getResponseCode(), taken.message],
      [taken.code, 409, "Already exists: taken"]
    );
    const missing = await failure(() => repo.patch("none", { label: "a" }));
    assert.ok(missing instanceof StoreNotFoundError && missing instanceof ModelNotFoundError);
    assert.deepStrictEqual([missing.getCode(), missing.getResponseCode()], ["STORE_NOTFOUND", 404]);
    // The item of a missing object, expected without a field
    assert.ok(
      (await failure(() => repo.upsertItemToCollection("none", "items", { name: "a" }, 0, undefined, "a"))) instanceof
        UpdateConditionFailError
    );
    assert.ok(
      (await failure(() => repo.deleteItemFromCollection("none", "items", 0, undefined, "a"))) instanceof
        UpdateConditionFailError
    );
    // Another failure of a read is not a missing object
    (repo as any).getSync = () => {
      throw new Error("unreadable");
    };
    await assert.rejects(() => repo.patch("taken", { label: "a" }), /unreadable/);
  }

  @test
  async aRefusedQueryIsNotASkippedOne() {
    const refused = { "ORDER BY two attributes": /ORDER BY on several attributes is not supported/ };
    await checkQueries(new LimitedRepository(Row, ["uuid"]), {
      refused,
      data: row => ({ extra: row.uuid }),
      pageSizes: [2]
    });
    // A store that skips the ORDER BY fails the check, whether it is declared refused or not
    const silent = new LimitedRepository(Row, ["uuid"]);
    silent.silent = true;
    await assert.rejects(() => checkQueries(silent, { refused }), /ORDER BY two attributes: should be refused/);
    for (const row of QUERY_DATASET) await silent.delete(row.uuid);
    await assert.rejects(() => checkQueries(silent), /ORDER BY two attributes/);
    for (const row of QUERY_DATASET) await silent.delete(row.uuid);
    await checkQueries(silent, { skip: ["ORDER BY two attributes"] });
  }

  @test
  async aStoreThatDiffersFailsTheChecks() {
    const silent = new LimitedRepository(Row, ["uuid"]);
    silent.silent = true;
    await assert.rejects(() => checkIncrements(silent), /an increment of a text should be refused/);
    await checkIncrements(silent, { skip: ["text"], counter: "count", text: "name", data: i => ({ uuid: `i${i}` }) });
    await checkIncrements(silent, { skip: ["number", "float", "large", "missing", "text"] });
    await assert.rejects(() => checkEmptyValues(silent), /text: a patch should store it/);
    await checkEmptyValues(new LimitedRepository(Row, ["uuid"]), {
      skip: ["nested"],
      text: "name",
      any: "value",
      object: "holder",
      data: i => ({ uuid: `e${i}` })
    });
  }

  @test
  async incrementOfWhatIsNotANumber() {
    const repo: any = new MemoryRepository(Row, ["uuid"]);
    await repo.create({ uuid: "n", text: "5", flag: true, none: null, nested: { text: "a" } });
    for (const info of [{ text: 1 }, { flag: 1 }, { "nested.text": 1 }, { count: "1" }]) {
      await assert.rejects(
        () => repo.incrementAttributes("n", info),
        (err: any) =>
          err instanceof NotANumberError && err.getCode() === "NOT_A_NUMBER" && err.getResponseCode() === 409
      );
    }
    // Nothing of a refused increment is written
    await assert.rejects(() => repo.incrementAttributes("n", { count: 1, text: 1 }), NotANumberError);
    assert.strictEqual((await repo.get("n")).count, undefined);
    // A null counts from zero, as a missing attribute
    await repo.incrementAttributes("n", { none: 2, count: 3 });
    assert.deepStrictEqual([(await repo.get("n")).none, (await repo.get("n")).count], [2, 3]);
  }
}
