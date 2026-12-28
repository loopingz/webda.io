import { MemoryBinaryFile, MemoryRepository, registerRepository, User } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Storage, StorageParameters } from "./storage.service.js";

const BUCKET = "webda-unit";

/**
 * The challenge protocol of the GCS Storage against a mocked bucket: an existing binary is attached only when the
 * client's challenge matches the stored one; a hash alone never attaches
 */
@suite
class StorageChallengeTest extends WebdaApplicationTest {
  binary: Storage;
  /**
   * Objects in the bucket: key -> metadata
   */
  objects: Map<string, any> = new Map();
  /**
   * What the bucket reports on an object (`size`, `md5Hash`): key -> fields
   */
  stats: Map<string, any> = new Map();
  /**
   * Generation of the objects, set by the first read: key -> generation
   */
  generations: Map<string, number> = new Map();
  /**
   * Called before an operation on an object, to run something at that moment
   */
  before: (operation: string, key: string) => Promise<void> | void = () => {};
  /**
   * Content saved: key -> content
   */
  contents: Map<string, string> = new Map();
  /**
   * Markers saved
   */
  saved: string[] = [];

  async beforeEach() {
    await super.beforeEach();
    this.objects = new Map();
    this.stats = new Map();
    this.contents = new Map();
    this.generations = new Map();
    this.before = () => {};
    this.saved = [];
    registerRepository(User as any, new MemoryRepository(User as any, ["uuid"]) as any);
    this.binary = this.registerService(
      new Storage("binary", new StorageParameters().load({ bucket: BUCKET, prefix: "unit" }))
    ).resolve();
    await this.binary.init();
    this.mockBucket();
  }

  /**
   * Mock the bucket with the objects of the test
   */
  mockBucket() {
    vi.spyOn(this.binary, "getStorageBucket").mockImplementation(
      () =>
        <any>{
          file: (key: string) => ({
            getMetadata: async () => {
              if (!this.objects.has(key)) {
                throw new Error("No such object");
              }
              return [
                {
                  generation: `${this.generations.get(key) ?? 1}`,
                  ...this.stats.get(key),
                  metadata: this.objects.get(key)
                }
              ];
            },
            name: key,
            exists: async () => {
              await this.before("exists", key);
              return [this.objects.has(key)];
            },
            copy: async (to: any, options?: any) => {
              await this.before("copy", key);
              if (options?.preconditionOpts?.ifGenerationMatch === 0 && this.objects.has(to.name)) {
                throw Object.assign(new Error("Precondition failed"), { code: 412 });
              }
              this.objects.set(to.name, this.objects.get(key));
              this.stats.set(to.name, this.stats.get(key));
            },
            save: async (content: string, options: any) => {
              await this.before("save", key);
              this.saved.push(key);
              this.contents.set(key, content);
              this.objects.set(key, options?.metadata?.metadata ?? {});
            },
            download: async () => {
              if (!this.contents.has(key)) {
                throw new Error("No such object");
              }
              return [Buffer.from(this.contents.get(key)!)];
            },
            delete: async (options?: any) => {
              await this.before("delete", key);
              if (options?.ifGenerationMatch && options.ifGenerationMatch !== `${this.generations.get(key) ?? 1}`) {
                throw Object.assign(new Error("Precondition failed"), { code: 412 });
              }
              this.objects.delete(key);
              this.contents.delete(key);
            },
            getSignedUrl: async () => ["https://signed.example/put"]
          }),
          getFiles: async ({ prefix }: { prefix: string }) => [
            [...this.objects.keys()].filter(name => name.startsWith(prefix)).map(name => ({ name }))
          ]
        }
    );
  }

  async afterEach() {
    vi.restoreAllMocks();
    await super.afterEach();
  }

  /**
   * @returns a file with its hashes and the info a client would announce
   */
  async file(content: string = "unit content") {
    const file = new MemoryBinaryFile(Buffer.from(content), { name: "u.txt" });
    await file.getHashes();
    return { file, info: file.toBinaryFileInfo() };
  }

