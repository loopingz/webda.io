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
});
