import { toAggregationQuery } from "@webda/ql";
import { UpdateConditionFailError } from "@webda/core";
import { SQLRepository } from "@webda/sql";
import type { SQLClient } from "@webda/sql";
import { describe, expect, it } from "vitest";
import { globPattern, jsonPath, SQLiteDialect } from "./dialect.js";

class FakeModel {}

function recorder() {
  const statements: { q: string; values?: any[] }[] = [];
  const client: SQLClient = {
    query: async (q: string, values?: any[]) => {
      statements.push({ q, values });
      return { rows: [], rowCount: 1 };
    }
  };
  const repo = new SQLRepository(
    FakeModel as any,
    ["uuid"],
    client,
    "items",
    undefined,
    undefined,
    undefined,
    new SQLiteDialect()
  );
  return { repo, statements, last: () => statements[statements.length - 1] };
}

async function where(query: string, ...values: string[]): Promise<string> {
  const { repo, statements } = recorder();
  await repo.query(query);
  expect(statements[0].values).toEqual(values);
  return statements[0].q.replace(/^SELECT \* FROM items WHERE /, "").replace(/ ORDER BY uuid LIMIT \d+$/, "");
}

const T = (p: string) =>
  `(CASE json_type(data, '${p}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(data ->> '${p}' AS TEXT) END)`;
const LIST = (p: string) => `json_type(data -> '${p}') = 'array'`;
const NUM = (p: string) =>
  `(CASE WHEN json_type(data -> '${p}') IN ('integer', 'real') THEN data -> '${p}' ->> '$' END)`;

describe("helpers", () => {
  it("builds JSON paths with array indexes for numeric segments", () => {
    expect(jsonPath(["a", "b"])).toBe("$.a.b");
    expect(jsonPath(["tags", "0"])).toBe("$.tags[0]");
    expect(jsonPath(["list", "1", "v"])).toBe("$.list[1].v");
    expect(() => jsonPath(["bad-key!"])).toThrow("Invalid attribute: bad-key!");
    expect(new SQLiteDialect().isType("x", "array" as any)).toBe("json_type(x) = 'array'");
  });

  it("translates LIKE patterns to GLOB", () => {
    expect(globPattern("a%")).toBe("a*");
    expect(globPattern("a_c")).toBe("a?c");
    expect(globPattern("100\\%")).toBe("100%");
    expect(globPattern("x\\_y")).toBe("x_y");
    expect(globPattern("*?[")).toBe("[*][?][[]");
    expect(globPattern("a\\\\%")).toBe("a\\*");
    expect(globPattern("a\\b%%c")).toBe("a\\b*c");
  });
});

