import { describe, expect, it } from "vitest";
import { WebdaError } from "@webda/core";
import { RelationalRepository } from "./repository.js";
import { RelationalStoreSupport } from "./support.js";

describe("relational stores of several instances", () => {
  it("create the referenced JSON tables again when another instance does it meanwhile", async () => {
    const statements: string[] = [];
    const client = {
      query: async (q: string) => {
        statements.push(q);
        if (statements.length === 1) throw new Error("exists");
        return { rows: [], rowCount: 0 };
      }
    };
    const support = {
      getSchemaPlan: () => {},
      host: { getParameters: () => ({}) },
      referencedTables: { A: { table: "docs" }, B: { table: "docs" } },
      dialect: { createTable: (t: string) => `CREATE ${t}`, isCreatedMeanwhile: (e: Error) => e.message === "exists" },
      manager: { sync: async () => [] }
    };
    expect(await RelationalStoreSupport.prototype.sync.call(support as any, client, [])).toEqual([]);
    expect(statements).toEqual(["CREATE docs", "CREATE docs"]);
  });

  it("answer a 400 for a refused text", () => {
    const repository = {
      sql: {
        uniqueViolation: () => undefined,
        isForeignKeyViolation: () => undefined,
        isRefusedText: (e: Error) => e.message === "refused"
      }
    };
    const map = (err: Error) => RelationalRepository.prototype.mapError.call(repository as any, "INSERT", err);
    expect(map(new Error("refused"))).toBeInstanceOf(WebdaError.BadRequest);
    const other = new Error("connection lost");
    expect(map(other)).toBe(other);
  });

  /**
   * A repository of one table `docs (id, tags)` whose statements are recorded instead of run
   * @param stored - the object that the table holds
   * @returns the repository and what it ran
   */
  function recorded(stored: Record<string, unknown>) {
    const ran: string[] = [];
    const repository = Object.assign(Object.create(RelationalRepository.prototype), {
      table: "docs",
      mapping: {
        primaryKey: ["id"],
        toRow: (json: Record<string, unknown>) => ({
          columns: Object.keys(json),
          values: Object.values(json).map(value => JSON.stringify(value)),
          junctions: []
        })
      },
      q: (name: string) => name,
      getPrimaryKey: (key: string, full?: boolean) => (full ? { id: key } : key),
      modelIdentifier: () => "Doc",
      pkCondition: () => "id = ?",
      getQueryCondition: () => " AND version = ?",
      selectList: () => "*",
      toInstances: async () => [stored],
      assignments: (row: { columns: string[]; values: unknown[] }) =>
        row.columns.map((c, i) => `${c} = ${row.values[i]}`),
      writeJunctions: async () => {},
      mapError: (_q: string, err: unknown) => err,
      transact: async (fn: (tx: unknown) => Promise<void>) => {
        ran.push("BEGIN");
        await fn("tx");
        ran.push("COMMIT");
      },
      maybeTransact: async (_needed: boolean, _q: string, fn: (tx: unknown) => Promise<void>) => fn(undefined),
      run: async (tx: unknown, q: string) => {
        ran.push(`${tx ?? "client"}: ${q}`);
        return { rows: [{}], rowCount: repository.found };
      },
      found: 1
    });
    return { repository: repository as RelationalRepository<any> & { found: number }, ran };
  }

  it("write a path with the rest of its attribute, read in the transaction that locked the row", async () => {
    const { repository, ran } = recorded({ id: "a", tags: { kept: 1, old: 2 } });
    await repository.patch("a", { "tags.added": 3, "tags.old": undefined }, "version", 4);
    expect(ran).toEqual([
      "BEGIN",
      "tx: UPDATE docs SET id = id WHERE id = ? AND version = ?",
      "tx: SELECT * FROM docs WHERE id = ?",
      'tx: UPDATE docs SET tags = {"kept":1,"added":3} WHERE id = ? AND version = ?',
      "COMMIT"
    ]);
  });

  it("write the attributes of a patch without a transaction", async () => {
    const { repository, ran } = recorded({});
    expect((repository as any).tableRef()).toBe("docs");
    await repository.patch("a", { tags: { only: 1 }, __type: "Other" });
    await repository.patch("a", undefined);
    expect(ran).toEqual([
      'client: UPDATE docs SET tags = {"only":1} WHERE id = ?',
      "client: UPDATE docs SET  WHERE id = ?"
    ]);
  });

  it("refuse the path of a row that is not there", async () => {
    const { repository, ran } = recorded({});
    repository.found = 0;
    await expect(repository.patch("a", { "tags.added": 3 })).rejects.toThrow(/not found/i);
    expect(ran).toEqual(["BEGIN", "tx: UPDATE docs SET id = id WHERE id = ?"]);
  });
});
