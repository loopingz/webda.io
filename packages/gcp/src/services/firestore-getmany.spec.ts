import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { FireStoreRepository } from "./firestore.service.js";

/**
 * A model of its own
 */
class Record {
  uuid: string;
  name: string;
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/**
 * `getAll` on a map
 * @param documents - the documents by id
 * @returns the client and the ids of each request
 */
function fakeFirestore(documents: Map<string, any>) {
  const requests: string[][] = [];
  const firestore: any = {
    doc: (path: string) => ({ id: path.split("/").pop()!, path }),
    getAll: async (...refs: any[]) => {
      requests.push(refs.map(ref => ref.id));
      return refs.map(ref => ({ exists: documents.has(ref.id), data: () => structuredClone(documents.get(ref.id)) }));
    }
  };
  return { firestore, requests };
}

@suite
class FireStoreGetManyTest {
  @test
  async readsByGroup() {
    const documents = new Map<string, any>();
    for (let i = 0; i < 150; i += 2) documents.set(`k${i}`, { uuid: `k${i}`, name: `n${i}`, tags: ["a"] });
    const { firestore, requests } = fakeFirestore(documents);
    const repo: any = new FireStoreRepository(Record as any, ["uuid"], firestore, "records");
    const keys = [...Array.from({ length: 150 }, (_, i) => `k${i}`), "k4"];
    const objects = await repo.getMany(keys);
    assert.deepStrictEqual(
      objects.map((object: any) => object?.name),
      keys.map(key => (Number(key.slice(1)) % 2 ? undefined : `n${key.slice(1)}`))
    );
    assert.ok(objects[0] instanceof Record);
    assert.deepStrictEqual(
      requests.map(request => request.length),
      [100, 50]
    );
    assert.notStrictEqual(objects[4], objects[150], "a key given twice is answered with two objects");
    objects[4].tags.push("b");
    assert.deepStrictEqual(objects[150].tags, ["a"]);
    // Nothing is asked for no key
    assert.deepStrictEqual(await repo.getMany([]), []);
    assert.strictEqual(requests.length, 2);
  }

  @test
  async leavesOutTheDocumentsOfAnotherModel() {
    const documents = new Map<string, any>([
      ["a", { uuid: "a", name: "mine" }],
      ["b", { uuid: "b", name: "other", __type: "Test/Other" }]
    ]);
    const { firestore } = fakeFirestore(documents);
    const repo: any = new FireStoreRepository(Record as any, ["uuid"], firestore, "records");
    repo.reachesRow = (type?: string) => type === undefined;
    const objects = await repo.getMany(["b", "a"]);
    assert.deepStrictEqual(
      objects.map((object: any) => object?.name),
      [undefined, "mine"]
    );
  }
}
