import { FieldValue } from "@google-cloud/firestore";
import { UuidModel } from "@webda/core";
import { checkPathPatches } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { FireStoreRepository } from "./firestore.service.js";

/** Model with the attributes of the checks */
class PathNote extends UuidModel {
  note?: string;
  extra?: string;
  meta?: any;
}
PathNote.registerSerializer();

/**
 * Whether a field holds a map
 * @param value - the value of the field
 * @returns true for a map
 */
function isMap(value: any): boolean {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * The calls `FireStoreRepository` makes on one document, on a map
 *
 * An update of a field path creates the maps missing on its way. What it does to a value on the way that is not a map
 * is not relied on: such an update fails here.
 * @param documents - the documents by id
 * @param updates - receives the field paths of each update
 * @returns the client
 */
function fakeFirestore(documents: Map<string, any>, updates: string[][]): any {
  const doc = (id: string) => ({
    id,
    get: async () => ({ exists: documents.has(id), data: () => structuredClone(documents.get(id)) }),
    create: async (data: any) => void documents.set(id, data)
  });
  return {
    doc: (path: string) => doc(path.split("/").pop()!),
    runTransaction: async (run: any) =>
      run({
        get: (ref: any) => ref.get(),
        delete: (ref: any) => documents.delete(ref.id),
        update: (ref: any, ...pairs: any[]) => {
          const next = structuredClone(documents.get(ref.id));
          updates.push([]);
          for (let i = 0; i < pairs.length; i += 2) {
            const segments: string[] = pairs[i].segments;
            updates.at(-1)!.push(segments.join("."));
            let holder = next;
            for (const segment of segments.slice(0, -1)) {
              assert.ok(
                holder[segment] === undefined || isMap(holder[segment]),
                `${segments.join(".")} goes through a value that is not a map`
              );
              holder = holder[segment] ??= {};
            }
            if (pairs[i + 1] instanceof FieldValue) delete holder[segments.at(-1)!];
            else holder[segments.at(-1)!] = pairs[i + 1];
          }
          documents.set(ref.id, next);
        }
      })
  };
}

@suite
class FireStorePathsTest {
  @test
  async pathPatches() {
    await checkPathPatches(
      new FireStoreRepository(PathNote as any, ["uuid"], fakeFirestore(new Map(), []), "notes") as any
    );
  }

  @test
  async aPatchOfNothingAndOfAModel() {
    const documents = new Map<string, any>();
    const repo: any = new FireStoreRepository(PathNote as any, ["uuid"], fakeFirestore(documents, []), "notes");
    await repo.create({ uuid: "n", note: "start", extra: "kept" });
    await repo.patch("n", undefined);
    const model = new PathNote();
    model.note = "next";
    model.extra = undefined;
    await repo.patch("n", model);
    const { note, extra } = documents.get("n");
    assert.deepStrictEqual({ note, extra }, { note: "next", extra: "kept" });
  }

  @test
  async pathsThroughWhatIsNotAMap() {
    const documents = new Map<string, any>();
    const updates: string[][] = [];
    const repo: any = new FireStoreRepository(PathNote as any, ["uuid"], fakeFirestore(documents, updates), "notes");
    await repo.create({ uuid: "n", meta: { none: null, list: [1], kept: { k: 1 } } });
    await repo.patch("n", {
      "meta.kept.a": 1,
      "meta.none.a.b": 2,
      "meta.none.c": 3,
      "meta.list.x": undefined,
      "meta.kept.k": undefined
    });
    // What is not a map is written whole, once; nothing is removed from a list
    assert.deepStrictEqual(updates, [["meta.kept.a", "meta.none", "meta.kept.k"]]);
    assert.deepStrictEqual(documents.get("n").meta, { none: { a: { b: 2 }, c: 3 }, list: [1], kept: { a: 1 } });
  }
}
