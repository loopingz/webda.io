import { checkFormerKeys, JoinedKeyRecord } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { isDeepStrictEqual } from "node:util";
import { MongoRepository } from "./mongodb.service.js";

/**
 * The commands `MongoRepository` sends for one document, on a map
 * @param documents - the documents by `_id`
 * @returns the collection
 */
function fakeCollection(documents: Map<string, any>): any {
  const matches = (doc: any, filter: any): boolean =>
    doc !== undefined &&
    Object.entries<any>(filter).every(([path, expected]) => {
      if (path === "$and") return expected.every((condition: any) => matches(doc, condition));
      const value = path.split(".").reduce((holder, name) => holder?.[name], doc);
      return isDeepStrictEqual(value, expected?.$eq ?? expected);
    });
  const apply = (doc: any, update: any) => {
    if (Array.isArray(update)) {
      const [root, ...objects] = update[0].$replaceWith.$mergeObjects;
      return Object.assign({}, root === "$$ROOT" ? doc : root.$literal, ...objects.map((o: any) => o.$literal ?? {}));
    }
    const next = structuredClone(doc);
    const at = (path: string): [any, string] => {
      const [field, index] = path.split(".");
      return index === undefined ? [next, field] : [next[field], index];
    };
    for (const [path, value] of Object.entries(update.$set ?? {})) at(path)[0][at(path)[1]] = value;
    for (const [path, value] of Object.entries<number>(update.$inc ?? {})) next[path] = (next[path] ?? 0) + value;
    for (const [path, value] of Object.entries(update.$push ?? {})) (next[path] ??= []).push(value);
    for (const [path, value] of Object.entries(update.$pull ?? {})) {
      next[path] = next[path].filter((item: any) => item !== value);
    }
    for (const path of Object.keys(update.$unset ?? {})) {
      const [holder, name] = at(path);
      if (Array.isArray(holder)) holder[Number(name)] = null;
      else delete holder[name];
    }
    return next;
  };
  return {
    findOne: async ({ _id }: any) => structuredClone(documents.get(_id) ?? null),
    countDocuments: async ({ _id }: any) => (documents.has(_id) ? 1 : 0),
    insertOne: async (doc: any) => {
      if (documents.has(doc._id)) throw Object.assign(new Error("duplicate"), { code: 11000 });
      documents.set(doc._id, doc);
    },
    replaceOne: async (filter: any, doc: any) => {
      const { _id } = filter;
      if (!matches(documents.get(_id), filter)) return { matchedCount: 0 };
      documents.set(_id, doc);
      return { matchedCount: 1 };
    },
    updateOne: async (filter: any, update: any) => {
      const { _id } = filter;
      if (!matches(documents.get(_id), filter)) return { matchedCount: 0 };
      documents.set(_id, apply(documents.get(_id), update));
      return { matchedCount: 1 };
    },
    deleteOne: async (filter: any) => ({
      deletedCount: matches(documents.get(filter._id), filter) && documents.delete(filter._id) ? 1 : 0
    })
  };
}

@suite
class MongoFormerKeysTest {
  @test
  async formerKeys() {
    const documents = new Map<string, any>();
    const collection = fakeCollection(documents);
    await checkFormerKeys(new MongoRepository(JoinedKeyRecord as any, ["first", "second"], async () => collection), {
      write: async (_id, record) => documents.set(_id, { ...record, _id }),
      has: async _id => documents.has(_id)
    });
    // A key with one form is filtered on its `_id` only
    const repo = new MongoRepository(JoinedKeyRecord as any, ["first", "second"], async () => collection);
    assert.deepStrictEqual((repo as any).getFilter({ first: "a", second: "b" }), { _id: "a_b" });
    await repo.delete({ first: "a", second: "b" } as any);
  }
}
