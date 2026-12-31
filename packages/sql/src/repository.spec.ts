import { describe, expect, it } from "vitest";
import { StoreNotFoundError, UpdateConditionFailError, WebdaError } from "@webda/core";
import { NotANumberError, ScanBudget, ScanLimitError, setScanBudgetProvider } from "@webda/models";
import type { SQLClient, SQLDialect } from "./dialect.js";
import { sqlValue } from "./dialect.js";
import { SQLRepository } from "./repository.js";

/** A dialect that tags every fragment so the repository assembly can be read in the SQL */
class TagDialect implements SQLDialect {
  binaryCollation = "COLLATE X";
  placeholder = (i: number) => `?${i}`;
  jsonParam = (i: number) => `J(?${i})`;
  jsonText = (p: string[]) => `T(${p.join("/")})`;
  jsonValue = (p: string[]) => `V(${p.join("/")})`;
  jsonValueOrNull = (p: string[]) => `N(${p.join("/")})`;
  keyText = (k: string) => `K(${k})`;
  isType = (j: string, t: string) => `${j} IS ${t}`;
  asNumber = (j: string) => `NUM(${j})`;
  asString = (j: string) => `STR(${j})`;
  typedAttribute = (_t: string, j: string, type: string) => `TYPED(${j},${type})`;
  distinctFrom = (l: string, r: string) => `${l} <> ${r}`;
  contains = (j: string, v: any) => `${j} HAS ${JSON.stringify(v)}`;
  like = (t: string, p: string) => `${t} LIKE ${sqlValue(p)}`;
  createTable = (t: string) => `CREATE ${t}`;
  isUniqueViolation = (err: any) => err?.code === "DUP";
  hasStoredType = () => "HASTYPE";
  keptType = (i: number) => `KEPT(?${i})`;
  withStoredType = (j: string, t: string) => `TYPED(${j}, ${t})`;
  shallowMerge = (j: string, patch: any, args: any[]) => {
    args.push(JSON.stringify(patch));
    return `MERGE(${j}, ?${args.length})`;
  };
  patchDocument = (j: string, patch: any, args: any[]) => this.shallowMerge(j, patch, args);
  removeKey = (a: string, args: any[]) => {
    args.push(a);
    return `REMOVE(?${args.length})`;
  };
  setUpdatedAt = (e: string, d?: { attribute: string; date: string }) =>
    d ? `AT(${e}, ${d.attribute}, ${d.date})` : e;
  increment = (e: any[], d: any, args: any[]) => {
    e.forEach(x => args.push(x.value));
    return this.setUpdatedAt(`INC(${e.map(x => x.property).join(",")})`, d);
  };
  setCollectionItem = (a: string, i: number, idx: number | undefined, d?: any) =>
    this.setUpdatedAt(`SETITEM(${a}, ?${i}, ${idx})`, d);
  removeCollectionItem = (a: string, idx: number, d?: any) => this.setUpdatedAt(`DELITEM(${a}, ${idx})`, d);
  collectionItemCondition = (a: string, idx: any, f: string, p: number) => `ITEM(${a}, ${idx}, ${f}) = ?${p}`;
  bulkAssign = (_t: string, as: any[], args: any[]) => {
    as.forEach(x => args.push(JSON.stringify(x.value)));
    return `ASSIGN(${as.map(x => x.field).join(",")})`;
  };
  backfillTypes = (t: string) => `BACKFILL ${t}`;
  countStoredTypes = (t: string) => `COUNT ${t}`;
  isObjectRow = () => "ISOBJ";
  decode = (v: any) => (typeof v === "string" ? JSON.parse(v) : v);
}

class Item {
  uuid!: string;
  name?: string;
  load(data: any) {
    Object.assign(this, data);
    return this;
  }
}

/** Sort keys of the `name` attribute: its type, its number, its text, then its value */
const BY_NAME =
  "CASE WHEN N(name) IS NULL THEN NULL WHEN N(name) IS number THEN 1 WHEN N(name) IS string THEN 2 ELSE 3 END ASC NULLS FIRST, " +
  "CASE WHEN N(name) IS number THEN NUM(N(name)) END ASC NULLS FIRST, " +
  "(CASE WHEN N(name) IS string THEN STR(N(name)) END) COLLATE X ASC NULLS FIRST, N(name) ASC NULLS FIRST";