describe("SQLiteDialect query translation", () => {
  it("compares strings on the text of the value", async () => {
    expect(await where("s = 'x'", "x")).toBe(`${T("$.s")} = ?1`);
    expect(await where("a.b IS NOT NULL")).toBe(`${T("$.a.b")} IS NOT NULL`);
  });

  it("types number and boolean comparisons", async () => {
    expect(await where("n < 2")).toBe(`${NUM("$.n")} < 2`);
    expect(await where("b = TRUE")).toBe(
      `(CASE WHEN json_type(data -> '$.b') IN ('true', 'false') THEN data -> '$.b' ->> '$' END) = TRUE`
    );
  });

  it("uses IS NOT for !=", async () => {
    expect(await where("s != 'x'", "x")).toBe(`(${T("$.s")} IS NOT ?1 AND ${T("$.s")} IS NOT NULL)`);
  });

  it("translates CONTAINS with json_each", async () => {
    expect(await where("tags CONTAINS 'x'", "x")).toBe(
      `(json_type(data -> '$.tags') = 'array' AND EXISTS (SELECT 1 FROM json_each(data -> '$.tags') WHERE value = ?1 AND type = 'text'))`
    );
    const dialect = new SQLiteDialect();
    expect(dialect.contains("x", 1)).toBe(
      `(json_type(x) = 'array' AND EXISTS (SELECT 1 FROM json_each(x) WHERE value = 1 AND type IN ('integer', 'real')))`
    );
    expect(dialect.contains("x", true)).toBe(
      `(json_type(x) = 'array' AND EXISTS (SELECT 1 FROM json_each(x) WHERE value = 1 AND type = 'true'))`
    );
    expect(dialect.contains("x", false)).toContain("type = 'false'");
  });

  it("translates a LIKE prefix to a case-sensitive GLOB, any other pattern to the function of the client", async () => {
    expect(await where("s LIKE 'o''brien%'", "o'brien*")).toBe(`(${T("$.s")} GLOB ?1 AND NOT ${LIST("$.s")})`);
    expect(await where("s LIKE 'a*'", "a[*]")).toBe(`(${T("$.s")} GLOB ?1 AND NOT ${LIST("$.s")})`);
    expect(await where("s LIKE '%'", "*")).toBe(`(${T("$.s")} GLOB ?1 AND NOT ${LIST("$.s")})`);
    expect(await where("s LIKE '%o''brien%'", "%o'brien%")).toBe(
      `(webda_like(${T("$.s")}, ?1) AND NOT ${LIST("$.s")})`
    );
    expect(await where("s LIKE 'a_'", "a_")).toBe(`(webda_like(${T("$.s")}, ?1) AND NOT ${LIST("$.s")})`);
    expect(await where("s LIKE 'a%b'", "a%b")).toBe(`(webda_like(${T("$.s")}, ?1) AND NOT ${LIST("$.s")})`);
  });

  it("binds the values, whatever they hold", async () => {
    expect(await where("name = 'x'' OR 1=1 --'", "x' OR 1=1 --")).toBe(`${T("$.name")} = ?1`);
  });

  it("uses ?n placeholders", async () => {
    const { repo, last } = recorder();
    await repo.get("a").catch(() => undefined);
    expect(last().q).toBe("SELECT data FROM items WHERE uuid=?1");
    await repo.create({ uuid: "a" });
    expect(last().q).toBe("INSERT INTO items(uuid,data) VALUES(?1, ?2)");
  });
});

