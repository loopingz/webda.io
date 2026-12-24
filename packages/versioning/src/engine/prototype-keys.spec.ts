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
      // Removed by ours, untouched by theirs
      expect(merge3({ [key]: "a" }, {}, { [key]: "a", y: 1 }), key).toEqual({
        merged: { y: 1 },
        conflicts: [],
        clean: true
      });
      // The reproduction of the issue: ours removed it, theirs never had it
      expect(merge3({ [key]: "a" }, {}, { y: 1 }), key).toEqual({ merged: { y: 1 }, conflicts: [], clean: true });
      // Added by theirs
      expect(merge3({}, { x: 1 }, { [key]: "b" }), key).toEqual({
        merged: { x: 1, [key]: "b" },
        conflicts: [],
        clean: true
      });
      // Changed by ours, removed by theirs
      const conflict = merge3({ [key]: "a" }, { [key]: "b" }, {});
      expect(conflict.clean, key).toBe(false);
      expect(conflict.conflicts, key).toEqual([
        { path: `/${key}`, kind: "delete-modify", base: "a", ours: "b", theirs: undefined }
      ]);
      expect(conflict.merged, key).toEqual({ [key]: "b" });
      // Same change on both sides, in an object that only one side has the key of
      expect(merge3({ o: {} }, { o: { [key]: 1 } }, { o: { [key]: 1 } }).clean, key).toBe(true);
      expect(merge3({ o: { [key]: 1 } }, { o: {} }, { o: {} }), key).toEqual({
        merged: { o: {} },
        conflicts: [],
        clean: true
      });
    }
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
