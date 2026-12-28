import { MemoryRepository, registerRepository, Restrict, useRepository } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { diff } from "@webda/versioning";
import { Note, SyncTest, Tag } from "../../test/fixture.js";
import { SyncChange } from "./syncchange.model.js";
import { SyncService, SyncServiceParameters } from "./sync.service.js";

/** Rows of a synced model whose own class is not served */
@Restrict()
class SecretNote extends Note {}
/** Readable, never removed */
@Restrict("delete", "patch")
class KeptNote extends Note {}

/** Synced, below a class that is not */
@Restrict.replace("delete")
class ShownNote extends SecretNote {}

/** Served like the synced model */
class OpenNote extends Note {}

const SHOWN = "66666666-6666-4666-8666-666666666666";
const OPEN = "77777777-7777-4777-8777-777777777777";
const SECRET = "33333333-3333-4333-8333-333333333333";
const KEPT = "44444444-4444-4444-8444-444444444444";
const MISSING = "55555555-5555-4555-8555-555555555555";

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
  async refusesToCreateAnAbstractModel() {
    const note = await Note.create({ title: "a" } as any);
    const uuid = "33333333-3333-4333-8333-333333333333";
    const previous = (Note as any).Metadata;
    (Note as any).Metadata = { ...previous, Abstract: true };
    try {
      assert.strictEqual((await this.push("create", uuid, { title: "b" })).error.code, "FORBIDDEN");
      assert.strictEqual(await Note.ref(uuid).exists(), false);
      // The other mutations reach the objects of its subclasses
      assert.strictEqual((await this.push("delete", note.uuid)).status, "ok");
    } finally {
      (Note as any).Metadata = previous;
    }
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

  @test
  async objectsOfARestrictedSubclass() {
    const plain = await Note.create({ title: "plain" } as any);
    // The rows of the subclasses are in the store of the synced model
    const { storage } = (useRepository(Note) as any).repository;
    for (const [uuid, model] of [
      [SECRET, SecretNote],
      [KEPT, KeptNote],
      [SHOWN, ShownNote]
    ] as [string, any][]) {
      model.registerSerializer(true, `Test/${model.name}`);
      registerRepository(model, new MemoryRepository(model, ["uuid"], undefined, storage));
      await Object.assign(new model(), { uuid, title: uuid, _rev: 1 }).save();
      await this.sync.touch("Test/Note", [uuid]);
    }
    assert.ok((await Note.ref(SECRET).get()) instanceof SecretNote);

    const keys = (objects: any[]) => objects.map(object => (object.ref ?? object).key).sort();
    const { objects } = await this.op("Sync.Snapshot", { scope: { model: "Test/Note" } });
    assert.deepStrictEqual(keys(objects), [plain.uuid, KEPT, SHOWN].sort());
    const { upserts, evicts } = await this.op("Sync.Pull", {
      scopes: [{ model: "Test/Note" }],
      cursor: this.cursor(60000)
    });
    assert.deepStrictEqual(keys(upserts), [plain.uuid, KEPT, SHOWN].sort());
    // Like a deleted object nobody could read: its key is not told
    assert.deepStrictEqual(evicts, []);

    const patch = diff({ title: "a" }, { title: "b" });
    for (const op of ["patch", "delete"]) {
      const { mutationId: _secret, ...answer } = await this.push(op, SECRET, patch);
      const { mutationId: _missing, ...missing } = await this.push(op, MISSING, patch);
      assert.deepStrictEqual(answer, missing, op);
      // Served, but not for these operations
      assert.strictEqual((await this.push(op, KEPT, patch)).error.code, "NOT_FOUND", op);
    }
    // An object of a served subclass is written by the repository of its class: logged and revised all the same
    const shown = await this.push("patch", SHOWN, diff({ title: SHOWN }, { title: "renamed" }));
    assert.deepStrictEqual([shown.status, shown.rev, shown.object.title], ["ok", 2, "renamed"]);
    const logged = (await SyncChange.query("subjectKey = '" + SHOWN + "' AND rev = 2")).results;
    assert.strictEqual(logged.length, 1);
    assert.strictEqual(logged[0].mutationId, `patch-${SHOWN}`);
    const removal = { mutationId: "delete-open", ref: { model: "Test/Note", key: OPEN }, op: "delete" };
    (OpenNote as any).registerSerializer(true, "Test/OpenNote");
    registerRepository(OpenNote, new MemoryRepository(OpenNote, ["uuid"], undefined, storage));
    await Object.assign(new OpenNote(), { uuid: OPEN, title: OPEN, _rev: 1 }).save();
    const [removed] = (await this.op("Sync.Push", { mutations: [{ ...removal, baseRev: 1 }] })).results;
    assert.deepStrictEqual([removed.status, removed.rev], ["ok", 0]);
    const tombstones = (await SyncChange.query("subjectKey = '" + OPEN + "' AND op = 'delete'")).results;
    assert.deepStrictEqual(
      tombstones.map(t => t.mutationId),
      ["delete-open"]
    );
    assert.strictEqual((await this.push("create", SECRET, { title: "b" })).error.code, "KEY_IN_USE");
    assert.strictEqual((await Note.ref(SECRET).get()).title, SECRET);
    assert.strictEqual((await Note.ref(KEPT).get()).title, KEPT);
  }
}
