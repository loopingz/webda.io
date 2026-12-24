import { Email, InvalidEmail } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { FireStoreRepository } from "./firestore.service.js";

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

/** Without a server: a database recording the writes */
@suite
class FireStoreEmailTest {
  writes: any[] = [];
  repo = new FireStoreRepository(
    Contact as any,
    ["uuid"],
    {
      doc: () => ({ id: "a" }),
      runTransaction: async (run: any) =>
        run({
          get: async () => ({ exists: true, data: () => ({ uuid: "a" }) }),
          set: (_ref: any, data: any) => this.writes.push(data)
        })
    } as any,
    "contacts"
  );

  @test
  loadsAnOldInvalidValue() {
    const item = (this.repo as any).fromFirestore({ uuid: "a", email: "Not An Email" });
    assert.strictEqual(item.address.valid, false);
    assert.throws(() => new Email("Not An Email"), InvalidEmail);
  }

  @test
  async patchAndUpdateValidate() {
    await assert.rejects(() => this.repo.patch("a", { email: "nope" }), InvalidEmail);
    await assert.rejects(() => this.repo.update({ uuid: "a", email: "nope" }), InvalidEmail);
    assert.strictEqual(this.writes.length, 0);
    await this.repo.patch("a", { email: " Jane@X.com " });
    assert.strictEqual(this.writes[0].email, "jane@x.com");
  }
}
