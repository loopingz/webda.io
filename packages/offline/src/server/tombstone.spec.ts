import { callOperation, CoreModel, OwnerModel, useRepository } from "@webda/core";
import { WEBDA_STORAGE } from "@webda/models";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { MemoryStorage, OfflineClient } from "../client/index.js";
import { Member, Note, SyncTest, Tag, UserContext } from "../../test/fixture.js";
import { SyncChange } from "./syncchange.model.js";

/** Readable by its owner, or by everyone when public: what `OwnerModel` decides, and says it needs */
class Folder extends OwnerModel {
  title: string;
  _rev?: number;

  /**
   * What `OwnerModel.canAct` reads
   * @returns the attribute names
   */
  getTombstoneAttributes(): string[] {
    return ["_user", "public"];
  }
}

/** An owner model that forgot what its permission reads */
class PartialFolder extends Folder {
  /**
   * Without the owner
   * @returns the attribute names
   */
  getTombstoneAttributes(): string[] {
    return ["public"];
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

/** Does not say what its permission needs */
class Silent extends CoreModel {
  title: string;
  _rev?: number;

  /**
   * Everybody reads it
   * @returns true
   */
  static canAct(): true {
    return true;
  }
}

/** The read permission of Page: set by the tests */
let readable: (page: any) => any = page => !page.hidden;
/** The attributes Page declares: set by the tests */
let declared: any = [];

/** Its permission and what it declares do not agree */
class Page extends CoreModel {
  title: string;
  hidden?: any;
  _rev?: number;
  /** Set by the constructor, also when nothing was kept */
  visibility: string = "public";

  /**
   * Ask the permission of the test
   * @param _context - the caller
   * @param _action - the action
   * @param object - the page
   * @returns true or the refusal reason
   */
  static async canAct(_context: any, _action: string, object?: Page): Promise<true | string> {
    return !object || (await readable(object)) ? true : "hidden";
  }

  /**
   * What the test declares
   * @returns the attribute names
   */
  getTombstoneAttributes(): string[] {
    return declared;
  }

  /**
   * A getter of the class reads the attributes
   * @returns true when hidden
   */
  get secret(): boolean {
    return this.hidden === true;
  }

  /**
   * A form that spreads the object
   * @returns the plain form
   */
  asPlain(): any {
    return { ...this };
  }
}

const MODELS = {
  "Test/Folder": Folder,
  "Test/PartialFolder": PartialFolder,
  "Test/SealedNote": SealedNote,
  "Test/Silent": Silent,
  "Test/Page": Page
};

/** What the change log keeps of a deleted object, and who is told */
@suite
class TombstoneTest extends SyncTest {
  /**
   * @override
   */
  getTestConfiguration(): any {
    const synced = ["Test/Note", "Test/Tag", "Test/Member", "Test/Folder", "Test/PartialFolder", "Test/Page"];
    synced.push("Test/Silent");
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
    const cursor = this.cursor();
    const note = await Note.create({ title: "bob secret", body: "private text", owner: "bob", count: 3 } as any);
    (note as any).__secret = "server side";
    await note.save();
    const entry = await this.remove(note);
    assert.deepStrictEqual(entry.tombstone.attributes, { uuid: note.uuid, owner: "bob" });
    assert.strictEqual(entry.tombstone.model, "Test/Note");
    assert.deepStrictEqual(entry.tombstone.names, ["uuid", "owner", "status"]);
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
    const cursor = this.cursor();
    const create = async (model: any, data: any) => {
      const object = Object.assign(new model(), { title: "folder title", ...data });
      object.setOwner("bob");
      return useRepository(model).create(object);
    };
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
    // The accessor of an attribute that is not declared refuses: its owner is not told either
    const partial: any = await create(PartialFolder, {});
    assert.deepStrictEqual((await this.remove(partial)).tombstone.attributes, { uuid: partial.uuid });
    assert.deepStrictEqual(await this.evicted("Test/PartialFolder", cursor, "bob"), []);
  }

  @test
  async withoutADeclarationNobodyIsTold() {
    const cursor = this.cursor();
    const silent: any = await Silent.create({ title: "a" } as any);
    assert.strictEqual((await this.remove(silent)).tombstone, undefined);
    assert.deepStrictEqual(await this.evicted("Test/Silent", cursor), []);
    // The application is told when it starts
    const log = vi.spyOn(this.sync, "log");
    const hook = vi.spyOn(this.sync as any, "hook").mockImplementation(() => {});
    try {
      await this.sync.init();
      const warned = log.mock.calls.filter(c => c[0] === "WARN" && /getTombstoneAttributes/.test(String(c[1])));
      assert.strictEqual(warned.length, 1);
      assert.match(String(warned[0][1]), /^Test\/Silent .* within 1d$/);
    } finally {
      log.mockRestore();
      hook.mockRestore();
      // It removed the listeners of the first one
      await this.sync.init();
    }
  }

  @test
  async everyAccessToWhatWasNotKeptRefuses() {
    const cursor = this.cursor();
    const log = vi.spyOn(this.sync, "log");
    declared = [];
    const hidden: any = await Page.create({ title: "a", hidden: true } as any);
    await this.remove(hidden);
    const refused = async (name: string, check: (page: any) => any) => {
      readable = check;
      assert.deepStrictEqual(await this.evicted("Test/Page", cursor, "alice"), [], name);
    };
    try {
      const checks: Record<string, (page: any) => any> = {
        read: page => !page.hidden,
        destructuring: ({ hidden: value }) => !value,
        in: page => !("hidden" in page),
        hasOwnProperty: page => !Object.prototype.hasOwnProperty.call(page, "hidden"),
        rest: ({ uuid: _uuid, ...rest }) => !rest.hidden,
        spread: page => !{ ...page }.hidden,
        assign: page => !Object.assign({}, page).hidden,
        keys: page => !Object.keys(page).includes("hidden"),
        entries: page => !Object.entries(page).some(([key]) => key === "hidden"),
        ownNames: page => !Object.getOwnPropertyNames(page).includes("hidden"),
        ownKeys: page => !Reflect.ownKeys(page).includes("hidden"),
        forIn: page => {
          for (const key in page) if (key === "hidden") return false;
          return true;
        },
        json: page => !JSON.parse(JSON.stringify(page)).hidden,
        toJSON: page => !page.toJSON().hidden,
        toDTO: page => !page.toDTO().hidden,
        clone: page => !structuredClone(page).hidden,
        getter: page => !page.secret,
        method: page => !page.asPlain().hidden,
        storage: page => !page[WEBDA_STORAGE].hidden,
        storageKeys: page => !Object.keys(page[WEBDA_STORAGE]).includes("hidden"),
        symbol: page => !page[Symbol.for("hidden")],
        softDeleted: page => !page.isDeleted(),
        // The value of a new object says nothing of the deleted one
        initialValue: page => page.visibility === "public",
        write: page => (page.hidden = false) === false,
        define: page => Object.defineProperty(page, "hidden", { value: false }).hidden === false,
        remove: page => delete page.hidden,
        prototype: page => Object.setPrototypeOf(page, null) !== undefined,
        freeze: page => Object.isFrozen(Object.freeze(page)),
        // A permission that hides the refusal does not change it
        caught: page => {
          try {
            return !page.hidden;
          } catch {
            return true;
          }
        }
      };
      for (const [name, check] of Object.entries(checks)) await refused(name, check);
      const warnings = log.mock.calls.filter(c => c[0] === "WARN" && /uses 'hidden'/.test(String(c[1])));
      assert.strictEqual(warnings.length, 1, "told once");
      // A permission that only uses the key and the class is answered
      readable = page =>
        page.uuid === hidden.uuid &&
        "uuid" in page &&
        Object.prototype.hasOwnProperty.call(page, "uuid") &&
        page.getPrimaryKey() === hidden.uuid &&
        page instanceof Page &&
        page.constructor === Page &&
        `${page}` === "[object Object]" &&
        page[WEBDA_STORAGE].uuid === undefined;
      assert.deepStrictEqual(await this.evicted("Test/Page", cursor, "alice"), [hidden.uuid]);
    } finally {
      readable = page => !page.hidden;
      log.mockRestore();
    }
  }

  @test
  async declaredAttributes() {
    const cursor = this.cursor();
    const log = vi.spyOn(this.sync, "log");
    try {
      declared = ["hidden"];
      const hidden: any = await Page.create({ title: "a", hidden: true } as any);
      const plain: any = await Page.create({ title: "b" } as any);
      for (const page of [hidden, plain]) await this.remove(page);
      // Kept without a value is known to have none
      assert.deepStrictEqual(await this.evicted("Test/Page", cursor, "alice"), [plain.uuid]);

      // A value JSON has no form for is not taken for an empty one
      const page = Object.assign(new Page(), { uuid: "map" });
      for (const value of [new Map([["a", 1]]), new Set([1]), { deep: [new Set([1])] }, new Uint8Array(1)]) {
        page.hidden = value;
        assert.deepStrictEqual((this.sync as any).toTombstone(page, ["uuid"]).names, ["uuid"]);
      }
      for (const value of [new Date(), null, [{ a: 1 }], "text"]) {
        page.hidden = value;
        assert.deepStrictEqual((this.sync as any).toTombstone(page, ["uuid"]).names, ["uuid", "hidden"]);
      }

      // A declaration that is not a list of names is logged, and the delete goes on
      log.mockClear();
      for (const wrong of [Promise.resolve(["hidden"]), "hidden", [1]]) {
        declared = wrong;
        const entry = await this.remove(await Page.create({ title: "c" } as any));
        assert.strictEqual(entry.tombstone, undefined);
      }
      const errors = log.mock.calls.filter(c => c[0] === "ERROR" && /must return a list/.test(String(c[2])));
      assert.strictEqual(errors.length, 3);
    } finally {
      declared = [];
      log.mockRestore();
    }
    // A model everybody reads needs no attribute
    const tag: any = await Tag.create({ name: "t" } as any);
    assert.deepStrictEqual((await this.remove(tag)).tombstone.attributes, { uuid: tag.uuid });
    assert.deepStrictEqual(await this.evicted("Test/Tag", cursor), [tag.uuid]);
  }

  /**
   * A client that syncs every hour, on a model somebody else writes to every hour
   * @param user - the user of the client
   * @param model - the synced model
   * @returns the client, and how to move the clock
   */
  async activeClient(user: string, model: string) {
    const start = Date.now();
    let hours = 0;
    let resyncs = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => start + hours * 3600 * 1000);
    // The longest life of a cursor
    const random = vi.spyOn(this.sync as any, "random").mockReturnValue(0);
    const call = async (operation: string, body: any) => {
      const ctx = new UserContext(user, body);
      await ctx.init();
      await callOperation(ctx, operation);
      const res = JSON.parse(ctx.getOutput() as string);
      if (res.resync) resyncs++;
      return res;
    };
    const client = new OfflineClient({
      storage: new MemoryStorage(),
      transport: {
        pull: (req: any) => call("Sync.Pull", req),
        push: (req: any) => call("Sync.Push", req),
        snapshot: (req: any) => call("Sync.Snapshot", req)
      } as any,
      scopes: [{ model }],
      syncInterval: 0
    });
    await client.sync();
    const keys = async () => (await client.collection<any>(model).query("")).map(o => o.uuid);
    return {
      keys,
      resyncs: () => resyncs,
      stop: () => {
        random.mockRestore();
        clock.mockRestore();
      },
      hour: async () => {
        hours++;
        const other: any = await (model === "Test/Silent" ? Silent : Note).create({ title: `at ${hours}` } as any);
        await client.sync();
        assert.ok((await keys()).includes(other.uuid), "the client is up to date");
      }
    };
  }

  @test
  async aClientThatNeverStopsPullingDropsWhatItWasNotTold() {
    const silent: any = await Silent.create({ title: "to delete" } as any);
    const client = await this.activeClient("alice", "Test/Silent");
    try {
      assert.strictEqual(client.resyncs(), 1);
      await client.hour();
      await silent.ref().delete();
      for (let i = 0; i < 22; i++) await client.hour();
      assert.ok((await client.keys()).includes(silent.uuid), "nothing told it");
      assert.strictEqual(client.resyncs(), 1);
      for (let i = 0; i < 3; i++) await client.hour();
      assert.ok(!(await client.keys()).includes(silent.uuid), "gone within the interval");
      assert.strictEqual(client.resyncs(), 2);
      // One resync per interval, however often it pulls
      for (let i = 0; i < 24; i++) await client.hour();
      assert.strictEqual(client.resyncs(), 3);
    } finally {
      client.stop();
    }
  }

  @test
  async aForgottenObjectLeavesTheClients() {
    const note = await Note.create({ title: "erase me", owner: "alice" } as any);
    const client = await this.activeClient("alice", "Test/Note");
    try {
      assert.ok((await client.keys()).includes(note.uuid));
      await note.ref().delete();
      assert.strictEqual(await this.sync.forget("Test/Note", note.uuid), 1);
      await client.hour();
      assert.ok((await client.keys()).includes(note.uuid));
      for (let i = 0; i < 24; i++) await client.hour();
      assert.ok(!(await client.keys()).includes(note.uuid));
    } finally {
      client.stop();
    }
  }

  @test
  async malformedCursorsResync() {
    for (const cursor of [`${this.sync.seqAt(Date.now())}~x`, "~", "abc", `${this.sync.seqAt(Date.now())}~1`]) {
      const res = await this.op("Sync.Pull", { scopes: [{ model: "Test/Note" }], cursor });
      assert.strictEqual(res.resync, true, cursor);
      const next = await this.op("Sync.Pull", { scopes: [{ model: "Test/Note" }], cursor: res.cursor });
      assert.ok(!next.resync);
      assert.strictEqual(next.cursor.split("~")[1], res.cursor.split("~")[1], "a pull does not extend it");
    }
  }

  @test
  async aCursorNeverOutlivesTheInterval() {
    const start = Date.now();
    const day = 24 * 3600 * 1000;
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const random = vi.spyOn(this.sync as any, "random");
    const pull = async (cursor?: string) => this.op("Sync.Pull", { scopes: [{ model: "Test/Note" }], cursor });
    try {
      // The extremes of the random source: the whole interval, and half of it
      for (const [value, life] of [
        [0, day],
        [1 - Number.EPSILON, day / 2]
      ]) {
        now = start;
        random.mockReturnValue(value);
        const { cursor } = await pull();
        now = start + life - 1000;
        assert.ok(!(await pull(cursor)).resync, `${value}: still valid`);
        now = start + life;
        assert.strictEqual((await pull(cursor)).resync, true, `${value}: expired`);
      }
      // A cursor of a former version gets a time at the first pull, and at most the whole interval
      now = start;
      random.mockReturnValue(0);
      const former = await pull(this.sync.seqAt(start - 1000));
      assert.ok(!former.resync);
      now = start + day;
      assert.strictEqual((await pull(former.cursor)).resync, true);
      // It is refused once older than the retention
      assert.strictEqual((await pull(this.sync.seqAt(now - 31 * day))).resync, true);
    } finally {
      random.mockRestore();
      clock.mockRestore();
    }
  }

  @test
  async theResyncsOfTheClientsAreSpread() {
    const hour = 3600 * 1000;
    const start = Date.now();
    let now = start;
    // Park-Miller generator: the same sequence for every run
    let seed = 42;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const random = vi
      .spyOn(this.sync as any, "random")
      .mockImplementation(() => (seed = (seed * 48271) % 2147483647) / 2147483647);
    // Only the cursors matter here: no change to read, and no operation to ask 28,800 times
    const validate = vi.spyOn(this.sync as any, "validateScopes").mockResolvedValue([{ model: "Test/Note" }]);
    const authorize = vi.spyOn(this.sync as any, "authorizeRead").mockResolvedValue(undefined);
    const changes = vi.spyOn(this.sync as any, "readChanges").mockResolvedValue({ entries: [], hasMore: false });
    const count = 200;
    const scopes = [{ model: "Test/Note" }];
    const simulate = async (cursors: (string | undefined)[]) => {
      const last = cursors.map(() => now);
      const perHour: number[] = [];
      for (let h = 0; h < 72; h++) {
        let resyncs = 0;
        for (let i = 0; i < count; i++) {
          const res = await this.sync.pull(scopes, cursors[i]);
          cursors[i] = res.cursor;
          if (!res.resync) continue;
          resyncs++;
          assert.ok(now - last[i] <= 24 * hour, "never later than the interval");
          last[i] = now;
        }
        perHour.push(resyncs);
        now += hour;
      }
      assert.ok(
        last.every(time => now - hour - time < 24 * hour),
        "no client is left out"
      );
      return perHour;
    };
    try {
      // After an upgrade, every client comes back with a cursor of the former version
      const upgrade = await simulate(new Array(count).fill(this.sync.seqAt(now - hour)));
      assert.strictEqual(upgrade[0], 0);
      assert.ok(Math.max(...upgrade) <= count * 0.15, `at most 15% in an hour: ${upgrade}`);
      // New clients all resync at first, then drift apart
      const fresh = await simulate(new Array(count).fill(undefined));
      assert.strictEqual(fresh[0], count);
      assert.ok(Math.max(...fresh.slice(1)) <= count * 0.15, `at most 15% in an hour: ${fresh}`);
    } finally {
      validate.mockRestore();
      authorize.mockRestore();
      changes.mockRestore();
      random.mockRestore();
      clock.mockRestore();
    }
  }

  @test
  async aShortIntervalIsRefused() {
    for (const interval of ["0s", "9m", "599999ms"]) {
      const logs = await changeParameters({ sync: { resyncInterval: interval } });
      assert.strictEqual(logs.length, 1, interval);
      assert.match(logs[0], /^ERROR .*resyncInterval must be at least 10m/, interval);
      assert.strictEqual(this.sync.getParameters().resyncInterval, "1d");
    }
    assert.deepStrictEqual(await changeParameters({ sync: { resyncInterval: "10m" } }), []);
    assert.strictEqual(this.sync.getParameters().resyncInterval, "10m");
    assert.deepStrictEqual(await changeParameters({}), []);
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
    const cursor = this.cursor();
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
    const asked = vi.spyOn(SyncChange, "query");
    assert.strictEqual(await this.sync.forget("Test/Note", uuid), 3);
    // No empty text is compared with seq, which a store may refuse on the key of an index
    assert.deepStrictEqual(
      asked.mock.calls.map(([query]) => /seq > '\d/.test(String(query)) || !/seq >/.test(String(query))),
      [true, true]
    );
    assert.ok(!/seq >/.test(String(asked.mock.calls[0][0])) && /seq >/.test(String(asked.mock.calls[1][0])));
    asked.mockRestore();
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
    // Entries are logged under the synced model
    for (const model of ["Test/SealedNote", "Webda/CoreModel"]) {
      await assert.rejects(() => this.sync.forget(model, uuid), /is not synced/);
    }
  }
}
