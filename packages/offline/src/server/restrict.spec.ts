import { Restrict } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { diff } from "@webda/versioning";
import { Note, SyncTest, Tag } from "../../test/fixture.js";
import { SyncService, SyncServiceParameters } from "./sync.service.js";

/** `@Restrict` on the synced models: the sync serves the operations it stands for, not the domain ones */
@suite
class SyncRestrictTest extends SyncTest {
  /**
   * Restrict operations of a model for the duration of a call
   * @param model - the model
   * @param operations - the operations, all without any
   * @param run - the call
   */
  async restricted(model: any, operations: string[], run: () => Promise<void>): Promise<void> {
    const metadata = {};
    Restrict(...operations)(model, { kind: "class", name: model.name, metadata } as any);
    const previous = Object.getOwnPropertyDescriptor(model, Symbol.metadata);
    Object.defineProperty(model, Symbol.metadata, { configurable: true, value: metadata });
    try {
      await run();
    } finally {
      delete model[Symbol.metadata];
      if (previous) Object.defineProperty(model, Symbol.metadata, previous);
    }
  }

  /**
   * Send one mutation on a note
   * @param op - the operation
   * @param key - the key of the note
   * @param patch - the patch
   * @returns the result
   */
  async push(op: string, key: string, patch?: any): Promise<any> {
    const mutation = { mutationId: `${op}-${key}`, ref: { model: "Test/Note", key }, baseRev: 1, op, patch };
    return (await this.op("Sync.Push", { mutations: [mutation] })).results[0];
  }

  @test
  async refusesRestrictedMutations() {
    const note = await Note.create({ title: "a" } as any);
    const uuid = "22222222-2222-4222-8222-222222222222";
    await this.restricted(Note, ["create", "patch", "delete"], async () => {
      for (const [op, key, patch] of [
        ["create", uuid, { title: "b" }],
        ["patch", note.uuid, diff(note.toDTO(), { ...note.toDTO(), title: "b" })],
        ["delete", note.uuid, undefined]
      ] as [string, string, any][]) {
        const result = await this.push(op, key, patch);
        assert.strictEqual(result.status, "rejected", op);
        assert.strictEqual(result.error.code, "FORBIDDEN", op);
      }
    });
    assert.strictEqual((await Note.ref(note.uuid).get()).title, "a");
    assert.strictEqual(await Note.ref(uuid).exists(), false);
    // The same delete goes through once nothing is restricted
    assert.strictEqual((await this.push("delete", note.uuid)).status, "ok");
  }

  @test
  async refusesToSyncAModelThatCannotBeRead() {
    const init = async () => {
      const service = new SyncService("restricted", new SyncServiceParameters().load({ models: ["Test/Tag"] }));
      await service.init();
      await service.stop();
    };
    await this.restricted(Tag, [], () => assert.rejects(init, /Test\/Tag cannot be synced.*get and query/));
    await this.restricted(Tag, ["query"], () => assert.rejects(init, /Test\/Tag cannot be synced.*query/));
    await this.restricted(Tag, ["get"], () => assert.rejects(init, /Test\/Tag cannot be synced.*get/));
  }
}
