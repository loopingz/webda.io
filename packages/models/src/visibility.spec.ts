import { suite, test } from "@webda/test";
import * as assert from "assert";
import { isServerOnlyPath, stripServerOnly } from "./visibility";

/** `@serverOnly` as the compiler writes it in a stored schema */
const SERVER_ONLY = { serverOnly: true };

const SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    hash: { type: "string", ...SERVER_ONLY },
    // A reference keeps its own marker
    vault: { $ref: "#/definitions/Vault", ...SERVER_ONLY },
    password: { $ref: "#/definitions/Password" },
    alias: { $ref: "#/definitions/Alias" },
    items: { type: "array", items: { $ref: "#/definitions/Item" } },
    pair: { type: "array", items: [{ type: "string" }, { $ref: "#/definitions/Item" }] },
    byName: { type: "object", additionalProperties: { $ref: "#/definitions/Item" } },
    open: { type: "object", additionalProperties: true },
    either: { anyOf: [{ type: "null" }, { $ref: "#/definitions/Item" }] },
    both: { allOf: [{ $ref: "#/definitions/Item" }, { type: "object", properties: { extra: SERVER_ONLY } }] },
    one: { oneOf: [{ type: "string" }, { type: "object", properties: { key: { type: "string", ...SERVER_ONLY } } }] },
    tree: { $ref: "#/definitions/Tree" },
    missing: { $ref: "#/definitions/Missing" },
    loop: { $ref: "#/definitions/Loop" }
  },
  definitions: {
    Vault: { type: "object", properties: { key: { type: "string" } } },
    Password: { type: "object", properties: { hash: { type: "string", ...SERVER_ONLY }, changedAt: {} } },
    Alias: { $ref: "#/definitions/Password" },
    Item: { type: "object", properties: { token: { type: "string", ...SERVER_ONLY }, ok: {} } },
    Tree: {
      type: "object",
      properties: { secret: SERVER_ONLY, children: { type: "array", items: { $ref: "#/definitions/Tree" } } }
    },
    // A definition that is only a reference to itself
    Loop: { $ref: "#/definitions/Loop" }
  }
};

@suite
class VisibilityTest {
  @test
  stripsAtAnyDepth() {
    const value = {
      name: "n",
      hash: "h",
      vault: { key: "k" },
      password: { hash: "h", changedAt: 1 },
      alias: { hash: "h", changedAt: 2 },
      items: [{ token: "t", ok: 1 }, "plain", null, [{ token: "kept: not an item" }]],
      pair: ["a", { token: "t", ok: 2 }, { token: "kept: no schema at this index" }],
      byName: { a: { token: "t", ok: 3 } },
      open: { token: "kept: free-form" },
      either: { token: "t", ok: 4 },
      both: { token: "t", extra: "x", ok: 5 },
      one: { key: "k", ok: 6 },
      tree: { secret: "s", children: [{ secret: "s", children: [{ secret: "s" }] }] },
      missing: { token: "kept: unknown definition" },
      loop: { token: "kept" },
      // Not in the schema: the name of a key means nothing
      __undeclared: { __hash: "kept" }
    };
    assert.strictEqual(stripServerOnly(value, SCHEMA), value, "modified in place");
    assert.deepStrictEqual(value, {
      name: "n",
      password: { changedAt: 1 },
      alias: { changedAt: 2 },
      items: [{ ok: 1 }, "plain", null, [{ token: "kept: not an item" }]],
      pair: ["a", { ok: 2 }, { token: "kept: no schema at this index" }],
      byName: { a: { ok: 3 } },
      open: { token: "kept: free-form" },
      either: { ok: 4 },
      both: { ok: 5 },
      one: { ok: 6 },
      tree: { children: [{ children: [{}] }] },
      missing: { token: "kept: unknown definition" },
      loop: { token: "kept" },
      __undeclared: { __hash: "kept" }
    });
  }

