import { suite, test } from "@webda/test";
import * as assert from "assert";
import { decodePrimaryKey, encodePrimaryKey } from "./primarykey";

@suite
class PrimaryKeyEncodingTest {
  @test
  roundTrip() {
    for (const [values, separator, expected] of [
      [["a", "b"], "_", "a_b"],
      [["a_b", "c"], "_", "a%5Fb_c"],
      [["a", "b_c"], "_", "a_b%5Fc"],
      [["50%", "x"], "_", "50%25_x"],
      [["a%5Fb", "c"], "_", "a%255Fb_c"],
      [["", ""], "_", "_"],
      [["a::b", ":c"], "::", "a%3A%3Ab::%3Ac"],
      [["a\u2603b", "c"], "\u2603", "a%u2603b\u2603c"],
      [[1, true], "_", "1_true"]
    ] as [unknown[], string, string][]) {
      const uid = encodePrimaryKey(values, separator);
      assert.strictEqual(uid, expected);
      assert.deepStrictEqual(decodePrimaryKey(uid, values.length, separator), values.map(String));
    }
    assert.strictEqual(encodePrimaryKey(["a", "b"]), "a_b");
    assert.deepStrictEqual(decodePrimaryKey("a_b", 2), ["a", "b"]);
  }

  @test
  aMissingValueIsRefused() {
    for (const value of [undefined, null]) assert.throws(() => encodePrimaryKey(["a", value]), /no value/);
  }

  @test
  onlyTheCanonicalFormIsAKey() {
    // Another number of fields
    assert.strictEqual(decodePrimaryKey("a_b_c", 2), undefined);
    assert.strictEqual(decodePrimaryKey("a", 2), undefined);
    // A bare escape character, an escape of a character that needs none, a lowercase escape
    assert.strictEqual(decodePrimaryKey("50%_x", 2), undefined);
    assert.strictEqual(decodePrimaryKey("a%41_x", 2), undefined);
    assert.strictEqual(decodePrimaryKey("a%5fb_c", 2), undefined);
    assert.strictEqual(decodePrimaryKey(undefined as any, 2), undefined);
  }
}
