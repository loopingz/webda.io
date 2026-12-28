import { CoreModel, OwnerModel, useRepository } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Member, Note, SyncTest, Tag } from "../../test/fixture.js";
import { SyncChange } from "./syncchange.model.js";

/** Readable by its owner, or by everyone when public: what `OwnerModel` decides */
class Folder extends OwnerModel {
  title: string;
  _rev?: number;
}

/** An owner model that keeps nothing of its deleted objects */
class PrivateFolder extends Folder {
  /**
   * Keep nothing
   * @returns an empty list
   */
  getTombstoneAttributes(): string[] {
    return [];
  }
}

/** A subclass of a synced model with a stricter read permission */
class SealedNote extends Note {
  /**
   * Nobody reads it
   * @returns the refusal reason
   */
  static canAct(): string {
    return "sealed";
  }
}

/** Everybody reads it unless it is marked: its permission reads an attribute it does not declare */
class Page extends CoreModel {
  title: string;
  hidden?: boolean;
  _rev?: number;

  /**
   * Refuse a hidden page
   * @param _context - the caller
   * @param _action - the action
   * @param object - the page
   * @returns true or the refusal reason
   */
  static canAct(_context: any, _action: string, object?: Page): true | string {
    return object?.hidden ? "hidden" : true;
  }
}

const MODELS = {
  "Test/Folder": Folder,
  "Test/PrivateFolder": PrivateFolder,
  "Test/SealedNote": SealedNote,
  "Test/Page": Page
};

/** What the change log keeps of a deleted object, and who is told */
@suite
class TombstoneTest extends SyncTest {
  /**
   * @override
   */
  getTestConfiguration(): any {
    const synced = ["Test/Note", "Test/Tag", "Test/Member", "Test/Folder", "Test/PrivateFolder", "Test/Page"];
    return {
      version: 3,
      parameters: { apiUrl: "http://localhost:18080" },
      services: {
        SyncStore: { type: "Webda/MemoryStore", models: ["Webda/SyncChange", "Test/SealedNote", ...synced] },
        sync: { type: "Webda/SyncService", models: synced, overlap: "0ms" }
      }
    };
  }

