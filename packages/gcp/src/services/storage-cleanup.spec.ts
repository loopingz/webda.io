import { MemoryBinaryFile, MemoryRepository, registerRepository, User } from "@webda/core";
import { everyOrder, takeTurns, turn, WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Storage, StorageParameters } from "./storage.service.js";

type Stored = { metadata: Record<string, string>; generation: number; metageneration: number; content?: string };

/**
 * Error of the storage API
 * @param code - the http status
 * @returns the error
 */
const failure = (code: number) => Object.assign(new Error(`Status ${code}`), { code });

/**
 * The removal of a content nothing uses against the objects that start to use it, in every order of the storage
 * operations
 */
@suite
class StorageCleanupTest extends WebdaApplicationTest {
  binary: Storage;
  objects: Map<string, Stored> = new Map();
  generation = 0;
  /** Status of a conditional request on a missing object */
  missing = 404;
  /** Status the changes of a metadata fail with */
  failSetMetadata?: number;

  async beforeEach() {
    await super.beforeEach();
    this.objects.clear();
    this.failSetMetadata = undefined;
    this.missing = 404;
    registerRepository(User as any, takeTurns(new MemoryRepository(User as any, ["uuid"])) as any);
    this.binary = this.registerService(
      new Storage("binary", new StorageParameters().load({ bucket: "webda-unit", prefix: "unit" }))
    ).resolve();
    await this.binary.init();
    vi.spyOn(this.binary, "getStorageBucket").mockImplementation(
      () =>
        <any>{
          file: (name: string) => this.fakeFile(name),
          getFiles: async ({ prefix }: { prefix: string }) => {
            await turn();
            return [[...this.objects.keys()].filter(k => k.startsWith(prefix)).map(k => this.fakeFile(k))];
          }
        }
    );
    vi.spyOn(this.binary, "putContent").mockImplementation(async (url: string, _body: any, options: any) => {
      await turn();
      this.put(url.split("webda-unit/")[1], options.metadata);
      return undefined as any;
    });
  }

  async afterEach() {
    vi.restoreAllMocks();
    await super.afterEach();
  }

  /**
   * Write an object
   * @param name - its key
   * @param metadata - its custom metadata
   */
  put(name: string, metadata: Record<string, string> = {}) {
    this.objects.set(name, { metadata, generation: ++this.generation, metageneration: 1 });
  }

  /**
   * @param name - the key
   * @returns a file of the fake bucket, with the preconditions of the API
   */
  fakeFile(name: string): any {
    const get = (options: any = {}) => {
      const stored = this.objects.get(name);
      if (!stored) throw failure(options.ifGenerationMatch === undefined ? 404 : this.missing);
      for (const [option, value] of [
        ["ifGenerationMatch", stored.generation],
        ["ifMetagenerationMatch", stored.metageneration]
      ] as const) {
        if (options[option] !== undefined && Number(options[option]) !== value) throw failure(412);
      }
      return stored;
    };
    return {
      name,
      exists: async () => {
        await turn();
        return [this.objects.has(name)];
      },
      getMetadata: async () => {
        await turn();
        const { metadata, generation, metageneration } = get();
        // A bucket always tells the size of an object
        return [{ size: "14", metadata, generation: `${generation}`, metageneration: `${metageneration}` }];
      },
      setMetadata: async ({ metadata }: any, options: any) => {
        await turn();
        if (this.failSetMetadata) throw failure(this.failSetMetadata);
        const stored = get(options);
        Object.assign(stored, { metadata: { ...stored.metadata, ...metadata } });
        stored.metageneration++;
      },
      save: async (content: string, options: any) => {
        await turn();
        this.put(name, options.metadata.metadata);
        this.objects.get(name).content = content;
      },
      download: async () => {
        await turn();
        return [Buffer.from(get().content)];
      },
      delete: async (options: any) => {
        await turn();
        if (options?.ignoreNotFound && !this.objects.has(name)) return;
        get(options);
        this.objects.delete(name);
      },
      getSignedUrl: async () => ["https://signed.example/put"]
    };
  }

