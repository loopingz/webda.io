import { CoreModel, useDynamicService, useModelMetadata, useRepository } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { diff } from "@webda/versioning";
import { Note, SyncTest } from "../../test/fixture.js";
import { SyncChange } from "./syncchange.model.js";
import type { SyncService } from "./sync.service.js";

/**
 * What the overrides of the model were asked to do
 */
const calls = { prepareCreate: 0, patch: 0, delete: 0 };
/**
 * Runs inside the next `patch()` or `delete()` of a Doc, before it writes
 */
let beforeWrite: (() => Promise<void>) | undefined;
/**
 * An archived Doc stays visible: the model marks it, and keeps serving it
 */
let archivedIsVisible = false;

/**
 * Child of a Note (parent relation `folder`): any signed-in user creates, only the author reads and writes. The
 * author is set by the server, a delete archives, a patch counts the edits.
 */
class Doc extends CoreModel {
  title: string;
  folder?: string;
  author?: string;
  archived?: boolean;
  edits?: number;
  labels?: string[];
  _rev?: number;

  /**
   * What the read permission needs
   * @returns the attribute names
   */
  getTombstoneAttributes(): string[] {
    return ["author"];
  }

  /**
   * The author is never taken from the client
   * @returns the protected attributes
   */
  static getProtectedAttributes(): string[] {
    return ["author", "edits"];
  }

  /**
   * Set the author from the caller
   * @param context - the caller
   */
  prepareCreate(context: any): void {
    calls.prepareCreate++;
    this.author = context.getCurrentUserId();
  }

  /**
   * Only the author reads and writes
   * @param context - the caller
   * @param action - the action
   * @param object - the object
   * @returns true or the refusal reason
   */
  static canAct(context: any, action: string, object?: Doc): true | string {
    const user = context?.getCurrentUserId?.();
    if (!user) return "anonymous";
    if (action === "create") return true;
    return object?.author === user ? true : "not the author";
  }

  /**
   * An archived doc is deleted for the operations
   * @returns true when archived
   */
  isDeleted(): boolean {
    return this.archived === true && !archivedIsVisible;
  }

  /**
   * Archive instead of deleting
   */
  async delete(): Promise<void> {
    calls.delete++;
    await beforeWrite?.();
    await super.patch({ archived: true } as any);
  }

  /**
   * Count the edits
   * @param data - the changes
   * @returns this
   */
  async patch(data: any): Promise<this> {
    calls.patch++;
    await beforeWrite?.();
    return super.patch({ ...data, edits: (this.edits ?? 0) + 1 });
  }
}

const DOC_SCHEMA: any = {
  type: "object",
  properties: {
    uuid: { type: "string" },
    title: { type: "string" },
    folder: { type: "string" },
    author: { type: "string" },
    archived: { type: "boolean" },
    edits: { type: "number" },
    _rev: { type: "number" }
  },
  required: ["title"]
};

const KEY = "22222222-2222-4222-8222-222222222222";

