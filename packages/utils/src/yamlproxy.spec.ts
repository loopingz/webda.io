import { suite, test } from "@webda/test";
import * as assert from "assert";
import { YAMLProxy } from "./yamlproxy.js";

@suite
class YAMLProxyTest {
  @test
  parseSimpleObject() {
    const yaml = "key: value\nnum: 42";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(obj.key, "value");
    assert.strictEqual(obj.num, 42);
  }

  @test
  parseNestedArray() {
    const yaml = "root:\n  - item1\n  - item2";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(obj.root[0], "item1");
    assert.strictEqual(obj.root[1], "item2");
  }

  @test
  parseNestedStructure() {
    const yaml = "root:\n  nested:\n    - a\n    - b";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(obj.root.nested[0], "a");
    assert.strictEqual(obj.root.nested[1], "b");
  }

  @test
  mapsInArray() {
    const yaml = "units:\n  - name: a # first\n    auth:\n      pass: x\n  - [1, 2]\n";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(obj.units[0].name, "a");
    assert.strictEqual(obj.units[0].auth.pass, "x");
    assert.deepStrictEqual(obj.units[1].toJSON(), [1, 2]);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(obj)).units, [{ name: "a", auth: { pass: "x" } }, [1, 2]]);
    // Writes reach the document and keep its comments
    obj.units[0].auth.pass = "y";
    const output = YAMLProxy.stringify(obj);
    assert.ok(output.includes("pass: y"));
    assert.ok(output.includes("# first"));
  }

  @test
  arrayPush() {
    const yaml = "items:\n  - one\n  - two";
    const obj = YAMLProxy.parse(yaml);
    obj.items.push("three");
    assert.strictEqual(obj.items[2], "three");
    assert.strictEqual(obj.items.length, 3);
  }

  @test
  arrayPop() {
    const yaml = "items:\n  - one\n  - two";
    const obj = YAMLProxy.parse(yaml);
    const value = obj.items.pop();
    assert.strictEqual(value, "two");
    assert.strictEqual(obj.items.length, 1);
  }

  @test
  arrayShift() {
    const yaml = "items:\n  - one\n  - two";
    const obj = YAMLProxy.parse(yaml);
    const value = obj.items.shift();
    assert.strictEqual(value, "one");
    assert.strictEqual(obj.items.length, 1);
  }

  @test
  arrayUnshift() {
    const yaml = "items:\n  - two";
    const obj = YAMLProxy.parse(yaml);
    obj.items.unshift("one");
    assert.strictEqual(obj.items[0], "one");
    assert.strictEqual(obj.items.length, 2);
  }

  @test
  arrayToJSON() {
    const obj = YAMLProxy.parse("items:\n  - one\n  - two\nmap:\n  k: [1]\n");
    assert.deepStrictEqual(obj.items.toJSON(), ["one", "two"]);
    assert.strictEqual(JSON.stringify(obj.items), '["one","two"]');
    assert.strictEqual(JSON.stringify({ sub: obj.map }), '{"sub":{"k":[1]}}');
    assert.strictEqual(String(obj.map), '{"k":[1]}');
  }

  @test
  setProperty() {
    const yaml = "key: value";
    const obj = YAMLProxy.parse(yaml);
    obj.key = "modified";
    assert.strictEqual(obj.key, "modified");
  }

  @test
  addNewProperty() {
    const yaml = "existing: value";
    const obj = YAMLProxy.parse(yaml);
    obj.new = "property";
    assert.strictEqual(obj.new, "property");
  }

  @test
  deleteProperty() {
    const yaml = "key1: value1\nkey2: value2";
    const obj = YAMLProxy.parse(yaml);
    delete obj.key1;
    assert.strictEqual(obj.key1, undefined);
    assert.strictEqual(obj.key2, "value2");
  }

  @test
  stringify() {
    const yaml = "key: value\nnum: 42";
    const obj = YAMLProxy.parse(yaml);
    const output = YAMLProxy.stringify(obj);
    assert.ok(output.includes("key:"));
    assert.ok(output.includes("value"));
  }

  @test
  stringifyArray() {
    const yaml = "---\nkey: value\n---\nother: data";
    const obj = YAMLProxy.parse(yaml);
    const output = YAMLProxy.stringify(obj);
    assert.ok(output.includes("---"));
  }

  @test
  pushNestedObject() {
    // Covers line 56 - createYAMLNode with YAMLArray/YAMLMap
    const yaml = "items:\n  - name: first";
    const obj = YAMLProxy.parse(yaml);
    obj.items.push({ name: "second" });
    assert.strictEqual(obj.items[1].name, "second");
  }

  @test
  nestedArrayModification() {
    const yaml = "root:\n  array:\n    - item1";
    const obj = YAMLProxy.parse(yaml);
    obj.root.array.push("item2");
    assert.strictEqual(obj.root.array[1], "item2");
  }

  @test
  stringifyYAMLProxyInstance() {
    // Line 32: covers the instanceof YAMLProxy branch in stringify
    const instance = new YAMLProxy();
    const result = YAMLProxy.stringify(instance);
    assert.strictEqual(result, "[object Object]");
  }

  @test
  nestedSequence() {
    // A sequence inside a sequence is wrapped like a pair
    const yaml = "items:\n  - - a\n    - b";
    assert.deepStrictEqual([...YAMLProxy.parse(yaml).items[0]], ["a", "b"]);
  }

  @test
  yamlArrayClone() {
    // Lines 104-106: YAMLArray.clone() via createYAMLNode when pushing a YAMLArray
    const yaml = "items:\n  - one\n  - two\nlist:\n  - x";
    const obj = YAMLProxy.parse(yaml);
    obj.list.push(obj.items);
    assert.strictEqual(obj.list.length, 2);
  }

  @test
  arraySplice() {
    // Lines 124-126: YAMLArray.splice()
    const yaml = "items:\n  - one\n  - two\n  - three";
    const obj = YAMLProxy.parse(yaml);
    const removed = obj.items.splice(1, 1, "inserted");
    assert.strictEqual(removed[0], "two");
    assert.strictEqual(obj.items[1], "inserted");
    assert.strictEqual(obj.items.length, 3);
    const output = YAMLProxy.stringify(obj);
    assert.ok(output.includes("inserted"));
  }

  @test
  stringifyKeepsComments() {
    const yaml = "# Header\nroot:\n  # Before\n  key: value # inline\n  other: 1\n";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(YAMLProxy.stringify(obj), yaml);
    obj.root.key = "changed";
    assert.strictEqual(YAMLProxy.stringify(obj), yaml.replace("value", "changed"));
  }

  @test
  ignoresPrototypePollutionKeys() {
    const obj = YAMLProxy.parse("__proto__:\n  polluted: true\nconstructor: bad\nsafe: 1\n");
    assert.strictEqual(obj.safe, 1);
    assert.strictEqual(({} as any).polluted, undefined);
  }

  @test
  aliasesAreKeptWhenStringified() {
    const yaml = "base: &b\n  a: 1\nref: *b\nlist:\n  - *b\n  - x\n";
    const obj = YAMLProxy.parse(yaml);
    assert.strictEqual(obj.base.a, 1);
    assert.strictEqual(obj.list[1], "x");
    assert.strictEqual(YAMLProxy.stringify(obj), yaml);
  }

  @test
  replaceMapWithScalar() {
    const obj = YAMLProxy.parse("keep: 1\nmap:\n  k: v\n");
    obj.map = "plain";
    assert.strictEqual(obj.map, "plain");
    assert.strictEqual(YAMLProxy.stringify(obj), "keep: 1\nmap: plain\n");
  }

  /** JSON of a parsed document, as the applications read it */
  read(yaml: string): any {
    return JSON.parse(JSON.stringify(YAMLProxy.parse(yaml)));
  }

  @test
  aliasesAreResolved() {
    const yaml =
      "ops: &ops [Post.*]\nname: &name first\nkey: &key id\nbase: &base\n  a: 1\n" +
      "svc:\n  operations: *ops\n  title: *name\n  conf: *base\n  *key : 5\nlist:\n  - *base\n  - *name\n";
    const obj = YAMLProxy.parse(yaml);
    assert.deepStrictEqual([...obj.svc.operations], ["Post.*"]);
    assert.strictEqual(obj.svc.title, "first");
    assert.strictEqual(obj.svc.conf.a, 1);
    assert.strictEqual(obj.svc.id, 5);
    assert.strictEqual(obj.list[0].a, 1);
    assert.strictEqual(obj.list[1], "first");
    const json = { operations: ["Post.*"], title: "first", conf: { a: 1 }, id: 5 };
    assert.deepStrictEqual(this.read(yaml).svc, json);
    // A part of the document gives the same values as the document
    assert.deepStrictEqual(JSON.parse(JSON.stringify(obj.svc)), json);
    const output = YAMLProxy.stringify(obj);
    assert.ok(output.includes("operations: *ops\n"), output);
    assert.deepStrictEqual(this.read(output), this.read(yaml));
  }

  @test
  mergeKeysAreResolved() {
    const yaml =
      "one: &one\n  a: 1\n  b: 1\ntwo: &two\n  <<: *one\n  b: 2\n  c: 2\n" +
      "svc:\n  c: 3\n  <<: *two\nmany:\n  <<: [ *one, *two ]\ninline:\n  <<: { z: 1 }\n";
    const obj = YAMLProxy.parse(yaml);
    const json = JSON.parse(JSON.stringify(obj));
    assert.deepStrictEqual(json.two, { a: 1, b: 2, c: 2 });
    assert.deepStrictEqual(json.svc, { a: 1, b: 2, c: 3 });
    // The first source wins
    assert.deepStrictEqual(json.many, { a: 1, b: 1, c: 2 });
    assert.deepStrictEqual(json.inline, { z: 1 });
    assert.strictEqual(YAMLProxy.stringify(obj), yaml);
    // With quotes it is an ordinary key
    assert.deepStrictEqual(this.read('"<<": 1\n'), { "<<": 1 });
    // Written by a program too
    const written = YAMLProxy.parse("a: 1\n");
    written["<<"] = { b: 1 };
    written["<<"] = { b: 2 };
    written.c = { "<<": { d: 1 } };
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(written)), { a: 1, "<<": { b: 2 }, c: { "<<": { d: 1 } } });
    assert.throws(() => YAMLProxy.parse("a:\n  <<: 1\n"), /merge key/);
    assert.throws(() => YAMLProxy.parse("a: &a [1]\nb:\n  <<: *a\n"), /merge key/);
  }

  @test
  writesThroughAliases() {
    const obj = YAMLProxy.parse("base: &b\n  a: 1 # comment\n  l: [1]\nref: *b\nother:\n  <<: *b\n  x: 1\n");
    // One object: same value on both sides, one place in the document
    obj.ref.a = 2;
    obj.ref.l.push(2);
    assert.strictEqual(obj.base.a, 2);
    // Reading then writing the same values changes nothing
    for (const key in obj) {
      obj[key] = obj[key];
      for (const sub in obj[key]) {
        obj[key][sub] = obj[key][sub];
      }
    }
    obj.other.a = 3;
    assert.strictEqual(
      YAMLProxy.stringify(obj),
      "base: &b\n  a: 2 # comment\n  l: [ 1, 2 ]\nref: *b\nother:\n  <<: *b\n  x: 1\n  a: 3\n"
    );
  }

  @test
  anchorsReplacedOrRemoved() {
    const yaml = "base: &b\n  a: &s 1\n  c: *s\nname: &n text\nref: *b\nm:\n  <<: *b\ntitle: *n\n";
    const obj = YAMLProxy.parse(yaml);
    delete obj.base;
    obj.name = "changed";
    const expected = JSON.parse(JSON.stringify(obj));
    assert.deepStrictEqual(expected, { name: "changed", ref: { a: 1, c: 1 }, m: { a: 1, c: 1 }, title: "text" });
    const output = YAMLProxy.stringify(obj);
    assert.deepStrictEqual(this.read(output), expected);
    assert.ok(!output.includes("&"), output);
    // A copy in another document does not name an anchor it does not have
    const copy = YAMLProxy.parse("k: 1\n");
    copy.ref = YAMLProxy.parse(yaml);
    copy.refs = [YAMLProxy.parse(yaml).ref];
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(copy)).ref.ref, { a: 1, c: 1 });
    assert.deepStrictEqual(this.read(String(copy)).refs, [{ a: 1, c: 1 }]);
  }

  @test
  deleteMergedKey() {
    const obj = YAMLProxy.parse("base: &b\n  a: 1\n  c: 2\nm:\n  <<: *b\n  a: 3\n  d: 4\n");
    delete obj.m.d;
    assert.ok(YAMLProxy.stringify(obj).includes("<<: *b"));
    delete obj.m.a;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(obj.m)), { c: 2 });
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(obj)), { base: { a: 1, c: 2 }, m: { c: 2 } });
  }

  @test
  refusesWhatCannotBeResolved() {
    assert.throws(() => YAMLProxy.parse("a: *missing\n"), /\*missing has no anchor/);
    assert.throws(() => YAMLProxy.parse("a: *late\nb: &late 1\n"), /\*late has no anchor/);
    assert.throws(() => YAMLProxy.parse("a: &a\n  b: *a\n"), /inside its own anchor/);
    assert.throws(() => YAMLProxy.parse("a: {{ name }}\n"), /cannot be a key/);
    assert.throws(() => YAMLProxy.parse("- 1\n"), /must be a map/);
    // A document with errors was read in part. The message does not quote it
    assert.throws(
      () => YAMLProxy.parse("password: hidden\npassword: hidden2\n"),
      err => /^Invalid YAML: Map keys must be unique at line 2, column 1$/.test((err as Error).message)
    );
  }

  @test
  refusesAliasBomb() {
    const levels = "bcdefgh";
    const bomb =
      "a: &a [x,x,x,x,x,x,x,x,x]\n" +
      [...levels]
        .map(
          (c, i) =>
            `${c}: &${c} [${Array(9)
              .fill("*" + "abcdefg"[i])
              .join(",")}]`
        )
        .join("\n");
    assert.throws(() => YAMLProxy.parse(bomb), /excessive alias count/);
    // Many uses of a small anchor are not one
    const many = "a: &a [x]\n" + Array.from({ length: 500 }, (_, i) => `k${i}: *a`).join("\n");
    assert.deepStrictEqual([...YAMLProxy.parse(many).k499], ["x"]);
  }

  @test
  assignedArrayElementsAreWritten() {
    const obj = YAMLProxy.parse("items:\n  - one # first\n  - two\n");
    obj.items[0] = "changed";
    assert.strictEqual(YAMLProxy.stringify(obj), "items:\n  - changed # first\n  - two\n");
    obj.items[3] = "four";
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(obj)).items, ["changed", "two", null, "four"]);
    obj.items.length = 1;
    obj.items.named = 1;
    assert.strictEqual(YAMLProxy.stringify(obj), "items:\n  - changed # first\n");
    assert.strictEqual(obj.items.shift(), "changed");
    assert.strictEqual(obj.items.pop(), undefined);
  }

  @test
  emptyAndFalsyValues() {
    const obj = YAMLProxy.parse("off: false\nnone:\n1: x\nflow: { a }\n");
    assert.strictEqual(obj.none, null);
    assert.strictEqual(obj.flow.a, null);
    // A key that has a falsy value is replaced, not written twice
    obj.off = true;
    obj[1] = "y";
    obj.added = null;
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(obj)), {
      off: true,
      none: null,
      1: "y",
      flow: { a: null },
      added: null
    });
  }

  @test
  insertedPartsAreCopies() {
    const obj = YAMLProxy.parse("a:\n  k: 1\nl: [[1]]\n");
    obj.b = obj.a;
    obj.l.push(obj.a);
    obj.l[0] = obj.a;
    obj.b.k = 2;
    obj.l[0].k = 3;
    obj.empty = YAMLProxy.parse("---\n");
    const expected = { a: { k: 1 }, l: [{ k: 3 }, { k: 1 }], b: { k: 2 }, empty: {} };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(obj)), expected);
    assert.deepStrictEqual(this.read(YAMLProxy.stringify(obj)), expected);
  }

  @test
  writtenValues() {
    assert.strictEqual(YAMLProxy.getWritten({ a: 1 }), undefined);
    assert.strictEqual(YAMLProxy.getWritten([]), undefined);
    const doc = YAMLProxy.parse(
      [
        "x-a: &a { pass: one, list: [1, 2] }",
        "x-b: &b { pass: two, list: [3], sub: { k: 1 }, __proto__: { z: 1 } }",
        "&name text: 0",
        "m:",
        "  <<: [*a, *b]",
        "  pass: 'own'",
        "  sub:",
        "  name: *name",
        "  other: *a",
        ""
      ].join("\n")
    );
    const written = YAMLProxy.getWritten(doc)!;
    assert.deepStrictEqual(
      written.values.map(item => `${item.path.join(".")}=${item.value}`),
      [
        "x-a.pass=one",
        "x-a.list.0=1",
        "x-a.list.1=2",
        "x-b.pass=two",
        "x-b.list.0=3",
        "x-b.sub.k=1",
        "x-b.__proto__.z=1",
        "text=0",
        "m.pass=own",
        "m.sub=null"
      ]
    );
    const at = (...path: (string | number)[]) => written.at(path).map(item => item.value);
    assert.deepStrictEqual(at("m", "pass"), ["own", "one", "two"]);
    assert.deepStrictEqual(at("m", "list", 0), [1, 3]);
    assert.deepStrictEqual(at("m", "list", 1), [2]);
    assert.deepStrictEqual(at("m", "pass", "none"), []);
    assert.deepStrictEqual(at("m", "other"), [], "a map is not a value");
    assert.deepStrictEqual(
      written.at(["m", "name"]).map(item => [item.value, item.isKey, item.path]),
      [["text", true, []]]
    );
    assert.deepStrictEqual(written.toFull().m, {
      list: [1, 2],
      pass: "own",
      sub: { k: 1 },
      name: "text",
      other: { pass: "one", list: [1, 2] }
    });

    written.at(["m", "pass"]).forEach(item => (item.value = `new ${item.value}`));
    const saved = YAMLProxy.parse(YAMLProxy.stringify(doc));
    assert.deepStrictEqual([saved.m.pass, saved.m.other.pass, saved["x-b"].pass], ["new own", "new one", "new two"]);

    // An anchor used as the name of a key, and a key without value
    const names = YAMLProxy.getWritten(YAMLProxy.parse("a: &a text\nb: { *a : 1, alone }\n"))!;
    assert.deepStrictEqual(
      names.values.map(item => [item.value, item.isKey]),
      [
        ["text", true],
        [1, false]
      ]
    );
    assert.deepStrictEqual(names.toFull(), { a: "text", b: { text: 1, alone: null } });

    // Several documents have values, but no common path
    const several = YAMLProxy.getWritten(YAMLProxy.parse("a: 1\n---\na: 2\n"))!;
    assert.deepStrictEqual(
      several.values.map(item => item.path),
      [
        ["0", "a"],
        ["1", "a"]
      ]
    );
    assert.deepStrictEqual(several.at(["a"]), []);
    assert.deepStrictEqual(several.toFull(), {});
  }
}
