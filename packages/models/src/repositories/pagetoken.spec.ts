import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { InvalidPageTokenError, keyOrderPaging, keyToken, readPageToken } from "./pagetoken.js";
import { checkPagingUnderDeletes } from "./conformance.js";
import { MemoryRepository } from "./memory.js";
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
  async pagesByKey() {
    const place = keyOrderPaging.placeOf("b");
    assert.deepStrictEqual(readPageToken(keyToken(place), 3).after, place);
    // The key itself may be gone
    assert.deepStrictEqual(keyOrderPaging.after(["a", "c", "d"], place), ["c", "d"]);
    assert.strictEqual(keyOrderPaging.after(["a"], [1, 0, "key"]), undefined);
    /** Model without schema */
    class Row {
      uuid: string;
      /**
       * @param data - initial data
       */
      constructor(data?: any) {
        Object.assign(this, data);
      }
    }
    // A map with places, and a map listing its keys in their order
    const sorted = Object.assign(new Map<string, string>(), keyOrderPaging);
    for (const storage of [undefined, sorted]) {
      const repo: any = new MemoryRepository(Row as any, ["uuid"], undefined, storage as any);
      await checkPagingUnderDeletes(repo);
      assert.strictEqual((await repo.query("")).results.length, 0);
    }
    await assert.rejects(
      () =>
        new MemoryRepository(Row as any, ["uuid"], undefined, sorted as any).query(
          `OFFSET "${keyToken([1, 0, "key"])}"`
        ),
      InvalidPageTokenError
    );
    // Without them a page counts the entries before it: it misses one for each entry deleted since
    await assert.rejects(
      () => checkPagingUnderDeletes(new MemoryRepository(Row as any, ["uuid"], undefined, new Map() as any) as any),
      assert.AssertionError
    );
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