  @test
  async rejectsMissingBinaryInformation() {
    await assert.rejects(() => this.binary._get({} as any), /no hash/);
    assert.throws(() => this.binary.getSignedUrlFromMap({} as any, 1000, undefined), /no hash/);
    await assert.rejects(() => this.binary.putRedirectUrl(new User(), "avatar"), /information is required/);
    for (const info of [{}, { hash: "abc" }, { challenge: "proof" }]) {
      await assert.rejects(() => this.binary.putRedirectUrl(new User(), "avatar", info as any), /hash and challenge/);
    }
    const context = await this.newContext({ hash: "", challenge: "" });
    await assert.rejects(
      () => this.binary.putRedirectUrl(new User(), "avatar", undefined, context),
      /hash and challenge/
    );
    const file = new MemoryBinaryFile(Buffer.from("unit"));
    vi.spyOn(file, "getHashes").mockResolvedValue(undefined);
    vi.spyOn(this.binary, "checkMap").mockImplementation(() => {});
    await assert.rejects(() => this.binary.store(new User(), "avatar", file), /no hash/);
  }

  @test
  async existingDataNeedsTheMatchingChallenge() {
    const { file, info } = await this.file();
    // The binary exists with the challenge its uploader sent as metadata
    this.objects.set(this.binary._getKey(file.hash, "data"), { proof: file.challenge });
    // A reader copying the hash with a wrong challenge: an upload URL, nothing attached
    const attacker = await User.create({ uuid: "gcs-attacker" } as any);
    const res = await this.binary.putRedirectUrl(attacker, "images", {
      ...info,
      challenge: "not-the-challenge"
    } as any);
    assert.strictEqual(res?.method, "PUT");
    assert.strictEqual((attacker as any).images, undefined);
    assert.strictEqual(((await User.ref("gcs-attacker").get()) as any).images, undefined);
    // Only the announcement is kept, outside of the folder of the hash: no usage marker for the attacker
    const announcement = `unit/_pending/${file.hash}/@Webda~2FUser_images_gcs-attacker`;
    assert.deepStrictEqual(this.saved, [announcement]);
    // Completing does not help: the stored proof is not the announced one
    await assert.rejects(
      () => this.binary.completeUpload(attacker, "images", file.hash),
      (err: any) => err.getResponseCode() === 400
    );
    assert.strictEqual(((await User.ref("gcs-attacker").get()) as any).images, undefined);
    // The matching challenge (proof of possession): attached, no upload
    const holder = await User.create({ uuid: "gcs-holder" } as any);
    assert.strictEqual(await this.binary.putRedirectUrl(holder, "images", info as any), undefined);
    assert.strictEqual(((await User.ref("gcs-holder").get()) as any).images.hash, file.hash);
    assert.deepStrictEqual(this.saved, [
      announcement,
      this.binary._getKey(file.hash, "@Webda~2FUser_images_gcs-holder")
    ]);
  }

  @test
  async legacyChallengeMetadataIsNoProof() {
    const { file, info } = await this.file("legacy");
    // Stored before the fix: a `challenge` metadata whose value every reader of the owner could see
    this.objects.set(this.binary._getKey(file.hash, "data"), { challenge: file.challenge });
    const user = await User.create({ uuid: "gcs-legacy" } as any);
    const res = await this.binary.putRedirectUrl(user, "images", info as any);
    assert.strictEqual(res?.method, "PUT", "an upload is required");
    assert.strictEqual(((await User.ref("gcs-legacy").get()) as any).images, undefined);
  }

