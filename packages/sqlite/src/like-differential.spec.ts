import * as WebdaQL from "@webda/ql";
import { SQLRepository } from "@webda/sql";
import type { SQLClient } from "@webda/sql";
import { LIKE_PARITY_PATTERNS, LIKE_PARITY_VALUES } from "@webda/sql/lib/test";
import { describe, expect, it } from "vitest";
import { loadSQLite, SQLiteClient } from "./connection.js";
import { SQLiteDialect } from "./dialect.js";

class FakeModel {}

/**
 * Statement giving the keys of the rows the SQLite document store finds for a query
 * @param query - the WebdaQL query
 * @returns the statement and its parameters
 */
async function select(query: string): Promise<[string, any[]]> {
  const statements: [string, any[]][] = [];
  const client: SQLClient = {
    query: async (q: string, values: any[] = []) => {
      statements.push([q, values]);
      return { rows: [], rowCount: 0 };
    }
  };
  const repo = new SQLRepository(
    FakeModel as any,
    ["uuid"],
    client,
    "likes",
    undefined,
    undefined,
    undefined,
    new SQLiteDialect()
  );
  await repo.query(query);
  const [statement, values] = statements[0];
  return [statement.replace(/^SELECT \*/, "SELECT uuid"), values];
}

describe("LIKE in memory and on SQLite", () => {
  it("answers the same for every pattern and value", async () => {
    const { DatabaseSync } = await loadSQLite();
    const db = new DatabaseSync(":memory:");
    try {
      const client = new SQLiteClient(db);
      await client.query(new SQLiteDialect().createTable("likes"));
      const rows = LIKE_PARITY_VALUES.map((s, index) => ({ uuid: `r${index}`, s }));
      for (const row of rows) {
        await client.query("INSERT INTO likes(uuid, data) VALUES(?1, ?2)", [row.uuid, JSON.stringify(row)]);
      }
      const differences: string[] = [];
      for (const pattern of LIKE_PARITY_PATTERNS) {
        const query = WebdaQL.escape(["s LIKE ", ""], [pattern]);
        const validator = new WebdaQL.QueryValidator(query);
        const memory = rows.filter(row => validator.eval(row)).map(row => row.uuid);
        const sqlite = (await client.query(...(await select(query)))).rows.map(row => row.uuid);
        if (memory.sort().join() !== sqlite.sort().join()) {
          differences.push(`${JSON.stringify(pattern)}: memory ${memory.join()} sqlite ${sqlite.join()}`);
        }
      }
      expect(differences).toEqual([]);
      // The corpus is not vacuous
      const anchored = new WebdaQL.QueryValidator("s LIKE 'admin'");
      expect(rows.filter(row => anchored.eval(row)).map(row => row.s)).toEqual(["admin"]);
    } finally {
      db.close();
    }
  });

  // Spends whole budgets, slow with coverage on a loaded machine
  it("bounds the steps of one statement, over its terms and its rows", { timeout: 60000 }, async () => {
    const { DatabaseSync } = await loadSQLite();
    const db = new DatabaseSync(":memory:");
    try {
      const client = new SQLiteClient(db);
      await client.query(new SQLiteDialect().createTable("likes"));
      for (let i = 0; i < 4; i++) {
        await client.query("INSERT INTO likes(uuid, data) VALUES(?1, ?2)", [
          `r${i}`,
          JSON.stringify({ s: "a".repeat(100000) })
        ]);
      }
      await client.query("INSERT INTO likes(uuid, data) VALUES('none', '{}')");
      const likes = (count: number) => Array.from({ length: count }, (_, i) => `s LIKE '%b${i}%'`).join(" OR ");
      const count = async (terms: number) => (await client.query(...(await select(likes(terms))))).rowCount;
      expect(await count(50)).toBe(0);
      // Each statement has its own budget: running it again is not refused
      expect(await count(50)).toBe(0);
      await expect(count(200)).rejects.toThrow(WebdaQL.QueryCostError);
      expect(await count(1)).toBe(0);

      // One client request has one budget, whatever the number of its statements
      const request = new WebdaQL.EvaluationBudget();
      WebdaQL.setEvaluationBudgetProvider(() => request);
      expect(await count(50)).toBe(0);
      expect(request.used).toBeGreaterThanOrEqual(4 * 50 * 2 * 100000);
      await expect(count(50)).rejects.toThrow(WebdaQL.QueryCostError);
    } finally {
      WebdaQL.setEvaluationBudgetProvider();
      db.close();
    }
  });
});
