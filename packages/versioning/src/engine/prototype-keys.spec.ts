import { expect } from "vitest";
import { suite, test } from "@webda/test";
import { diff } from "./diff.js";
import { patch } from "./patch.js";
import { reverse } from "./reverse.js";
import { merge3 } from "./merge.js";

/** Names every object inherits from `Object.prototype`; `merge3` leaves `constructor` out of what it merges */
const METHODS = ["toString", "valueOf", "hasOwnProperty", "toLocaleString", "isPrototypeOf"];
const INHERITED = [...METHODS, "constructor"];

/**
 * A document key named like a member of `Object.prototype` is an ordinary key: it is in the document only when
 * the document holds it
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

  @test({ name: "merges them" })
  merges() {
    for (const key of METHODS) {
      // The reproduction of the issue: ours removed it, theirs never had it
      expect(merge3({ [key]: "a" }, {}, { y: 1 }), key).toEqual({ merged: { y: 1 }, conflicts: [], clean: true });
      // Removed by ours, untouched by theirs
      expect(merge3({ [key]: "a" }, {}, { [key]: "a", y: 1 }), key).toEqual({
        merged: { y: 1 },
        conflicts: [],
        clean: true
      });
      // Added by theirs
      expect(merge3({}, { x: 1 }, { [key]: "b" }), key).toEqual({
        merged: { x: 1, [key]: "b" },
        conflicts: [],
        clean: true
      });
      // Changed by ours, removed by theirs
      const conflict = merge3({ [key]: "a" }, { [key]: "b" }, {});
      expect(conflict.conflicts, key).toEqual([
        { path: `/${key}`, kind: "delete-modify", base: "a", ours: "b", theirs: undefined }
      ]);
      expect(conflict.merged, key).toEqual({ [key]: "b" });
      // Nothing changed: the document is answered as it is, so a sync does not remove the key
      const doc = { tags: { [key]: "kept", a: 1 } };
      expect(merge3(doc, doc, doc).merged, key).toBe(doc);
      expect(diff(doc, merge3(doc, structuredClone(doc), { ...doc, n: 1 }).merged), key).toEqual(
        diff(doc, { ...doc, n: 1 })
      );
    }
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
    const merged = merge3(base, ours, { items: [{ valueOf: "a", n: 1 }, { n: 0 }] }, cfg);
    expect(merged.conflicts).toEqual([]);
    expect((merged.merged as any).items[0]).toEqual({ valueOf: "a", n: 2 });
  }
}
