import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { ModelNotFoundError, StoreNotFoundError, UpdateConditionFailError } from "@webda/core";
import { checkFormerKeys, JoinedKeyRecord } from "@webda/core/lib/test/index.js";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { DynamoRepository } from "./dynamodb.service.js";

/**
 * The commands `DynamoRepository` sends for one item, on a map
 * @param items - the items by key
 * @returns the document client
 */
function fakeClient(items: Map<string, any>): any {
  const check = (params: any, key: string) => {
    const { ConditionExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = params;
    const item = items.get(key);
    const holds = (ConditionExpression?.split(" AND ") ?? []).every((condition: string) => {
      if (condition === "attribute_exists(#k)") return item !== undefined;
      if (condition === "attribute_not_exists(#k)") return item === undefined;
      const [path, value] = condition.split(" = ");
      const [, name, index, field] = path.match(/^(#\w+)(?:\[(\d+)\]\.(#\w+))?$/)!;
      const found = index === undefined ? item?.[names[name]] : item?.[names[name]]?.[index]?.[names[field]];
      return item !== undefined && found === values[value];
    });
    if (!holds) throw new ConditionalCheckFailedException({ message: "condition", $metadata: {} });
  };
  return {
    get: async ({ Key }: any) => ({ Item: structuredClone(items.get(Key.uuid)) }),
    put: async (params: any) => {
      check(params, params.Item.uuid);
      items.set(params.Item.uuid, params.Item);
    },
    delete: async (params: any) => {
      check(params, params.Key.uuid);
      items.delete(params.Key.uuid);
    },
    update: async (params: any) => {
      const { Key, UpdateExpression: update = "", ExpressionAttributeNames: names } = params;
      const values = params.ExpressionAttributeValues ?? {};
      check(params, Key.uuid);
      const item = items.get(Key.uuid);
      let match: RegExpMatchArray | null;
      if ((match = update.match(/^SET (#\w+) = list_append/))) {
        item[names[match![1]]] = [...(item[names[match![1]]] ?? []), ...values[":item"]];
      } else if ((match = update.match(/^SET (#\w+)\[(\d+)\] = :item$/))) {
        item[names[match![1]]][Number(match![2])] = values[":item"];
      } else if ((match = update.match(/^REMOVE (#\w+)\[(\d+)\]$/))) {
        item[names[match![1]]].splice(Number(match![2]), 1);
      } else if ((match = update.match(/^REMOVE (#\w+)$/))) {
        delete item[names[match![1]]];
      } else if (update.startsWith("ADD ")) {
        for (const [, name, value] of update.matchAll(/(#\w+) (:\w+)/g)) {
          item[names[name]] = (item[names[name]] ?? 0) + values[value];
        }
      } else {
        for (const [, name, value] of update.matchAll(/(#\w+) = (:\w+)/g)) item[names[name]] = values[value];
      }
      return { Attributes: item };
    }
  };
}

@suite
class DynamoFormerKeysTest {
  @test
  async formerKeys() {
    const items = new Map<string, any>();
    const repo = new DynamoRepository(JoinedKeyRecord as any, ["first", "second"], fakeClient(items), "table");
    await checkFormerKeys(repo, {
      write: async (uuid, record) => items.set(uuid, { ...record, uuid }),
      has: async uuid => items.has(uuid)
    });
    // The stored type is rewritten under the same condition, a key with one form is patched and deleted as before
    (repo as any).legacyTypeRewrites = () => ({ old: "Test/New" });
    for (const [uuid, key] of [
      ["a_b_c", { first: "a_b", second: "c" }],
      ["a_b", { first: "a", second: "b" }]
    ] as [string, any][]) {
      items.set(uuid, { ...key, uuid, __type: "old" });
      await repo.patch(key, { count: 1 });
      assert.strictEqual(items.get(uuid).__type, "Test/New");
      await repo.delete(key);
      assert.strictEqual(items.size, 0);
    }
    assert.strictEqual(repo.toItem(new JoinedKeyRecord({ first: "a_b", second: "c" })).uuid, "a%5Fb_c");
  }

  /**
   * A record created just before is seen by the lookup of a key with two forms; a key with one form reads as before
   */
  @test
  async lookupIsConsistent() {
    const items = new Map<string, any>();
    const client = fakeClient(items);
    const reads: any[] = [];
    const { get } = client;
    client.get = async (params: any) => {
      reads.push(params.ConsistentRead);
      // A read that is not consistent does not see the writes yet
      return params.ConsistentRead ? get(params) : {};
    };
    const repo: any = new DynamoRepository(JoinedKeyRecord as any, ["first", "second"], client, "table");
    const key: any = { first: "a_b", second: "c" };
    await repo.create(new JoinedKeyRecord({ ...key, count: 1 }));
    await repo.patch(key, { count: 2 });
    assert.strictEqual((await repo.get(key)).count, 2);
    assert.strictEqual(await repo.exists(key), true);
    await assert.rejects(() => repo.create(new JoinedKeyRecord(key)), /Already exists/);
    assert.deepStrictEqual([...items.keys()], ["a_b_c"]);
    assert.ok(reads.length > 0 && reads.every(consistent => consistent === true));
    reads.length = 0;
    const plain: any = { first: "a", second: "b" };
    await repo.create(new JoinedKeyRecord(plain));
    await repo.patch(plain, { count: 2 });
    assert.deepStrictEqual(reads, [], "a write reads nothing");
    await assert.rejects(() => repo.get(plain), ModelNotFoundError);
    assert.strictEqual(await repo.exists(plain), false);
    assert.ok(reads.length === 2 && !reads.some(Boolean));
  }

  /**
   * The writes of a key with one form and of one with two, without a server
   */
  @test
  async writesAndTheirConditions() {
    for (const key of [
      { first: "a", second: "b" },
      { first: "a_b", second: "c" }
    ] as any[]) {
      const items = new Map<string, any>();
      const client = fakeClient(items);
      const repo: any = new DynamoRepository(JoinedKeyRecord as any, ["first", "second"], client, "table");
      const uid = `${key.first}_${key.second}`;
      await repo.create(new JoinedKeyRecord(key), false);
      assert.strictEqual(items.size, 0, "not saved");
      await repo.create(new JoinedKeyRecord({ ...key, count: 1, items: [{ id: "x" }] } as any));
      assert.strictEqual((await repo.get(key)).count, 1);
      assert.strictEqual(await repo.exists(key), true);
      await assert.rejects(() => repo.create(new JoinedKeyRecord(key)), /Already exists/);
      // Only the key fields: nothing to write
      await repo.patch(key, { ...key, label: undefined });
      await repo.incrementAttributes(key, []);
      // Increments: a name, a property with or without value, an object; with a condition
      await repo.incrementAttributes(key, ["count", { property: "one" }, { property: "other", value: 5 }]);
      await repo.incrementAttributes(key, { count: 2 }, "other", 5);
      const { count, one, other } = items.get(uid);
      assert.deepStrictEqual([count, one, other], [4, 1, 5]);
      const refused: (() => Promise<any>)[] = [
        () => repo.update({ ...key }, "other", 6),
        () => repo.patch(key, { count: 0 }, "other", 6),
        () => repo.incrementAttributes(key, { count: 1 }, "other", 6),
        () => repo.removeAttribute(key, "count", "other", 6),
        () => repo.upsertItemToCollection(key, "items", { id: "z" }, 0, "id", "nope"),
        () => repo.deleteItemFromCollection(key, "items", 0, "id", "nope"),
        () => repo.delete(key, "other", 6)
      ];
      for (const write of refused) await assert.rejects(write, UpdateConditionFailError);
      assert.deepStrictEqual([items.get(uid).count, items.get(uid).items], [4, [{ id: "x" }]]);
      await repo.upsertItemToCollection(key, "items", { id: "y" }, 0, "id", "x");
      assert.deepStrictEqual(items.get(uid).items, [{ id: "y" }]);
      await repo.deleteItemFromCollection(key, "items", 0, "id", "y");
      assert.deepStrictEqual(items.get(uid).items, []);
      await assert.rejects(() => repo.upsertItemToCollection(key, "items", {}, -1), /Invalid collection index/);
      await repo.delete(key, "other", 5);
      const writes: (() => Promise<any>)[] = [
        () => repo.update({ ...key }),
        () => repo.patch(key, { count: 0 }),
        () => repo.incrementAttributes(key, ["count"]),
        () => repo.removeAttribute(key, "count"),
        () => repo.upsertItemToCollection(key, "items", "b"),
        () => repo.deleteItemFromCollection(key, "items", 0)
      ];
      for (const write of writes) await assert.rejects(write, StoreNotFoundError);
      // An update DynamoDB cannot apply (a collection that does not exist), and any other error
      const failure = Object.assign(new Error("invalid path"), { name: "ValidationException" });
      client.update =
        client.put =
        client.delete =
          async () => {
            throw failure;
          };
      for (const write of writes.slice(4)) await assert.rejects(write, StoreNotFoundError);
      failure.name = "ProvisionedThroughputExceededException";
      for (const write of [...writes, () => repo.delete(key), () => repo.create(new JoinedKeyRecord(key))]) {
        await assert.rejects(write, err => err === failure);
      }
    }
  }
}
