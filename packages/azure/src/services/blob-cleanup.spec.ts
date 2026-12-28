import { suite, test } from "@webda/test";
import { MemoryBinaryFile, MemoryRepository, registerRepository, useDynamicService, useModel } from "@webda/core";
import { Readable } from "node:stream";
import { expect, vi } from "vitest";
import { addAzureModda, AzureTest } from "../../test/fixture.js";
import { everyOrder, takeTurns, turn } from "@webda/core/lib/test";
import { AzureBlobBinary, AzureBlobBinaryParameters } from "./blob.service.js";

/**
 * The removal of a content nothing uses against the objects that start to use it, in every order of the storage
 * operations
 */
@suite
class BlobCleanupTest extends AzureTest {
  blobs: Map<string, { body: Buffer; metadata: Record<string, string>; etag: string }> = new Map();
  version = 0;
  /** Status of a conditional request on a missing blob */
  missing = 404;
  /** Operation that fails, with its status */
  failing?: { operation: string; statusCode: number };

  async tweakApp(app) {
    await super.tweakApp(app);
    addAzureModda(app, "Test/Blob", AzureBlobBinary, AzureBlobBinaryParameters);
    Object.assign(app.getCurrentConfiguration().services, {
      Blob: {
        type: "Test/Blob",
        account: "test",
        container: "files",
        prefix: "tests",
        createContainer: false,
        models: { "WebdaTest/Task": ["images"] }
      }
    });
  }

