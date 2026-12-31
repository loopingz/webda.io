import { buildSchemaPlan } from "@webda/sql-schema";
import type { SchemaModelMetadata } from "@webda/sql-schema";
import { describe, expect, it } from "vitest";
import type { RelationalDialect } from "./dialect.js";
import {
  JoinPlanner,
  qualifyColumn,
  qualifyJsonText,
  qualifyJsonValue,
  qualifyJsonValueOrNull,
  targetKeyColumn,
  typeCondition
} from "./joins.js";
import { TableMapping } from "./mapping.js";

function model(
  Identifier: string,
  properties: Record<string, any>,
  extra: Partial<SchemaModelMetadata> & { required?: string[] } = {}
): SchemaModelMetadata {
  const { required = ["uuid"], ...rest } = extra;
  return {
    Identifier,
    PrimaryKey: ["uuid"],
    Ancestors: [],
    Subclasses: [],
    Relations: {},
    Reflection: {},
    Schemas: { Stored: { type: "object", properties, required } },
    ...rest
  };
}

const pgLikeDialect = {
  quote: (id: string) => `"${id}"`,
  columnJsonText: (col: string, path: string[]) => `"${col}"#>>'{${path.join(",")}}'`,
  columnJsonValue: (col: string, path: string[]) => `"${col}"#>'{${path.join(",")}}'`,
  columnJsonValueOrNull: (col: string, path: string[]) => `NULLIF("${col}"#>'{${path.join(",")}}', 'null'::jsonb)`
} as unknown as RelationalDialect;

const sqliteLikeDialect = {
  quote: (id: string) => `"${id}"`,
  columnJsonText: (col: string, path: string[]) =>
    `(CASE json_type("${col}", '$.${path.join(".")}') WHEN 'true' THEN 'true' ELSE CAST("${col}" ->> '$.${path.join(".")}' AS TEXT) END)`,
  columnJsonValue: (col: string, path: string[]) => `"${col}" -> '$.${path.join(".")}'`,
  columnJsonValueOrNull: (col: string, path: string[]) => `NULLIF("${col}" -> '$.${path.join(".")}', 'null')`
} as unknown as RelationalDialect;