  @test
  async announcingAHashAttachesNothing() {
    const { file, info } = await this.file("content the caller does not hold");
    const user = await User.create({ uuid: "gcs-announce" } as any);
    const images = async () => ((await User.ref("gcs-announce").get()) as any).images;
    const pending = `unit/_pending/${file.hash}/@Webda~2FUser_images_gcs-announce`;
    const code = (expected: number) => (err: any) => err.getResponseCode() === expected;
    const res = await this.binary.putRedirectUrl(user, "images", { ...info, challenge: "00" } as any);
    assert.strictEqual(res?.method, "PUT");
    assert.strictEqual((await images())?.hash, undefined);
    // The announcement is kept outside of the folder of the hash: it is not a usage of the content
    assert.deepStrictEqual(this.saved, [pending]);
    // Nothing to complete before the content is there
    await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), code(412));
    assert.ok(this.objects.has(pending));
    // The content arrives from someone who holds it: the announcement of another caller does not attach it
    this.objects.set(this.binary._getKey(file.hash, "data"), { proof: file.challenge });
    await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), code(400));
    assert.strictEqual((await images())?.hash, undefined);
    assert.ok(!this.objects.has(pending));
    await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), code(404));
    assert.deepStrictEqual(this.saved, [pending]);
  }

  @test
  async newContentIsAttachedOnceUploaded() {
    const { file, info } = await this.file("brand new");
    const user = await User.create({ uuid: "gcs-new" } as any);
    const images = async () => ((await User.ref("gcs-new").get()) as any).images;
    const res = await this.binary.putRedirectUrl(user, "images", {
      ...info,
      mimetype: undefined,
      metadata: { width: 1 }
    } as any);
    assert.strictEqual(res?.method, "PUT");
    assert.strictEqual(res.headers["Content-MD5"], Buffer.from(file.hash, "hex").toString("base64"));
    assert.strictEqual(res.headers["x-goog-meta-proof"], file.challenge);
    assert.strictEqual((await images())?.hash, undefined);
    // The client uploads with the signed request, which binds the hash and stores its proof, then completes
    const data = this.binary._getKey(file.hash, "data");
    this.objects.set(data, { proof: file.challenge });
    await this.binary.completeUpload(user, "images", file.hash.toUpperCase());
    const attached = await images();
    assert.deepStrictEqual(
      [attached.hash, attached.name, attached.mimetype, attached.metadata, attached.challenge],
      [file.hash, "u.txt", "application/octet-stream", { width: 1 }, undefined]
    );
    assert.deepStrictEqual(this.saved, [
      `unit/_pending/${file.hash}/@Webda~2FUser_images_gcs-new`,
      this.binary._getKey(file.hash, "@Webda~2FUser_images_gcs-new")
    ]);
    assert.ok(![...this.objects.keys()].some(key => key.includes("_pending")));
    // Completing again is a no-op
    await this.binary.completeUpload(await User.ref("gcs-new").get(), "images", file.hash);
    assert.strictEqual(this.saved.length, 2);
  }

  @test
  async uploadedContentMustMatchTheAnnouncement() {
    const { file, info } = await this.file("checked");
    const data = this.binary._getKey(file.hash, "data");
    const md5Hash = Buffer.from(file.hash, "hex").toString("base64");
    /**
     * @param uuid - user to create
     * @param stored - metadata of the uploaded object
     * @param announced - the announced information
     * @returns the completion
     */
    const complete = async (uuid: string, stored: any, announced: any = info) => {
      const user = await User.create({ uuid } as any);
      this.objects.delete(data);
      await this.binary.putRedirectUrl(user, "images", announced);
      this.objects.set(data, stored.metadata ?? {});
      this.stats.set(data, stored);
      await this.binary.completeUpload(user, "images", file.hash);
      return ((await User.ref(uuid).get()) as any).images;
    };
    const refused = (err: any) => err.getResponseCode() === 400;
    // The size and the hash the bucket reports are checked
    const attached = await complete(
      "gcs-ok",
      { size: "7", md5Hash, metadata: { proof: file.challenge } },
      { ...info, mimetype: "text/plain", metadata: undefined }
    );
    assert.deepStrictEqual(
      [attached.hash, attached.size, attached.mimetype, attached.metadata],
      [file.hash, 7, "text/plain", {}]
    );
    await User.ref("gcs-ok").delete();
    this.objects.clear();
    // An object with another content than the announced one is removed: nobody can use it
    await assert.rejects(() => complete("gcs-md5", { md5Hash: "AAAA", metadata: { proof: file.challenge } }), refused);
    assert.ok(!this.objects.has(data));
    // The right content announced by someone else stays for its uploader
    await assert.rejects(() => complete("gcs-noproof", { md5Hash }), refused);
    assert.ok(this.objects.has(data));
    this.binary.getParameters().maxUploadSize = 5;
    try {
      await assert.rejects(() => complete("gcs-big", { size: "7", metadata: { proof: file.challenge } }), refused);
      await assert.rejects(
        () => complete("gcs-nosize", { metadata: { proof: file.challenge } }, { ...info, size: undefined }),
        refused
      );
    } finally {
      this.binary.getParameters().maxUploadSize = undefined;
    }
    // An announcement without a readable description is no pending upload
    const user = await User.create({ uuid: "gcs-broken" } as any);
    this.contents.set(`unit/_pending/${file.hash}/@Webda~2FUser_images_gcs-broken`, "{");
    await assert.rejects(
      () => this.binary.completeUpload(user, "images", file.hash),
      (err: any) => err.getResponseCode() === 404
    );
    this.contents.set(`unit/_pending/${file.hash}/@Webda~2FUser_images_gcs-broken`, "{}");
    this.objects.set(data, { proof: undefined });
    await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), refused);
  }

  /**
   * An object over `maxUploadSize` is never attached, whatever the size announced and the order of the calls
   */
  @test
  async oversizedObjectIsNeverAttached() {
    const { file, info } = await this.file("larger than the limit");
    const data = this.binary._getKey(file.hash, "data");
    const user = await User.create({ uuid: "gcs-over" } as any);
    const images = async () => ((await User.ref("gcs-over").get()) as any).images;
    const refused = (err: any) => err.getResponseCode() === 400;
    const announce = () => this.binary.putRedirectUrl(user, "images", { ...info, size: 1 } as any);
    const upload = () => {
      this.objects.set(data, { proof: file.challenge });
      this.stats.set(data, { size: "21" });
    };
    this.binary.getParameters().maxUploadSize = 5;
    try {
      await announce();
      upload();
      await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), refused);
      assert.ok(!this.objects.has(data), "the refused object is removed");
      // Announced again: a new upload is asked for, nothing is attached
      assert.strictEqual((await announce())?.method, "PUT");
      // Uploaded again with the signed address, then announced instead of completed
      upload();
      await assert.rejects(announce, refused);
      assert.ok(!this.objects.has(data));
      assert.strictEqual((await images())?.hash, undefined);
      // The same content used by another object is refused too, but stays
      upload();
      const usage = this.binary._getKey(file.hash, "@Webda~2FUser_images_other");
      this.objects.set(usage, {});
      await assert.rejects(announce, refused);
      await assert.rejects(() => this.binary.completeUpload(user, "images", file.hash), refused);
      assert.ok(this.objects.has(data) && this.objects.has(usage));
    } finally {
      this.binary.getParameters().maxUploadSize = undefined;
    }
    // Without a limit it is attached with the size of the stored object, not the announced one
    await announce();
    const attached = await images();
    assert.deepStrictEqual([attached.hash, attached.size, attached.challenge], [file.hash, 21, undefined]);
  }

  /**
   * A content is removed only when no object uses it, whatever happens at the same time: an attached object always
   * has its data
   */
  @test
  async concurrentRemovalNeverLosesAnAttachedContent() {
    const { file, info } = await this.file("shared content");
    const data = this.binary._getKey(file.hash, "data");
    const images = async (uuid: string) => ((await User.ref(uuid).get()) as any).images;
    const refused = (err: any) => err.getResponseCode() === 400;
    const put = () => {
      this.objects.set(data, { proof: file.challenge });
      this.stats.set(data, { size: "14" });
    };
    const clean = () => assert.ok(![...this.objects.keys()].some(key => key.includes("_pending")), "nothing left");
    const other = await User.create({ uuid: "gcs-other" } as any);
    const announce = () => this.binary.putRedirectUrl(other, "images", { ...info, size: 1 } as any);
    vi.spyOn(this.binary, "putContent").mockImplementation(async () => {
      put();
      return undefined as any;
    });
    this.binary.getParameters().maxUploadSize = 5;
    try {
      // The server stores the content, a refusal removes it before its usage is written
      const holder = await User.create({ uuid: "gcs-store" } as any);
      let raced = 0;
      this.before = async (operation, key) => {
        if (operation === "save" && key.endsWith("gcs-store") && !raced++) await assert.rejects(announce, refused);
      };
      await this.binary.store(holder, "images", file);
      assert.strictEqual(raced, 1);
      assert.strictEqual((await images("gcs-store")).hash, file.hash);
      assert.ok(this.objects.has(data), "the attached content is there");
      clean();

      // The usage is written while the refusal removes the content: it is put back
      const usage = this.binary._getKey(file.hash, "@Webda~2FUser_images_late");
      for (const moment of ["copy", "delete"]) {
        this.objects.clear();
        put();
        this.before = (operation, key) => {
          if (operation === moment && key === data) this.objects.set(usage, {});
        };
        await assert.rejects(announce, refused);
        assert.deepStrictEqual([...this.objects.keys()].sort(), [usage, data].sort(), moment);
      }
      // Same with the content uploaded again meanwhile: the newer one stays
      this.objects.clear();
      put();
      this.before = (operation, key) => {
        if (operation === "delete" && key === data) {
          this.generations.set(data, 2);
          this.objects.set(usage, {});
        }
      };
      await assert.rejects(announce, refused);
      assert.deepStrictEqual([...this.objects.keys()].sort(), [usage, data].sort());
      // A copy that cannot be put back is kept, and the failure is not hidden
      this.generations.clear();
      this.objects.clear();
      put();
      this.before = (operation, key) => {
        if (operation === "delete" && key === data) this.objects.set(usage, {});
        if (operation === "copy" && key !== data) throw new Error("Backend unavailable");
      };
      await assert.rejects(announce, /Backend unavailable/);
      assert.ok([...this.objects.keys()].some(key => key.includes("_pending")));
      // Removed by someone else first: nothing to do
      this.objects.clear();
      this.before = () => {};
      await (this.binary as any).deleteUnusedData(file.hash);
      assert.strictEqual(this.objects.size, 0);
    } finally {
      this.binary.getParameters().maxUploadSize = undefined;
    }
    // The content disappears between its check and the usage: nothing is attached
    for (const [uuid, act] of [
      ["gcs-dedup", (user: any) => this.binary.putRedirectUrl(user, "images", info as any)],
      ["gcs-complete", (user: any) => this.binary.completeUpload(user, "images", file.hash)]
    ] as [string, (user: any) => Promise<any>][]) {
      const user = await User.create({ uuid } as any);
      this.objects.clear();
      this.before = () => {};
      if (uuid === "gcs-complete") await this.binary.putRedirectUrl(user, "images", info as any);
      put();
      this.before = (operation, key) => {
        if (operation === "save" && key === this.binary._getKey(file.hash, `@Webda~2FUser_images_${uuid}`)) {
          this.objects.delete(data);
        }
      };
      if (uuid === "gcs-dedup") {
        assert.strictEqual((await act(user))?.method, "PUT", "an upload is asked for");
      } else {
        await assert.rejects(
          () => act(user),
          (err: any) => err.getResponseCode() === 412
        );
      }
      assert.strictEqual((await images(uuid))?.hash, undefined, uuid);
    }
  }

  /**
   * Mock a bucket listing for the usage cleanup
   * @param markers - the marker names under the hash, with their `webdaModel` metadata
   * @param hash - the binary hash
   * @returns the keys removed
   */
  listed(hash: string, markers: Record<string, string | undefined>): string[] {
    const deleted: string[] = [];
    const keys = [this.binary._getKey(hash, "data"), ...Object.keys(markers).map(m => this.binary._getKey(hash, m))];
    vi.spyOn(this.binary, "getStorageBucket").mockImplementation(
      () =>
        <any>{
          file: (name: string) => ({
            name,
            getMetadata: async () => [{ generation: "1" }],
            copy: async () => {},
            delete: async () => {
              if (!name.includes("/_pending/")) deleted.push(name);
            }
          }),
          getFiles: async ({ prefix }) => [
            keys
              .filter(name => name.startsWith(prefix) && !deleted.includes(name))
              .map(name => ({
                name,
                getMetadata: async () => [{ metadata: { webdaModel: markers[name.split("/").pop()] } }],
                delete: async () => {
                  deleted.push(name);
                }
              }))
          ]
        }
    );
    return deleted;
  }

  /**
   * A legacy `<attribute>_<uuid>` marker is shared by every model with this uuid: removed only with its own model
   */
  @test
  async cleanUsageRemovesTheLegacyMarkerOfItsModelOnly() {
    const hash = "0123456789abcdef0123456789abcdef";
    let deleted = this.listed(hash, { "@Webda~2FPage_files_page": "Webda/Page", files_page: "Webda/Other" });
    await this.binary._cleanUsage(hash, "page", "files", "Webda/Page");
    assert.deepStrictEqual(deleted, [this.binary._getKey(hash, "@Webda~2FPage_files_page")]);
    deleted = this.listed(hash, { files_page: "Webda/Page" });
    await this.binary._cleanUsage(hash, "page", "files", "Webda/Page");
    assert.deepStrictEqual(deleted, [this.binary._getKey(hash, "files_page"), this.binary._getKey(hash, "data")]);
    // No legacy marker: the model marker and the unused data are removed
    deleted = this.listed(hash, { "@Webda~2FPage_files_page": "Webda/Page" });
    await this.binary._cleanUsage(hash, "page", "files", "Webda/Page");
    assert.deepStrictEqual(deleted, [
      this.binary._getKey(hash, "@Webda~2FPage_files_page"),
      this.binary._getKey(hash, "data")
    ]);
  }

  /**
   * Without the attribute or the model the exact marker is unknown: nothing is removed
   */
  @test
  async cleanUsageWithoutAttributeOrModelKeepsMarkers() {
    const hash = "0123456789abcdef0123456789abcdef";
    const deleted = this.listed(hash, { files_page: "Webda/Page" });
    const log = vi.spyOn(this.binary, "log");
    await this.binary._cleanUsage(hash, "page", undefined as any, "Webda/Page");
    await this.binary._cleanUsage(hash, "page", "files", undefined as any);
    assert.deepStrictEqual(deleted, []);
    assert.strictEqual(log.mock.calls.filter(c => c[0] === "WARN").length, 2);
  }
}
