import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import fsMutable from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "path";
import * as os from "os";
import { vi } from "vitest";
import { FileStore, FileStoreParameters } from "./filestore.service.js";
import { MemoryRepository, runWithInstanceStorage, UuidModel } from "@webda/core";
import {
  checkEmptyValues,
  checkErrors,
  checkUpserts,
  checkFormerKeys,
  checkIncrements,
  checkQueries,
  checkSharedFormerKeys,
  JoinedKeyRecord,
  checkPagingUnderDeletes
} from "@webda/core/lib/test";

/** Schemaless model of the query and value checks */
class ContractRow extends UuidModel {
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }
}
ContractRow.registerSerializer();
(ContractRow as any).Metadata = { Identifier: "Test/ContractRow", PrimaryKey: ["uuid"], Subclasses: [] };

/**
 * Helper to create a FileStore instance with proper parameters,
 * bypassing the full Webda application bootstrap.
 */
function createFileStore(folder: string, opts: Record<string, any> = {}): FileStore {
  const params = new FileStoreParameters().load({ folder, ...opts });
  const store = new FileStore("testFileStore", params);
  // Ensure the folder exists
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return store;
}

/**
 * Remove a directory and all contents recursively.
 */
function rmrf(dir: string) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

@suite
class FileBackedMapTest {
  tmpDir: string;
  store: FileStore;

  beforeEach() {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fbm-test-"));
    this.store = createFileStore(this.tmpDir);
  }

  afterEach() {
    rmrf(this.tmpDir);
  }

  /**
   * Access the FileBackedMap through the store's getRepository method.
   * Instead, we test via the store's file-based operations which use the same backing.
   */

  @test
  async aggregationConformance() {
    const { checkAggregation } = await import("@webda/core/lib/test");
    await runWithInstanceStorage({}, async () => {
      // Schemaless model, built like the other tests of this file
      const AggregationRow: any = class AggregationRow {};
      AggregationRow.Metadata = { Identifier: "Test/AggregationRow", PrimaryKey: ["uuid"], Subclasses: [] };
      await checkAggregation(this.store.getRepository(AggregationRow), { native: true });
    });
  }

  @test
  async countConformance() {
    const { checkCount } = await import("@webda/core/lib/test");
    await runWithInstanceStorage({}, async () => {
      const CountRow: any = class CountRow {};
      CountRow.Metadata = { Identifier: "Test/CountRow", PrimaryKey: ["uuid"], Subclasses: [] };
      await checkCount(this.store.getRepository(CountRow), { native: true });
    });
  }

  @test
  async queryConformance() {
    await runWithInstanceStorage({}, async () => {
      await checkQueries(this.store.getRepository(ContractRow as any));
    });
  }

  @test
  async valueConformance() {
    await runWithInstanceStorage({}, async () => {
      await checkIncrements(this.store.getRepository(ContractRow as any));
      await checkEmptyValues(this.store.getRepository(ContractRow as any));
    });
  }

  @test
  async upsertAndErrorConformance() {
    await runWithInstanceStorage({}, async () => {
      await checkUpserts(this.store.getRepository(ContractRow as any));
      await checkErrors(this.store.getRepository(ContractRow as any), { data: index => ({ uuid: `err${index}` }) });
    });
  }

  @test
  createFolderCreatesFolder() {
    const newDir = path.join(this.tmpDir, "subfolder");
    assert.ok(!fs.existsSync(newDir));
    const store = createFileStore(newDir);
    store.createFolder(store.getParameters().folder);
    assert.ok(fs.existsSync(newDir));
  }

  @test
  createFolderCreatesMissingParents() {
    const folder = path.join(this.tmpDir, "data", "keys");
    const store = new FileStore("nestedFileStore", new FileStoreParameters().load({ folder }));
    store.createFolder(store.getParameters().folder);
    assert.ok(fs.existsSync(folder));
  }

  @test
  createFolderExistingFolder() {
    // Should not throw if folder already exists
    this.store.createFolder(this.store.getParameters().folder);
    assert.ok(fs.existsSync(this.tmpDir));
  }

  @test
  async pagesSurviveDeletes() {
    await runWithInstanceStorage({}, async () => {
      await checkPagingUnderDeletes(this.store.getRepository(ContractRow as any));
    });
  }

  @test
  parametersKeepConfiguredValues() {
    const result = new FileStoreParameters().load({ folder: "/tmp/test", beautify: 2, model: "Test" });
    assert.ok(result instanceof FileStoreParameters);
    assert.strictEqual(result.folder, "/tmp/test");
    assert.strictEqual(result.beautify, 2);
  }