  /**
   * @returns the file, and the keys of its data and of a usage marker
   */
  async file() {
    const file = new MemoryBinaryFile(Buffer.from("shared content"), { name: "u.txt" });
    await file.getHashes();
    return {
      file,
      data: this.binary._getKey(file.hash, "data"),
      marker: (uuid: string) => this.binary._getKey(file.hash, `@Webda~2FUser_images_${uuid}`)
    };
  }

  /**
   * Run an attachment and the removal of the last usage in every order
   * @param attach - the attachment to the user `new`
   * @returns the number of orders, and the results of the attachments
   */
  async race(attach: (user: any, file: MemoryBinaryFile) => Promise<any>) {
    const { file, data, marker } = await this.file();
    const results: any[] = [];
    let count = 0;
    // The status of a condition on a missing object is not documented
    for (this.missing of [404, 412]) {
      count += await everyOrder(
        async () => {
          this.objects.clear();
          this.put(data, { proof: file.challenge });
          this.put(marker("old"));
          const user = await User.create({ uuid: "new" } as any);
          return [
            async () => results.push(await attach(user, file)),
            () => this.binary._cleanUsage(file.hash, "old", "images", "Webda/User")
          ];
        },
        async order => {
          const images = ((await User.ref("new").get()) as any).images;
          // Attached at once, or by `completeUpload` after the upload that is asked for
          assert.strictEqual(images?.hash, results.at(-1)?.method === "PUT" ? undefined : file.hash, order);
          assert.ok(!images || this.objects.has(marker("new")), order);
          assert.ok(!this.objects.has(marker("old")), order);
          // The client that is asked to upload again brings the content back
          assert.ok(this.objects.has(data) || results.at(-1)?.method === "PUT", `content lost with ${order}`);
          await User.ref("new").delete();
        },
        3
      );
    }
    return { count, results };
  }

  @test
  async storeKeepsItsContent() {
    const { count } = await this.race((user, file) => this.binary.store(user, "images", file));
    assert.ok(count > 50, `${count} orders`);
  }

  @test
  async deduplicationKeepsItsContent() {
    const { count, results } = await this.race((user, file) =>
      this.binary.putRedirectUrl(user, "images", file.toBinaryFileInfo() as any)
    );
    assert.ok(count > 50, `${count} orders`);
    // Attached at once, or an upload is asked for when the content was removed first
    assert.ok(results.some(r => r === undefined) && results.some(r => r?.method === "PUT"));
  }

  /**
   * The same content is removed from an attribute and attached to it again: a linked content has its data and marker
   */
  @test
  async sameAttributeKeepsItsContent() {
    const { file, data, marker } = await this.file();
    for (const attach of [
      (user: any) => this.binary.store(user, "images", file),
      (user: any) => this.binary.putRedirectUrl(user, "images", file.toBinaryFileInfo() as any)
    ]) {
      const seen = new Set<string>();
      let result: any;
      const count = await everyOrder(
        async () => {
          this.objects.clear();
          this.put(data, { proof: file.challenge });
          this.put(marker("same"));
          await User.create({ uuid: "same", images: file.toBinaryFileInfo() } as any);
          const [first, second] = [await User.ref("same").get(), await User.ref("same").get()];
          return [
            async () => (result = await attach(first)),
            () => this.binary.delete(second as any, "images", undefined as any)
          ];
        },
        async order => {
          const linked = ((await User.ref("same").get()) as any).images?.hash === file.hash;
          seen.add(`${linked}`);
          if (linked) {
            assert.ok(this.objects.has(marker("same")), `marker lost with ${order}`);
            assert.ok(this.objects.has(data) || result?.method === "PUT", `content lost with ${order}`);
          } else {
            assert.ok(![...this.objects.keys()].some(k => k.includes("removal")), order);
          }
          await User.ref("same").delete();
        },
        3
      );
      assert.ok(count > 50, `${count} orders`);
      assert.deepStrictEqual([...seen].sort(), ["false", "true"]);
    }
  }

