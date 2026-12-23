import { suite, test } from "@webda/test";
import * as assert from "assert";
import { PostgresDialect } from "./dialect.js";
import { parseQualifiedName, quoteIdent, quoteQualifiedName } from "./identifiers.js";

@suite
export class PostgresIdentifiersTest {
  @test
  parse() {
    assert.deepStrictEqual(parseQualifiedName("registry"), { name: "registry" });
    assert.deepStrictEqual(parseQualifiedName("whale.registry"), { schema: "whale", name: "registry" });
    // Unquoted identifiers are folded to lowercase, as PostgreSQL does
    assert.deepStrictEqual(parseQualifiedName("Whale.Registry"), { schema: "whale", name: "registry" });
    // Quoted identifiers keep their case and their dots
    assert.deepStrictEqual(parseQualifiedName(`"whale"."My.Table"`), { schema: "whale", name: "My.Table" });
    assert.deepStrictEqual(parseQualifiedName(`"Wh""ale".t`), { schema: `Wh"ale`, name: "t" });
    // A database prefix is ignored
    assert.deepStrictEqual(parseQualifiedName("db.whale.registry"), { schema: "whale", name: "registry" });
    assert.deepStrictEqual(parseQualifiedName(" whale . registry "), { schema: "whale", name: "registry" });
    assert.deepStrictEqual(parseQualifiedName(` "Whale" . "T" `), { schema: "Whale", name: "T" });
    assert.deepStrictEqual(parseQualifiedName(`whale."Registry`), { schema: "whale", name: "Registry" });
  }

  @test
  quote() {
    assert.strictEqual(quoteIdent("registry"), `"registry"`);
    assert.strictEqual(quoteIdent(`my"table`), `"my""table"`);
    assert.strictEqual(quoteQualifiedName({ name: "registry" }), `"registry"`);
    assert.strictEqual(quoteQualifiedName({ schema: "whale", name: "My.Table" }), `"whale"."My.Table"`);
  }

  @test
  createTable() {
    const dialect = new PostgresDialect();
    const constraint = (table: string) => /CONSTRAINT (.*) PRIMARY KEY/.exec(dialect.createTable(table))![1];
    assert.strictEqual(
      dialect.createTable("registry"),
      `CREATE TABLE IF NOT EXISTS registry (uuid VARCHAR(255) NOT NULL, data jsonb, CONSTRAINT "registry_pkey" PRIMARY KEY (uuid))`
    );
    // A constraint name is never schema-qualified
    assert.strictEqual(constraint("whale.registry"), `"registry_pkey"`);
    assert.ok(dialect.createTable("whale.registry").startsWith("CREATE TABLE IF NOT EXISTS whale.registry ("));
    assert.strictEqual(constraint("Whale.Registry"), `"registry_pkey"`);
    assert.strictEqual(constraint(`"whale"."My.Table"`), `"My.Table_pkey"`);
    assert.strictEqual(constraint(`"my""table"`), `"my""table_pkey"`);
  }
}
