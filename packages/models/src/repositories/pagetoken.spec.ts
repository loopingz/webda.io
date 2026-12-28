import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { InvalidPageTokenError, keyToken, readPageToken } from "./pagetoken.js";
import { TypeIndexedMap } from "./typeindexedmap.js";

@suite
class PageTokenTest {
  @test
  tokens() {
    assert.deepStrictEqual(readPageToken(undefined, 1), { offset: 0 });
    // Written by the former versions
    assert.deepStrictEqual(readPageToken("200", 1), { offset: 200 });
    for (const key of [['it\'s "é" %27 \\'], ["a", 12], ["\ud800"]]) {
      const token = keyToken(key);
      assert.match(token, /^k[\w%.!~*()-]+$/, "nothing to escape in a query");
      assert.deepStrictEqual(readPageToken(token, key.length), { offset: 0, after: key });
      for (const size of [0, 3]) assert.throws(() => readPageToken(token, size), InvalidPageTokenError);
    }
    for (const token of ["abc", "-1", "1.5", "1".repeat(20), "k", "k%", "k%7B%7D", keyToken([null]), keyToken([{}])]) {
      assert.throws(
        () => readPageToken(token, 1),
        (err: any) => err.getResponseCode() === 400 && err.code === "INVALID_PAGE_TOKEN"
      );
    }
  }

  @test
  placesOfAMap() {
    const map = new TypeIndexedMap();
    for (const key of ["c", "a", "b"]) map.set(key, "{}");
    const place = map.placeOf("a");
    assert.deepStrictEqual(map.after([...map.keys()], place), ["b"]);
    map.delete("a");
    map.set("a", "{}");
    assert.deepStrictEqual(map.after([...map.keys()], place), ["b", "a"]);
    // Another process, with the same entries, then without the one of the place
    const other = new TypeIndexedMap([...map.entries()]);
    assert.deepStrictEqual(other.after([...other.keys()], ["b", 40, place[2]]), ["a"]);
    assert.strictEqual(other.after([...other.keys()], ["gone", 0, place[2]]), undefined);
  }
}