  /**
   * The marker of a removal keeps the content from the removal of another usage, and a failure keeps the usage
   */
  @test
  async linkedUsageIsNotRemoved() {
    const { file, data, marker } = await this.file();
    const user = await User.create({ uuid: "linked" } as any);
    await this.binary.store(user, "images", file);
    await this.binary._cleanUsage(file.hash, "linked", "images", "Webda/User");
    assert.deepStrictEqual([...this.objects.keys()].sort(), [marker("linked"), data].sort());
    // A usage of the former format is counted once, and removed with the link
    this.objects.delete(marker("linked"));
    this.put(this.binary._getKey(file.hash, "images_linked"), { webdaModel: "Webda/User" });
    await this.binary._cleanUsage(file.hash, "linked", "images", "Webda/User");
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 1);
    this.put(this.binary._getKey(file.hash, "images_linked"), { webdaModel: "Webda/User" });
    await this.binary.delete((await User.ref("linked").get()) as any, "images", undefined as any);
    assert.strictEqual(this.objects.size, 0);
    await this.binary.store(user, "images", file);
    const repository = User.getRepository() as any;
    const get = vi.spyOn(repository, "get").mockImplementation(async () => {
      assert.strictEqual(await this.binary.getUsageCount(file.hash), 1, "still used while the attribute is read");
      throw new Error("offline");
    });
    await assert.rejects(() => this.binary._cleanUsage(file.hash, "linked", "images", "Webda/User"), /offline/);
    get.mockRestore();
    assert.deepStrictEqual([...this.objects.keys()].sort(), [marker("linked"), data].sort());
  }

  /**
   * A linked content that is missing is not complete until it is uploaded again
   */
  @test
  async missingLinkedContentIsRepairedByAnUpload() {
    const { file, data } = await this.file();
    await this.binary.store((await User.create({ uuid: "repaired" } as any)) as any, "images", file);
    this.objects.delete(data);
    const user = (await User.ref("repaired").get()) as any;
    const complete = () => this.binary.completeUpload(user, "images", file.hash);
    const status = (expected: number) => (err: any) => err.getResponseCode() === expected;
    await assert.rejects(complete, status(404));
    const upload = await this.binary.putRedirectUrl(user, "images", file.toBinaryFileInfo() as any);
    assert.strictEqual(upload?.method, "PUT");
    await assert.rejects(complete, status(412));
    this.put(data, { proof: file.challenge });
    await complete();
    assert.strictEqual(((await User.ref("repaired").get()) as any).images.hash, file.hash);
    assert.ok(this.objects.has(data));
  }

  @test
  async failuresOfTheStorageAreNotHidden() {
    const { file, data, marker } = await this.file();
    this.put(data, { proof: file.challenge });
    const user = await User.create({ uuid: "failed" } as any);
    this.failSetMetadata = 503;
    await assert.rejects(() => this.binary.store(user, "images", file), /Status 503/);
    assert.strictEqual(((await User.ref("failed").get()) as any).images, undefined);
    // Another attachment changed the data first: that is enough while the data is there
    this.failSetMetadata = 412;
    await this.binary.store(user, "images", file);
    this.failSetMetadata = undefined;
    await User.ref("failed").delete();
    // The removal reports a failure, except when the data is already gone
    const bucket = this.binary.getStorageBucket();
    const fail = (operation: string, code: number) =>
      vi.spyOn(this.binary, "getStorageBucket").mockImplementation(
        () =>
          <any>{
            getFiles: (bucket as any).getFiles,
            file: (name: string) => ({
              ...this.fakeFile(name),
              ...(name === data && {
                [operation]: async () => {
                  throw failure(code);
                }
              })
            })
          }
      );
    for (const operation of ["getMetadata", "delete"]) {
      for (const code of [404, 503]) {
        this.objects.clear();
        this.put(data);
        this.put(marker("failed"));
        fail(operation, code);
        const clean = () => this.binary._cleanUsage(file.hash, "failed", "images", "Webda/User");
        await (code === 404 ? clean() : assert.rejects(clean, /Status 503/));
        assert.ok(!this.objects.has(marker("failed")));
      }
    }
  }
}
