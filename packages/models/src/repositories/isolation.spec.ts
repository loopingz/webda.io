import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "../model.model.js";
import {
  checkConditionalWrites,
  checkPathPatches,
  checkModelIsolation,
  checkProtectedWrites,
  checkSecondKeys,
  checkStoredTypes
} from "./conformance.js";
import { AbstractRepository } from "./abstract.js";
import { EventRepository } from "./event.js";
import { MemoryRepository } from "./memory.js";
import { TypeIndexedMap } from "./typeindexedmap.js";
import { ModelTypeResolver, setTypeResolver } from "../types-resolver.js";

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
  async pathPatches() {
    await checkPathPatches(this.repo(Note, new TypeIndexedMap()));
    await checkPathPatches(new MemoryRepository(Note, ["uuid"]));
  }

  @test
  async protectedWrites() {
    await checkProtectedWrites(model => new MemoryRepository(model, ["uuid"]));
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
  async frameworkRecordOnATakenKey() {
    for (const storage of [new TypeIndexedMap(), new Map<string, string>()]) {
      await checkSecondKeys(this.repo(Note, storage), this.repo(Secret, storage), { data: i => ({ uuid: `k${i}` }) });
    }
  }

  @test
  async frameworkRecordWithoutEvents() {
    const storage = new Map<string, string>();
    const [notes, secrets] = [Note, Secret].map(model => new MemoryRepository<any>(model, ["uuid"], "_", storage));
    await checkSecondKeys(notes, secrets, { data: () => ({ uuid: "raw" }) });
    assert.throws(
      () => (notes as any).hydratePlainRow({ uuid: "x", __type: "Iso/Gone" }),
      /Row of type 'Iso\/Gone' does not belong to Iso\/Note/
    );
  }

  @test
  async raceOnAFreedKey() {
    const taken = JSON.stringify({ uuid: "k", __type: "Iso/Note" });
    const ours = JSON.stringify({ uuid: "k", __type: "Iso/Secret" });
    const storage = new Map<string, string>();
    /** A storage where another process creates the record under the freed key, during a creation */
    class Racy extends MemoryRepository<any> {
      freed?: "first" | "second";
      /** @override */
      async create(data: any, save?: boolean): Promise<any> {
        try {
          return await super.create(data, save);
        } finally {
          if (this.freed === (String(this.getPrimaryKey(data)) === "k" ? "first" : "second")) storage.set("k", ours);
        }
      }
    }
    (Secret as any).StorageNamespace = "Race";
    try {
      const backend = new Racy(Secret, ["uuid"], "_", storage);
      const repo = new EventRepository<any>(Secret, ["uuid"], backend);
      for (const freed of ["first", "second"] as const) {
        storage.set("k", taken);
        backend.freed = freed;
        await assert.rejects(() => repo.create({ uuid: "k" }), /Already exists/);
        assert.deepStrictEqual([...storage.entries()], [["k", ours]], "one record only");
      }
      // Another error of the storage is not a taken key
      backend.create = async () => {
        throw new Error("Unavailable");
      };
      await assert.rejects(() => repo.create({ uuid: "other" }), /Unavailable/);
    } finally {
      delete (Secret as any).StorageNamespace;
    }
  }

  @test
  async storeWithoutSecondKeys() {
    /** A store naming its rows by the fields of the key */
    class ByFields extends MemoryRepository<any> {
      secondKeys = false;
    }
    (Secret as any).StorageNamespace = "None";
    try {
      const storage = new Map([["k", JSON.stringify({ uuid: "k", __type: "Iso/Note" })]]);
      const repo = new EventRepository<any>(Secret, ["uuid"], new ByFields(Secret, ["uuid"], "_", storage));
      await assert.rejects(() => repo.create({ uuid: "k" }), /Already exists/);
      await repo.delete("k");
      assert.strictEqual(storage.size, 1);
    } finally {
      delete (Secret as any).StorageNamespace;
    }
  }

  @test
  async rowsTellingNoModelAreReachedByKey() {
    const storage = new Map<string, string>();
    storage.set("old", JSON.stringify({ uuid: "old", note: "untyped" }));
    storage.set("base", JSON.stringify({ uuid: "base", note: "base", __type: "Webda/CoreModel" }));
    storage.set("s", JSON.stringify({ uuid: "s", __type: "Iso/Secret" }));
    storage.set("gone", JSON.stringify({ uuid: "gone", __type: "Iso/Gone" }));
    // The rows without type are listed by the model owning the storage: any model may have written them
    const memos = this.repo(Memo, storage).setTableRoot(Secret as any);
    assert.deepStrictEqual((memos as any).undeterminedTypes(), [
      "",
      "Webda/CoreModel",
      "webda/coremodel",
      "CoreModel",
      "coremodel"
    ]);
    assert.deepStrictEqual((await memos.query("")).results, []);
    assert.strictEqual(((await memos.get("old")) as any).note, "untyped");
    assert.strictEqual(((await memos.get("base")) as any).note, "base");
    await memos.patch("old", { note: "patched" });
    assert.strictEqual(((await memos.get("old")) as any).note, "patched");
    assert.strictEqual(await memos.exists("s"), false);
    // Without application, a type which is not known may be the one of any neighbour
    assert.strictEqual(await memos.exists("gone"), false);
  }

  @test
  async storedTypesAreKeptOrReported() {
    setTypeResolver(new ModelTypeResolver([Note, Memo, Secret] as any));
    try {
      for (const namespace of [undefined, "Types"]) {
        (Note as any).StorageNamespace = namespace;
        const storage = new TypeIndexedMap();
        const raw = {
          seed: async (key: string, data: any) => storage.set(key, JSON.stringify(data)),
          type: async (key: string) => JSON.parse(storage.get(key)!).__type
        };
        // Whatever the model owning the storage
        for (const root of [Note, Secret, undefined]) {
          storage.clear();
          const repository = this.repo(Note, storage).setTableRoot(root as any);
          await checkStoredTypes(repository, raw);
          await checkStoredTypes((repository as any).repository, raw, { data: i => ({ uuid: `r${i}` }) });
          storage.clear();
          await checkStoredTypes(repository, raw, { data: i => ({ uuid: `t${i}` }), skip: ["update", "get"] });
          // In bulk
          storage.set("u", JSON.stringify({ uuid: "u", note: "a" }));
          await repository.updateMany("UPDATE SET note = 'b' WHERE note = 'a'");
          assert.strictEqual(await raw.type("u"), undefined);
        }
      }
    } finally {
      delete (Note as any).StorageNamespace;
      setTypeResolver(undefined as any);
    }
  }

  /**
   * A store without `compareAndSet` passes the same checks, and an unreadable row raises its own error
   */
  @test
  async compareAndSetOfAStore() {
    const storage = new Map<string, string>();
    const without = (model: any) => {
      const repository: any = this.repo(model, storage);
      repository.repository.compareAndSet = async () => undefined;
      return repository;
    };
    await checkSecondKeys(without(Note), without(Secret), { data: i => ({ uuid: `k${i}` }) });
    await checkStoredTypes(without(Secret), {
      seed: async (key: string, data: any) => storage.set(key, JSON.stringify(data)),
      type: async (key: string) => JSON.parse(storage.get(key)!).__type
    });
    storage.set("bad", "{");
    await assert.rejects(() => this.repo(Note, storage).compareAndSet("bad", ["note"], "a", "b"), SyntaxError);
  }

  @test
  async rowsOfARemovedClass() {
    (Secret as any).StorageNamespace = "Gone";
    setTypeResolver(new ModelTypeResolver([Note, Memo, Secret] as any));
    try {
      const storage = new Map<string, string>();
      const repo = this.repo(Secret, storage);
      const gone = JSON.stringify({ uuid: "k", __type: "Iso/Gone" });
      // Under the second key alone: it may be the record, so nothing replaces it
      storage.set("$Webda.Gone$k", gone);
      for (const operation of [() => repo.get("k"), () => repo.create({ uuid: "k" }), () => repo.delete("k")]) {
        await assert.rejects(operation, (err: any) => {
          assert.deepStrictEqual([err.getCode(), err.getResponseCode()], ["UNKNOWN_STORED_TYPE", 500]);
          return true;
        });
      }
      assert.deepStrictEqual([...storage.entries()], [["$Webda.Gone$k", gone]]);
      // The record under its second key is still found when the class of the row holding its key is removed
      storage.set("k", JSON.stringify({ uuid: "k", __type: "Iso/Note" }));
      storage.delete("$Webda.Gone$k");
      await repo.create({ uuid: "k", note: "mine" });
      storage.set("k", gone);
      assert.strictEqual(((await repo.get("k")) as any).note, "mine");
      await repo.delete("k");
      assert.deepStrictEqual([...storage.entries()], [["k", gone]]);
      // An unreadable row is not a type
      storage.set("$Webda.Gone$bad", "{not json");
      storage.set("bad", JSON.stringify({ uuid: "bad", __type: "Iso/Note" }));
      const warnings: string[] = [];
      repo.configureMonitoring({ warn: message => warnings.push(message) });
      await repo.create({ uuid: "bad" });
      assert.match(warnings.join(), /^The key kept for the Iso\/Secret 'bad' held a row of type '\(untyped\)'/);
      assert.strictEqual(await repo.storedTypeAt("bad"), "Iso/Note");
      assert.strictEqual(JSON.parse(storage.get("$Webda.Gone$bad")!).__type, "Iso/Secret");
      // The error of the storage wins over the one of the check
      const failing = this.repo(Secret, new Map());
      (failing as any).repository.get = async () => {
        throw new Error("First");
      };
      (failing as any).repository.storedTypeAt = async () => {
        throw new Error("Second");
      };
      await assert.rejects(() => failing.get("k"), /First/);
    } finally {
      delete (Secret as any).StorageNamespace;
      setTypeResolver(undefined as any);
    }
  }

  @test
  async typeMatchingTwoModels() {
    const metadata = [Note, Secret].map(model => (model as any).Metadata);
    metadata.forEach(meta => (meta.Aliases = ["Iso/Old"]));
    setTypeResolver(new ModelTypeResolver([Note, Memo, Secret] as any));
    try {
      const storage = new Map([["k", JSON.stringify({ uuid: "k", __type: "Iso/Old" })]]);
      await assert.rejects(
        () => this.repo(Note, storage).get("k"),
        /matches several models \(Iso\/Note, Iso\/Secret\)/
      );
    } finally {
      metadata.forEach(meta => delete meta.Aliases);
      setTypeResolver(undefined as any);
    }
  }

  @test
  async storeWithoutRawAccess() {
    const metadata = (Note as any).Metadata;
    const backend = new MemoryRepository<any>(Note, ["uuid"]);
    backend.storedTypeAt = AbstractRepository.prototype.storedTypeAt;
    backend.discardRow = AbstractRepository.prototype.discardRow;
    const repo = new EventRepository<any>(Note, ["uuid"], backend);
    await repo.create({ uuid: "k", note: "a" });
    assert.strictEqual(await repo.exists("k"), true);
    await backend.discardRow("k", null);
    await new MemoryRepository<any>(Note, ["uuid"]).discardRow("missing", "Iso/Note");
    assert.strictEqual(((await repo.create({ uuid: "built" }, false)) as any).uuid, "built");
    assert.strictEqual(await repo.exists("built"), false);
    delete (Note as any).Metadata;
    try {
      assert.strictEqual(await backend.storedTypeAt("k"), null);
    } finally {
      (Note as any).Metadata = metadata;
    }
    await repo.delete("k");
    assert.strictEqual(await repo.exists("k"), false);
  }

  @test
  async patchWithAnotherKey() {
    const storage = new Map<string, string>();
    const repo = this.repo(Note, storage);
    await this.repo(Secret, storage).create({ uuid: "secret", note: "mine" });
    await repo.create({ uuid: "a", note: "a" });
    await repo.create({ uuid: "b", note: "b" });
    for (const uuid of ["secret", "b"]) {
      await assert.rejects(() => repo.patch("a", { uuid, note: "taken" }), /Already exists/);
    }
    await assert.rejects(
      () => repo.patch("a", { uuid: "$Webda.Ident$x" }),
      (err: any) => err.getCode() === "RESERVED_KEY" && err.getResponseCode() === 400
    );
    assert.strictEqual(JSON.parse(storage.get("secret")!).value.note, "mine");
    assert.strictEqual(((await repo.get("b")) as any).note, "b");
    await repo.patch("a", { uuid: "a", note: "same" });
    await repo.patch("a", { uuid: "c", note: "copy" });
    assert.strictEqual(((await repo.get("a")) as any).note, "same");
    assert.strictEqual(((await repo.get("c")) as any).note, "copy");
  }

  @test
  async conditionValues() {
    const repo = new MemoryRepository(Note, ["uuid"]);
    const date = new Date("2026-01-02T03:04:05.000Z");
    await repo.create({ uuid: "v", date, nested: { a: { b: 1 } }, tags: ["x", "y"], items: [{ n: 0 }] } as any);
    // A date matches its stored form
    await repo.patch("v", { note: "1" }, "date", date);
    await repo.patch("v", { note: "2" }, "date", date.toISOString());
    await assert.rejects(() => repo.patch("v", { note: "3" }, "date", new Date()), /UpdateCondition not met/);
    // A nested attribute, null and undefined
    await repo.patch("v", { note: "4" }, "nested.a.b" as any, 1);
    await repo.patch("v", { note: "5" }, "nested.z.b" as any, null);
    await assert.rejects(
      () => repo.patch("v", { note: "6" }, "nested.a.b" as any, undefined),
      /UpdateCondition not met/
    );
    // A falsy value is a condition, and a collection of strings compares its items
    await repo.upsertItemToCollection("v", "items", { n: 1 }, 0, "n", 0);
    await assert.rejects(
      () => repo.upsertItemToCollection("v", "items", { n: 2 }, 0, "n", 0),
      /UpdateCondition not met/
    );
    await assert.rejects(
      () => repo.deleteItemFromCollection("v", "tags", 0, undefined, "y"),
      /UpdateCondition not met/
    );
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
