import { describe, expect, it } from "vitest";
import { PostgresDialect } from "./dialect.js";

describe("PostgresDialect patchDocument", () => {
  it("merges the attributes", () => {
    const args: any[] = [];
    expect(new PostgresDialect().patchDocument("data", { n: 3, o: { a: 1 } }, args)).toBe("data || $1::jsonb");
    expect(args).toEqual(['{"n":3,"o":{"a":1}}']);
  });

  it("creates the objects missing on the way of a path, writes its value and removes the undefined keys", () => {
    const args: any[] = [];
    const expression = new PostgresDialect().patchDocument(
      "data",
      { n: 3, "meta.deep.x": { y: 1 }, "meta.other": 2, "meta.old": undefined, gone: undefined },
      args
    );
    const object = (path: string) =>
      `CASE WHEN jsonb_typeof(data #> ${path}) = 'object' THEN data #> ${path} ELSE '{}'::jsonb END`;
    const parents = `jsonb_set(jsonb_set(data, $1::text[], ${object("$1::text[]")}), $2::text[], ${object("$2::text[]")})`;
    const written = `jsonb_set(jsonb_set((${parents} || $3::jsonb), $4::text[], $5::jsonb), $6::text[], $7::jsonb)`;
    // Nothing is removed from what is not an object: `#-` with an empty path leaves the document as it is
    const nested = "CASE WHEN jsonb_typeof(data #> $10::text[]) = 'object' THEN $9::text[] ELSE '{}'::text[] END";
    expect(expression).toBe(`((${written} #- $8::text[]) #- ${nested})`);
    expect(args).toEqual([
      ["meta"],
      ["meta", "deep"],
      '{"n":3}',
      ["meta", "deep", "x"],
      '{"y":1}',
      ["meta", "other"],
      "2",
      ["gone"],
      ["meta", "old"],
      ["meta"]
    ]);
  });

  it("refuses a path that names a prototype", () => {
    expect(() => new PostgresDialect().patchDocument("data", { "a.__proto__.b": 1 }, [])).toThrow(/Invalid path/);
  });
});