  /**
   * @param key - the blob name
   * @returns a blob of the fake container, with the conditions of the API
   */
  fakeBlob(key: string): any {
    const operation = async (name: string, options?: any, missing = false) => {
      await turn();
      if (this.failing?.operation === name) throw this.failing;
      const stored = this.blobs.get(key);
      if (!stored && !missing) throw { statusCode: options?.conditions?.ifMatch ? this.missing : 404 };
      if (options?.conditions?.ifMatch && options.conditions.ifMatch !== stored?.etag) throw { statusCode: 412 };
      return stored!;
    };
    const put = (body: Buffer, metadata: any = {}) =>
      this.blobs.set(key, { body, metadata: { ...metadata }, etag: `${++this.version}` });
    return {
      url: `https://test.blob.core.windows.net/files/${key}`,
      download: async (_start: any, _count: any, options: any) => {
        const { body, etag } = await operation("download", options);
        return { readableStreamBody: Readable.from([body]), etag };
      },
      uploadStream: async (stream: Readable, _size, _concurrency, options: any) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const stored = await operation("uploadStream", undefined, true);
        if (options.conditions?.ifNoneMatch && stored) throw { statusCode: 412 };
        put(Buffer.concat(chunks), options.metadata);
        return {};
      },
      getProperties: async () => {
        const { body, metadata, etag } = await operation("getProperties");
        return { contentLength: body.length, metadata, etag };
      },
      setMetadata: async (metadata: any, options: any) => {
        put((await operation("setMetadata", options)).body, metadata);
      },
      delete: async (options: any) => {
        await operation("delete", options);
        this.blobs.delete(key);
      },
      deleteIfExists: async () => {
        await operation("deleteIfExists", undefined, true);
        this.blobs.delete(key);
      }
    };
  }

  /**
   * Service on the fake container
   * @returns the service, a file with the keys of its content and of a usage marker, and the attachments made
   */
  async setup() {
    const service = useDynamicService<AzureBlobBinary>("Blob") as any;
    this.failing = undefined;
    this.missing = 404;
    this.blobs.clear();
    vi.spyOn(service, "blob").mockImplementation((url: any) => this.fakeBlob(url.split("azure://files/")[1]));
    service.client = {
      getContainerClient: () => ({
        listBlobsFlat: async function* list({ prefix }) {
          await turn();
          for (const name of [...this.blobs.keys()]) if (name.startsWith(prefix)) yield { name };
        }.bind(this)
      })
    };
    vi.spyOn(service, "getSignedUrl").mockResolvedValue("https://test.blob.core.windows.net/upload");
    const file = new MemoryBinaryFile("shared content", { name: "file", mimetype: "text/plain" });
    await file.getHashes();
    const data = service._getKey(file.hash);
    const marker = (uuid: string) => service._getKey(file.hash, service.marker("WebdaTest/Task", "images", uuid));
    const attached = vi.spyOn(service, "uploadSuccess").mockResolvedValue(undefined);
    const owner = (uuid: string) => new (useModel("WebdaTest/Task"))({ uuid }) as any;
    return { service, file, data, marker, attached, owner };
  }

  async afterEach() {
    vi.restoreAllMocks();
    await super.afterEach();
  }

  @test async attachedContentIsNeverRemoved() {
    const { service, file, data, marker, attached, owner } = await this.setup();
    const info = { ...file.toBinaryFileInfo() };
    const attachments = [
      () => service.store(owner("new"), "images", file),
      () => service.putRedirectUrl(owner("new"), "images", info)
    ];
    // The status of a condition on a missing blob is not documented
    for (const [attach, missing] of attachments.flatMap(a => [[a, 404] as const, [a, 412] as const])) {
      this.missing = missing;
      let uploads = 0;
      const count = await everyOrder(
        async () => {
          this.blobs.clear();
          attached.mockClear();
          await service.store(owner("old"), "images", file);
          attached.mockClear();
          return [
            async () => ((await attach()) ? uploads++ : undefined),
            () => service._cleanUsage(file.hash, "old", "images", "WebdaTest/Task")
          ];
        },
        async order => {
          expect(this.blobs.has(marker("old")), order).toBe(false);
          if (attached.mock.calls.length) {
            expect(this.blobs.has(data) && this.blobs.has(marker("new")), `content lost with ${order}`).toBe(true);
            expect(this.blobs.get(data)!.metadata.webdaproof).toBe(file.challenge);
          }
        },
        3
      );
      expect(count).toBeGreaterThan(20);
      // Only a client that announced the content is asked to send it again
      expect(uploads > 0).toBe(attach === attachments[1]);
    }
  }

  /**
   * @returns the setup with a stored task, whose repository waits for the turn of the current task
   */
  async stored() {
    const setup = await this.setup();
    setup.attached.mockRestore();
    const Task = useModel("WebdaTest/Task") as any;
    const repository = takeTurns(new MemoryRepository(Task, ["uuid"]));
    registerRepository(Task, repository as any);
    const get = async () => (await Task.ref("same").get()) as any;
    const create = async () => {
      this.blobs.clear();
      await Task.create({ uuid: "same" });
      await setup.service.store(await get(), "images", setup.file);
    };
    return { ...setup, Task, repository, get, create };
  }

  /**
   * The same content is removed from an attribute and attached to it again, in every order: a linked content has its
   * data and marker
   * @param kind - the attachment
   */
  async sameAttribute(kind: "store" | "putRedirectUrl") {
    const { service, file, data, marker, Task, get, create } = await this.stored();
    const seen = new Set<boolean>();
    const count = await everyOrder(
      async () => {
        await create();
        const [first, second] = [await get(), await get()];
        return [
          () =>
            kind === "store"
              ? service.store(first, "images", file)
              : service.putRedirectUrl(first, "images", { ...file.toBinaryFileInfo() }),
          () => service.delete(second, "images", undefined)
        ];
      },
      async order => {
        const linked = (await get()).images?.hash === file.hash;
        seen.add(linked);
        if (linked) {
          expect(this.blobs.has(data) && this.blobs.has(marker("same")), `content lost with ${order}`).toBe(true);
        }
        expect([...this.blobs.keys()].some(key => key.includes("removal"))).toBe(false);
        await Task.ref("same").delete();
      },
      3
    );
    expect(count).toBeGreaterThan(50);
    expect([...seen].sort()).toEqual([false, true]);
  }

  @test async sameAttributeKeepsItsContent() {
    await this.sameAttribute("store");
  }

  @test async sameAttributeKeepsItsDeduplicatedContent() {
    await this.sameAttribute("putRedirectUrl");
  }

  @test async usageIsKeptWhenTheAttributeCannotBeRead() {
    const { service, file, data, marker, repository, create } = await this.stored();
    await create();
    const get = vi.spyOn(repository as any, "get").mockRejectedValue(new Error("offline"));
    await expect(service._cleanUsage(file.hash, "same", "images", "WebdaTest/Task")).rejects.toThrow("offline");
    get.mockRestore();
    expect([...this.blobs.keys()].sort()).toEqual([marker("same"), data].sort());
  }

  /**
   * A linked content that is missing is stored by the upload of its client
   */
  @test async uploadRepairsALinkedContent() {
    const { service, file, data, marker, owner } = await this.setup();
    const linked = vi.spyOn(service, "isLinked").mockReturnValue(true);
    const task = owner("repair");
    const info = file.toBinaryFileInfo();
    await service.putRedirectUrl(task, "images", { ...info });
    const { stagingKey } = JSON.parse(this.blobs.get(service.pendingKey(task, "images", file.hash))!.body.toString());
    this.blobs.set(stagingKey, { body: Buffer.from("shared content"), metadata: {}, etag: "staged" });
    await service.completeUpload(task, "images", file.hash);
    expect(this.blobs.get(data)?.body.toString()).toBe("shared content");
    expect([...this.blobs.keys()].sort()).toEqual([marker("repair"), data].sort());
    // Nothing is pending anymore: complete again does nothing
    await service.completeUpload(task, "images", file.hash);
    expect(linked).toHaveBeenCalledTimes(2);
  }

  @test async storageFailuresAreNotHidden() {
    const { service, file, data, marker, attached, owner } = await this.setup();
    await service.store(owner("old"), "images", file);
    attached.mockClear();
    this.failing = { operation: "setMetadata", statusCode: 503 };
    await expect(service.store(owner("new"), "images", file)).rejects.toMatchObject({ statusCode: 503 });
    expect(attached).not.toHaveBeenCalled();
    // Another attachment changed the content first: that is enough
    this.failing = { operation: "setMetadata", statusCode: 412 };
    await service.store(owner("new"), "images", file);
    expect(attached).toHaveBeenCalledTimes(1);
    this.failing = undefined;
    await service._cleanUsage(file.hash, "new", "images", "WebdaTest/Task");
    this.failing = { operation: "delete", statusCode: 503 };
    const clean = () => service._cleanUsage(file.hash, "old", "images", "WebdaTest/Task");
    await expect(clean()).rejects.toMatchObject({ statusCode: 503 });
    expect(this.blobs.has(data) && !this.blobs.has(marker("old"))).toBe(true);
    // Already removed by another request
    for (const statusCode of [404, 412]) {
      this.failing = { operation: "delete", statusCode };
      await clean();
    }
    this.failing = undefined;
    await clean();
    await clean();
    expect(this.blobs.size).toBe(0);
  }
}