/** A pushed change is the change the operations of the model make: same checks, same model methods */
@suite
class SyncModelPathTest extends SyncTest {
  /**
   * @override
   */
  getTestConfiguration(): any {
    return {
      version: 3,
      parameters: { apiUrl: "http://localhost:18080" },
      services: {
        SyncStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/SyncChange", "Test/Note", "Test/Tag", "Test/Member", "Test/Doc"]
        },
        sync: {
          type: "Webda/SyncService",
          models: ["Test/Note", "Test/Tag", "Test/Member", "Test/Doc"],
          overlap: "0ms"
        }
      }
    };
  }

  /**
   * @override
   */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    app.getSchemas()["Test/Doc"] = DOC_SCHEMA;
    app.addModel("Test/Doc", Doc, {
      Identifier: "Test/Doc",
      Ancestors: [],
      Subclasses: [],
      Relations: { parent: { attribute: "folder", model: "Test/Note" } },
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: DOC_SCHEMA, Output: DOC_SCHEMA },
      Actions: {},
      Import: "",
      Plural: "Docs",
      Reflection: {}
    } as any);
    (Doc as any).registerSerializer(true, "Test/Doc");
  }

  async beforeEach(): Promise<void> {
    await super.beforeEach();
    Object.assign(calls, { prepareCreate: 0, patch: 0, delete: 0 });
    beforeWrite = undefined;
  }

  async afterEach(): Promise<void> {
    beforeWrite = undefined;
    archivedIsVisible = false;
    for (const doc of (await Doc.query("")).results) await doc.ref().delete();
    await super.afterEach();
  }

  /**
   * Push one mutation on a Doc
   * @param userId - the caller
   * @param mutation - the mutation, without its reference
   * @param key - the key of the doc
   * @returns its result
   */
  async push(userId: string | undefined, mutation: any, key: string = KEY): Promise<any> {
    const mutations = [{ mutationId: `m-${Math.random()}`, ref: { model: "Test/Doc", key }, ...mutation }];
    return (await this.op("Sync.Push", { mutations }, userId)).results[0];
  }

  /**
   * The stored doc
   * @param key - its key
   * @returns the doc, undefined when missing
   */
  async stored(key: string = KEY): Promise<any> {
    return Doc.ref(key)
      .get()
      .catch(() => undefined);
  }

  /**
   * Run a write as another request would: outside of the mutation being applied
   * @param write - the write
   * @returns its result
   */
  elsewhere<T>(write: () => Promise<T>): Promise<T> {
    return (useDynamicService<SyncService>("sync") as any).pushContext.exit(write);
  }

  @test
  async createChecksTheParentAndSetsTheServerFields() {
    const bobFolder = await Note.create({ title: "bob private folder", owner: "bob" } as any);
    const aliceFolder = await Note.create({ title: "alice folder", owner: "alice" } as any);
    // A parent the caller cannot read is a missing one
    for (const folder of [bobFolder.uuid, "33333333-3333-4333-8333-333333333333"]) {
      const refused = await this.push("alice", { baseRev: 0, op: "create", patch: { title: "planted", folder } });
      assert.strictEqual(refused.status, "rejected");
      assert.strictEqual(refused.error.code, "NOT_FOUND");
      assert.strictEqual(await this.stored(), undefined);
    }
    assert.strictEqual(calls.prepareCreate, 0);
    // Nobody creates for somebody else: the author is the caller, whatever the client sends
    const created = await this.push("alice", {
      baseRev: 0,
      op: "create",
      patch: { title: "mine", folder: aliceFolder.uuid, author: "bob", edits: 41 }
    });
    assert.strictEqual(created.status, "ok");
    assert.strictEqual(calls.prepareCreate, 1);
    const doc = await this.stored();
    assert.strictEqual(doc.author, "alice");
    assert.strictEqual(doc.folder, aliceFolder.uuid);
    assert.strictEqual(doc.edits, undefined);
    assert.strictEqual(doc._rev, 1);
    assert.strictEqual(created.object.author, "alice");
    // The others neither read nor write it
    const dto = doc.toDTO();
    for (const user of ["mallory", undefined]) {
      const patched = await this.push(user, { baseRev: 1, op: "patch", patch: diff(dto, { ...dto, title: "x" }) });
      assert.strictEqual(patched.error.code, "NOT_FOUND");
      const deleted = await this.push(user, { baseRev: 1, op: "delete" });
      assert.strictEqual(deleted.error.code, "NOT_FOUND");
    }
    assert.strictEqual((await this.stored()).title, "mine");
    assert.strictEqual(calls.patch + calls.delete, 0);
    // Somebody who is not signed in does not create
    const anonymous = await this.push(
      undefined,
      { baseRev: 0, op: "create", patch: { title: "x" } },
      "44444444-4444-4444-8444-444444444444"
    );
    assert.strictEqual(anonymous.error.code, "FORBIDDEN");
  }

  @test
  async aRequiredParentIsNeitherOmittedNorEmptied() {
    const folder = await Note.create({ title: "alice folder", owner: "alice" } as any);
    const schemas: any = useModelMetadata(Doc as any).Schemas;
    // The input schema does not list it, as for a parent the server sets
    schemas.Stored = { ...DOC_SCHEMA, required: ["title", "folder"] };
    try {
      for (const patch of [{ title: "orphan" }, { title: "orphan", folder: "" }]) {
        const refused = await this.push("alice", { baseRev: 0, op: "create", patch });
        assert.deepStrictEqual(refused.error, { code: "VALIDATION", message: '"folder" is required' });
        assert.strictEqual(await this.stored(), undefined);
      }
      const created = await this.push("alice", {
        baseRev: 0,
        op: "create",
        patch: { title: "child", folder: folder.uuid }
      });
      assert.strictEqual(created.status, "ok");
      const dto = (await this.stored()).toDTO();
      const emptied = await this.push("alice", {
        baseRev: 1,
        op: "patch",
        patch: diff(dto, { ...dto, folder: "" })
      });
      assert.deepStrictEqual(emptied.error, { code: "VALIDATION", message: '"folder" is required' });
      assert.strictEqual((await this.stored()).folder, folder.uuid);
    } finally {
      delete schemas.Stored;
    }
  }

  @test
  async patchIsThePatchOfTheModel() {
    const bobFolder = await Note.create({ title: "bob private folder", owner: "bob" } as any);
    const aliceFolder = await Note.create({ title: "alice folder", owner: "alice" } as any);
    const doc: any = await Doc.create({ uuid: KEY, title: "mine", author: "alice" } as any);
    const dto = doc.toDTO();
    // Moving it under a parent the caller cannot read is refused
    const moved = await this.push("alice", {
      baseRev: 1,
      op: "patch",
      patch: diff(dto, { ...dto, folder: bobFolder.uuid })
    });
    assert.strictEqual(moved.error.code, "NOT_FOUND");
    assert.strictEqual((await this.stored()).folder, undefined);
    assert.strictEqual(calls.patch, 0);
    // The patch goes through Doc.patch(), with what the client may write
    const patched = await this.push("alice", {
      baseRev: 1,
      op: "patch",
      patch: diff(dto, { ...dto, title: "renamed", folder: aliceFolder.uuid, author: "bob", edits: 100 })
    });
    assert.strictEqual(patched.status, "ok");
    assert.strictEqual(patched.rev, 2);
    assert.strictEqual(calls.patch, 1);
    const stored = await this.stored();
    assert.strictEqual(stored.title, "renamed");
    assert.strictEqual(stored.folder, aliceFolder.uuid);
    assert.strictEqual(stored.author, "alice");
    assert.strictEqual(stored.edits, 1);
    assert.strictEqual(stored._rev, 2);
    // The change is logged once, with its mutation: a replay answers without patching again
    const entries = (await SyncChange.query("subjectModel = 'Test/Doc' AND rev = 2")).results;
    assert.strictEqual(entries.length, 1);
    const replay = (
      await this.op(
        "Sync.Push",
        {
          mutations: [
            {
              mutationId: entries[0].mutationId,
              ref: { model: "Test/Doc", key: KEY },
              baseRev: 1,
              op: "patch",
              patch: []
            }
          ]
        },
        "alice"
      )
    ).results[0];
    assert.strictEqual(replay.status, "ok");
    assert.strictEqual(calls.patch, 1);
  }

  @test
  async deleteIsTheDeleteOfTheModel() {
    await Doc.create({ uuid: KEY, title: "keep me", author: "alice" } as any);
    const cursor = (await this.op("Sync.Pull", { scopes: [{ model: "Test/Doc" }] }, "alice")).cursor;
    const res = await this.push("alice", { baseRev: 1, op: "delete" });
    assert.deepStrictEqual({ status: res.status, rev: res.rev }, { status: "ok", rev: 0 });
    assert.strictEqual(calls.delete, 1);
    // The model archives: the row is kept
    const kept = await this.stored();
    assert.strictEqual(kept.archived, true);
    assert.strictEqual(kept.title, "keep me");
    // For the sync it is gone: evicted for its author, not told to the others, not in a snapshot
    const pull = await this.op("Sync.Pull", { scopes: [{ model: "Test/Doc" }], cursor }, "alice");
    assert.deepStrictEqual(pull.upserts, []);
    assert.deepStrictEqual(pull.evicts, [{ model: "Test/Doc", key: KEY }]);
    const others = await this.op("Sync.Pull", { scopes: [{ model: "Test/Doc" }], cursor }, "mallory");
    assert.deepStrictEqual([others.upserts, others.evicts], [[], []]);
    assert.deepStrictEqual((await this.op("Sync.Snapshot", { scope: { model: "Test/Doc" } }, "alice")).objects, []);
    // And for the next mutations: nothing to patch or delete, a key that is taken
    const dto = kept.toDTO();
    const patch = await this.push("alice", { baseRev: 2, op: "patch", patch: diff(dto, { ...dto, title: "back" }) });
    assert.deepStrictEqual([patch.status, patch.object], ["conflict", null]);
    assert.strictEqual((await this.push("alice", { baseRev: 2, op: "delete" })).status, "ok");
    const create = await this.push("alice", { baseRev: 0, op: "create", patch: { title: "again" } });
    assert.strictEqual(create.error.code, "KEY_IN_USE");
    assert.strictEqual(calls.delete, 1);
    assert.strictEqual((await this.stored()).title, "keep me");
  }

  @test
  async aModelCanKeepServingWhatItMarksDeleted() {
    archivedIsVisible = true;
    await Doc.create({ uuid: KEY, title: "trash", author: "alice" } as any);
    const cursor = (await this.op("Sync.Pull", { scopes: [{ model: "Test/Doc" }] }, "alice")).cursor;
    const res = await this.push("alice", { baseRev: 1, op: "delete" });
    assert.deepStrictEqual({ status: res.status, rev: res.rev }, { status: "ok", rev: 2 });
    const pull = await this.op("Sync.Pull", { scopes: [{ model: "Test/Doc" }], cursor }, "alice");
    assert.deepStrictEqual(
      pull.upserts.map(u => [u.ref.key, u.rev, u.object.archived]),
      [[KEY, 2, true]]
    );
  }

  @test
  async tombstones() {
    const sync: any = useDynamicService<SyncService>("sync");
    const repo: any = useRepository(Doc);
    const get = repo.get;
    try {
      // A delete of nothing, or without a key, keeps nothing
      repo.get = async () => undefined;
      await repo.emit("Delete", { object_id: "55555555-5555-4555-8555-555555555555" });
      await repo.emit("Delete", { object_id: undefined });
      assert.strictEqual(sync.deleting.size, 0);
      // An object of a class the application does not know neither
      repo.get = async () => ({ title: "x" });
      await repo.emit("Delete", { object_id: "55555555-5555-4555-8555-555555555555" });
      assert.strictEqual(sync.deleting.size, 0);
      // Deletes that never complete do not pile up
      repo.get = async () => Object.assign(new Doc(), { uuid: KEY, title: "x" });
      for (let i = 0; i < 1100; i++) {
        await repo.emit("Delete", { object_id: `doc-${i}` });
      }
      assert.strictEqual(sync.deleting.size, 1000);
      assert.ok(!sync.deleting.has("Test/Doc/doc-0") && sync.deleting.size === 1000);
    } finally {
      repo.get = get;
      sync.deleting.clear();
    }
    // A tombstone that cannot be read as an object of the model tells nobody
    const unknown = { model: "Test/Unknown", attributes: {}, names: [] as string[] };
    assert.strictEqual(await sync.couldRead("Test/Doc", unknown), false);
    assert.strictEqual(await sync.couldRead("Test/Doc", undefined), false);
  }

  @test
  async aNewerChangeIsNeverOverwritten() {
    const doc: any = await Doc.create({ uuid: KEY, title: "v1", author: "alice" } as any);
    const dto = doc.toDTO();
    // A stale revision is a conflict, with the current object for who may read it
    await this.elsewhere(() => Doc.ref(KEY).patch({ title: "v2" } as any));
    const stale = await this.push("alice", { baseRev: 1, op: "patch", patch: diff(dto, { ...dto, title: "mine" }) });
    assert.deepStrictEqual([stale.status, stale.rev, stale.object.title], ["conflict", 2, "v2"]);
    assert.strictEqual((await this.push("alice", { baseRev: 1, op: "delete" })).status, "conflict");
    assert.strictEqual(calls.patch + calls.delete, 0);

    // Somebody else writes between the check of the revision and the write of the model
    for (const op of ["patch", "delete"]) {
      const current = await this.stored();
      const base = current.toDTO();
      beforeWrite = async () => {
        beforeWrite = undefined;
        await this.elsewhere(() => Doc.ref(KEY).patch({ title: `newer than the ${op}` } as any));
      };
      const res = await this.push("alice", {
        baseRev: current._rev,
        op,
        patch: op === "patch" ? diff(base, { ...base, title: "mine" }) : undefined
      });
      assert.strictEqual(res.status, "conflict", op);
      assert.strictEqual(res.object.title, `newer than the ${op}`);
      const stored = await this.stored();
      assert.strictEqual(stored.title, `newer than the ${op}`);
      assert.strictEqual(stored.archived, undefined);
      assert.strictEqual(stored._rev, current._rev + 1);
    }
    // The revision is checked on the first write the model does to the pushed object, whatever the method
    {
      const other: any = await Doc.create({ title: "another doc", author: "alice" } as any);
      const current = await this.stored();
      const base = current.toDTO();
      beforeWrite = async () => {
        beforeWrite = undefined;
        // Not the pushed object: written as usual
        await Doc.ref(other.uuid).patch({ title: "touched by the model" } as any);
        await this.elsewhere(() => Doc.ref(KEY).patch({ title: "newer than the update" } as any));
        await (useRepository(Doc) as any).update({ ...current, title: "written by update" });
      };
      const res = await this.push("alice", {
        baseRev: current._rev,
        op: "patch",
        patch: diff(base, { ...base, title: "mine" })
      });
      assert.strictEqual(res.status, "conflict");
      assert.strictEqual((await this.stored()).title, "newer than the update");
      assert.strictEqual((await this.stored(other.uuid)).title, "touched by the model");
    }
    // The atomic updates carry the revision too
    {
      const repo: any = useRepository(Doc);
      const inner = repo.repository;
      for (const [method, args] of [
        ["incrementAttributes", [[{ property: "edits", value: 1 }]]],
        ["removeAttribute", ["folder"]]
      ] as [string, any[]][]) {
        const current = await this.stored();
        const base = current.toDTO();
        const original = inner[method];
        const conditions: any[][] = [];
        inner[method] = (...params: any[]) => {
          conditions.push(params.slice(2));
          return original.apply(inner, params);
        };
        beforeWrite = async () => {
          beforeWrite = undefined;
          await repo[method](KEY, ...args);
          throw new Error("stop after the first write");
        };
        try {
          await this.push("alice", { baseRev: current._rev, op: "patch", patch: diff(base, { ...base, title: "x" }) });
        } finally {
          inner[method] = original;
        }
        assert.deepStrictEqual(conditions[0], ["_rev", current._rev], method);
      }
      // A write to an item of a collection has no condition, and does not lend it to the increment of `_rev`
      for (const [method, args] of [
        ["upsertItemToCollection", ["labels", "a"]],
        ["deleteItemFromCollection", ["labels", 0]]
      ] as [string, any[]][]) {
        const current = await this.stored();
        const base = current.toDTO();
        beforeWrite = async () => {
          beforeWrite = undefined;
          await this.elsewhere(() => Doc.ref(KEY).patch({ title: `before ${method}` } as any));
          // Not the pushed object: the condition stays for the next write
          const other: any = await Doc.create({ title: "labelled", labels: ["z"], author: "alice" } as any);
          await repo[method](other.uuid, ...args);
          await repo[method](KEY, ...args);
          throw new Error("stop after the first write");
        };
        await this.push("alice", { baseRev: current._rev, op: "patch", patch: diff(base, { ...base, title: "x" }) });
        const stored = await this.stored();
        assert.strictEqual(stored.title, `before ${method}`);
        assert.strictEqual(stored._rev, current._rev + 2, "the write is counted");
        const logged = await SyncChange.query(`subjectKey = '${KEY}' AND op = 'upsert' ORDER BY seq DESC LIMIT 1`);
        assert.strictEqual(logged.results[0].mutationId !== undefined, true, "and logged");
      }
    }
    // Archived meanwhile: a conflict with a deleted object
    {
      const current = await this.stored();
      const base = current.toDTO();
      beforeWrite = async () => {
        beforeWrite = undefined;
        await this.elsewhere(() => Doc.ref(KEY).patch({ archived: true } as any));
      };
      const res = await this.push("alice", {
        baseRev: current._rev,
        op: "patch",
        patch: diff(base, { ...base, title: "mine" })
      });
      assert.deepStrictEqual([res.status, res.rev, res.object], ["conflict", 0, null]);
      await this.elsewhere(() => Doc.ref(KEY).patch({ archived: false } as any));
    }
    // A model failing for another reason is an error of the mutation, the object is untouched
    for (const op of ["patch", "delete"]) {
      const current = await this.stored();
      const base = current.toDTO();
      beforeWrite = async () => {
        beforeWrite = undefined;
        throw new Error("the model refuses");
      };
      const res = await this.push("alice", {
        baseRev: current._rev,
        op,
        patch: op === "patch" ? diff(base, { ...base, title: "mine" }) : undefined
      });
      assert.strictEqual(res.error.code, "INTERNAL", op);
      assert.strictEqual((await this.stored())._rev, current._rev);
    }
    // Deleted meanwhile, for good: nothing left to delete
    const current = await this.stored();
    beforeWrite = async () => {
      beforeWrite = undefined;
      await this.elsewhere(() => Doc.ref(KEY).delete());
      throw new Error("gone");
    };
    assert.deepStrictEqual(
      await this.push("alice", { baseRev: current._rev, op: "delete" }).then(r => [r.status, r.rev]),
      ["ok", 0]
    );
  }
}