  @test
  parametersDefaultBeautify() {
    const result = new FileStoreParameters().load({ folder: "/tmp/test" });
    assert.strictEqual(result.beautify, undefined);
  }

  @test
  async cleanDeletesAllFiles() {
    // Create some files
    fs.writeFileSync(path.join(this.tmpDir, "a.json"), "{}");
    fs.writeFileSync(path.join(this.tmpDir, "b.json"), "{}");
    assert.strictEqual(fs.readdirSync(this.tmpDir).length, 2);

    // Use fs-extra emptyDirSync via __clean
    await this.store.__clean();
    assert.strictEqual(fs.readdirSync(this.tmpDir).length, 0);
  }

  @test
  async getRepositoryAndFileBackedMap() {
    await runWithInstanceStorage({}, async () => {
      // Create a mock model class with Metadata property
      const MockModel: any = class MockModel {};
      MockModel.Metadata = {
        Identifier: "Test/MockModel",
        PrimaryKey: ["uuid"],
        Subclasses: []
      };

      const repo = this.store.getRepository(MockModel);
      assert.ok(repo);

      // Test the underlying FileBackedMap through the repo's storage.
      // getRepository() returns an EventRepository wrapping the MemoryRepository,
      // so unwrap to reach the backing storage.
      const storage = (repo as any).repository.storage;
      assert.ok(storage);

      // Test set/get
      const testData = JSON.stringify({ uuid: "test1", name: "hello" });
      storage.set("test1", testData);
      assert.ok(storage.has("test1"));
      assert.strictEqual(storage.get("test1"), testData);

      // Verify file was created on disk
      assert.ok(fs.existsSync(path.join(this.tmpDir, "test1.json")));

      // Test keys
      storage.set("test2", JSON.stringify({ uuid: "test2" }));
      const keys = [...storage.keys()];
      assert.ok(keys.includes("test1"));
      assert.ok(keys.includes("test2"));

      // Test iterator (Symbol.iterator)
      const entries = [...storage];
      assert.ok(entries.length >= 2);
      assert.ok(entries.some(([k]) => k === "test1"));

      // Test delete existing
      assert.ok(storage.delete("test1"));
      assert.ok(!storage.has("test1"));
      assert.ok(!fs.existsSync(path.join(this.tmpDir, "test1.json")));

      // Test delete non-existent
      assert.ok(!storage.delete("nonexistent"));

      // Test get non-existent
      assert.strictEqual(storage.get("nonexistent"), undefined);

      // Test clear
      storage.clear();
      assert.strictEqual([...storage.keys()].length, 0);
    });
  }

  /**
   * An object identifier only names a file of the store folder: one that is not a single file name reads, writes
   * and deletes nothing
   */
  @test
  async identifiersNeverLeaveTheFolder() {
    await runWithInstanceStorage({}, async () => {
      const MockModel: any = class MockModel {};
      MockModel.Metadata = { Identifier: "Test/MockModelKeys", PrimaryKey: ["uuid"], Subclasses: [] };
      const storage = (this.store.getRepository(MockModel) as any).repository.storage;
      const folder = path.join(this.tmpDir, "store");
      fs.mkdirSync(folder);
      const map = new (storage.constructor as any)({ folder });
      // A file next to the store folder, and one in a sub-folder of it
      const outside = path.join(this.tmpDir, "outside.json");
      fs.writeFileSync(outside, '{"secret":true}');
      fs.mkdirSync(path.join(folder, "sub"));
      fs.writeFileSync(path.join(folder, "sub", "nested.json"), "{}");
      const hostile = [
        "../outside",
        "sub/nested",
        "sub/../../outside",
        path.join(this.tmpDir, "outside"),
        "..\\outside\0",
        "nul\0",
        "a".repeat(5000),
        ["..", "outside"].join(path.sep)
      ];
      for (const key of hostile) {
        assert.strictEqual(map.has(key), false, `has ${key.substring(0, 30)}`);
        assert.strictEqual(map.get(key), undefined, `get ${key.substring(0, 30)}`);
        assert.strictEqual(map.delete(key), false, `delete ${key.substring(0, 30)}`);
        assert.throws(() => map.set(key, '{"written":true}'), /Invalid object identifier/);
      }
      assert.strictEqual(fs.readFileSync(outside, "utf-8"), '{"secret":true}');
      assert.ok(fs.existsSync(path.join(folder, "sub", "nested.json")));
      // Identifiers that are file names keep working, dots and all
      for (const key of ["..", ".", "a..b", "user@example.com", "with space", "é".repeat(100)]) {
        map.set(key, "{}");
        assert.strictEqual(map.get(key), "{}");
        assert.strictEqual(map.has(key), true);
        assert.strictEqual(map.delete(key), true);
      }
      assert.deepStrictEqual(fs.readdirSync(this.tmpDir).sort(), ["outside.json", "store"]);
    });
  }

