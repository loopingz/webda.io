import { FieldPath, FieldValue } from "@google-cloud/firestore";
import { checkFormerKeys, JoinedKeyRecord } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { FireStoreRepository } from "./firestore.service.js";

/**
 * The calls `FireStoreRepository` makes on one document, on a map
 * @param documents - the documents by id
 * @returns the client
 */
function fakeFirestore(documents: Map<string, any>): any {
  const apply = (id: string, values: any) => {
    const next = { ...documents.get(id) };
    for (const [name, value] of Object.entries<any>(values)) {
      if (!(value instanceof FieldValue)) next[name] = value;
      else if (value.isEqual(FieldValue.delete())) delete next[name];
      else if (value.isEqual(FieldValue.increment(1))) next[name] = (next[name] ?? 0) + 1;
      else next[name] = [...(next[name] ?? []), "b"];
    }
    documents.set(id, next);
  };
  const doc = (id: string) => ({
    id,
    get: async () => ({ exists: documents.has(id), data: () => structuredClone(documents.get(id)) }),
    create: async (data: any) => {
      if (documents.has(id)) throw { code: 6 };
      documents.set(id, data);
    },
    update: async (values: any) => {
      if (!documents.has(id)) throw { code: 5 };
      apply(id, values);
    }
  });
  return {
    doc: (path: string) => doc(path.split("/").pop()!),
    collection: () => ({ doc }),
    runTransaction: async (run: any) =>
      run({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, { merge }: any = {}) =>
          documents.set(ref.id, merge ? { ...documents.get(ref.id), ...data } : data),
        // Called with an object, or with fields and their values in turn
        update: (ref: any, values: any, ...more: any[]) => {
          if (!(values instanceof FieldPath)) return apply(ref.id, values);
          const pairs = [values, ...more];
          const fields: any = {};
          for (let i = 0; i < pairs.length; i += 2) fields[pairs[i].segments.join(".")] = pairs[i + 1];
          return apply(ref.id, fields);
        },
        delete: (ref: any) => documents.delete(ref.id)
      })
  };
}

@suite
class FireStoreFormerKeysTest {
  @test
  async formerKeys() {
    const documents = new Map<string, any>();
    const repo = new FireStoreRepository(
      JoinedKeyRecord as any,
      ["first", "second"],
      fakeFirestore(documents),
      "records"
    );
    await checkFormerKeys(repo, {
      write: async (id, record) => documents.set(id, { ...record }),
      has: async id => documents.has(id)
    });
    // A key with one form
    const plain: any = { first: "a", second: "b" };
    assert.strictEqual(await repo.exists(plain), false);
    await assert.rejects(() => repo.incrementAttributes(plain, ["count"]), /not found/i);
    await repo.delete(plain);
    await assert.rejects(() => repo.delete(plain, "count", 1), /UpdateCondition not met/);
  }
}
