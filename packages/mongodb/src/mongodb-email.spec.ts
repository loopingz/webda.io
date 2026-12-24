import { Email, InvalidEmail } from "@webda/core";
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
