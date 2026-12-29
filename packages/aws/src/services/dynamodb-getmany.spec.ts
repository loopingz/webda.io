import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { DynamoRepository } from "./dynamodb.service.js";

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
 * `BatchGetItem` on a map
 * @param items - the items by key
 * @param processed - the keys it answers per request: the others come back unprocessed
 * @returns the document client and the keys of each request
 */
function fakeClient(items: Map<string, any>, processed: number = 100) {
  const requests: string[][] = [];
  const client: any = {
    batchGet: async ({ RequestItems }: any) => {
      const [[table, { Keys }]] = Object.entries<any>(RequestItems);
      const keys: string[] = Keys.map((key: any) => key.uuid);
      assert.ok(keys.length <= 100, "DynamoDB refuses more than 100 keys");
      requests.push(keys);
      // DynamoDB answers in no order
      const answered = keys
        .slice(0, processed)
        .filter(key => items.has(key))
        .map(key => structuredClone(items.get(key)))
        .reverse();
      return {
        Responses: answered.length ? { [table]: answered } : {},
        UnprocessedKeys: keys.length > processed ? { [table]: { Keys: Keys.slice(processed) } } : {}
      };
    }
  };
  return { client, requests };
}

@suite
class DynamoGetManyTest {
  @test
  async readsByBatch() {
    const items = new Map<string, any>();
    for (let i = 0; i < 150; i += 2) items.set(`k${i}`, { uuid: `k${i}`, name: `n${i}`, tags: ["a"] });
    const { client, requests } = fakeClient(items);
    const repo: any = new DynamoRepository(Record as any, ["uuid"], client, "table");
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
  async asksAgainForTheUnprocessedKeys() {
    const items = new Map<string, any>();
    for (let i = 0; i < 5; i++) items.set(`k${i}`, { uuid: `k${i}`, name: `n${i}` });
    const { client, requests } = fakeClient(items, 2);
    const repo: any = new DynamoRepository(Record as any, ["uuid"], client, "table");
    const objects = await repo.getMany(["k0", "k1", "k2", "k3", "k4"]);
    assert.deepStrictEqual(
      objects.map((object: any) => object.name),
      ["n0", "n1", "n2", "n3", "n4"]
    );
    assert.deepStrictEqual(requests, [["k0", "k1", "k2", "k3", "k4"], ["k2", "k3", "k4"], ["k4"]]);
    // A table that never answers is not asked for ever
    const stuck = fakeClient(items, 0);
    const failing: any = new DynamoRepository(Record as any, ["uuid"], stuck.client, "table");
    await assert.rejects(() => failing.getMany(["k0"]), /left 1 keys of 'table' unread/);
    assert.strictEqual(stuck.requests.length, 8);
  }

  @test
  async leavesOutTheItemsOfAnotherModel() {
    const items = new Map<string, any>([["a", { uuid: "a", name: "mine" }]]);
    const { client } = fakeClient(items);
    const repo: any = new DynamoRepository(Record as any, ["uuid"], client, "table");
    repo.reachesRow = (type?: string) => type === undefined;
    items.set("b", { uuid: "b", name: "other", __type: "Test/Other" });
    const objects = await repo.getMany(["b", "a"]);
    assert.deepStrictEqual(
      objects.map((object: any) => object?.name),
      [undefined, "mine"]
    );
  }
}