describe("JoinPlanner and qualification helpers", () => {
  const uuid = { type: "string" };
  const plan = buildSchemaPlan([
    model("App/Org", { uuid, name: { type: "string" }, tier: { type: "string" } }),
    model(
      "App/Author",
      { uuid, name: { type: "string" }, org: { type: "string" } },
      { Relations: { links: [{ attribute: "org", model: "App/Org", type: "LINK" }] } }
    ),
    model(
      "App/Post",
      { uuid, title: { type: "string" }, author: { type: "string" } },
      { Relations: { parent: { attribute: "author", model: "App/Author" } } }
    ),
    model("App/Animal", { uuid, kind: { type: "string" } }, { Subclasses: ["App/Dog"] }),
    model("App/Dog", { uuid, kind: { type: "string" }, bark: { type: "boolean" } }, { Ancestors: ["App/Animal"] }),
    model(
      "App/Leash",
      { uuid, dog: { type: "string" } },
      { Relations: { links: [{ attribute: "dog", model: "App/Dog", type: "LINK" }] } }
    )
  ]);

  const table = (name: string) => plan.tables.find(t => t.name === name)!;

  it("deduplicates shared hop prefixes across multiple paths", () => {
    const posts = new TableMapping(plan, table("app_post"));
    const planner = new JoinPlanner("app_post", pgLikeDialect);
    expect(planner.hasJoins).toBe(false);
    expect(planner.toSQL()).toBe("");

    const authorName = posts.resolve(["author", "name"]);
    const orgTier = posts.resolve(["author", "org", "tier"]);
    const orgName = posts.resolve(["author", "org", "name"]);
    expect(authorName.kind).toBe("related");
    expect(orgTier.kind).toBe("related");
    expect(orgName.kind).toBe("related");

    const a1 = planner.ensureHops((authorName as any).hops);
    const o1 = planner.ensureHops((orgTier as any).hops);
    const o2 = planner.ensureHops((orgName as any).hops);

    expect(a1).toBe("__r0");
    expect(o1).toBe("__r1");
    expect(o2).toBe("__r1");
    expect(planner.hasJoins).toBe(true);
    expect(planner.joins).toHaveLength(2);
    expect(planner.toSQL()).toBe(
      ` LEFT JOIN "app_author" AS "__r0" ON ("app_post"."author" = "__r0"."uuid")` +
        ` LEFT JOIN "app_org" AS "__r1" ON ("__r0"."org" = "__r1"."uuid")`
    );
  });

  it("emits type discriminator condition when joining a subclass in a shared table", () => {
    const leashes = new TableMapping(plan, table("app_leash"));
    const planner = new JoinPlanner("app_leash", pgLikeDialect);
    const dogBark = leashes.resolve(["dog", "bark"]);
    expect(dogBark.kind).toBe("related");
    planner.ensureHops((dogBark as any).hops);
    expect(planner.toSQL()).toBe(
      ` LEFT JOIN "app_animal" AS "__r0" ON ("app_leash"."dog" = "__r0"."uuid" AND (lower("__r0"."__type") IN ('app/dog')))`
    );
    expect(typeCondition(pgLikeDialect, "__r0", "__type", table("app_animal"), [], false)).toBe("FALSE");
    expect(typeCondition(pgLikeDialect, "__r0", "__type", table("app_animal"), ["App/Animal"], true)).toBe(
      `(lower("__r0"."__type") IN ('app/animal') OR "__r0"."__type" IS NULL OR "__r0"."__type" = '')`
    );
  });

  it("qualifies JSON expressions cleanly for both PostgreSQL and SQLite dialects", () => {
    expect(qualifyColumn(pgLikeDialect, "__r0", "meta")).toBe(`"__r0"."meta"`);
    expect(qualifyJsonText(pgLikeDialect, undefined, "meta", ["a"])).toBe(`"meta"#>>'{a}'`);
    expect(qualifyJsonText(pgLikeDialect, "__r0", "meta", ["meta"])).toBe(`"__r0"."meta"#>>'{meta}'`);
    expect(qualifyJsonValue(pgLikeDialect, "__r0", "meta", ["a", "b"])).toBe(`"__r0"."meta"#>'{a,b}'`);
    expect(
      targetKeyColumn(
        table("app_org"),
        { name: "org_id", field: "org_id", keyPart: "uuid", role: "reference" } as any,
        0
      )
    ).toBe("uuid");
    expect(
      targetKeyColumn(
        table("app_org"),
        { name: "org_id", field: "org_id", keyPart: "missing", role: "reference" } as any,
        0
      )
    ).toBe("uuid");
    expect(targetKeyColumn(table("app_org"), { name: "org_id", field: "org_id", role: "reference" } as any, 0)).toBe(
      "uuid"
    );
    // Missing target table in plan falls back to scalar column resolution
    const prunedPlan = { ...plan, tables: plan.tables.filter(t => t.name !== "app_org") };
    const prunedAuthor = new TableMapping(prunedPlan, table("app_author"));
    expect(prunedAuthor.resolve(["org", "name"]).kind).toBe("column");
    expect(qualifyJsonValueOrNull(pgLikeDialect, "__r0", "meta", ["a"])).toBe(
      `NULLIF("__r0"."meta"#>'{a}', 'null'::jsonb)`
    );
    expect(qualifyJsonText(sqliteLikeDialect, "__r0", "_extra", ["flag"])).toBe(
      `(CASE json_type("__r0"."_extra", '$.flag') WHEN 'true' THEN 'true' ELSE CAST("__r0"."_extra" ->> '$.flag' AS TEXT) END)`
    );
    expect(qualifyJsonValue(sqliteLikeDialect, undefined, "meta", ["a"])).toBe(`"meta" -> '$.a'`);
    expect(qualifyJsonValueOrNull(sqliteLikeDialect, undefined, "meta", ["a"])).toBe(`NULLIF("meta" -> '$.a', 'null')`);
  });
});
