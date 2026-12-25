import { Email, InvalidEmail, UpdateConditionFailError } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { MongoRepository } from "./mongodb.service.js";

/** A model with a validated attribute, as the content mapper generates it */
class Contact {
  uuid: string;
  address?: Email;
  get email(): any {
    return this.address;
  }
  set email(value: any) {
    this.address = value instanceof Email ? value : new Email(value);
  }
  load(data: any) {
    Object.assign(this, data);
    return this;
  }
}

/** Without a server: a collection recording the updates */
@suite
class MongoEmailTest {
  updates: any[] = [];
  repo = new MongoRepository(
    Contact as any,
    ["uuid"],
    async () =>
      ({
        updateOne: async (_filter: any, update: any) => {
          this.updates.push(update);
          return { matchedCount: 1 };
        }
      }) as any
  );

  @test
  loadsAnOldInvalidValue() {
    const item = (this.repo as any).fromDocument({ _id: "a", uuid: "a", email: "Not An Email" });
    assert.strictEqual(item.address.valid, false);
    assert.throws(() => new Email("Not An Email"), InvalidEmail);
  }

  @test
  async patchAndUpdateValidate() {
    await assert.rejects(() => this.repo.patch("a", { email: "nope" }), InvalidEmail);
    await assert.rejects(() => this.repo.update({ uuid: "a", email: "nope" }), InvalidEmail);
    assert.strictEqual(this.updates.length, 0);
    await this.repo.patch("a", { email: " Jane@X.com " });
    assert.strictEqual(this.updates[0][0].$replaceWith.$mergeObjects[1].$literal.email, "jane@x.com");
  }
}

/** Without a server: a collection matching the conditions as BSON would, without calling `toJSON` */
@suite
class MongoEmailConditionTest {
  filters: any[] = [];
  stored: Record<string, unknown> = {
    email: "jane@x.com",
    "aliases.0.address": "jane@x.com",
    at: "2020-01-02T03:04:05.000Z"
  };
  repo = new MongoRepository(Contact as any, ["uuid"], async () => {
    const matches = (filter: any) => {
      this.filters.push(filter);
      return Object.entries(filter).every(([field, value]: any) => field === "_id" || value.$eq === this.stored[field]);
    };
    return {
      updateOne: async (filter: any) => ({ matchedCount: matches(filter) ? 1 : 0 }),
      replaceOne: async (filter: any) => ({ matchedCount: matches(filter) ? 1 : 0 }),
      deleteOne: async (filter: any) => ({ deletedCount: matches(filter) ? 1 : 0 })
    } as any;
  });

  /**
   * @param expected - value the stored address is expected to have
   * @returns every conditional write
   */
  writes(expected: any): (() => Promise<unknown>)[] {
    const c: any = "email";
    return [
      () => this.repo.update({ uuid: "a" }, c, expected),
      () => this.repo.patch("a", {}, c, expected),
      () => this.repo.delete("a", c, expected),
      () => this.repo.removeAttribute("a", "name" as any, c, expected),
      () => this.repo.incrementAttributes("a", { n: 1 } as any, c, expected),
      () => this.repo.upsertItemToCollection("a", "aliases" as any, {} as any, 0, "address", expected),
      () => this.repo.deleteItemFromCollection("a", "aliases" as any, 0, "address", expected)
    ];
  }

  @test
  async conditionsAcceptAnEmail() {
    for (const expected of [new Email("Jane@x.com"), "jane@x.com"]) {
      for (const write of this.writes(expected)) await write();
    }
    for (const expected of [new Email("bob@x.com"), "bob@x.com"]) {
      for (const write of this.writes(expected)) await assert.rejects(write, UpdateConditionFailError);
    }
  }

  @test
  async aDateConditionIsItsIsoString() {
    await this.repo.patch("a", {}, "at" as any, new Date("2020-01-02T03:04:05.000Z"));
    assert.deepStrictEqual(this.filters.at(-1).at, { $eq: "2020-01-02T03:04:05.000Z" });
  }
}
