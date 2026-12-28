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
  const check = (condition: string | undefined, key: string) => {
    if (condition === undefined) return;
    if (condition.startsWith("attribute_not_exists") === items.has(key)) {
      throw new ConditionalCheckFailedException({ message: "condition", $metadata: {} });
    }
  };
  return {
    get: async ({ Key }: any) => ({ Item: structuredClone(items.get(Key.uuid)) }),
    put: async ({ Item, ConditionExpression }: any) => {
      check(ConditionExpression, Item.uuid);
      items.set(Item.uuid, Item);
    },
    delete: async ({ Key }: any) => {
      items.delete(Key.uuid);
    },
    update: async (params: any) => {
      const { Key, UpdateExpression: update, ExpressionAttributeNames: names, ConditionExpression } = params;
      const values = params.ExpressionAttributeValues ?? {};
      check(ConditionExpression, Key.uuid);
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
    assert.strictEqual(repo.toItem(new JoinedKeyRecord({ first: "a_b", second: "c" })).uuid, "a%5Fb_c");
  }
}
