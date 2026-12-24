import { Email, InvalidEmail } from "@webda/core";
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
