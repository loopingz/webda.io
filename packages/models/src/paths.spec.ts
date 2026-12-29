import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  applyPatch,
  applyPath,
  foldPaths,
  hasPaths,
  isUnsafeKey,
  isUnsafePath,
  readPatch,
  splitPatch
} from "./paths.js";

@suite
class PathsTest {
  @test
  appliesAPath() {
    const object: any = { meta: { deep: { x: 1, y: 2 } }, text: "a" };
    applyPath(object, "meta.deep.x", 5);
    applyPath(object, "meta.b.c", true);
    applyPath(object, "text.into", 1);
    applyPath(object, "meta.deep.y", undefined);
    applyPath(object, "top", "t");
    assert.deepStrictEqual(object, { meta: { deep: { x: 5 }, b: { c: true } }, text: { into: 1 }, top: "t" });
    applyPath(object, "top", undefined);
    assert.ok(!("top" in object));
    assert.throws(() => applyPath(object, "meta.__proto__.polluted", 1), /Invalid path/);
    assert.ok(isUnsafePath("a.constructor.b"));
    assert.ok(!isUnsafePath("a.b"));
    assert.ok(isUnsafeKey("prototype"));
    assert.ok(!isUnsafeKey("proto"));
  }

  @test
  pathsUnderWhatIsNotAnObject() {
    const start = () => ({ meta: { none: null, text: "t", list: [1, { n: 1 }] }, gone: null }) as any;
    const object = start();
    applyPath(object, "meta.none.a", 1);
    applyPath(object, "meta.text.a.b", 2);
    applyPath(object, "meta.list.n", 3);
    applyPath(object, "meta.missing.a.b", 4);
    applyPath(object, "gone.a", 5);
    assert.deepStrictEqual(object, {
      meta: { none: { a: 1 }, text: { a: { b: 2 } }, list: { n: 3 }, missing: { a: { b: 4 } } },
      gone: { a: 5 }
    });
    // Nothing to remove a key from
    const kept = start();
    for (const path of ["meta.none.a", "meta.text.a", "meta.list.n", "meta.missing.a.b", "gone.a", "absent.a"]) {
      applyPath(kept, path, undefined);
    }
    assert.deepStrictEqual(kept, start());
    assert.deepStrictEqual(foldPaths({ "gone.a": undefined, "meta.none.a": 1 }, start()), {
      gone: null,
      meta: { none: { a: 1 }, text: "t", list: [1, { n: 1 }] }
    });
  }

  @test
  appliesAPatchOnACopy() {
    const stored = { name: "n", gone: 1, options: { retry: { max: 1, wait: 2 }, kept: { k: 1 } }, list: [1] };
    const patch = { name: "m", gone: undefined, "options.retry.max": 3, "options.retry.wait": undefined, "list.a": 1 };
    const result: any = applyPatch(stored, patch);
    assert.deepStrictEqual(result, {
      name: "m",
      options: { retry: { max: 3 }, kept: { k: 1 } },
      list: { a: 1 }
    });
    assert.deepStrictEqual(stored.options.retry, { max: 1, wait: 2 }, "the object should be left as it is");
    assert.strictEqual(result.options.kept, stored.options.kept);
    assert.throws(() => applyPatch(stored, { "options.__proto__.x": 1 }), /Invalid path/);
    assert.strictEqual(({} as any).x, undefined);
  }

  @test
  splitsAPatch() {
    const plain = { a: 1 };
    assert.strictEqual(hasPaths(plain), false);
    assert.strictEqual(splitPatch(plain).attributes, plain);
    assert.deepStrictEqual(splitPatch({ a: 1, "b.c": 2 }), { attributes: { a: 1 }, paths: [["b.c", 2]] });
  }

  @test
  readsAPatch() {
    assert.deepStrictEqual(readPatch({ a: 1, gone: undefined, "b.c": 2, "b.d": undefined, n: null }), {
      attributes: { a: 1, n: null },
      removed: ["gone"],
      paths: [
        { path: ["b", "c"], value: 2 },
        { path: ["b", "d"], value: undefined }
      ]
    });
    assert.throws(() => readPatch({ "a..b": 1 }), /Invalid path/);
    assert.throws(() => readPatch({ "a.prototype": 1 }), /Invalid path/);
    // An object of a class is written as it serializes
    class Saved {
      kept = 1;
      skipped = undefined;
    }
    const saved = new Saved();
    assert.deepStrictEqual(readPatch(saved), { attributes: saved, removed: [], paths: [] });
    assert.deepStrictEqual(readPatch(Object.assign(Object.create(null), { a: undefined })).removed, ["a"]);
  }

  @test
  foldsThePathsInTheirAttribute() {
    const stored = { meta: { deep: { x: 1 }, kept: [1] }, other: { o: 1 } };
    const patch = { note: "n", "meta.deep.x": 2, "meta.added.y": 1, "absent.z": 3, "other.o": undefined };
    assert.deepStrictEqual(foldPaths(patch, stored), {
      note: "n",
      meta: { deep: { x: 2 }, kept: [1], added: { y: 1 } },
      absent: { z: 3 },
      other: {}
    });
    assert.deepStrictEqual(stored.meta.deep, { x: 1 }, "the stored object should be left as read");
    // The attribute the patch replaces is the one its paths are written in
    assert.deepStrictEqual(foldPaths({ meta: { a: 1 }, "meta.b": 2 }, stored), { meta: { a: 1, b: 2 } });
    const whole = { note: "n" };
    assert.strictEqual(foldPaths(whole, stored), whole);
    assert.deepStrictEqual(foldPaths({ "a.b": 1 }, undefined), { a: { b: 1 } });
  }
}
