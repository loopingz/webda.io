import { Email, UpdateConditionFailError } from "@webda/core";
import { EmailContact } from "@webda/core/lib/test/index.js";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { CosmosRepository } from "./cosmos.service.js";

/** Without a server: a container holding one document */
@suite
class CosmosEmailConditionTest {
  document: any;
  repo = new CosmosRepository(EmailContact, ["uuid"], () => {
    return {
      id: "contacts",
      items: { create: async (doc: any) => (this.document = { ...doc, _etag: "1" }) },
      item: () => ({
        read: async () => ({ resource: structuredClone(this.document) }),
        replace: async () => {},
        delete: async () => {},
        patch: async () => {}
      })
    } as any;
  });

  async beforeEach() {
    EmailContact.registerSerializer();
    await this.repo.create({
      uuid: "a",
      email: "jane@x.com",
      at: new Date("2020-01-02T03:04:05.000Z"),
      aliases: [{ address: "jane@x.com" }]
    } as any);
  }

  /**
   * @param expected - value the stored address is expected to have
   * @param field - field of the condition
   * @returns every conditional write
   */
  writes(expected: any, field: any = "email"): (() => Promise<unknown>)[] {
    return [
      () => this.repo.update({ uuid: "a" } as any, field, expected),
      () => this.repo.patch("a", { name: "n" }, field, expected),
      () => this.repo.delete("a", field, expected),
      () => this.repo.removeAttribute("a", "name", field, expected),
      () => this.repo.incrementAttributes("a", { n: 1 }, field, expected)
    ];
  }

  /**
   * @param expected - value the stored item address is expected to have
   * @returns every conditional write of a collection item
   */
  itemWrites(expected: any): (() => Promise<unknown>)[] {
    return [
      () => this.repo.upsertItemToCollection("a", "aliases", { address: "x" }, 0, "address", expected),
      () => this.repo.deleteItemFromCollection("a", "aliases", 0, "address", expected)
    ];
  }

  @test
  async conditionsAcceptAnEmail() {
    for (const expected of [new Email("Jane@x.com"), "jane@x.com"]) {
      for (const write of [...this.writes(expected), ...this.itemWrites(expected)]) await write();
    }
    for (const expected of [new Email("bob@x.com"), "bob@x.com"]) {
      for (const write of this.writes(expected)) await assert.rejects(write, UpdateConditionFailError);
      for (const write of this.itemWrites(expected)) await assert.rejects(write, /Item write condition failed/);
    }
  }

  @test
  async aDateCondition() {
    for (const write of this.writes(new Date("2020-01-02T03:04:05.000Z"), "at")) await write();
    for (const write of this.writes(new Date(0), "at")) await assert.rejects(write, UpdateConditionFailError);
  }
}
