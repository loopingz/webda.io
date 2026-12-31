import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  applyPatch,
  applyPath,
  foldPaths,
  hasPaths,
  isUnsafeKey,
  isUnsafePath,
  pathUndo,
  readPatch,
  splitPatch,
  writesOn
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
  undoesAPath() {
    const start = () => ({ meta: { deep: { x: 1 }, none: null, list: [1] }, text: "a" }) as any;
    const object = start();
    const writes: [string, unknown][] = [
      ["meta.deep.x", 5],
      ["meta.deep.y", 6],
      ["meta.b.c", true],
      ["meta.b.d", false],
      ["meta.none.a", 1],
      ["meta.list.a", 1],
      ["meta.deep.x", undefined],
      ["text", "b"],
      ["text.into", 1],
      ["top", "t"],
      ["other.a", 1]
    ];
    const undo = writes.map(([path, value]) => {
      const restore = pathUndo(object, path);
      applyPath(object, path, value);
      return restore;
    });
    assert.deepStrictEqual(object.meta.b, { c: true, d: false });
    undo.reverse().forEach(restore => restore());
    assert.deepStrictEqual(object, start());
    assert.deepStrictEqual(Object.keys(object), ["meta", "text"]);
    // An attribute that is an accessor of the class cannot be deleted: it is emptied
    const holder: any = new (class {
      stored?: string;
      /** @returns the value */
      get value() {
        return this.stored;
      }
      /** @param value - the value */
      set value(value: string | undefined) {
        this.stored = value === undefined ? undefined : `${value}!`;
      }
    })();
    const restore = pathUndo(holder, "value");
    holder.value = "a";
    assert.strictEqual(holder.value, "a!");
    restore();
    assert.strictEqual(holder.value, undefined);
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
  writesForAStoredObject() {
    const stored = { meta: { none: null, list: [1], kept: { k: 1 }, constructor: 1 }, text: "t" };
    const writes = [
      { path: ["note"], value: "n" },
      { path: ["meta", "kept", "a"], value: 1 },
      { path: ["meta", "none", "a", "b"], value: 2 },
      { path: ["meta", "none", "c"], value: 3 },
      { path: ["meta", "list", "x"], value: undefined },
      { path: ["meta", "kept", "k"], value: undefined },
      { path: ["text", "a"], value: 4 },
      { path: ["absent", "a", "b"], value: 5 },
      { path: ["absent", "c"], value: undefined },
      { path: ["meta", "toString", "a"], value: 6 }
    ];
    // What is not an object on the way is written whole, once, and nothing is removed from it
    assert.deepStrictEqual(writesOn(writes, stored), {
      writes: [
        { path: ["note"], value: "n" },
        { path: ["meta", "kept", "a"], value: 1 },
        { path: ["meta", "none"], value: { a: { b: 2 }, c: 3 } },
        { path: ["meta", "kept", "k"], value: undefined },
        { path: ["text"], value: { a: 4 } },
        { path: ["absent"], value: { a: { b: 5 } } },
        { path: ["meta", "toString"], value: { a: 6 } }
      ],
      replaced: [["meta", "none"], ["text"], ["absent"], ["meta", "toString"]]
    });
    assert.deepStrictEqual(writesOn(writes.slice(0, 2), stored), { writes: writes.slice(0, 2), replaced: [] });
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
    assert.deepStrictEqual(applyPatch({ a: 1 }, { "absent.b.c": 2 }), { a: 1, absent: { b: { c: 2 } } });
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
