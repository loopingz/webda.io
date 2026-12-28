import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "../model.model.js";
import { checkConditionalWrites, checkModelIsolation } from "./conformance.js";
import { EventRepository } from "./event.js";
import { MemoryRepository } from "./memory.js";
import { TypeIndexedMap } from "./typeindexedmap.js";

/** Model with the attributes of the checks */
class Note extends UuidModel {
  note?: string;
  extra?: string;
  counter?: number;
  items?: any[];
  tags?: string[];
  date?: Date;
  nested?: any;
}
/** Subclass of Note */
class Memo extends Note {}
/** Unrelated model */
class Secret extends UuidModel {
  note?: string;
}
for (const [clazz, name, subclasses] of [
  [Memo, "Iso/Memo", []],
  [Note, "Iso/Note", [Memo]],
  [Secret, "Iso/Secret", []]
] as [any, string, any[]][]) {
  clazz.registerSerializer();
  clazz.Metadata = { Identifier: name, Subclasses: subclasses };
}

@suite
class ModelIsolationTest {
  /**
   * @param model - the model
   * @param storage - the shared storage
   * @returns the repository of a store: events over the storage
   */
  repo(model: any, storage: Map<string, string>): EventRepository<any> {
    return new EventRepository(model, ["uuid"], new MemoryRepository(model, ["uuid"], "_", storage));
  }

  @test
  async conditionalWrites() {
    await checkConditionalWrites(this.repo(Note, new TypeIndexedMap()));
    await checkConditionalWrites(new MemoryRepository(Note, ["uuid"]));
    // A store without partial updates
    await checkConditionalWrites(this.repo(Note, new Map()), {
      data: i => ({ uuid: `n${i}` }),
      skip: ["incrementAttributes", "upsertItemToCollection", "absent"],
      concurrency: 2
    });
  }

  @test
  async modelsSharingAStorage() {
    for (const storage of [new TypeIndexedMap(), new Map<string, string>()]) {
      await checkModelIsolation(this.repo(Note, storage), this.repo(Secret, storage));
    }
    const storage = new TypeIndexedMap();
    await checkModelIsolation(this.repo(Secret, storage), this.repo(Note, storage), {
      data: i => ({ uuid: `s${i}` }),
      skip: ["updateMany", "deleteMany", "get"]
    });
  }

  @test
  async subclassRowsKeepTheirClass() {
    const storage = new TypeIndexedMap();
    const notes = this.repo(Note, storage);
    const memos = this.repo(Memo, storage);
    await memos.create({ uuid: "m", note: "memo" });
    await notes.create({ uuid: "n", note: "note" });
    await notes.patch("m", { note: "patched", __type: "Iso/Note" } as any);
    await notes.update({ uuid: "m", note: "updated", __type: "Iso/Note" });
    assert.strictEqual(((await memos.get("m")) as any).note, "updated");
    assert.ok((await notes.get("m")) instanceof Memo);
    // The rows of the parent are not the ones of the subclass
    await assert.rejects(() => memos.get("n"), /Not found/);
    assert.strictEqual(await memos.exists("n"), false);
  }

  @test
  async viewAsTableRoot() {
    const storage = new TypeIndexedMap();
    storage.set("old", JSON.stringify({ uuid: "old", note: "untyped" }));
    storage.set("s", JSON.stringify({ uuid: "s", __type: "Iso/Secret" }));
    const memos = this.repo(Memo, storage).setTableRoot(Note as any);
    assert.strictEqual(await memos.exists("old"), false);
    const view = memos.asTableRoot();
    assert.strictEqual(((await view.get("old")) as any).note, "untyped");
    assert.strictEqual(await view.exists("s"), false, "a row of an unrelated model stays out");
    assert.strictEqual(await memos.exists("old"), false, "the repository itself is not changed");
    await view.delete("old");
    assert.strictEqual(storage.has("old"), false);
  }

  @test
  async conditionValues() {
    const repo = new MemoryRepository(Note, ["uuid"]);
    const date = new Date("2026-01-02T03:04:05.000Z");
    await repo.create({ uuid: "v", date, nested: { a: { b: 1 } }, tags: ["x", "y"], items: [{ n: 0 }] } as any);
    // A date matches its stored form
    await repo.patch("v", { note: "1" }, "date", date);
    await repo.patch("v", { note: "2" }, "date", date.toISOString());
    await assert.rejects(() => repo.patch("v", { note: "3" }, "date", new Date()), /Condition failed/);
    // A nested attribute, null and undefined
    await repo.patch("v", { note: "4" }, "nested.a.b" as any, 1);
    await repo.patch("v", { note: "5" }, "nested.z.b" as any, null);
    await assert.rejects(() => repo.patch("v", { note: "6" }, "nested.a.b" as any, undefined), /Condition failed/);
    // A falsy value is a condition, and a collection of strings compares its items
    await repo.upsertItemToCollection("v", "items", { n: 1 }, 0, "n", 0);
    await assert.rejects(() => repo.upsertItemToCollection("v", "items", { n: 2 }, 0, "n", 0), /condition failed/);
    await assert.rejects(() => repo.deleteItemFromCollection("v", "tags", 0, undefined, "y"), /condition failed/);
    await repo.deleteItemFromCollection("v", "tags", 0, undefined, "x");
    assert.deepStrictEqual(((await repo.get("v")) as any).tags, ["y"]);
  }

  @test
  async unreadableRowsSurface() {
    const storage = new Map([["bad", "{not json"]]);
    const repo = new MemoryRepository(Note, ["uuid"], "_", storage);
    assert.strictEqual(await repo.exists("bad"), true);
    await assert.rejects(() => repo.get("bad"), SyntaxError);
    await repo.delete("bad");
    assert.strictEqual(storage.size, 0);
  }

  @test
  async objectsOfAnotherModelKeepTheStoredType() {
    const storage = new Map<string, string>();
    const repo = new MemoryRepository(Note, ["uuid"], "_", storage);
    await repo.create({ uuid: "a", note: "a" } as any);
    const secret = new Secret();
    Object.assign(secret, { uuid: "a", note: "b" });
    await repo.update(secret as any);
    const stored = JSON.parse(storage.get("a")!);
    assert.strictEqual(stored.__type, "Iso/Note");
    assert.strictEqual(stored.value.note, "b");
  }
}
