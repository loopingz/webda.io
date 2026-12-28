import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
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
      const [name, value] = condition.split(" = ");
      return item !== undefined && item[names[name]] === values[value];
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
      const { Key, UpdateExpression: update, ExpressionAttributeNames: names } = params;
      const values = params.ExpressionAttributeValues ?? {};
      check(params, Key.uuid);
      const item = items.get(Key.uuid);
      let match: RegExpMatchArray | null;
      if ((match = update.match(/^SET (#\w+) = list_append/))) {
        item[names[match![1]]] = [...(item[names[match![1]]] ?? []), ...values[":item"]];
      } else if ((match = update.match(/^REMOVE (#\w+)\[(\d+)\]$/))) {
        item[names[match![1]]].splice(Number(match![2]), 1);
      } else if ((match = update.match(/^REMOVE (#\w+)$/))) {
        delete item[names[match![1]]];
      } else if ((match = update.match(/^ADD (#\w+) (:\w+)$/))) {
        item[names[match![1]]] = (item[names[match![1]]] ?? 0) + values[match![2]];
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
}
