import { suite, test } from "@webda/test";
import { toPublicForm } from "./dto";
import { UuidModel } from "./model.model";
import * as assert from "assert";
import {
  isComparablePath,
  isOutputPath,
  isServerOnlyPath,
  serverOnlyBelow,
  serverOnlyPlace,
  stripServerOnly,
  type VisitedSchemas
} from "./visibility";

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
  stripsDottedKeys() {
    const value = {
      // The path of a server-only attribute, or of something below one
      "password.hash": "h",
      "vault.key": "k",
      "hash.any.thing": 1,
      "items.0.token": "t",
      "byName.a.token": "t",
      // The path of a value holding one
      "items.0": { token: "t", ok: 1 },
      "pair.1": { token: "t", ok: 5 },
      "byName.a": { token: "t", ok: 2 },
      "tree.children": [{ secret: "s", children: [] }],
      // A dotted key deeper in the value
      tree: { "children.0.secret": "s", "children.0": { secret: "s", children: [] } },
      // Nothing to hide
      "password.changedAt": 1,
      "open.token": "kept: free-form",
      "name.first": "kept",
      "unknown.token": "kept: not an attribute",
      // The key of a record may hold dots: its entry is kept, without its server-only attributes
      byName: {
        "password.hash": { token: "t", ok: 3 },
        "x.y": { ok: 4 },
        "github.token": { token: "t", ok: 6 },
        "https://auth.token.example.com": null,
        // Not an entry: the value of an attribute
        "x.token": "t"
      },
      "byName.john@x.com": { token: "t", ok: 7 },
      "byName.john@x.com.ok": 8,
      "byName.john@x.com.token": "t",
      // ... so this one is either the item `x.token` or the token of `x`
      "byName.x.token": { ok: 9 },
      // Other notations of a path
      "items[0].token": "t",
      "items[-1]": { token: "t", ok: 10 },
      "password[hash]": "h",
      "password['hash']": "h",
      "password[changedAt]": 2,
      "hash[0]": "h",
      "password..hash": "h",
      ".password. hash": "h",
      "..": "kept: no segment"
    };
    assert.deepStrictEqual(stripServerOnly(value, SCHEMA), {
      "items.0": { ok: 1 },
      "pair.1": { ok: 5 },
      "byName.a": { ok: 2 },
      "tree.children": [{ children: [] }],
      tree: { "children.0": { children: [] } },
      "password.changedAt": 1,
      "open.token": "kept: free-form",
      "name.first": "kept",
      "unknown.token": "kept: not an attribute",
      byName: {
        "password.hash": { ok: 3 },
        "x.y": { ok: 4 },
        "github.token": { ok: 6 },
        "https://auth.token.example.com": null
      },
      "byName.john@x.com": { ok: 7 },
      "byName.john@x.com.ok": 8,
      "items[-1]": { ok: 10 },
      "password[changedAt]": 2,
      "..": "kept: no segment"
    });
    // A property whose own name holds a dot
    const dotted = { properties: { "a.b": { properties: { hash: SERVER_ONLY } }, "c.d": SERVER_ONLY, ".": {} } };
    assert.deepStrictEqual(
      stripServerOnly(
        { "a.b": { hash: "h", ok: 1 }, "a.b.hash": "h", "a.b.ok": 2, "c.d": "h", "c[d]": "h", c: 3 },
        dotted
      ),
      { "a.b": { ok: 1 }, "a.b.ok": 2, c: 3 }
    );
    // A declared attribute next to the keys of a record
    const open = { properties: { name: {} }, additionalProperties: { properties: { hash: SERVER_ONLY } } };
    assert.deepStrictEqual(stripServerOnly({ name: { hash: "kept" }, other: { hash: "h" } }, open), {
      name: { hash: "kept" },
      other: {}
    });
    // Never an endless walk on a schema describing itself
    const deep: any = {};
    deep.additionalProperties = deep;
    const path = ["a", ...Array.from({ length: 100 }, () => "b")].join(".");
    assert.deepStrictEqual(stripServerOnly({ [path]: { c: 1 } }, { properties: { a: deep } }), { [path]: { c: 1 } });
  }

  @test
  readsAReferenceWithItsOwnDefinitions() {
    // Two schemas sharing the object of a reference, each with its own definition
    const properties = { box: { $ref: "#/definitions/Box" } };
    const first = { properties, definitions: { Box: { properties: { token: SERVER_ONLY } } } };
    const second = { properties, definitions: { Box: { properties: { secret: SERVER_ONLY } } } };
    const value = { box: { token: "t", secret: "s", ok: 1 } };
    const visited: VisitedSchemas = new WeakMap();
    stripServerOnly(value, first, first, visited);
    stripServerOnly(value, second, second, visited);
    assert.deepStrictEqual(value, { box: { ok: 1 } });
  }

  @test
  stripsDottedKeysOfACircularValue() {
    const tree: any = {
      secret: "s",
      ok: 1,
      children: [],
      "children.0.secret": "s",
      "children[1]": { secret: "s", ok: 2 }
    };
    tree.children.push(tree, { ok: 3, "children.0.children.5.secret": "s", children: [tree] });
    // The same object, reached by its path and in a cycle
    tree["children.2"] = tree;
    tree["children[1]"].children = [tree, tree["children[1]"]];
    const value: any = { tree, "tree.children": tree.children, "tree.secret": "s", "tree.children.3": tree };
    stripServerOnly(value, SCHEMA);
    assert.deepStrictEqual(Object.keys(value), ["tree", "tree.children", "tree.children.3"]);
    assert.deepStrictEqual(Object.keys(tree), ["ok", "children", "children[1]", "children.2"]);
    assert.deepStrictEqual(Object.keys(tree["children[1]"]), ["ok", "children"]);
    assert.deepStrictEqual(Object.keys(tree.children[1]), ["ok", "children"]);
    assert.strictEqual(tree.children[0], tree);
    // An object only reached by a dotted key, itself circular
    const loop: any = { secret: "s", ok: 4 };
    loop.children = [loop];
    stripServerOnly({ "tree.children.0": loop }, SCHEMA);
    assert.deepStrictEqual(Object.keys(loop), ["ok", "children"]);
  }

  @test
  keepsTheEntriesOfANestedRecord() {
    const entry = { type: "object", properties: { token: SERVER_ONLY } };
    const record = { type: "object", additionalProperties: entry };
    const schema = {
      properties: {
        accounts: record,
        // A record with a declared attribute, and one of records
        mixed: { type: "object", properties: { main: entry }, additionalProperties: entry },
        groups: { type: "object", additionalProperties: record },
        lists: { type: "object", additionalProperties: { type: "array", items: entry } }
      }
    };
    const names = ["john@x.com", "github.token", "john@mail.token.io", "a[token]", "https://auth.token.example.com"];
    const entries = (value: () => any) => Object.fromEntries(names.map(name => [name, value()]));
    const value = {
      accounts: entries(() => ({ token: "t", ok: 1 })),
      mixed: { ...entries(() => ({ token: "t", ok: 2 })), main: { token: "t" }, "main.token": { any: "t" } },
      groups: { "a.token": entries(() => ({ token: "t", ok: 3 })) },
      lists: entries(() => [{ token: "t", ok: 4 }])
    };
    assert.deepStrictEqual(stripServerOnly(value, schema), {
      accounts: entries(() => ({ ok: 1 })),
      mixed: { ...entries(() => ({ ok: 2 })), main: {} },
      groups: { "a.token": entries(() => ({ ok: 3 })) },
      lists: entries(() => [{ ok: 4 }])
    });
    // At the root of the model the key may be a path written by setAttribute()
    assert.deepStrictEqual(stripServerOnly({ "accounts.github.token": { any: "t" }, "accounts.a.b": {} }, schema), {
      "accounts.a.b": {}
    });
    assert.deepStrictEqual(stripServerOnly({ "github.token": { any: "t" }, "john@x.com": { token: "t" } }, record), {
      "john@x.com": {}
    });
    // The examples of the documentation: kept, and left out
    for (const [keys, kept] of [
      [["john@x.com", "john@token.io", "a.token@x.com", "v1.2.3", "https://api.example.com/token", "a.Token"], true],
      [["github.token", "john@mail.token.io", "https://auth.token.example.com"], false]
    ] as const) {
      for (const key of keys) {
        const written = stripServerOnly({ [`accounts.${key}`]: { ok: 1 } }, schema);
        assert.deepStrictEqual(written, kept ? { [`accounts.${key}`]: { ok: 1 } } : {}, key);
        assert.deepStrictEqual(stripServerOnly({ [key]: { ok: 1 } }, record), kept ? { [key]: { ok: 1 } } : {}, key);
      }
    }
    // The root is always read as a root, even when it was already met below another object
    const holder: any = { properties: {}, additionalProperties: entry };
    holder.properties.child = holder;
    const child = { "github.token": { any: "t" } };
    const visited: VisitedSchemas = new WeakMap();
    stripServerOnly({ child }, holder, holder, visited);
    assert.deepStrictEqual(child, { "github.token": { any: "t" } });
    stripServerOnly(child, holder, holder, visited);
    assert.deepStrictEqual(child, {});
  }

  @test
  noPathReachesAServerOnlyValue() {
    // A fixed seed: a failure can be reproduced
    let seed = 42;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * max);
    };
    const pick = <T>(list: T[]): T => list[random(list.length)];
    const MARKER = "never sent";
    const NAMES = ["a", "b", "c.d", "e"];
    /**
     * @param depth - the levels left
     * @returns a random schema: records, arrays, dotted names, server-only leaves named `secret`, `s.t` or `vault`
     */
    const build = (depth: number): any => {
      if (depth === 0) return { type: "string" };
      const kind = random(4);
      if (kind === 0) return { type: "array", items: build(depth - 1) };
      if (kind === 1) return { type: "object", additionalProperties: build(depth - 1) };
      const properties: any = { [pick(["secret", "s.t", "vault"])]: { ...SERVER_ONLY } };
      for (const name of NAMES) if (random(2)) properties[name] = build(depth - 1);
      return { type: "object", properties };
    };
    /** Keys of the entries of a record: the last ones also read as the path of a server-only attribute */
    const KEYS = ["k", "john@x.com", "github.secret", "a.vault.b"];
    /**
     * @param schema - a schema
     * @param secrets - whether to fill the server-only leaves, with the marker or an object holding it
     * @returns a value following it
     */
    const fill = (schema: any, secrets: boolean): any => {
      if (schema.items) return [fill(schema.items, secrets), fill(schema.items, secrets)];
      if (schema.additionalProperties) {
        const names = schema.additionalProperties.type === "string" ? KEYS.slice(0, 2) : KEYS;
        return Object.fromEntries(names.map(name => [name, fill(schema.additionalProperties, secrets)]));
      }
      if (!schema.properties) return "public";
      return Object.fromEntries(
        Object.entries<any>(schema.properties)
          .filter(([, child]) => secrets || !child.serverOnly)
          .map(([name, child]) => [
            name,
            child.serverOnly ? (name === "vault" ? { v: MARKER } : MARKER) : fill(child, secrets)
          ])
      );
    };
    const notations = [
      (path: string, name: string) => `${path}.${name}`,
      (path: string, name: string) => `${path}[${name}]`,
      (path: string, name: string) => `${path}["${name}"]`,
      (path: string, name: string) => `${path}..${name}`
    ];
    let removed = 0;
    let kept = 0;
    for (let run = 0; run < 2000; run++) {
      const schema = { type: "object", properties: { top: build(4), secret: SERVER_ONLY } };
      const value: any = fill(schema, true);
      // Walk to a random place of the value
      const names: string[] = [];
      const parents: any[] = [value];
      for (
        let level = random(6) + 1, current = value;
        level > 0 && typeof current === "object" && current.v !== MARKER;
        level--
      ) {
        const name = names.length === 0 ? "top" : pick(Object.keys(current));
        names.push(name);
        current = current[name];
        parents.push(current);
      }
      // Write it again under its path: from the root like setAttribute(), or from an object below for a scalar
      const target = parents.pop();
      const from =
        typeof target === "object" ? 0 : pick([...parents.keys()].filter(index => !Array.isArray(parents[index])));
      const holder = parents[from];
      const key = names.slice(from).reduce((path, name) => pick(notations)(path, name));
      holder[key] = structuredClone(target);
      stripServerOnly(value, schema);
      assert.ok(!JSON.stringify(value).includes(MARKER), `${key} in ${JSON.stringify(schema)}`);
      const ambiguous = names.slice(from).some(name => name === "github.secret" || name === "a.vault.b");
      if (target === MARKER || target.v === MARKER) {
        assert.ok(!Object.hasOwn(holder, key), key);
        removed++;
      } else if (!ambiguous) {
        assert.ok(Object.hasOwn(holder, key), `${key} in ${JSON.stringify(schema)}`);
        kept++;
      }
      // Nothing else is lost: every entry of the records is still there
      if (key !== names[from]) delete holder[key];
      assert.deepStrictEqual(value, fill(schema, false));
    }
    // Both cases were met
    assert.ok(removed > 100 && kept > 100, `${removed} removed, ${kept} kept`);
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
      "tree.children.children.0.secret",
      // The key of a record may hold dots
      "byName.john@x.com.token",
      // Empty segments and other notations read the same attribute
      "password..hash",
      ".password.hash.",
      "password[hash]"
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
    assert.strictEqual(isServerOnlyPath(SCHEMA, ["", ""]), false);
    assert.strictEqual(isServerOnlyPath(undefined, ["hash"]), false);
    // Never an endless walk on a schema describing itself
    const deep: any = { type: "array" };
    deep.items = deep;
    assert.strictEqual(isServerOnlyPath(deep, ["a"]), false);
    // At any depth, like the attributes removed
    const levels = (count: number) => Array.from({ length: count }, () => "children");
    for (const count of [63, 64, 65, 20000]) {
      assert.strictEqual(isServerOnlyPath(SCHEMA, ["tree", ...levels(count), "secret"]), true, `${count} levels`);
      assert.strictEqual(isServerOnlyPath(SCHEMA, ["tree", ...levels(count), "other"]), false, `${count} levels`);
    }
  }

  @test
  comparesOnlyWhatTheOutputSchemaDescribes() {
    const str = { type: "string" };
    const Output: any = {
      properties: {
        name: str,
        count: { type: "integer" },
        nothing: { type: "null" },
        maybe: { anyOf: [{ type: "null" }, str] },
        types: { type: ["string", "null"] },
        status: { enum: ["open", "closed", null] },
        version: { const: 1 },
        fixed: { const: { a: 1 } },
        labels: { type: "array", items: str },
        profile: { $ref: "#/definitions/Profile" },
        members: { type: "array", items: { $ref: "#/definitions/Profile" } },
        pair: { type: "array", items: [str, { $ref: "#/definitions/Profile" }] },
        aliases: { type: "object", additionalProperties: str },
        tree: { $ref: "#/definitions/Tree" },
        // Open parts
        any: { description: "anything" },
        list: { type: "array" },
        object: { type: "object" },
        record: { type: "object", additionalProperties: true },
        untyped: { type: "object", additionalProperties: {} },
        undeclared: { type: "object", properties: { hint: str }, $webda: "toJSON$open" },
        closed: {
          type: "object",
          properties: { a: str },
          additionalProperties: str,
          propertyNames: { not: { enum: ["b"] } }
        },
        lost: { $ref: "#/definitions/Missing" },
        lists: { $ref: "#/definitions/Lists" }
      },
      definitions: {
        // Lists of itself, without a value anywhere
        Lists: { type: "array", items: { $ref: "#/definitions/Lists" } },
        Profile: { type: "object", properties: { email: str }, additionalProperties: false },
        Tree: { properties: { label: str, children: { type: "array", items: { $ref: "#/definitions/Tree" } } } }
      }
    };
    const visible = (path: string, nullOnly?: boolean) => isComparablePath({ Output }, path.split("."), nullOnly);
    for (const path of [
      "name",
      "count",
      "maybe",
      "types",
      "status",
      "version",
      "labels",
      "labels.0",
      "profile.email",
      // The index of an item is optional
      "members.email",
      "members.0.email",
      "pair.1.email",
      "aliases.x",
      "tree.children.children.0.label",
      "closed.a",
      "closed.other"
    ]) {
      assert.ok(visible(path), path);
      assert.ok(visible(path, true), path);
    }
    // Objects: a store may compare their whole text. Whether they are null can be asked
    for (const path of [
      "profile",
      "members",
      "pair",
      "aliases",
      "tree",
      "tree.children",
      "closed",
      "members.0",
      "fixed"
    ]) {
      assert.ok(!visible(path), path);
      assert.ok(visible(path, true), path);
    }
    for (const path of [
      "secret",
      "name.length",
      "profile.phone",
      "members.phone",
      "closed.b",
      "nothing",
      "any",
      "any.x",
      "list",
      "list.0",
      "list.x",
      "object.x",
      "record.x",
      "untyped.x",
      "undeclared",
      "undeclared.hint",
      "lost",
      "lists",
      "lists.0.x",
      "constructor",
      "__proto__"
    ]) {
      assert.ok(!visible(path), path);
      assert.ok(!visible(path, true), path);
    }
    // Selected in the public form of a row: what is under an open part is there or not
    for (const path of ["name", "profile", "any.x", "list.x.y", "object.x", "record.x", "undeclared.other"]) {
      assert.ok(isOutputPath(Output, path.split(".")), path);
    }
    for (const path of ["secret", "profile.phone", "name.length", "closed.b", "lost.x"]) {
      assert.ok(!isOutputPath(Output, path.split(".")), path);
    }
  }

  @test
  comparesNothingWithoutADescribedOutput() {
    const properties = { name: { type: "string" } };
    for (const schemas of [
      undefined,
      {},
      { Stored: { properties } },
      { Output: {} },
      { Output: { $webda: "toDTO$open", properties } },
      { Output: { $webda: "toJSON$open", properties } },
      // Written by a compiler that did not read `toDTO()`
      { Output: { $webda: "toDto$auto", properties } }
    ]) {
      assert.ok(!isComparablePath(schemas, ["name"]), JSON.stringify(schemas));
    }
    for (const $webda of [undefined, "toDTO$auto", "toDTO$return", "toJSON$return"]) {
      assert.ok(isComparablePath({ Output: { $webda, properties } }, ["name"]), $webda);
    }
  }

  @test
  comparesOnlyWhatIsStoredAsItIsSent() {
    const check = (sent: any, stored: any, nullOnly?: boolean) =>
      isComparablePath({ Output: { properties: { a: sent } }, Stored: { properties: { a: stored } } }, ["a"], nullOnly);
    const str = { type: "string" };
    const object = { type: "object", properties: { x: str } };
    assert.ok(check(str, str));
    assert.ok(check({ type: "number" }, { type: "integer" }));
    assert.ok(check({ anyOf: [str, { type: "number" }] }, str));
    assert.ok(check(str, { enum: ["a", "b"] }));
    assert.ok(check({ type: "array", items: str }, { type: "array", items: { const: "a" } }));
    assert.ok(check({ enum: ["a", 1, true] }, { enum: ["a", 1, true] }));
    assert.ok(check(object, object, true));
    // Something computed from what is stored
    assert.ok(!check({ type: "boolean" }, str));
    assert.ok(!check(str, { anyOf: [str, { type: "number" }] }));
    assert.ok(!check({ const: "***" }, str));
    assert.ok(!check(str, { type: "array", items: str }));
    assert.ok(!check(str, object, true));
    assert.ok(!check(str, {}));
    assert.ok(!check(str, { ...str, serverOnly: true }));
    // Not stored at all
    assert.ok(!isComparablePath({ Output: { properties: { a: str } }, Stored: { properties: {} } }, ["a"]));
  }

  @test
  nothingKeptForTheServerIsComparable() {
    // Whatever the output schema says: the default `toDTO()` removes it from the answer
    const str = { type: "string" };
    const creds = { type: "object", properties: { label: str, hash: str } };
    const Output = {
      $webda: "toJSON$return",
      properties: { creds, byName: { type: "object", additionalProperties: creds } }
    };
    const kept = { properties: { hash: { serverOnly: true } } };
    const ServerOnly = { properties: { creds: kept, byName: { additionalProperties: kept } } };
    for (const path of ["creds.hash", "byName.a.hash"]) {
      assert.ok(isComparablePath({ Output }, path.split(".")), path);
      assert.ok(!isComparablePath({ Output, ServerOnly }, path.split(".")), path);
      assert.ok(!isComparablePath({ Output, ServerOnly }, path.split("."), true), path);
    }
    assert.ok(isComparablePath({ Output, ServerOnly }, ["creds", "label"]));
  }

  @test
  whatTheAnswerDoesNotHoldIsNotComparable() {
    // A fixed seed: a failure can be reproduced
    let seed = 7;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * max);
    };
    const pick = <T>(list: T[]): T => list[random(list.length)];
    const NAMES = ["a", "b", "c", "d"];
    /**
     * An attribute: its stored schema, the one a serialiser declares, a stored value, and what the serialiser makes of
     * the value it is given
     */
    type Case = { stored: any; sent: any; value: any; serialize: (value: any) => any };
    let count = 0;
    /**
     * @param depth - the levels left
     * @returns an attribute that is sent
     */
    const attribute = (depth: number): Case => {
      const kind = depth === 0 ? random(2) : random(6);
      const same = (value: any) => value;
      if (kind === 0)
        return { stored: { type: "string" }, sent: { type: "string" }, value: `s${count++}`, serialize: same };
      if (kind === 1) return { stored: { type: "number" }, sent: { type: "number" }, value: count++, serialize: same };
      const { stored, sent, value, serialize } = attribute(depth - 1);
      if (kind === 2) {
        return {
          stored: { type: "array", items: stored },
          sent: { type: "array", items: sent },
          value: [value],
          serialize: list => list.map(serialize)
        };
      }
      if (kind === 3) {
        return {
          stored: { type: "object", additionalProperties: stored },
          sent: { type: "object", additionalProperties: sent },
          value: { a: value, x: value },
          serialize: record => ({ a: serialize(record.a), x: serialize(record.x) })
        };
      }
      return object(depth - 1);
    };
    /**
     * @param depth - the levels left
     * @returns an object some attributes of which are left out, computed, not described or kept for the server. The
     * declared type says what the serialiser returns, and may name the attributes kept for the server
     */
    const object = (depth: number): Case => {
      const properties: Record<string, Case> = {};
      for (const name of NAMES) {
        const how = random(8);
        const sent = attribute(depth);
        if (how === 0) continue;
        if (how === 1) properties[name] = { ...sent, sent: undefined, serialize: () => undefined };
        else if (how === 2) properties[name] = { ...sent, sent: { type: "boolean" }, serialize: () => true };
        else if (how === 3) properties[name] = { ...sent, sent: {}, serialize: () => "not described" };
        else if (how === 4) {
          properties[name] = {
            ...sent,
            stored: { ...sent.stored, serverOnly: true },
            sent: pick([undefined, sent.sent])
          };
        } else properties[name] = sent;
      }
      const entries = Object.entries(properties);
      const schemaOf = (key: "stored" | "sent") => ({
        type: "object",
        properties: Object.fromEntries(
          entries.filter(([, item]) => item[key]).map(([name, item]) => [name, item[key]])
        ),
        additionalProperties: false
      });
      return {
        stored: schemaOf("stored"),
        sent: schemaOf("sent"),
        value: Object.fromEntries(entries.map(([name, item]) => [name, item.value])),
        serialize: value =>
          Object.fromEntries(
            entries.filter(([name]) => name in value).map(([name, item]) => [name, item.serialize(value[name])])
          )
      };
    };
    /**
     * What a store compares at a path: in each item of an array, and an object as its whole text
     * @param value - the object
     * @param path - the segments of the path
     * @returns the text of the values found
     */
    const readAt = (value: any, path: string[]): string => {
      let found = [value];
      for (const segment of path) {
        found = found.flatMap(item =>
          Array.isArray(item) && segment !== "0"
            ? item.flat(9).map(entry => entry?.[segment])
            : [item !== null && typeof item === "object" ? item[segment] : undefined]
        );
      }
      return JSON.stringify(found.filter(item => item !== undefined));
    };
    /**
     * @param value - the object
     * @returns a path in it, the index of an item being optional
     */
    const pathIn = (value: any): string[] => {
      const path: string[] = [];
      for (let current = value; current !== null && typeof current === "object" && random(8) > 0;) {
        const key = pick(Object.keys(current));
        if (key === undefined) break;
        if (!Array.isArray(current) || random(2) > 0) path.push(key);
        current = current[key];
      }
      return path.length ? path : [pick(NAMES)];
    };
    let accepted = 0;
    let refused = 0;
    let named = 0;
    for (let run = 0; run < 4000; run++) {
      const { stored, sent, value, serialize } = object(3);
      // Declaring its JSON form, a model is stored as this form: `Stored` is the declared type, without any marker
      const isStored = random(2) === 0;
      const Schemas = { Output: sent, Stored: isStored ? sent : stored, ServerOnly: stored };
      const saved = isStored ? serialize(value) : value;
      class Sent extends UuidModel {
        static Metadata: any = { Schemas };
        /** @returns what is saved */
        toJSON(): any {
          return saved;
        }
        /** @returns the default public form, or one made from it */
        toDTO(): any {
          return isStored ? super.toDTO() : serialize(super.toDTO());
        }
      }
      const answer = JSON.parse(JSON.stringify(toPublicForm(new Sent())));
      const path = random(10) === 0 ? [pick(NAMES), pick(NAMES)] : pathIn(value);
      const context = `${path.join(".")} in ${JSON.stringify({ stored, sent, value, answer })}`;
      const kept = readAt(saved, path);
      const hidden = kept !== readAt(answer, path);
      if (hidden && isComparablePath({ ...Schemas, ServerOnly: undefined }, path)) named++;
      if (isComparablePath(Schemas, path)) {
        assert.ok(!hidden, context);
        accepted++;
      } else {
        // Refused for a reason: not what is sent, not described, an object, or nothing there
        assert.ok(hidden || kept.includes("not described") || kept === "[]" || kept.includes("{"), context);
        refused++;
      }
    }
    assert.ok(
      accepted > 200 && refused > 200 && named > 20,
      `${accepted} accepted, ${refused} refused, ${named} named`
    );
  }

  @test
  followsAPathKeyByKey() {
    // A fixed seed: a failure can be reproduced
    let seed = 11;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * max);
    };
    const pick = <T>(list: T[]): T => list[random(list.length)];
    const NAMES = ["a", "b", "a.b", "b.a.c", "c", "0", "s", ""];
    /**
     * @param depth - the levels left
     * @returns a random schema, with references to itself
     */
    const build = (depth: number): any => {
      const kind = depth === 0 ? 0 : random(9);
      if (kind === 0)
        return pick([{}, { ...SERVER_ONLY }, { $ref: "#/definitions/Self" }, { $ref: "#/definitions/None" }]);
      if (kind === 1) return { items: build(depth - 1) };
      if (kind === 2) return { items: [build(depth - 1), build(depth - 1)] };
      if (kind === 3) return { additionalProperties: pick([build(depth - 1), true, false]) };
      if (kind === 4) return { [pick(["anyOf", "oneOf", "allOf"])]: [build(depth - 1), build(depth - 1)] };
      const properties: any = {};
      for (let i = random(4); i >= 0; i--) properties[pick(NAMES)] = build(depth - 1);
      return { properties, ...(random(4) ? {} : { additionalProperties: build(depth - 1) }) };
    };
    const seen = { marked: 0, nothing: 0, below: 0 };
    for (let run = 0; run < 20000; run++) {
      const schema = { ...build(4), definitions: { Self: build(2) } };
      const keys = Array.from({ length: 1 + random(5) }, () =>
        pick([...NAMES, "x", "1", "*", "a[0].b", "a..s", "x.a"])
      );
      let place: any = serverOnlyPlace(schema);
      for (const key of keys) {
        if (place && place !== true) place = serverOnlyBelow(place, key);
      }
      const context = `${JSON.stringify(keys)} in ${JSON.stringify(schema)}`;
      assert.strictEqual(place === true, isServerOnlyPath(schema, keys), context);
      if (place === undefined) {
        // Nothing is below: whatever comes next
        assert.ok(!isServerOnlyPath(schema, [...keys, ...Array.from({ length: 3 }, () => pick(NAMES))]), context);
      }
      seen[place === true ? "marked" : place ? "below" : "nothing"]++;
    }
    assert.ok(Math.min(...Object.values(seen)) > 500, JSON.stringify(seen));
  }
}
