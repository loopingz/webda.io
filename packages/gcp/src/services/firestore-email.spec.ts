import { Email, InvalidEmail, UpdateConditionFailError } from "@webda/core";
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

/** Without a server: a database holding one document */
@suite
class FireStoreEmailConditionTest {
  document: any = {
    uuid: "a",
    email: "jane@x.com",
    at: "2020-01-02T03:04:05.000Z",
    aliases: [{ address: "jane@x.com" }]
  };
  repo = new FireStoreRepository(
    Contact as any,
    ["uuid"],
    {
      doc: () => ({ id: "a" }),
      runTransaction: async (run: any) =>
        run({
          get: async () => ({ exists: true, data: () => structuredClone(this.document) }),
          set: () => {},
          update: () => {},
          delete: () => {}
        })
    } as any,
    "contacts"
  );

  /**
   * @param expected - value the stored address is expected to have
   * @returns every conditional write (`incrementAttributes` takes no condition here)
   */
  writes(expected: any): (() => Promise<unknown>)[] {
    const c: any = "email";
    return [
      () => this.repo.update({ uuid: "a" }, c, expected),
      () => this.repo.patch("a", {}, c, expected),
      () => this.repo.delete("a", c, expected),
      () => this.repo.removeAttribute("a", "name" as any, c, expected),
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
    await assert.rejects(() => this.repo.patch("a", {}, "at" as any, new Date(0)), UpdateConditionFailError);
  }
}