  @test
  stripsNothingWithoutSchemaOrObject() {
    assert.deepStrictEqual(stripServerOnly({ hash: "h" }, undefined), { hash: "h" });
    assert.strictEqual(stripServerOnly("text", SCHEMA), "text");
    assert.strictEqual(stripServerOnly(null, SCHEMA), null);
    // An array where the schema describes an object
    assert.deepStrictEqual(stripServerOnly([{ hash: "h" }], SCHEMA), [{ hash: "h" }]);
    // `$defs` hold the definitions too
    const defs = { properties: { p: { $ref: "#/$defs/P" } }, $defs: { P: { properties: { h: SERVER_ONLY } } } };
    assert.deepStrictEqual(stripServerOnly({ p: { h: 1, k: 2 } }, defs), { p: { k: 2 } });
    // A definition stored under the encoded name of its reference
    const encoded = {
      properties: { p: { $ref: "#/definitions/Box%3CT%3E" } },
      definitions: { "Box%3CT%3E": { properties: { h: SERVER_ONLY } } }
    };
    assert.deepStrictEqual(stripServerOnly({ p: { h: 1, k: 2 } }, encoded), { p: { k: 2 } });
    const decoded = {
      properties: { p: { $ref: "#/definitions/Box%3CT%3E" } },
      definitions: { "Box<T>": { properties: { h: SERVER_ONLY } } }
    };
    assert.deepStrictEqual(stripServerOnly({ p: { h: 1, k: 2 } }, decoded), { p: { k: 2 } });
    // A reference in a schema without definitions
    assert.deepStrictEqual(stripServerOnly({ p: { h: 1 } }, { properties: { p: { $ref: "#/definitions/P" } } }), {
      p: { h: 1 }
    });
    // At any depth, whatever the stack allows
    const deep: any = { type: "array", properties: { hash: SERVER_ONLY } };
    deep.items = deep;
    const last = { hash: "h", ok: 1 };
    let nested: any = [last];
    for (let i = 0; i < 20000; i++) nested = [nested];
    stripServerOnly(nested, deep);
    assert.deepStrictEqual(last, { ok: 1 });
  }

  @test
  stripsACircularValueOnce() {
    const tree: any = { secret: "s", children: [] };
    for (let i = 0; i < 50; i++) tree.children.push({ secret: "s", i, children: [tree, ...tree.children] });
    const start = Date.now();
    stripServerOnly({ tree }, SCHEMA);
    assert.ok(Date.now() - start < 2000);
    assert.strictEqual(tree.secret, undefined);
    assert.ok(tree.children.every((child: any) => child.secret === undefined && child.i !== undefined));
  }

  @test
  serverOnlyPaths() {
    for (const path of [
      "hash",
      "hash.any.thing",
      "vault",
      "vault.key",
      "password.hash",
      "alias.hash",
      // The index of an item is optional
      "items.token",
      "items.0.token",
      "items.*.token",
      "pair.1.token",
      "pair.token",
      "byName.a.token",
      "either.token",
      "both.token",
      "both.extra",
      "one.key",
      "tree.secret",
      "tree.children.children.0.secret"
    ]) {
      assert.strictEqual(isServerOnlyPath(SCHEMA, path.split(".")), true, path);
    }
    for (const path of [
      "name",
      "name.hash",
      "password",
      "password.changedAt",
      "items",
      "items.ok",
      "items.0",
      "open.token",
      "byName.a.ok",
      "missing.token",
      "loop.token",
      "tree.children.other",
      "constructor",
      "__undeclared.__hash",
      "token"
    ]) {
      assert.strictEqual(isServerOnlyPath(SCHEMA, path.split(".")), false, path);
    }
    assert.strictEqual(isServerOnlyPath(SCHEMA, []), false);
    assert.strictEqual(isServerOnlyPath(undefined, ["hash"]), false);
    // Never an endless walk on a schema describing itself
    const deep: any = { type: "array" };
    deep.items = deep;
    assert.strictEqual(isServerOnlyPath(deep, ["a"]), false);
  }
}