  /**
   * @override
   */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    for (const [id, model] of Object.entries(MODELS)) {
      app.addModel(id, model, {
        Identifier: id,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: {},
        Actions: {},
        Import: "",
        Plural: `${id.split("/")[1]}s`,
        Reflection: {}
      } as any);
      (model as any).registerSerializer(true, id);
    }
  }

  /**
   * Delete an object, and return its log entry
   * @param object - the object
   * @returns the entry of the delete
   */
  async remove(object: any): Promise<SyncChange> {
    await object.ref().delete();
    return (await this.changes()).filter(c => c.op === "delete" && c.subjectKey === object.uuid).pop();
  }

  /**
   * Keys a caller is told to evict
   * @param model - the model
   * @param cursor - the cursor to pull from
   * @param user - the caller
   * @returns the keys
   */
  async evicted(model: string, cursor: string, user?: string): Promise<string[]> {
    return (await this.op("Sync.Pull", { scopes: [{ model }], cursor }, user)).evicts.map(e => e.key);
  }

  @test
  async keepsOnlyWhatThePermissionReads() {
    const cursor = this.sync.seqAt(Date.now() - 1000);
    const note = await Note.create({ title: "bob secret", body: "private text", owner: "bob", count: 3 } as any);
    (note as any).__secret = "server side";
    await note.save();
    const entry = await this.remove(note);
    assert.deepStrictEqual(entry.tombstone.attributes, { uuid: note.uuid, owner: "bob" });
    assert.strictEqual(entry.tombstone.model, "Test/Note");
    for (const name of ["title", "body", "count", "__secret"]) {
      assert.ok(entry.tombstone.omitted.includes(name), name);
    }
    const log = JSON.stringify(await this.changes());
    for (const value of ["bob secret", "private text", "server side"]) {
      assert.ok(!log.includes(value), value);
    }
    // It is enough to tell who could read it
    assert.deepStrictEqual(await this.evicted("Test/Note", cursor, "bob"), [note.uuid]);
    assert.deepStrictEqual(await this.evicted("Test/Note", cursor, "alice"), []);
    assert.deepStrictEqual(await this.evicted("Test/Note", cursor), []);
  }

  @test
  async ownerModels() {
    const cursor = this.sync.seqAt(Date.now() - 1000);
    const create = async (model: any, data: any) => {
      const object = Object.assign(new model(), { title: "folder title", ...data });
      object.setOwner("bob");
      return useRepository(model).create(object);
    };
    // The owner and the public flag are kept without declaring anything
    const mine: any = await create(Folder, {});
    const shared: any = await create(Folder, { public: true });
    assert.deepStrictEqual((await this.remove(mine)).tombstone.attributes, { uuid: mine.uuid, _user: "bob" });
    assert.deepStrictEqual((await this.remove(shared)).tombstone.attributes, {
      uuid: shared.uuid,
      _user: "bob",
      public: true
    });
    assert.deepStrictEqual((await this.evicted("Test/Folder", cursor, "bob")).sort(), [mine.uuid, shared.uuid].sort());
    assert.deepStrictEqual(await this.evicted("Test/Folder", cursor, "alice"), [shared.uuid]);
    assert.deepStrictEqual(await this.evicted("Test/Folder", cursor), [shared.uuid]);
    // A model can keep nothing: nobody is told, its owner included
    const erased: any = await create(PrivateFolder, { public: true });
    assert.deepStrictEqual((await this.remove(erased)).tombstone.attributes, { uuid: erased.uuid });
    assert.deepStrictEqual(await this.evicted("Test/PrivateFolder", cursor, "bob"), []);
  }

  @test
  async anAttributeThatWasNotKeptIsUnknown() {
    const cursor = this.sync.seqAt(Date.now() - 1000);
    const log = vi.spyOn(this.sync, "log");
    try {
      const hidden: any = await Page.create({ title: "a", hidden: true } as any);
      const other: any = await Page.create({ title: "b", hidden: true } as any);
      const plain: any = await Page.create({ title: "c" } as any);
      for (const page of [hidden, other, plain]) await this.remove(page);
      // Not taken for an empty one, that would tell everybody
      assert.deepStrictEqual(await this.evicted("Test/Page", cursor, "alice"), [plain.uuid]);
      const warnings = log.mock.calls.filter(c => c[0] === "WARN" && /reads 'hidden'/.test(String(c[1])));
      assert.strictEqual(warnings.length, 1, "told once");
    } finally {
      log.mockRestore();
    }
    // A model everybody reads needs no attribute
    const tag: any = await Tag.create({ name: "t" } as any);
    assert.deepStrictEqual((await this.remove(tag)).tombstone.attributes, { uuid: tag.uuid });
    assert.deepStrictEqual(await this.evicted("Test/Tag", cursor), [tag.uuid]);
  }

  @test
  async theClassOfTheObjectDecides() {
    const sealed: any = Object.assign(new SealedNote(), { uuid: "sealed", title: "t" });
    const tombstone = (this.sync as any).toTombstone(sealed, ["uuid"]);
    assert.strictEqual(tombstone.model, "Test/SealedNote");
    assert.strictEqual(await (this.sync as any).couldRead("Test/Note", tombstone), false);
  }

  @test
  async forget() {
    const cursor = this.sync.seqAt(Date.now() - 1000);
    const uuid = "88888888-8888-4888-8888-888888888888";
    // Deleted three times, over several pages
    this.sync.getParameters().pageSize = 2;
    for (let i = 0; i < 3; i++) {
      await this.remove(await Note.create({ uuid, title: "again", owner: "bob" } as any));
    }
    const other = await Note.create({ title: "other", owner: "bob" } as any);
    await this.remove(other);
    this.sync.getParameters().pageSize = 500;
    assert.ok((await this.evicted("Test/Note", cursor, "bob")).includes(uuid));

    this.sync.getParameters().pageSize = 2;
    assert.strictEqual(await this.sync.forget("Test/Note", uuid), 3);
    assert.strictEqual(await this.sync.forget("Test/Note", uuid), 0, "nothing left");
    this.sync.getParameters().pageSize = 500;
    const entries = await this.changes();
    assert.strictEqual(entries.filter(c => c.subjectKey === uuid).length, 6, "the entries stay");
    assert.ok(entries.filter(c => c.subjectKey === uuid).every(c => c.tombstone === undefined));
    assert.deepStrictEqual(await this.evicted("Test/Note", cursor, "bob"), [other.uuid]);

    // A composite key, given as an object
    await Member.create({ org: "o", user: "u" } as any);
    await (Member as any).ref({ org: "o", user: "u" }).delete();
    assert.strictEqual(await this.sync.forget("Test/Member", { org: "o", user: "u" }), 1);
    await assert.rejects(() => this.sync.forget("Test/Member", { org: "o" }), /complete primary key/);
  }
}