describe("SQLiteDialect writes", () => {
  it("writes the paths of a patch with json_set and removes its undefined keys", () => {
    const args: any[] = [];
    const expression = new SQLiteDialect().patchDocument(
      "data",
      { n: 3, "meta.deep.x": { y: 1 }, "meta.old": undefined, gone: undefined },
      args
    );
    const parent = (bound: string) =>
      `${bound}, json(CASE WHEN json_type(data, ${bound}) = 'object' THEN json_extract(data, ${bound}) ELSE '{}' END)`;
    expect(expression).toBe(
      `json_remove(json_set(json_set(json_set(data, ${parent("?1")}, ${parent("?2")}), '$.n', json(?3)), ?4, json(?5)), ?6, ?7)`
    );
    expect(args).toEqual([
      '$."meta"',
      '$."meta"."deep"',
      "3",
      '$."meta"."deep"."x"',
      '{"y":1}',
      '$."gone"',
      '$."meta"."old"'
    ]);
    // A key is bound as a JSON text: a quote or a backslash in it is escaped
    const odd: any[] = [];
    new SQLiteDialect().patchDocument("data", { 'a.b"c\\d': undefined }, odd);
    expect(odd).toEqual(['$."a"."b\\"c\\\\d"']);
    expect(new SQLiteDialect().patchDocument("data", {}, [])).toBe("data");
  });

  it("patches top-level keys with json_set and keeps the stored type", async () => {
    const { repo, last } = recorder();
    await repo.patch("a", { n: 3, tags: ["x"], gone: null });
    const merge = "json_set(data, '$.n', json(?1), '$.tags', json(?2), '$.gone', json(?3))";
    expect(last().q).toBe(
      `UPDATE items SET data = CASE WHEN json_type(data, '$.__type') IS NOT NULL THEN json_set((${merge}), '$.__type', COALESCE(json(?5) ->> NULLIF(lower(data ->> '$.__type'), ''), data ->> '$.__type')) ELSE ${merge} END WHERE uuid=?4`
    );
    expect(last().values).toEqual(["3", '["x"]', "null", "a", "{}"]);
  });

  it("emptyPatchKeepsData", async () => {
    const { repo, last } = recorder();
    // The stored type is never taken from the data
    for (const data of [{}, { __type: "X" } as any]) {
      await repo.patch("a", data);
      expect(last().q).toBe(
        "UPDATE items SET data = CASE WHEN json_type(data, '$.__type') IS NOT NULL THEN json_set((data), '$.__type', COALESCE(json(?2) ->> NULLIF(lower(data ->> '$.__type'), ''), data ->> '$.__type')) ELSE data END WHERE uuid=?1"
      );
      expect(last().values).toEqual(["a", "{}"]);
    }
  });

  it("rejectsInvalidKeys", async () => {
    const { repo } = recorder();
    await expect(repo.patch("a", { "a-b": 1 })).rejects.toThrow(/Invalid attribute/);
    await expect(repo.removeAttribute("a", "a.b" as any)).rejects.toThrow(/Invalid attribute/);
    await expect(repo.upsertItemToCollection("a", "fi les" as any, {} as any)).rejects.toThrow(/Invalid attribute/);
    await expect(repo.deleteItemFromCollection("a", "files" as any, -1)).rejects.toThrow(/Invalid index/);
  });

  it("removes, increments and edits collections with JSON1 functions", async () => {
    const { repo, last } = recorder();
    await repo.removeAttribute("a", "n" as any);
    expect(last().q).toBe("UPDATE items SET data = json_remove(data, '$.' || ?1) WHERE uuid=?2");
    expect(last().values).toEqual(["n", "a"]);
    await repo.incrementAttributes("a", { count: 2, other: -1 } as any);
    expect(last().q).toBe(
      "UPDATE items SET data = json_set(data, '$.count', COALESCE(data ->> '$.count', 0) + ?1, '$.other', COALESCE(data ->> '$.other', 0) + ?2) WHERE uuid=?3 AND (NULLIF(data -> '$.count', 'null') IS NULL OR json_type(NULLIF(data -> '$.count', 'null')) IN ('integer', 'real')) AND (NULLIF(data -> '$.other', 'null') IS NULL OR json_type(NULLIF(data -> '$.other', 'null')) IN ('integer', 'real'))"
    );
    expect(last().values).toEqual([2, -1, "a"]);
    await repo.upsertItemToCollection("a", "files" as any, { name: "l'été" } as any);
    expect(last().q).toBe(
      "UPDATE items SET data = json_set(data, '$.files', json(json_insert(COALESCE(data -> '$.files', '[]'), '$[#]', json(?1)))) WHERE uuid=?2"
    );
    expect(last().q).not.toContain("l'été");
    await repo.upsertItemToCollection("a", "files" as any, { name: "x" } as any, 1, "hash", "h2");
    expect(last().q).toMatch(
      /CASE WHEN json_array_length\(COALESCE\(data -> '\$\.files', '\[\]'\)\) > 1 THEN json_set\(COALESCE\(data -> '\$\.files', '\[\]'\), '\$\[1\]', json\(\?1\)\) ELSE json_insert.* AND data ->> '\$\.files\[1\]\.hash' = \?3$/
    );
    expect(last().values).toEqual([JSON.stringify({ name: "x" }), "a", "h2"]);
    // An append has no item to check
    await expect(
      repo.upsertItemToCollection("a", "files" as any, { name: "x" } as any, undefined, "hash", "h2")
    ).rejects.toThrow(UpdateConditionFailError);
    await repo.deleteItemFromCollection("a", "files" as any, 0);
    expect(last().q).toMatch(/json_remove\(COALESCE\(data -> '\$\.files', '\[\]'\), '\$\[0\]'\)/);
    await repo.deleteItemFromCollection("a", "files" as any, 0, "hash", "h2");
    expect(last().q).toMatch(/ AND data ->> '\$\.files\[0\]\.hash' = \?2$/);
  });

  it("sets the @updatedAt attribute of the model in its partial updates", async () => {
    const { repo, last } = recorder();
    (FakeModel as any).Metadata = { Timestamps: { updatedAt: "modified" } };
    try {
      const at = ", '\\$\\.modified', '\\d{4}-[^']+Z'\\) WHERE uuid=\\?";
      await repo.removeAttribute("a", "n" as any);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = json_set\\(json_remove\\(data, '\\$\\.' \\|\\| \\?1\\)${at}2$`)
      );
      await repo.incrementAttributes("a", { count: 2 } as any);
      expect(last().q).toMatch(
        new RegExp(
          `^UPDATE items SET data = json_set\\(json_set\\(data, '\\$\\.count', .* \\+ \\?1\\)${at}2 AND \\(.*\\)$`
        )
      );
      await repo.upsertItemToCollection("a", "files" as any, { name: "x" } as any);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = json_set\\(json_set\\(data, '\\$\\.files', .*\\)${at}2$`)
      );
      await repo.deleteItemFromCollection("a", "files" as any, 0);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = json_set\\(json_set\\(data, '\\$\\.files', .*\\)${at}1$`)
      );
      // The attribute goes in the statement: checked like any key
      (FakeModel as any).Metadata = { Timestamps: { updatedAt: "mod'ified" } };
      await expect(repo.incrementAttributes("a", { count: 2 } as any)).rejects.toThrow(/Invalid attribute/);
    } finally {
      delete (FakeModel as any).Metadata;
    }
  });

  it("applies bulk assignments with one json_set, creating parents and indexing arrays", async () => {
    const { repo, last } = recorder();
    await repo.updateMany("UPDATE SET name = 'even', profile.level = 3, list.1.v = 3 WHERE n = 1 LIMIT 1");
    const ensure = (p: string) =>
      `'${p}', json(COALESCE(CASE WHEN json_type(data, '${p}') IN ('object', 'array') THEN data -> '${p}' END, '{}'))`;
    expect(last().q).toBe(
      `UPDATE items SET data = json_set(data, '$.name', json(?1), ${ensure("$.profile")}, '$.profile.level', json(?2), ${ensure("$.list")}, ${ensure("$.list[1]")}, '$.list[1].v', json(?3)) WHERE ` +
        `(${NUM("$.n")} = 1) AND uuid IN (SELECT uuid FROM items WHERE (${NUM("$.n")} = 1) LIMIT 1)`
    );
    expect(last().values).toEqual(['"even"', "3", "3"]);
  });

  it("builds aggregations on JSON1", () => {
    const { repo } = recorder();
    const { sql } = (repo as any).buildAggregationSQL(
      toAggregationQuery({ groupBy: ["team.name"], metrics: { n: { count: "*" } }, limit: 3 } as any),
      undefined,
      []
    );
    const x = `NULLIF(data -> '$.team.name', 'null')`;
    expect(sql).toBe(
      `SELECT ${x} AS "g0", COUNT(*) AS "m0" FROM items WHERE TRUE GROUP BY 1 ORDER BY ` +
        `CASE WHEN ${x} IS NULL THEN NULL WHEN json_type(${x}) IN ('integer', 'real') THEN 1 WHEN json_type(${x}) = 'text' THEN 2 ELSE 3 END ASC NULLS FIRST, ` +
        `CASE WHEN json_type(${x}) IN ('integer', 'real') THEN (${x} ->> '$') END ASC NULLS FIRST, ` +
        `(CASE WHEN json_type(${x}) = 'text' THEN (${x} ->> '$') END) COLLATE BINARY ASC NULLS FIRST, ` +
        `${x} ASC NULLS FIRST LIMIT 3`
    );
  });

  it("maps a primary key violation to Already exists", async () => {
    const client: SQLClient = {
      query: async () => {
        throw Object.assign(new Error("UNIQUE constraint failed: items.uuid"), {
          code: "ERR_SQLITE_ERROR",
          errcode: 1555
        });
      }
    };
    const repo = new SQLRepository(
      FakeModel as any,
      ["uuid"],
      client,
      "items",
      undefined,
      undefined,
      undefined,
      new SQLiteDialect()
    );
    await expect(repo.create({ uuid: "dup" })).rejects.toThrow("Already exists: dup");
  });
});