function make(rowCount = 1, data: any = JSON.stringify({ uuid: "a", name: "found" }), text = false) {
  const events: { q: string; values?: any[] }[] = [];
  const client: SQLClient = {
    query: async (q: string, values?: any[]) => {
      events.push({ q, values });
      if (q.includes(" AND NOT (")) {
        // The rows an increment left because their value is not a number
        return { rows: text ? [{ uuid: "a" }] : [], rowCount: 0 };
      }
      return { rows: [{ data, uuid: "a" }], rowCount };
    }
  };
  const repo = new SQLRepository(
    Item as any,
    ["uuid"],
    client,
    "items",
    undefined,
    async () => {
      events.push({ q: "prepare" });
    },
    undefined,
    new TagDialect()
  );
  return { repo, events, sql: () => events.map(e => e.q), last: () => events[events.length - 1] };
}

describe("SQLRepository", () => {
  it("decodes rows through the dialect and prepares before every statement", async () => {
    const { repo, sql } = make();
    const item = await repo.get("a");
    expect(item).toBeInstanceOf(Item);
    expect(item.name).toBe("found");
    expect(sql()).toEqual(["prepare", "SELECT data FROM items WHERE uuid=?1"]);
  });

  it("reads several keys with one statement per group", async () => {
    const { repo, events } = make();
    const keys = ["b", "a", ...Array.from({ length: 120 }, (_, i) => `k${i}`), "a"];
    const items = await repo.getMany(keys);
    expect(items.map(item => item?.uuid)).toEqual(keys.map(key => (key === "a" ? "a" : undefined)));
    expect(items[1]).toBeInstanceOf(Item);
    const reads = events.filter(e => e.q !== "prepare");
    expect(reads.map(e => e.values!.length)).toEqual([100, 22]);
    expect(reads[0].q).toMatch(/^SELECT uuid, data FROM items WHERE uuid IN \(\?1, \?2, .*\?100\)$/);
  });

  it("creates its table next to other instances, and maps the refused texts", async () => {
    const statements: string[] = [];
    const errors: Error[] = [new Error("exists"), new Error("refused"), new Error("connection lost")];
    const client: SQLClient = {
      query: async (q: string) => {
        statements.push(q);
        const err = statements.length === 2 ? undefined : errors.shift();
        if (err) throw err;
        return { rows: [], rowCount: 0 };
      }
    };
    const dialect: SQLDialect = Object.assign(new TagDialect(), {
      isCreatedMeanwhile: (err: any) => err.message === "exists",
      isRefusedText: (err: any) => err.message === "refused"
    });
    const repo = new SQLRepository(Item as any, ["uuid"], client, "items", undefined, undefined, undefined, dialect);
    await repo.setupTable();
    expect(statements).toEqual(["CREATE items", "CREATE items"]);
    await expect(repo.get("a")).rejects.toBeInstanceOf(WebdaError.BadRequest);
    await expect(repo.get("a")).rejects.toThrow("connection lost");
  });

  it("assembles writes from dialect fragments", async () => {
    const { repo, last } = make();
    await repo.update({ uuid: "a", name: "b" });
    expect(last().q).toBe(
      "UPDATE items SET data = CASE WHEN HASTYPE THEN TYPED(J(?1), KEPT(?3)) ELSE J(?1) END WHERE uuid=?2"
    );
    await repo.patch("a", { name: "b" }, "name", "x");
    expect(last().q).toBe(
      "UPDATE items SET data = CASE WHEN HASTYPE THEN TYPED((MERGE(data, ?1)), KEPT(?3)) ELSE MERGE(data, ?1) END WHERE uuid=?2 AND K(name)=?4"
    );
    expect(last().values).toEqual([JSON.stringify({ name: "b" }), "a", "{}", "x"]);
    // An absent field is matched with IS NULL, never bound: `= NULL` is never true
    await repo.patch("a", { usedAt: 1 } as any, "usedAt" as any, undefined);
    expect(last().q).toMatch(/ WHERE uuid=\?2 AND K\(usedAt\) IS NULL$/);
    expect(last().values).toEqual([JSON.stringify({ usedAt: 1 }), "a", "{}"]);
    await repo.patch("a", undefined as any);
    expect(last().values).toEqual(["{}", "a", "{}"]);
    await repo.delete("a", "name", null);
    expect(last().q).toMatch(/ AND K\(name\) IS NULL$/);
    await repo.removeAttribute("a", "name" as any);
    expect(last().q).toBe("UPDATE items SET data = REMOVE(?1) WHERE uuid=?2");
    await repo.incrementAttributes("a", { count: 2 } as any);
    expect(last().q).toBe(
      "UPDATE items SET data = INC(count) WHERE uuid=?2 AND (N(count) IS NULL OR N(count) IS number)"
    );
    expect(last().values).toEqual([2, "a"]);
    await repo.incrementAttributes("a", { count: 2 } as any, "count" as any, 1);
    expect(last().q).toBe(
      "UPDATE items SET data = INC(count) WHERE uuid=?2 AND (N(count) IS NULL OR N(count) IS number) AND K(count)=?3"
    );
    expect(last().values).toEqual([2, "a", 1]);
    await repo.upsertItemToCollection("a", "files" as any, { v: 1 } as any, 1, "k", "v");
    expect(last().q).toMatch(
      /^UPDATE items SET data = SETITEM\(files, \?1, 1\) WHERE uuid=\?2 AND ITEM\(files, 1, k\) = \?3$/
    );
    await repo.deleteItemFromCollection("a", "files" as any, 0);
    expect(last().q).toBe("UPDATE items SET data = DELITEM(files, 0) WHERE uuid=?1");
    // A model tagging its `@updatedAt` attribute: every partial update sets it, in the same statement
    (Item as any).Metadata = { Timestamps: { updatedAt: "modified" } };
    try {
      const at = "modified, \\d{4}-[^)]+Z\\)";
      await repo.removeAttribute("a", "name" as any);
      expect(last().q).toMatch(new RegExp(`^UPDATE items SET data = AT\\(REMOVE\\(\\?1\\), ${at} WHERE uuid=\\?2$`));
      await repo.incrementAttributes("a", { count: 2 } as any);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = AT\\(INC\\(count\\), ${at} WHERE uuid=\\?2 AND \\(.*\\)$`)
      );
      await repo.upsertItemToCollection("a", "files" as any, { v: 1 } as any);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = AT\\(SETITEM\\(files, \\?1, undefined\\), ${at} WHERE uuid=\\?2$`)
      );
      await repo.deleteItemFromCollection("a", "files" as any, 0);
      expect(last().q).toMatch(
        new RegExp(`^UPDATE items SET data = AT\\(DELITEM\\(files, 0\\), ${at} WHERE uuid=\\?1$`)
      );
      // And a bulk update, as one more assignment
      await repo.updateMany("UPDATE SET name = 'x' WHERE name = 'y'");
      expect(last().q).toBe("UPDATE items SET data = ASSIGN(name,modified) WHERE (T(name) = ?3)");
    } finally {
      delete (Item as any).Metadata;
    }
    await repo.updateMany("UPDATE SET name = 'x', a.b = 1 WHERE name = 'y'");
    expect(last().q).toBe("UPDATE items SET data = ASSIGN(name,a.b) WHERE (T(name) = ?3)");
    expect(last().values).toEqual(['"x"', "1", "y"]);
    await repo.backfillTypes();
  });

  it("maps a unique violation to Already exists", async () => {
    const client: SQLClient = {
      query: async () => {
        throw Object.assign(new Error("dup"), { code: "DUP" });
      }
    };
    const repo = new SQLRepository(
      Item as any,
      ["uuid"],
      client,
      "items",
      undefined,
      undefined,
      undefined,
      new TagDialect()
    );
    await expect(repo.create({ uuid: "x" })).rejects.toThrow("Already exists: x");
  });

  it("continues after the last key, or by number with an order", async () => {
    const { repo, last } = make();
    const { continuationToken } = await repo.query("name = 'x' OR name = 'y' LIMIT 1");
    await repo.query(`name = 'x' OR name = 'y' LIMIT 1 OFFSET '${continuationToken}'`);
    expect(last().q).toContain(") AND (uuid) > (?3) ORDER BY uuid LIMIT 1");
    expect(last().q).toMatch(/WHERE \(.* OR .*\) AND/);
    expect(last().values).toEqual(["x", "y", "a"]);
    expect((await repo.query("ORDER BY name ASC LIMIT 1 OFFSET '4'")).continuationToken).toBe("5");
    expect(last().q).toMatch(/ LIMIT 1 OFFSET 4$/);
    expect((await repo.query("LIMIT 2")).continuationToken).toBeUndefined();
    await expect(repo.query("OFFSET 'abc'")).rejects.toThrow("Invalid continuation token");
  });

  it("breaks the ties of an order by the bytes of the key, unless the query started in the former order", async () => {
    const { repo, last } = make();
    // Without a cheaper order, there is only one
    expect((await repo.query("ORDER BY name ASC LIMIT 1")).continuationToken).toBe("1");
    expect(last().q.endsWith(` ORDER BY ${BY_NAME}, uuid LIMIT 1`)).toBe(true);
    await expect(repo.query("ORDER BY name ASC LIMIT 1 OFFSET 'o1'")).rejects.toThrow("Invalid continuation token");

    (repo as any).dialect.binaryText = (column: string) => `BYTES(${column})`;
    const first = await repo.query("ORDER BY name ASC LIMIT 1");
    expect(last().q.endsWith(` ORDER BY ${BY_NAME}, BYTES(uuid) LIMIT 1`)).toBe(true);
    expect(first.continuationToken).toBe("o1");
    const second = await repo.query(`ORDER BY name ASC LIMIT 1 OFFSET '${first.continuationToken}'`);
    expect(last().q.endsWith(` ORDER BY ${BY_NAME}, BYTES(uuid) LIMIT 1 OFFSET 1`)).toBe(true);
    expect(second.continuationToken).toBe("o2");
    // A token of the former order
    const former = await repo.query("ORDER BY name ASC LIMIT 1 OFFSET '4'");
    expect(last().q.endsWith(` ORDER BY ${BY_NAME}, uuid LIMIT 1 OFFSET 4`)).toBe(true);
    expect(former.continuationToken).toBe("5");
    // Without an order, the key is read in the order of its index
    await repo.query("LIMIT 1");
    expect(last().q).toMatch(/ ORDER BY uuid LIMIT 1$/);
    // Only a text has another order
    const { keys } = (repo as any).startOfPage(undefined, true, [
      { column: "id", text: false },
      { column: "lang", text: true }
    ]);
    expect(keys).toEqual(["id", "BYTES(lang)"]);
  });

  it("translates comparisons through the dialect", async () => {
    const { repo, sql, last } = make();
    await repo.query("n < 2 AND s != 'x' AND tags CONTAINS 'x' AND s LIKE 'a%' AND b IS NULL");
    expect(sql()[1]).toBe(
      'SELECT * FROM items WHERE TYPED(V(n),number) < 2 AND (T(s) <> ?1 AND T(s) IS NOT NULL) AND V(tags) HAS "x" AND (T(s) LIKE ?2 AND NOT V(s) IS array) AND T(b) IS NULL ORDER BY uuid LIMIT 1000'
    );
    expect(last().values).toEqual(["x", "a%"]);
  });

  it("gives a client read the time left to it when the engine can stop a statement", async () => {
    const { repo, sql } = make();
    const timeouts: number[] = [];
    let stopped = false;
    (repo as any).dialect.queryWithin = async (client: SQLClient, timeout: number, q: string, values: any[]) => {
      timeouts.push(timeout);
      return stopped ? undefined : client.query(q, values);
    };
    await repo.query("s = 'x'");
    expect(timeouts).toEqual([]);
    try {
      setScanBudgetProvider(() => new ScanBudget({ maxItems: 10, maxTime: 3000 }));
      await repo.query("s = 'x'");
      expect(timeouts[0]).toBeGreaterThan(0);
      expect(timeouts[0]).toBeLessThanOrEqual(3000);
      expect(sql().slice(-2)[0]).toBe("prepare");
      stopped = true;
      await expect(repo.query("s = 'x'")).rejects.toThrow(ScanLimitError);
      await expect(repo.count("s = 'x'")).rejects.toThrow("Query longer than 3000 ms");
      // The refused characters of a client query are its error, as in any statement
      (repo as any).dialect.isRefusedText = (err: any) => err.message === "refused";
      for (const [message, expected] of [
        ["refused", WebdaError.BadRequest],
        ["connection lost", "connection lost"]
      ] as [string, any][]) {
        (repo as any).dialect.queryWithin = async () => {
          throw new Error(message);
        };
        await expect(repo.query("s = 'x'")).rejects.toThrow(expected);
      }
      (repo as any).dialect.queryWithin = undefined;
      expect((await repo.query("s = 'x'")).results).toHaveLength(1);
    } finally {
      setScanBudgetProvider();
    }
  });

  it("refuses an invalid LIMIT on a bulk statement", async () => {
    const { repo } = make();
    const WebdaQL = await import("@webda/ql");
    const q: any = WebdaQL.parse("DELETE LIMIT 1");
    q.limit = "1; DROP TABLE items";
    await expect(repo.deleteMany(q)).rejects.toThrow();
  });

  it("rejects unsafe attribute paths before building SQL", () => {
    const { repo, events } = make();
    expect(() => repo.mapExpressionAttribute(["name'); DROP TABLE items; --"])).toThrow("Invalid attribute path");
    expect(events).toEqual([]);
  });

  it("reports missing rows and failed write conditions", async () => {
    const { repo } = make(0);
    await expect(repo.update({ uuid: "a", name: "b" })).rejects.toThrow(StoreNotFoundError);
    await expect(repo.patch("a", { name: "b" })).rejects.toThrow(StoreNotFoundError);
    await expect(repo.delete("a", "name", "old")).rejects.toThrow(UpdateConditionFailError);
    await expect(repo.removeAttribute("a", "name", "name", "old")).rejects.toThrow(UpdateConditionFailError);
    await expect(repo.incrementAttributes("a", { count: 1 } as any)).rejects.toThrow(StoreNotFoundError);
    await expect(repo.incrementAttributes("a", { count: 1 } as any, "count" as any, 1)).rejects.toThrow(
      UpdateConditionFailError
    );
    await expect(repo.upsertItemToCollection("a", "files" as any, { v: 1 } as any)).rejects.toThrow(StoreNotFoundError);
    await expect(repo.deleteItemFromCollection("a", "files" as any, 0)).rejects.toThrow(StoreNotFoundError);
  });

  it("refuses to increment a value that is not a number", async () => {
    const { repo, last } = make(0, undefined, true);
    await expect(repo.incrementAttributes("a", { count: 1 } as any)).rejects.toThrow(NotANumberError);
    expect(last().q).toBe("SELECT uuid FROM items WHERE uuid=?1 AND NOT ((N(count) IS NULL OR N(count) IS number))");
    await expect(repo.incrementAttributes("a", { count: 1 } as any, "name" as any, "x")).rejects.toThrow(
      NotANumberError
    );
  });

  it("refuses statements while the client is disconnected", async () => {
    const repo = new SQLRepository(
      Item as any,
      ["uuid"],
      () => undefined,
      "items",
      undefined,
      undefined,
      undefined,
      new TagDialect()
    );
    await expect(repo.get("a")).rejects.toThrow("No SQL client for table items");
  });

  it("hooksKeepTheJsonStatements: field, type and key hooks drive the shared statements", async () => {
    const WebdaQL = await import("@webda/ql");
    const { repo } = make();
    const statement = (r: any, q: string) => r.getStatementCondition(WebdaQL.parse(q), []);
    expect(statement(repo, "DELETE LIMIT 1")).toContain("uuid IN (SELECT uuid FROM items WHERE");
    expect((repo as any).getClassCondition()).toBeUndefined();
    class Composite extends SQLRepository<any> {
      protected keyColumns(): string[] {
        return ["a", "b"];
      }
      protected fieldText(field: string): string {
        return `F(${field})`;
      }
      protected typeText(): string {
        return "TYPE";
      }
    }
    const composite = new Composite(
      Item as any,
      ["a", "b"],
      { query: async () => ({ rows: [], rowCount: 0 }) },
      "items",
      undefined,
      undefined,
      undefined,
      new TagDialect()
    );
    expect(statement(composite, "DELETE LIMIT 1")).toContain("(a, b) IN (SELECT a, b FROM items WHERE");
    const params: any[] = [];
    expect(composite.getQueryCondition("x", "name", params)).toBe(" AND F(name)=?1");
    expect(composite.getQueryCondition(undefined, "name", params)).toBe(" AND F(name) IS NULL");
    class Typed extends Composite {
      static Metadata = { Identifier: "Test/Typed", Subclasses: [] };
      load(data: any) {
        Object.assign(this, data);
        return this;
      }
    }
    const typed = new Composite(
      Typed as any,
      ["uuid"],
      { query: async () => ({ rows: [], rowCount: 0 }) },
      "items",
      undefined,
      undefined,
      "Test/Typed",
      new TagDialect()
    );
    expect((typed as any).getClassCondition()).toContain("lower(TYPE) IN ('test/typed')");
    expect((typed as any).getClassCondition()).toContain("TYPE IS NULL");
  });

  it("keeps the Webda 3 CoreModel rows in a table whose model does not extend CoreModel", async () => {
    // Webda 3 wrote the Registry entries as a bare `CoreModel`; RegistryEntry extends Model in Webda 4
    const { ModelTypeResolver, setTypeResolver, useTypeResolver } = await import("@webda/models");
    class Entry {
      static Metadata = { Identifier: "Webda/RegistryEntry", Subclasses: [], PrimaryKey: ["uuid"] };
    }
    class V3CoreModel {
      static Metadata = { Identifier: "Webda/CoreModel", Subclasses: [], PrimaryKey: ["uuid"] };
    }
    const previous = useTypeResolver();
    setTypeResolver(
      new ModelTypeResolver({ "Webda/RegistryEntry": Entry, "Webda/CoreModel": V3CoreModel } as any, {
        namespace: "Webda"
      })
    );
    try {
      const repo = new SQLRepository(
        Entry as any,
        ["uuid"],
        { query: async () => ({ rows: [], rowCount: 0 }) },
        "registry",
        undefined,
        undefined,
        "Webda/RegistryEntry",
        new TagDialect()
      );
      const condition = (repo as any).getClassCondition();
      expect(condition).toContain("'coremodel'");
      expect(condition).toContain("'webda/coremodel'");
      // Kept by a write: nothing proves the row is one of the table model
      expect((repo as any).legacyTypeMap()["coremodel"]).toBeUndefined();

      // A subclass of V3CoreModel is in acceptedTypes(V3CoreModel) without resolving to V3CoreModel
      class V3SubModel extends V3CoreModel {
        static Metadata = { Identifier: "Webda/V3Sub", Subclasses: [], PrimaryKey: ["uuid"] };
      }
      setTypeResolver(
        new ModelTypeResolver(
          { "Webda/RegistryEntry": Entry, "Webda/CoreModel": V3CoreModel, "Webda/V3Sub": V3SubModel } as any,
          { namespace: "Webda" }
        )
      );
      const subMap = (repo as any).legacyTypeMap();
      expect(subMap["webda/registryentry"]).toBe("Webda/RegistryEntry");
      expect(subMap["webda/coremodel"]).toBeUndefined();
      expect(subMap["webda/v3sub"]).toBeUndefined();
    } finally {
      setTypeResolver(previous);
    }
  });

  it("iterates query results and cleans the table", async () => {
    const { repo, last } = make();
    const items = [];
    for await (const item of repo.iterate("name = 'found'")) items.push(item);
    expect(items).toHaveLength(1);
    expect(items[0]).toBeInstanceOf(Item);
    await repo.__clean();
    expect(last().q).toBe("DELETE FROM items");

    // Additional edge cases in SQLRepository
    expect((repo as any).tableModelClass()).toBeUndefined();
    expect((repo as any).declaredType(null)).toBeUndefined();
    await repo.incrementAttributes("a", ["count", { property: "other", value: 2 }] as any);
    const WebdaQL = await import("@webda/ql");
    expect(repo.duplicateExpression(new WebdaQL.BooleanExpression(false)).toString()).toBe("FALSE");
    const customExpr = Object.create(WebdaQL.Expression.prototype);
    expect(repo.duplicateExpression(customExpr)).toBe(customExpr);
    await repo.query("name = 'x' ORDER BY a.b ASC OFFSET '5'");
    expect(await repo.query("LIMIT 0")).toEqual({ results: [], continuationToken: undefined });
    expect(repo.buildCountSQL(new WebdaQL.AndExpression([]), 5, [])).toContain("LIMIT 6");
    await repo.deleteMany("DELETE WHERE name = 'x'");
    expect(
      (repo as any).buildAggregationSQL(
        WebdaQL.toAggregationQuery({ groupBy: ["status"], metrics: { n: { count: "*" } } }),
        "1=1",
        []
      ).sql
    ).toContain("WHERE 1=1 AND");
    expect(() => repo.buildCountSQL(new WebdaQL.AndExpression([]), 0, [])).toThrow("Invalid count max: 0");
    expect(() => (repo as any).getStatementCondition({ filter: new WebdaQL.AndExpression([]), limit: -1 }, [])).toThrow(
      "Invalid LIMIT: -1"
    );

    // SQLStore.resolveTable validation and precedence
    const { SQLStore } = await import("./store.js");
    const { runWithInstanceStorage } = await import("@webda/core");
    const makeStore = (parameters: any) => Object.assign(Object.create(SQLStore.prototype), { parameters });
    class Unregistered {}
    class NamedModel {
      static Metadata = { Identifier: "App/Named", PrimaryKey: ["uuid"], Subclasses: [] };
    }
    await runWithInstanceStorage(
      { application: { getModel: () => ({}), getModelId: () => "Unregistered" } } as any,
      async () => {
        expect(makeStore({ table: "fallback_tbl" }).resolveTable(Unregistered as any)).toBe("fallback_tbl");
        expect(makeStore({ table: "" }).resolveTable(Unregistered as any)).toBe("");
        expect(makeStore({ tables: { "App/Named": "public.custom_tbl" } }).resolveTable(NamedModel as any)).toBe(
          "public.custom_tbl"
        );
        expect(makeStore({ table: "shared_tbl" }).resolveTable(NamedModel as any)).toBe("shared_tbl");
        expect(makeStore({}).resolveTable(NamedModel as any)).toBe("app_named");
        expect(() => makeStore({ table: "bad; DROP TABLE users" }).resolveTable(NamedModel as any)).toThrow(
          /Invalid SQL table identifier/
        );
      }
    );

    // executeAggregation maxGroups exceeded
    const manyRowsRepo = new SQLRepository(
      Item as any,
      ["uuid"],
      {
        query: async () => ({
          rows: [
            { g0: "a", m0: 1 },
            { g0: "b", m0: 1 }
          ],
          rowCount: 2
        })
      },
      "items",
      undefined,
      undefined,
      undefined,
      new TagDialect()
    );
    (manyRowsRepo as any).aggregationOptions = { maxGroups: 1 };
    await expect(
      (manyRowsRepo as any).executeAggregation(
        WebdaQL.toAggregationQuery({ groupBy: ["status"], metrics: { n: { count: "*" } } })
      )
    ).rejects.toThrow(/exceeds 1 groups/);
  });
});