  @test
  async fileBackedMapEdgeCases() {
    await runWithInstanceStorage({}, async () => {
      const MockModel: any = class MockModel {};
      MockModel.Metadata = {
        Identifier: "Test/MockModel2",
        PrimaryKey: ["uuid"],
        Subclasses: []
      };

      const repo = this.store.getRepository(MockModel);
      const storage = (repo as any).repository.storage;

      // Test clear on empty folder
      storage.clear();
      assert.strictEqual([...storage.keys()].length, 0);

      // Test clear ignores non-json files
      fs.writeFileSync(path.join(this.tmpDir, "readme.txt"), "not json");
      storage.set("item1", "{}");
      storage.clear();
      assert.ok(fs.existsSync(path.join(this.tmpDir, "readme.txt")));
      assert.ok(!fs.existsSync(path.join(this.tmpDir, "item1.json")));
    });
  }

  @test
  async repositoryEmitsTypedCreatedEvent() {
    await runWithInstanceStorage({}, async () => {
      const MockModel: any = class MockModel {};
      MockModel.Metadata = {
        Identifier: "Test/MockEvt",
        PrimaryKey: ["uuid"],
        Subclasses: []
      };
      const repo = this.store.getRepository(MockModel);
      const seen: any[] = [];
      repo.on("Created", (p: any) => seen.push(p));
      await repo.create({ uuid: "evt1" } as any);
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].object_id, "evt1");
    });
  }

  @test
  async fileBackedMapKeysNonExistentFolder() {
    await runWithInstanceStorage({}, async () => {
      const nonExistentDir = path.join(this.tmpDir, "nonexistent_subfolder");
      const store = createFileStore(nonExistentDir);
      rmrf(nonExistentDir);

      const MockModel: any = class MockModel {};
      MockModel.Metadata = {
        Identifier: "Test/MockModel3",
        PrimaryKey: ["uuid"],
        Subclasses: []
      };

      const repo = store.getRepository(MockModel);
      const storage = (repo as any).repository.storage;

      // keys() on non-existent folder returns empty
      const keys = [...storage.keys()];
      assert.strictEqual(keys.length, 0);

      // clear on non-existent folder doesn't throw
      storage.clear();

      store.createFolder(store.getParameters().folder);
      assert.ok(fs.existsSync(nonExistentDir));
    });
  }

  /**
   * A repository of records with a composite key on the test folder, with its events
   * @returns the repository
   */
  joinedKeyRepository(): any {
    class JoinedKeyFile extends JoinedKeyRecord {}
    (JoinedKeyFile as any).Metadata = {
      Identifier: "Test/JoinedKeyFile",
      PrimaryKey: ["first", "second"],
      Subclasses: []
    };
    return createFileStore(this.tmpDir).getRepository(JoinedKeyFile as any);
  }

  @test
  async formerKeys() {
    await runWithInstanceStorage({}, async () => {
      const file = (uid: string) => path.join(this.tmpDir, `${uid}.json`);
      const { storage } = this.joinedKeyRepository().repository;
      const build = (model: any): any => new MemoryRepository(model, ["first", "second"], undefined, storage);
      await checkSharedFormerKeys(build);
      await checkFormerKeys(build(JoinedKeyRecord), {
        write: async (uid, record) => fs.writeFileSync(file(uid), JSON.stringify(record)),
        has: async uid => fs.existsSync(file(uid))
      });
      assert.deepStrictEqual(fs.readdirSync(this.tmpDir), []);
    });
  }

  @test
  async writesNeverReachTheFileOfAnotherKey() {
    await runWithInstanceStorage({}, async () => {
      const own: any = { first: "a_b", second: "c" };
      const other: any = { first: "a", second: "b_c" };
      const stored = { count: 1, label: "l", tags: ["x", "y"] };
      const file = path.join(this.tmpDir, "a_b_c.json");
      const writes: Record<string, [string, (repo: any) => Promise<any>]> = {
        update: ["Update", repo => repo.update({ ...own, count: 5 })],
        patch: ["Patch", repo => repo.patch(own, { count: 5 }, "count", 1)],
        increment: ["PartialUpdate", repo => repo.incrementAttributes(own, ["count"])],
        removeAttribute: ["PartialUpdate", repo => repo.removeAttribute(own, "label")],
        append: ["PartialUpdate", repo => repo.upsertItemToCollection(own, "tags", "b")],
        deleteItem: ["PartialUpdate", repo => repo.deleteItemFromCollection(own, "tags", 0)],
        delete: ["Delete", repo => repo.delete(own)]
      };
      for (const [name, [event, write]] of Object.entries(writes)) {
        const repo = this.joinedKeyRepository();
        // Another store on the same folder, between the call and its write
        const elsewhere = this.joinedKeyRepository();
        await repo.create({ ...own, ...stored });
        let written: string | undefined;
        repo.on(event, async () => {
          await elsewhere.delete(own);
          await elsewhere.create({ ...other, ...stored });
          written = fs.readFileSync(file, "utf-8");
        });
        const outcome = await write(repo).then(
          () => "done",
          err => err.message
        );
        assert.ok(written, name);
        // The object is gone: a condition on it no longer holds, the other writes find nothing
        const expected = { delete: /^done$/, patch: /UpdateCondition not met/ }[name] ?? /not found/i;
        assert.match(outcome, expected, name);
        assert.strictEqual(fs.readFileSync(file, "utf-8"), written, name);
        assert.deepStrictEqual(fs.readdirSync(this.tmpDir), ["a_b_c.json"], name);
        await elsewhere.delete(other);
      }
    });
  }

  @test
  async beautify() {
    await runWithInstanceStorage({}, async () => {
      const MockModel: any = class MockModel {};
      MockModel.Metadata = { Identifier: "Test/Beautified", PrimaryKey: ["uuid"], Subclasses: [] };
      const written = (store: FileStore, key: string) => {
        (store.getRepository(MockModel) as any).repository.storage.set(key, JSON.stringify({ uuid: key, name: "a" }));
        return fs.readFileSync(path.join(this.tmpDir, `${key}.json`), "utf-8");
      };
      // Written as the repository serialized it
      assert.strictEqual(written(this.store, "compact"), '{"uuid":"compact","name":"a"}');
      // Laid out with the `space` argument of JSON.stringify
      assert.strictEqual(
        written(createFileStore(this.tmpDir, { beautify: 2 }), "spaces"),
        '{\n  "uuid": "spaces",\n  "name": "a"\n}'
      );
      assert.strictEqual(
        written(createFileStore(this.tmpDir, { beautify: "\t" }), "tabs"),
        '{\n\t"uuid": "tabs",\n\t"name": "a"\n}'
      );
      // And read back the same
      assert.deepStrictEqual(JSON.parse((this.store.getRepository(MockModel) as any).repository.storage.get("tabs")), {
        uuid: "tabs",
        name: "a"
      });
    });
  }

  @test
  async symlinksDirectoriesAndWriteFailures() {
    await runWithInstanceStorage({}, async () => {
      const MockModel: any = class MockModel {};
      MockModel.Metadata = { Identifier: "Test/SymlinkModel", PrimaryKey: ["uuid"], Subclasses: [] };
      const storage = (this.store.getRepository(MockModel) as any).repository.storage;
      const folder = path.join(this.tmpDir, "sec");
      fs.mkdirSync(folder);
      const map = new (storage.constructor as any)({ folder });

      // Directory with .json extension is ignored by get()
      fs.mkdirSync(path.join(folder, "dir.json"));
      assert.strictEqual(map.get("dir"), undefined);

      // Symlink is ignored by get() and refused by set()
      if (process.platform !== "win32") {
        const target = path.join(this.tmpDir, "target.json");
        fs.writeFileSync(target, '{"ok":true}');
        fs.symlinkSync(target, path.join(folder, "sym.json"));
        assert.strictEqual(map.get("sym"), undefined);
        assert.throws(() => map.set("sym", '{"x":1}'), /Refusing to follow symbolic link/);
      }

      // Unexpected openSync error propagates from get()
      const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
      const openSpy = vi.spyOn(fsMutable, "openSync").mockImplementation(() => {
        throw eacces;
      });
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => map.get("any"),
          err => err === eacces
        );
      } finally {
        openSpy.mockRestore();
        syncBuiltinESMExports();
      }

      // Unexpected lstatSync error propagates from set()
      const lstatSpy = vi.spyOn(fsMutable, "lstatSync").mockImplementation(() => {
        throw eacces;
      });
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => map.set("any", "{}"),
          err => err === eacces
        );
      } finally {
        lstatSpy.mockRestore();
        syncBuiltinESMExports();
      }

      // Atomic rename failure cleans up temp file and rethrows
      const renameSpy = vi.spyOn(fsMutable, "renameSync").mockImplementation(() => {
        throw eacces;
      });
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => map.set("atomic", "{}"),
          err => err === eacces
        );
        assert.strictEqual(fs.readdirSync(folder).filter(f => f.endsWith(".tmp")).length, 0);
      } finally {
        renameSpy.mockRestore();
        syncBuiltinESMExports();
      }
    });
  }
}

export { FileBackedMapTest };
