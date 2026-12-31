import { describe, expect, it } from "vitest";
import { WebdaError } from "@webda/core";
import { createIfMissing, mapStatementError, sqlString } from "./dialect.js";
import { SQLComparisonExpression } from "./comparison.js";

describe("SQLComparisonExpression", () => {
  const dialect: any = {
    like: (text: string, pattern: string) => `${text} LIKE ${sqlString(pattern)}`,
    isType: (json: string, type: string) => `${json} IS ${type}`
  };

  it("leaves the lists out of LIKE when it knows the JSON value of the attribute", () => {
    expect(new SQLComparisonExpression("LIKE", "T(s)", "a%", dialect, "V(s)").toString()).toBe(
      "(T(s) LIKE 'a%' AND NOT V(s) IS array)"
    );
    expect(new SQLComparisonExpression("LIKE", "T(s)", "a%", dialect).toString()).toBe("T(s) LIKE 'a%'");
  });
});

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

describe("mapStatementError", () => {
  it("answers a 400 for a refused character only", () => {
    const err = new Error("untranslatable character");
    const mapped = mapStatementError({ isRefusedText: () => true }, "INSERT", err);
    expect(mapped).toBeInstanceOf(WebdaError.BadRequest);
    expect((mapped as WebdaError.HttpError).getResponseCode()).toBe(400);
    expect(mapStatementError({ isRefusedText: () => false }, "INSERT", err)).toBe(err);
    expect(mapStatementError({}, "INSERT", err)).toBe(err);
  });
});
