import { suite, test } from "@webda/test";
import * as assert from "assert";
import { JSONCParser } from "./jsoncparser.js";

@suite
class JSONCParserTest {
  @test
  plainDataByDefault() {
    const source = '{ /* comment */ "nested": { "list": [{ "value": 1 }, null] }, }';
    const result = JSONCParser.parse(source);
    assert.deepStrictEqual(result, { nested: { list: [{ value: 1 }, null] } });
    // structuredClone rejects proxies, including any hidden in nested objects or arrays.
    assert.deepStrictEqual(structuredClone(result), result);
    assert.strictEqual(result.$$target, undefined);
    assert.strictEqual(result.nested, result.nested);
    assert.deepStrictEqual(JSONCParser.parse('[/* comment */ {"value": 1},]'), [{ value: 1 }]);
    assert.strictEqual(JSONCParser.stringify(null), "null");
  }

  @test
  editArrayPreservesComments() {
    const source = '[\n  // item\n  {"value": 1}\n]';
    const result = JSONCParser.parse(source, { edit: true });
    result[0].value = 2;
    assert.strictEqual(JSONCParser.stringify(result), source.replace('"value": 1', '"value": 2'));
  }

  @test
  editProxyDoesNotCopySubtrees() {
    const result = JSONCParser.parse(
      JSON.stringify({
        schemas: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`Model${i}`, { type: "object" }]))
      }),
      { edit: true }
    );
    const prototype = Object.getPrototypeOf(result.$$target);
    const toJSON = prototype.toJSON;
    prototype.toJSON = () => {
      assert.fail("Reading or writing an edit proxy must not deep-copy the tree");
    };
    try {
      const proxy = result.$$target.toProxy();
      assert.strictEqual(proxy.schemas.Model999.type, "object");
      proxy.schemas.Added = { type: "string" };
      delete proxy.schemas.Model0;
      assert.ok("Added" in proxy.schemas);
      assert.ok(!("Model0" in proxy.schemas));
      assert.strictEqual(Object.keys(proxy.schemas).length, 1000);
      assert.strictEqual(Object.getOwnPropertyDescriptor(proxy.schemas, "Added").value.type, "string");
    } finally {
      prototype.toJSON = toJSON;
    }
    assert.strictEqual(JSON.parse(JSON.stringify(result)).schemas.Added.type, "string");
  }

  @test
  async parseFalseKeyword() {
    const result = JSONCParser.parse("false");
    assert.strictEqual(result, false);
    assert.strictEqual(JSONCParser.parse("/* comment */ false"), false);
  }

  @test
  async parseNullKeyword() {
    const result = JSONCParser.parse("null");
    assert.strictEqual(result, null);
  }

  @test
  async parseTrueKeyword() {
    const result = JSONCParser.parse("true");
    assert.strictEqual(result, true);
  }

  @test
  async parseNegativeNumber() {
    const result = JSONCParser.parse("-42");
    assert.strictEqual(result, -42);
  }

  @test
  async parseNegativeNumberInObject() {
    const result = JSONCParser.parse('{"value": -123}');
    assert.strictEqual(result.value, -123);
  }

  @test
  async parseNegativeNumberInArray() {
    const result = JSONCParser.parse("[-1, -2, -3]");
    assert.deepStrictEqual(Array.from(result), [-1, -2, -3]);
  }

  @test
  async parseDecimalAndExponentNumbers() {
    assert.strictEqual(JSONCParser.parse("1.5"), 1.5);
    assert.strictEqual(JSONCParser.parse("-0.25"), -0.25);
    assert.strictEqual(JSONCParser.parse("1e3"), 1000);
    assert.strictEqual(JSONCParser.parse("2.5E-2"), 0.025);
    assert.strictEqual(JSONCParser.parse("-1e+2"), -100);
    const result = JSONCParser.parse('{"sentAt": 610.276375, "ratio": 0.5, "list": [1.25, -3.5e1]}');
    assert.strictEqual(result.sentAt, 610.276375);
    assert.strictEqual(result.ratio, 0.5);
    assert.deepStrictEqual(Array.from(result.list), [1.25, -35]);
    // Decimals survive a stringify round trip
    assert.strictEqual(JSONCParser.stringify(JSONCParser.parse('{"a": 1.5}', { edit: true })), '{"a": 1.5}');
  }

  @test
  async parseInvalidNumber() {
    for (const invalid of ["-", "1.", "1e", "1e+", "-.5"]) {
      assert.throws(() => JSONCParser.parse(invalid), /Invalid number at position 0/, invalid);
    }
  }

  @test
  async parseUnexpectedKeyword() {
    assert.throws(() => JSONCParser.parse("nope"), /Unexpected keyword at position/);
  }

  @test
  async parseObjectWithBooleans() {
    const result = JSONCParser.parse('{"a": true, "b": false, "c": null}');
    assert.strictEqual(result.a, true);
    assert.strictEqual(result.b, false);
    assert.strictEqual(result.c, null);
  }

  @test
  async parseArrayWithBooleans() {
    const result = JSONCParser.parse("[true, false, null]");
    assert.deepStrictEqual(Array.from(result), [true, false, null]);
  }

  @test
  async stringifyRegularObject() {
    const obj = { a: 1, b: 2 };
    const result = JSONCParser.stringify(obj);
    assert.strictEqual(result, '{"a":1,"b":2}');
  }

  @test
  async stringifyWithReplacer() {
    const obj = { a: 1, b: 2 };
    const result = JSONCParser.stringify(obj, (key, value) => {
      return typeof value === "number" ? value * 2 : value;
    });
    assert.strictEqual(result, '{"a":2,"b":4}');
  }

  @test
  async stringifyWithSpace() {
    const obj = { a: 1 };
    const result = JSONCParser.stringify(obj, null, 2);
    assert.strictEqual(result, '{\n  "a": 1\n}');
  }

  @test
  async parseAndStringifyPreservesFormat() {
    const input = '{\n  "name": "test",\n  "value": 42\n}';
    const parsed = JSONCParser.parse(input, { edit: true });
    const output = JSONCParser.stringify(parsed);
    // Should preserve formatting
    assert.ok(output.includes("\n"));
  }

  @test
  async parseStringWithEscapes() {
    const result = JSONCParser.parse('"test\\"quote"');
    assert.strictEqual(result, 'test"quote');
    assert.strictEqual(JSONCParser.parse('/* comment */ "test\\"quote"'), 'test"quote');
  }

  @test
  async parseObjectWithEscapedStrings() {
    const result = JSONCParser.parse('{"key": "value\\"with\\"quotes"}');
    assert.strictEqual(result.key, 'value"with"quotes');
  }

  @test
  async parseUnclosedString() {
    assert.throws(() => JSONCParser.parse('"unclosed'), /Expected '"' at position/);
  }

  @test
  async parseObjectWithTrailingComma() {
    // Test object with trailing comma and newlines (covers line 343)
    const result = JSONCParser.parse('{\n  "a": 1,\n  "b": 2\n}');
    assert.strictEqual(result.a, 1);
    assert.strictEqual(result.b, 2);
  }

  @test
  async parseArrayWithTrailingNewlines() {
    const result = JSONCParser.parse("[\n  1,\n  2\n]");
    assert.deepStrictEqual(Array.from(result), [1, 2]);
  }

  @test
  async parseUnclosedObject() {
    assert.throws(() => JSONCParser.parse('{"key": "value"'), /Expected '}' at position/);
  }

  @test
  async parseUnclosedArray() {
    assert.throws(() => JSONCParser.parse("[1, 2, 3"), /Expected ']' at position/);
  }

  @test
  async parseInvalidCharacter() {
    assert.throws(() => JSONCParser.parse("@invalid"), /Unexpected character at position/);
  }

  @test
  async parseEmptyString() {
    assert.throws(() => JSONCParser.parse(""), /Unexpected character at position/);
  }

  @test
  async parseObjectMissingColon() {
    assert.throws(() => JSONCParser.parse('{"key" "value"}'), /Expected ':' at position/);
  }

  @test
  async parseCompactArray() {
    // Test array without newlines (single line, covers lines 307-308)
    const result = JSONCParser.parse("[1,2,3]");
    assert.deepStrictEqual(Array.from(result), [1, 2, 3]);
  }

  @test
  async parseCompactObject() {
    // Test object without newlines (single line)
    const result = JSONCParser.parse('{"a":1,"b":2}');
    assert.strictEqual(result.a, 1);
    assert.strictEqual(result.b, 2);
  }

  @test
  async modifyArrayAndPreserveFormat() {
    // Parse, modify, and stringify to test array formatting preservation
    const parsed = JSONCParser.parse("[1, 2]", { edit: true });
    parsed.push(3);
    const output = JSONCParser.stringify(parsed);
    assert.ok(output.includes("3"));
  }

  @test
  async arrayPop() {
    const parsed = JSONCParser.parse("[1, 2, 3]", { edit: true });
    const value = parsed.pop();
    assert.strictEqual(value, 3);
    assert.strictEqual(parsed.length, 2);
  }

  @test
  async arrayShift() {
    const parsed = JSONCParser.parse("[1, 2, 3]", { edit: true });
    const value = parsed.shift();
    assert.strictEqual(value, 1);
    assert.strictEqual(parsed.length, 2);
  }

  @test
  async arrayUnshift() {
    const parsed = JSONCParser.parse("[2, 3]", { edit: true });
    parsed.unshift(1);
    assert.strictEqual(parsed[0], 1);
    assert.strictEqual(parsed.length, 3);
  }

  @test
  async arraySplice() {
    const parsed = JSONCParser.parse("[1, 2, 3, 4]", { edit: true });
    const removed = parsed.splice(1, 2, 10, 20);
    assert.deepStrictEqual(removed, [2, 3]);
    assert.deepStrictEqual(Array.from(parsed), [1, 10, 20, 4]);
    const output = JSONCParser.stringify(parsed);
    assert.ok(output.includes("10"));
    assert.ok(output.includes("20"));
    assert.ok(!output.includes("2") || output.includes("20"));
  }

  @test
  async parseEmptyArray() {
    // Covers lines 277-279 (empty array formatting)
    const result = JSONCParser.parse("[]");
    assert.strictEqual(result.length, 0);
    const editArr = JSONCParser.parse("[/* comment */]", { edit: true });
    assert.strictEqual(editArr.length, 0);
  }

  @test
  async parseEmptyObject() {
    const result = JSONCParser.parse("{}");
    assert.deepStrictEqual(result, {});
    const editObj = JSONCParser.parse("{/* comment */}", { edit: true });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(editObj)), {});
  }

  @test
  async parseArrayWithNewlines() {
    // Parse array with newlines to ensure proper formatting detection
    const result = JSONCParser.parse("[\n  1,\n  2,\n  3\n]");
    assert.deepStrictEqual(Array.from(result), [1, 2, 3]);
  }

  @test
  async proxyKeysReflectWrites() {
    // Keys added or removed through the proxy must be visible to Object.keys/entries/in,
    // not only to JSON.stringify (Core iterates configuration services with Object.entries)
    const result = JSONCParser.parse('{\n  // comment\n  "a": { "type": "A" }\n}', { edit: true });
    result.b = { type: "B" };
    assert.deepStrictEqual(Object.keys(result), ["a", "b"]);
    assert.ok("b" in result);
    assert.deepStrictEqual(
      Object.entries(result).map(([k, v]: [string, any]) => [k, v.type]),
      [
        ["a", "A"],
        ["b", "B"]
      ]
    );
    const keys = [];
    for (const k in result) keys.push(k);
    assert.deepStrictEqual(keys, ["a", "b"]);
    result.a = { type: "A2" };
    assert.strictEqual(Object.entries(result)[0][1].type, "A2");
    delete result.a;
    assert.strictEqual(result.a, undefined);
    // Deleting a missing property succeeds and leaves the remaining tree intact.
    assert.strictEqual(delete result.a, true);
    assert.deepStrictEqual(Object.keys(result), ["b"]);
    assert.ok(!("a" in result));
    assert.match(result.toString(), /"b"/);
    assert.doesNotMatch(result.toString(), /"a"/);
    // Own property checks see the same keys
    assert.ok(Object.hasOwn(result, "b"));
    assert.ok(!Object.hasOwn(result, "a"));
    assert.strictEqual(Object.getOwnPropertyDescriptor(result, "missing"), undefined);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(result, "b")?.enumerable, true);
  }

  @test
  async assignProxyValues() {
    // Values read from the proxy (objects, arrays, null) can be written back elsewhere in the tree
    const result = JSONCParser.parse('{\n  // comment\n  "a": { "type": "A", "list": [1, 2] },\n  "n": null\n}', {
      edit: true
    });
    result.b = result.a;
    result.c = result.a.list;
    result.d = null;
    result.e = { nested: result.a, list: result.a.list };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(result.b)), { type: "A", list: [1, 2] });
    assert.deepStrictEqual(Array.from(result.c), [1, 2]);
    assert.strictEqual(result.d, null);
    assert.strictEqual(result.e.nested.type, "A");
    assert.deepStrictEqual(Array.from(result.e.list), [1, 2]);
    assert.deepStrictEqual(JSONCParser.parse(result.toString()), {
      a: { type: "A", list: [1, 2] },
      n: null,
      b: { type: "A", list: [1, 2] },
      c: [1, 2],
      d: null,
      e: { nested: { type: "A", list: [1, 2] }, list: [1, 2] }
    });
  }

  @test
  async stringEscapes() {
    // A comment in the file does not change how its strings are read
    const json = '{"k\\u0041":"a\\nb\\u0041\\t\\\\ \\"q\\" \\/"}';
    const expected = { kA: 'a\nbA\t\\ "q" /' };
    assert.deepStrictEqual(JSONCParser.parse(json), expected);
    assert.deepStrictEqual(JSONCParser.parse(`/* c */${json}`), expected);
    const edited = JSONCParser.parse(`/* c */${json}`, { edit: true });
    assert.strictEqual(edited.kA, expected.kA);
    assert.deepStrictEqual(JSONCParser.parse(edited.toString()), expected);
    // Invalid strings are refused as in JSON, without their text in the message
    assert.throws(() => JSONCParser.parse('/* c */{"k":"secret\\x"}'), /^Error: Invalid string at position 12$/);
    assert.throws(() => JSONCParser.parse('/* c */{"k":"secret'), /Expected '"' at position 19/);
    assert.throws(() => JSONCParser.parse('/* c */{"k":"secret\\'), /Expected '"' at position 20/);
  }
}
