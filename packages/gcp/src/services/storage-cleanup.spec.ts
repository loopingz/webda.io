import { MemoryBinaryFile, MemoryRepository, registerRepository, User } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { everyOrder, turn } from "../../test/interleave.js";
import { Storage, StorageParameters } from "./storage.service.js";

type Stored = { metadata: Record<string, string>; generation: number; metageneration: number };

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
  /** Status the next change of a metadata fails with */
  failSetMetadata?: number;

  async beforeEach() {
    await super.beforeEach();
    this.objects.clear();
    this.failSetMetadata = undefined;
    registerRepository(User as any, new MemoryRepository(User as any, ["uuid"]) as any);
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
      if (!stored) throw failure(404);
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
        return [{ metadata, generation: `${generation}`, metageneration: `${metageneration}` }];
      },
      setMetadata: async ({ metadata }: any, options: any) => {
        await turn();
        if (this.failSetMetadata) throw failure(this.failSetMetadata);
        const stored = get(options);
        Object.assign(stored, { metadata: { ...stored.metadata, ...metadata } });
        stored.metageneration++;
      },
      save: async (_content: string, options: any) => {
        await turn();
        this.put(name, options.metadata.metadata);
      },
      delete: async (options: any) => {
        await turn();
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
    const count = await everyOrder(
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
        assert.strictEqual(images?.hash, file.hash, order);
        assert.ok(this.objects.has(marker("new")) && !this.objects.has(marker("old")), order);
        // The client that is asked to upload again brings the content back
        assert.ok(this.objects.has(data) || results.at(-1)?.method === "PUT", `content lost with ${order}`);
        await User.ref("new").delete();
      }
    );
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
   * The usage of the attribute itself is removed while the same content is attached to it again
   */
  @test
  async usageRemovedDuringTheAttachmentIsWrittenAgain() {
    const { file, data, marker } = await this.file();
    const user = await User.create({ uuid: "same" } as any);
    const success = this.binary.uploadSuccess.bind(this.binary);
    vi.spyOn(this.binary, "uploadSuccess").mockImplementationOnce(async (...args) => {
      await success(...args);
      await this.binary._cleanUsage(file.hash, "same", "images", "Webda/User");
      assert.deepStrictEqual([...this.objects.keys()], []);
    });
    await this.binary.store(user, "images", file);
    assert.deepStrictEqual([...this.objects.keys()].sort(), [marker("same"), data].sort());
  }

  @test
  async failuresOfTheStorageAreNotHidden() {
    const { file, data, marker } = await this.file();
    this.put(data, { proof: file.challenge });
    const user = await User.create({ uuid: "failed" } as any);
    this.failSetMetadata = 503;
    await assert.rejects(() => this.binary.store(user, "images", file), /Status 503/);
    assert.strictEqual(((await User.ref("failed").get()) as any).images, undefined);
    // Another attachment changed the data first: that is enough
    this.failSetMetadata = 412;
    await this.binary.store(user, "images", file);
    this.failSetMetadata = undefined;
    // The removal reports a failure, except when the data is already gone
    const bucket = this.binary.getStorageBucket();
    const fail = (operation: string, code: number) =>
      vi.spyOn(this.binary, "getStorageBucket").mockImplementation(
        () =>
          <any>{
            getFiles: (bucket as any).getFiles,
            file: (name: string) => ({
              ...this.fakeFile(name),
              [operation]: async () => {
                throw failure(code);
              }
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
