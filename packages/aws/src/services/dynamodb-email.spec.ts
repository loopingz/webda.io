import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { Email, InvalidEmail, UpdateConditionFailError } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { DynamoRepository } from "./dynamodb.service.js";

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

/** Without a server: a client recording the writes */
@suite
class DynamoEmailTest {
  writes: any[] = [];
  repo = new DynamoRepository(
    Contact as any,
    ["uuid"],
    {
      update: async (params: any) => (this.writes.push(params), {}),
      put: async (params: any) => (this.writes.push(params), {})
    } as any,
    "contacts"
  );

  @test
  loadsAnOldInvalidValue() {
    const item: any = this.repo.fromItem({ uuid: "a", email: "Not An Email" });
    assert.strictEqual(item.address.valid, false);
    assert.throws(() => new Email("Not An Email"), InvalidEmail);
  }

  @test
  async patchAndUpdateValidate() {
    await assert.rejects(() => this.repo.patch("a", { email: "nope" }), InvalidEmail);
    await assert.rejects(() => this.repo.update({ uuid: "a", email: "nope" }), InvalidEmail);
    assert.strictEqual(this.writes.length, 0);
    await this.repo.patch("a", { email: " Jane@X.com " });
    assert.deepStrictEqual(Object.values(this.writes[0].ExpressionAttributeValues), ["jane@x.com"]);
    await this.repo.update({ uuid: "a", email: " John@X.com " });
    assert.strictEqual(this.writes[1].Item.email, "john@x.com");
  }
}

/** Without a server: a client checking the conditions as DynamoDB would, on marshalled strings */
@suite
class DynamoEmailConditionTest {
  values: any[] = [];
  repo = (() => {
    const write = async (params: any) => {
      const values = params.ExpressionAttributeValues ?? {};
      const expected = ":cf" in values ? values[":cf"] : values[":condValue"];
      this.values.push(expected);
      if (expected !== "jane@x.com" && expected !== "2020-01-02T03:04:05.000Z") {
        throw new ConditionalCheckFailedException({ message: "refused", $metadata: {} });
      }
      return {};
    };
    return new DynamoRepository(
      Contact as any,
      ["uuid"],
      { update: write, put: write, delete: write } as any,
      "contacts"
    );
  })();

  /**
   * @param expected - value the stored address is expected to have
   * @returns every conditional write
   */
  writes(expected: any): (() => Promise<unknown>)[] {
    const c: any = "email";
    return [
      () => this.repo.update({ uuid: "a" }, c, expected),
      () => this.repo.patch("a", { name: "n" }, c, expected),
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
    await this.repo.patch("a", { name: "n" }, "at" as any, new Date("2020-01-02T03:04:05.000Z"));
    assert.strictEqual(this.values.at(-1), "2020-01-02T03:04:05.000Z");
  }
}
