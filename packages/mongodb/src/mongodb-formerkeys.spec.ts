import { StoreNotFoundError, UpdateConditionFailError } from "@webda/core";
import { JoinedKeyRecord } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { MongoClient } from "mongodb";
import { MongoRepository } from "./mongodb.service.js";

const MONGO_URL = process.env.WEBDA_MONGO_URL || "mongodb://root:webda.io@localhost:37017";

@suite
class MongoFormerKeysTest {
  /** The client of the test */
  client: MongoClient;

  /**
   * Open the client
   */
  async beforeEach() {
    this.client = await new MongoClient(MONGO_URL).connect();
  }

  /**
   * Close the client
   */
  async afterEach() {
    await this.client.close();
  }

  @test
  filterOfAKey() {
    // A key with one form is filtered on its `_id` only
    const repo: any = new MongoRepository(JoinedKeyRecord as any, ["first", "second"], async () => undefined as any);
    assert.deepStrictEqual(repo.getFilter({ first: "a", second: "b" }), { _id: "a_b" });
  }

  /**
   * The writes of a key with one form and of one with two
   */
  @test
  async writesAndTheirConditions() {
    class TypedRecord extends JoinedKeyRecord {
      static Metadata = { Identifier: "Test/TypedRecord", Subclasses: [] };
    }
    for (const key of [
      { first: "a", second: "b" },
      { first: "a_b", second: "c" }
    ] as any[]) {
      const documents: any = this.client.db("webda-former-keys").collection("records");
      await documents.deleteMany({});
      const stored = () => documents.findOne({ _id: uid });
      let collection = documents;
      const repo: any = new MongoRepository(TypedRecord as any, ["first", "second"], async () => collection);
      const uid = `${key.first}_${key.second}`;
      assert.strictEqual(await repo.exists(key), false);
      await repo.create(new TypedRecord({ ...key, count: 1 }), false);
      assert.strictEqual(await stored(), null, "not saved");
      await repo.create(new TypedRecord({ ...key, count: 1, items: [{ id: "x" }] } as any));
      assert.strictEqual(await repo.exists(key), true);
      await assert.rejects(() => repo.create(new TypedRecord(key)), /Already exists/);
      // Increments: a name, a property with or without value, an object; with a condition
      await repo.incrementAttributes(key, ["count", { property: "count" }, { property: "other", value: 5 }]);
      await repo.incrementAttributes(key, { count: 2 }, "other", 5);
      const { count, other } = await stored();
      assert.deepStrictEqual([count, other], [4, 5]);
      await assert.rejects(() => repo.incrementAttributes(key, { count: 1 }, "other", 6), UpdateConditionFailError);
      await assert.rejects(() => repo.removeAttribute(key, "count", "other", 6), UpdateConditionFailError);
      // Collections: the condition is the one of the item
      await repo.upsertItemToCollection(key, "items", { id: "y" }, 0, "id", "x");
      await assert.rejects(
        () => repo.upsertItemToCollection(key, "items", { id: "z" }, 0, "id", "x"),
        UpdateConditionFailError
      );
      await assert.rejects(() => repo.deleteItemFromCollection(key, "items", 0, "id", "x"), UpdateConditionFailError);
      assert.deepStrictEqual((await stored()).items, [{ id: "y" }]);
      await assert.rejects(() => repo.upsertItemToCollection(key, "it.ems", {}), /Invalid collection property name/);
      await assert.rejects(() => repo.upsertItemToCollection(key, "items", {}, -1), /Invalid collection index/);
      await assert.rejects(() => repo.deleteItemFromCollection(key, "items", -1), /Invalid collection parameters/);
      await repo.deleteItemFromCollection(key, "items", 0, "id", "y");
      assert.deepStrictEqual((await stored()).items, []);
      // An object of the model replaces the document
      await repo.update(new TypedRecord({ ...key, count: 9 }));
      assert.deepStrictEqual(await stored(), { ...key, count: 9, _id: uid, __type: "Test/TypedRecord" });
      await repo.delete(key, "count", 9);
      await assert.rejects(() => repo.incrementAttributes(key, ["count"]), StoreNotFoundError);
      await assert.rejects(() => repo.deleteItemFromCollection(key, "items", 0), StoreNotFoundError);
      collection = {
        findOne: async () => null,
        insertOne: async () => {
          throw new Error("down");
        }
      };
      await assert.rejects(() => repo.create(new TypedRecord(key)), /down/);
    }
  }
}
