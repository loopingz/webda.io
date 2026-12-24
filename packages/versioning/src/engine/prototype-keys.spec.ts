import { expect } from "vitest";
import { suite, test } from "@webda/test";
import { diff } from "./diff.js";
import { patch } from "./patch.js";
import { reverse } from "./reverse.js";
import { merge3 } from "./merge.js";

/** Names every object inherits from `Object.prototype` */
const INHERITED = ["toString", "valueOf", "hasOwnProperty", "toLocaleString", "isPrototypeOf", "constructor"];

/**
 * A document key named like a member of `Object.prototype` is in the document only when the document holds it:
 * `diff`, `patch` and `reverse` carry it, so that it can be removed, and `merge3` leaves it out
 */
@suite("keys named like Object.prototype members")
class PrototypeKeysTest {
  @test({ name: "adds, removes and changes them" })
  roundTrips() {
    for (const key of INHERITED) {
      for (const [a, b] of [
        [{}, { [key]: "x" }],
        [{ [key]: "x" }, {}],
        [{ [key]: "x" }, { [key]: "y" }],
        [{ [key]: "x", other: 1 }, { other: 2 }],
        [{ nested: {} }, { nested: { [key]: { deep: [1] } } }],
        [{ list: [{ [key]: 1 }] }, { list: [{}] }]
      ]) {
        const delta = diff(a, b);
        expect(patch(a, delta), `${key}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`).toEqual(b);
        expect(patch(b, reverse(delta)), `${key}: reverse`).toEqual(a);
      }
      // Nothing changed
      expect(diff({ [key]: "x" }, { [key]: "x" })).toEqual({ __versioning: 1 });
    }
  }

  @test({ name: "diffs their multiline strings by line" })
  lineHunks() {
    const a = { toString: "one\ntwo\nthree\n" };
    const b = { toString: "one\n2\nthree\n" };
    const delta = diff(a, b);
    expect(Object.keys(delta.stringHunks ?? {})).toEqual(["/toString"]);
    expect(patch(a, delta)).toEqual(b);
    // Added: nothing to compare its lines with
    const added = diff({}, b);
    expect(added.stringHunks).toBeUndefined();
    expect(patch({}, added)).toEqual(b);
  }

  @test({ name: "answers plain objects" })
  plainObjects() {
    const patched: any = patch({}, diff({}, { toString: "x", nested: { valueOf: 1 } }));
    expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(patched.nested)).toBe(Object.prototype);
  }

  @test({ name: "leaves them out of a merge" })
  merges() {
    for (const key of [...INHERITED, "__proto__", "prototype", "propertyIsEnumerable"]) {
      const doc = (extra: object = {}) => JSON.parse(JSON.stringify({ ...extra }).replace(/}$/, `,"${key}":"a"}`));
      // On one side, on every side, changed, removed: never merged, never a conflict, never the inherited member
      for (const [base, ours, theirs] of [
        [doc({ x: 1 }), { x: 1 }, { x: 1, y: 1 }],
        [{ x: 1 }, doc({ x: 1 }), { x: 1, y: 1 }],
        [{ x: 1 }, { x: 1 }, doc({ x: 1, y: 1 })],
        [doc({ x: 1 }), doc({ x: 1 }), doc({ x: 1, y: 1 })],
        [doc({ x: 1 }), { x: 1 }, JSON.parse(`{"x":1,"y":1,"${key}":"changed"}`)]
      ]) {
        const result = merge3(base, ours, theirs);
        expect(result, key).toEqual({ merged: { x: 1, y: 1 }, conflicts: [], clean: true });
        expect(Object.keys(result.merged as object), key).toEqual(["x", "y"]);
        expect(Object.getPrototypeOf(result.merged), key).toBe(Object.prototype);
      }
      // At any depth
      const nested = merge3({ o: { x: 1 } }, { o: doc({ x: 2 }) }, { o: { x: 1 }, list: [doc({ n: 1 })] });
      expect(nested.clean, key).toBe(true);
      expect(Object.keys((nested.merged as any).o), key).toEqual(["x"]);
      expect((nested.merged as any).o.x, key).toBe(2);
      expect(Object.keys((nested.merged as any).list[0]), key).toEqual(["n"]);
    }
    // The merged object still converts to a string
    expect(String(merge3({}, { toString: "x", valueOf: "y" }, { a: 1 }).merged)).toBe("[object Object]");
    // A stored document holding one is cleaned by a merge, and the delta to it removes the key
    const stored = { tags: { toString: "legacy", a: 1 } };
    const cleaned = merge3(stored, stored, stored).merged;
    expect(cleaned).toEqual({ tags: { a: 1 } });
    expect(patch(stored, diff(stored, cleaned))).toEqual({ tags: { a: 1 } });
  }

  @test({ name: "leaves an own `__proto__` key out of every document" })
  protoKey() {
    const withProto = (value: unknown, rest = '"a":1') => JSON.parse(`{${rest},"__proto__":${JSON.stringify(value)}}`);
    // Not a change: a delta has no key for it, and keeps its prototype
    const delta = diff(withProto({ x: 1 }), withProto({ x: 2 }));
    expect(delta).toEqual({ __versioning: 1 });
    const changed = diff(withProto({ x: 1 }), withProto({ x: 2 }, '"a":2'));
    expect(Object.getPrototypeOf(changed.ops)).toBe(Object.prototype);
    expect(Object.keys(changed.ops as object)).toEqual(["a"]);
    // Neither kept from the patched document nor taken from a value of the delta
    const patched: any = patch(withProto({ admin: true }), changed);
    expect(Object.keys(patched)).toEqual(["a"]);
    expect(patched.admin).toBeUndefined();
    const added: any = patch({ a: 1 }, { __versioning: 1, ops: { v: [withProto({ admin: true })] } } as any);
    expect(Object.keys(added.v)).toEqual(["a"]);
    expect(added.v.admin).toBeUndefined();
    expect(Object.assign({}, added.v).admin).toBeUndefined();
    expect(({} as any).admin).toBeUndefined();
  }

  @test({ name: "identifies array items by a key named like one" })
  arrayIds() {
    const cfg = { arrayId: { "/items": "valueOf" } };
    const base = { items: [{ valueOf: "a", n: 1 }, { n: 0 }] };
    const ours = { items: [{ valueOf: "a", n: 2 }, { n: 0 }] };
    const delta = diff(base, ours, cfg);
    expect(patch(base, delta)).toEqual(ours);
    // In a merge the items are found by this key, which the merged items do not keep
    const merged = merge3(base, ours, { items: [{ valueOf: "a", n: 1 }, { n: 0 }] }, cfg);
    expect(merged.conflicts).toEqual([]);
    expect((merged.merged as any).items[0]).toEqual({ n: 2 });
  }
}
