import { describe, expect, it } from "vitest";
import { createIfMissing, sqlString } from "./dialect.js";

describe("sqlString", () => {
  it("doubles single quotes and keeps backslashes", () => {
    expect(sqlString("x' OR 1=1 --")).toBe("'x'' OR 1=1 --'");
    expect(sqlString("c:\\dir")).toBe("'c:\\dir'");
  });
});

describe("createIfMissing", () => {
  const race = new Error("created meanwhile");
  const dialect = { isCreatedMeanwhile: (err: unknown) => err === race };
  /**
   * @param errors - what the first statements fail with
   * @returns a client, and the statements it received
   */
  const clientFailing = (...errors: Error[]) => {
    const statements: string[] = [];
    const query = async (statement: string) => {
      statements.push(statement);
      const err = errors.shift();
      if (err) throw err;
      return { rows: [], rowCount: 0 };
    };
    return { client: { query }, statements };
  };

  it("runs the statement again when another instance created the object", async () => {
    const { client, statements } = clientFailing(race, race);
    await createIfMissing(client, dialect, "CREATE");
    expect(statements).toEqual(["CREATE", "CREATE", "CREATE"]);
  });

  it("stops after a few attempts", async () => {
    const { client, statements } = clientFailing(...Array(10).fill(race));
    await expect(createIfMissing(client, dialect, "CREATE")).rejects.toBe(race);
    expect(statements.length).toBe(5);
  });

  it("fails at once on any other error", async () => {
    const other = new Error("permission denied");
    for (const engine of [dialect, {}]) {
      const { client, statements } = clientFailing(other);
      await expect(createIfMissing(client, engine, "CREATE")).rejects.toBe(other);
      expect(statements.length).toBe(1);
    }
  });
});
