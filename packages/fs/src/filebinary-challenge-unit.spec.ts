import fsMutable from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import {
  Binaries,
  Binary,
  BinaryMap,
  MemoryBinaryFile,
  MemoryRepository,
  registerRepository,
  User,
  WebContext,
  WebdaError
} from "@webda/core";
import { everyOrder, takeTurns, TestApplication, WebdaApplicationTest } from "@webda/core/lib/test";
import { toPublicChunk, useApplication } from "@webda/core";
import { vi } from "vitest";
import { FileBinary } from "./filebinary.service.js";

/**
 * A user with binary attributes
 */
class ImageUser extends User {
  images: Binaries;
  profile: Binary;
}

const FOLDER = path.join(os.tmpdir(), `webda-fs-challenge-${process.pid}`);

/**
 * The challenge/upload protocol of FileBinary: a binary is attached to an object only once its content is proven,
 * by a matching challenge (proof of possession of an existing binary) or by the upload itself
 */
@suite
class FileBinaryChallengeTest extends WebdaApplicationTest {
  binary: FileBinary;

  getTestConfiguration() {
    return {
      services: {
        // Declared first: the CryptoService keys live in the Registry, which must be initialized before it
        Registry: { type: "Webda/MemoryStore" },
        CryptoService: { type: "Webda/CryptoService", autoCreate: true }
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("WebdaDemo/ImageUser", ImageUser, {
      Identifier: "WebdaDemo/ImageUser",
      Ancestors: [],
      Subclasses: [],
      Relations: {
        behaviors: [
          { attribute: "images", behavior: "Webda/BinariesImpl" },
          { attribute: "profile", behavior: "Webda/Binary" }
        ]
      },
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: "ImageUsers",
      Reflection: {}
    } as any);
    ImageUser.registerSerializer(true, "WebdaDemo/ImageUser");
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    // The service under test comes from the sources, not from the compiled module
    this.binary = await this.addService(
      FileBinary,
      { folder: FOLDER, url: "/binary/", models: { "*": ["*"] } },
      "binary"
    );
  }

  async beforeEach() {
    await super.beforeEach();
    fs.rmSync(FOLDER, { recursive: true, force: true });
    fs.mkdirSync(FOLDER, { recursive: true });
    registerRepository(ImageUser as any, new MemoryRepository(ImageUser as any, ["uuid"]) as any);
  }

  async afterEach() {
    fs.rmSync(FOLDER, { recursive: true, force: true });
    await super.afterEach();
  }

  /**
   * @param content - the binary content
   * @returns its hash and challenge
   */
  hashes(content: string): Promise<{ hash: string; challenge: string }> {
    return new MemoryBinaryFile(Buffer.from(content)).getHashes();
  }

  /**
   * @param uuid - the object uuid
   * @returns the stored images
   */
  async images(uuid: string): Promise<any[]> {
    return ((await ImageUser.ref(uuid).get()) as any).images ?? [];
  }

  /**
   * Store a binary on a user the way the server does
   * @param content - the content
   * @returns the user and the hash
   */
  async storedFor(content: string): Promise<{ user: ImageUser; hash: string }> {
    const user = await ImageUser.create({ displayName: "victim" } as any);
    await this.binary.store(user, "images", new MemoryBinaryFile(Buffer.from(content), { name: "v.txt" }));
    return { user, hash: (await this.hashes(content)).hash };
  }

  /**
   * Without `url` no download or upload route is registered: downloads stream through the attribute route instead
   * of redirecting to `undefined/download/...`, and a challenge needing an upload answers 404
   */
  @test
  async withoutUrlNoRedirect() {
    const { user, hash } = await this.storedFor("served without url");
    const ctx = await this.newContext();
    const map: any = { hash, mimetype: "text/plain" };
    assert.match(await this.binary.getRedirectUrlFromObject(map, ctx), /\/download\/data\//);
    const url = this.binary.getParameters().url;
    this.binary.getParameters().url = undefined;
    try {
      assert.strictEqual(await this.binary.getRedirectUrlFromObject(map, ctx), null);
      const unknown = await this.hashes("never uploaded");
      await assert.rejects(
        () => this.binary.putRedirectUrl(user, "images", { ...unknown, size: 14 } as any, ctx),
        WebdaError.NotFound
      );
      assert.ok(!fs.existsSync(this.binary._getPath(unknown.hash)), "no pending upload folder");
      // A proven challenge needs no upload: it still attaches
      const { challenge } = await this.hashes("served without url");
      assert.strictEqual(
        await this.binary.putRedirectUrl(user, "profile", { hash, challenge, size: 18 } as any, ctx),
        undefined
      );
    } finally {
      this.binary.getParameters().url = url;
    }
  }

  @test
  async challengeAttachesOnlyProvenContent() {
    const { hash } = await this.storedFor("the victim's private file");
    const attacker = await ImageUser.create({ displayName: "attacker" } as any);
    const ctx = await this.newContext();
    // The hash is visible to anyone who can read the owner; a made-up challenge proves nothing
    const info: any = { hash, challenge: "not-the-challenge", size: 25, name: "mine.txt", mimetype: "text/plain" };
    const res = await this.binary.putRedirectUrl(attacker, "images", info, ctx);
    assert.ok(res?.url, "the content has to be uploaded");
    assert.deepStrictEqual(await this.images(attacker.getUUID()), [], "nothing attached without proof");
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    // The real challenge (md5 of "WEBDA" + content) proves possession: attached, no upload needed
    const { challenge } = await this.hashes("the victim's private file");
    const done = await this.binary.putRedirectUrl(attacker, "images", { ...info, challenge }, ctx);
    assert.strictEqual(done, undefined);
    const images = await this.images(attacker.getUUID());
    assert.strictEqual(images.length, 1);
    assert.strictEqual(images[0].hash, hash);
    assert.strictEqual(images[0].name, "mine.txt");
    assert.strictEqual(await this.binary.getUsageCount(hash), 2);
  }

  /**
   * The challenge is the proof of possession: it is never sent to clients nor persisted on the object, so a reader
   * of the owner's object cannot copy `{hash, challenge}` to attach the binary
   */
  @test
  async challengeIsNeverVisibleToReaders() {
    const { user, hash } = await this.storedFor("the victim's private file");
    const stored: any = await ImageUser.ref(user.getUUID()).get();
    assert.strictEqual(stored.images[0].challenge, undefined, "not persisted");
    for (const output of [JSON.parse(JSON.stringify(stored)), toPublicChunk(stored) as any]) {
      assert.strictEqual(output.images[0].hash, hash);
      assert.strictEqual(output.images[0].challenge, undefined, "not output");
      assert.ok(!JSON.stringify(output).includes("challenge"));
    }
    // Copying what a reader sees does not attach
    const attacker = await ImageUser.create({ displayName: "attacker" } as any);
    const copied: any = (toPublicChunk(stored) as any).images[0];
    const res = await this.binary.putRedirectUrl(attacker, "images", copied, await this.newContext());
    assert.ok(res?.url);
    assert.deepStrictEqual(await this.images(attacker.getUUID()), []);
  }

  /**
   * Maps persisted before the fix carry a challenge: it is dropped on load, absent from the schema, and the legacy
   * `_<challenge>` markers are no proof any more (the holder uploads once; a leaked value attaches nothing)
   */
  @test
  async legacyChallengesAreNeitherLoadedNorProofs() {
    const { user, hash } = await this.storedFor("legacy content");
    const { challenge } = await this.hashes("legacy content");
    // A pre-fix row: the challenge persisted on the map, the legacy `_<challenge>` marker in the folder (no vproof_)
    await ImageUser.ref(user.getUUID()).patch({
      images: [{ hash, challenge, size: 14, name: "l.txt", mimetype: "text/plain" }]
    } as any);
    fs.unlinkSync(this.binary._getPath(hash, `vproof_${challenge}`));
    this.binary._touch(this.binary._getPath(hash, `_${challenge}`));
    assert.strictEqual(await this.binary.getUsageCount(hash), 1, "legacy markers do not count as usages");
    const loaded: any = await ImageUser.ref(user.getUUID()).get();
    // Hydrated the way a compiled model does it: the stored info goes through BinaryMap.set (BinariesItem, Binary)
    const map = new BinaryMap(this.binary, loaded.images[0]);
    assert.strictEqual(map.challenge, undefined, "dropped on load");
    assert.strictEqual(map.hash, hash);
    assert.ok(!JSON.stringify(map).includes(challenge));
    assert.ok(!JSON.stringify(map).includes("challenge"));
    // The single-binary behavior too
    const single = new Binary();
    single.set({ hash, challenge, size: 14, name: "l.txt", mimetype: "text/plain" } as any);
    assert.strictEqual(single.challenge, undefined);
    assert.ok(!JSON.stringify(single).includes("challenge"));
    // The generated schema of the binary information carries no challenge
    const schema: any = useApplication().getSchema("Webda/BinaryFile");
    assert.ok(schema, "schema exists");
    assert.strictEqual(schema.properties?.challenge, undefined);
    assert.ok(!(schema.required ?? []).includes("challenge"));
    // A leaked legacy challenge attaches nothing: the legacy marker is not a proof
    const attacker = await ImageUser.create({ displayName: "attacker" } as any);
    const res = await this.binary.putRedirectUrl(
      attacker,
      "images",
      { hash, challenge, size: 14, name: "l.txt", mimetype: "text/plain" } as any,
      await this.newContext()
    );
    assert.ok(res?.url, "an upload is required");
    assert.deepStrictEqual(await this.images(attacker.getUUID()), []);
    // Once uploaded again (post-fix proof), the holder dedupes
    const upload = await this.newContext("legacy content");
    upload.setParameters({ hash, token: res.url.split("token=")[1] });
    await this.binary.storeBinary(upload);
    assert.strictEqual((await this.images(attacker.getUUID())).length, 1);
    const holder = await ImageUser.create({ displayName: "holder" } as any);
    assert.strictEqual(
      await this.binary.putRedirectUrl(
        holder,
        "images",
        { hash, challenge, size: 14, name: "h.txt", mimetype: "text/plain" } as any,
        await this.newContext()
      ),
      undefined
    );
    assert.strictEqual(await this.binary.getUsageCount(hash), 3);
  }

  /**
   * Usage marker names come from the model id, attribute and key: a key with path segments stays in the hash folder
   */
  @test
  async usageMarkersStayInTheHashFolder() {
    const user = await ImageUser.create({ uuid: "../../escape", displayName: "evil" } as any);
    const content = "marker content";
    await this.binary.store(user, "images", new MemoryBinaryFile(Buffer.from(content), { name: "m.txt" }));
    const { hash } = await this.hashes(content);
    const folder = this.binary._getPath(hash);
    const files = fs.readdirSync(folder);
    assert.strictEqual(files.length, 3, files.join(","));
    assert.ok(
      files.every(f => !f.includes("/")),
      files.join(",")
    );
    assert.ok(!fs.existsSync(path.join(FOLDER, "escape")) && !fs.existsSync(path.join(FOLDER, "..", "escape")));
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    // And cleanup finds them
    await this.binary.delete(user as any, "images", 0);
    assert.strictEqual(await this.binary.getUsageCount(hash), 0);
  }

  @test
  async uploadAttachesAfterTheContentIsStored() {
    const user = await ImageUser.create({ displayName: "uploader" } as any);
    const ctx = await this.newContext();
    const content = `fresh content ${Date.now()}`;
    const { hash, challenge } = await this.hashes(content);
    const info: any = { hash, challenge, size: content.length, name: "fresh.txt", mimetype: "text/plain" };
    const res = await this.binary.putRedirectUrl(user, "images", info, ctx);
    assert.ok(res?.url);
    assert.deepStrictEqual(await this.images(user.getUUID()), [], "nothing attached before the upload");
    const token = res.url.split("token=")[1];
    // Other content under the same token: refused, nothing attached
    const wrong = await this.newContext("other content");
    wrong.setParameters({ hash, token });
    await assert.rejects(
      () => this.binary.storeBinary(wrong),
      (err: WebdaError.HttpError) => err.getResponseCode() === 400
    );
    assert.deepStrictEqual(await this.images(user.getUUID()), []);
    // The announced content: stored and attached with the announced info
    const upload = await this.newContext(content);
    upload.setParameters({ hash, token });
    await this.binary.storeBinary(upload);
    const images = await this.images(user.getUUID());
    assert.strictEqual(images.length, 1);
    assert.strictEqual(images[0].hash, hash);
    assert.strictEqual(images[0].name, "fresh.txt");
    assert.strictEqual(fs.readFileSync(this.binary._getPath(hash, "data")).toString(), content);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    // A second upload with the same token attaches nothing twice
    const again = await this.newContext(content);
    again.setParameters({ hash, token });
    await this.binary.storeBinary(again);
    assert.strictEqual((await this.images(user.getUUID())).length, 1);
    // A second challenge with the proof is done at once
    assert.strictEqual(await this.binary.putRedirectUrl(user, "images", info, ctx), undefined);
  }

  @test
  async uploadDoesNotOverwriteASymlinkCreatedByARace() {
    if (process.platform === "win32") return;
    const user = await ImageUser.create({ displayName: "uploader" } as any);
    const content = "symlink upload content";
    const { hash, challenge } = await this.hashes(content);
    const res = await this.binary.putRedirectUrl(
      user,
      "images",
      {
        hash,
        challenge,
        size: content.length,
        name: "content.txt"
      } as any,
      await this.newContext()
    );
    const target = path.join(FOLDER, "target");
    fs.writeFileSync(target, "keep");
    const dataPath = this.binary._getPath(hash, "data");
    const write = fs.writeFileSync;
    let raced = false;
    const stub = vi.spyOn(fsMutable, "writeFileSync").mockImplementation((file, data, options) => {
      if (file === dataPath && !raced) {
        raced = true;
        fs.symlinkSync(target, dataPath);
      }
      return write(file, data, options);
    });
    syncBuiltinESMExports();
    const upload = await this.newContext(content);
    upload.setParameters({ hash, token: res!.url.split("token=")[1] });
    try {
      await this.binary.storeBinary(upload);
    } finally {
      stub.mockRestore();
      syncBuiltinESMExports();
    }
    assert.ok(raced);
    assert.strictEqual(fs.readFileSync(target, "utf8"), "keep");
  }

  @test
  async uploadPropagatesUnexpectedWriteFailures() {
    const user = await ImageUser.create({ displayName: "uploader" } as any);
    const content = "write failure content";
    const { hash, challenge } = await this.hashes(content);
    const res = await this.binary.putRedirectUrl(
      user,
      "images",
      {
        hash,
        challenge,
        size: content.length,
        name: "content.txt"
      } as any,
      await this.newContext()
    );
    const dataPath = this.binary._getPath(hash, "data");
    const write = fsMutable.writeFileSync;
    const failure = Object.assign(new Error("read-only filesystem"), { code: "EROFS" });
    const stub = vi.spyOn(fsMutable, "writeFileSync").mockImplementation((file, data, options) => {
      if (file === dataPath) throw failure;
      return write(file, data, options);
    });
    syncBuiltinESMExports();
    try {
      const upload = await this.newContext(content);
      upload.setParameters({ hash, token: res!.url.split("token=")[1] });
      await assert.rejects(
        () => this.binary.storeBinary(upload),
        err => err === failure
      );
      assert.deepStrictEqual(await this.images(user.getUUID()), []);
    } finally {
      stub.mockRestore();
      syncBuiltinESMExports();
    }
  }

  /**
   * The last usage of a content is removed while another object is attaching it: an attached object has its data
   */
  @test
  async contentRemovedDuringTheAttachmentStays() {
    const content = "content attached twice";
    const { hash, challenge } = await this.hashes(content);
    const data = this.binary._getPath(hash, "data");
    const other = await ImageUser.create({ displayName: "other" } as any);
    let removed = 0;
    const removeOther = async () => {
      await this.binary.store(other, "images", new MemoryBinaryFile(Buffer.from(content), { name: "o.txt" }));
      await this.binary.delete(await ImageUser.ref(other.getUUID()).get(), "images", 0);
      removed++;
    };
    // An upload, while the object of its token is loaded
    const uploader = await ImageUser.create({ displayName: "uploader" } as any);
    const info: any = { hash, challenge, size: content.length, name: "c.txt", mimetype: "text/plain" };
    const res = await this.binary.putRedirectUrl(uploader, "images", info, await this.newContext());
    const upload = await this.newContext(content);
    upload.setParameters({ hash, token: res!.url.split("token=")[1] });
    const ref = ImageUser.ref.bind(ImageUser) as any;
    const refs = vi.spyOn(ImageUser as any, "ref").mockImplementationOnce((uuid: any) => ({
      get: async () => {
        await removeOther();
        return ref(uuid).get();
      }
    }));
    try {
      await this.binary.storeBinary(upload);
    } finally {
      refs.mockRestore();
    }
    assert.strictEqual(removed, 1);
    assert.strictEqual((await this.images(uploader.getUUID()))[0].hash, hash);
    assert.strictEqual(fs.readFileSync(data, "utf8"), content);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    // Still linked: nothing is removed
    await this.binary._cleanUsage(hash, uploader.getUUID(), "images", "WebdaDemo/ImageUser");
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    await this.binary.delete(await ImageUser.ref(uploader.getUUID()).get(), "images", 0);
    assert.ok(!fs.existsSync(data));

    // A file of the server, while it is written
    const holder = await ImageUser.create({ displayName: "holder" } as any);
    const file = new MemoryBinaryFile(Buffer.from(content), { name: "h.txt" });
    await file.getHashes();
    file.get = async () =>
      Readable.from(
        (async function* read() {
          yield Buffer.from(content);
          // Read a first time for its hash, before the folder exists
          if (!fs.existsSync(path.dirname(data))) return;
          while (!fs.existsSync(data)) await new Promise(resolve => setImmediate(resolve));
          await removeOther();
        })()
      );
    await this.binary.store(holder, "images", file);
    assert.strictEqual(removed, 2);
    assert.strictEqual((await this.images(holder.getUUID()))[0].hash, hash);
    assert.strictEqual(fs.readFileSync(data, "utf8"), content);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
  }

  /**
   * The same content is removed from an attribute and attached to it again: a linked content has its data and marker
   */
  @test
  async sameAttributeKeepsItsContent() {
    const content = "content attached again";
    const { hash, challenge } = await this.hashes(content);
    const data = this.binary._getPath(hash, "data");
    const repository = ImageUser.getRepository() as any;
    const original = { get: repository.get, patch: repository.patch, update: repository.update };
    takeTurns(repository);
    const file = () => new MemoryBinaryFile(Buffer.from(content), { name: "s.txt", mimetype: "text/plain" });
    const info: any = { hash, challenge, size: content.length, name: "s.txt", mimetype: "text/plain" };
    const upload = async (user: any) => {
      const token = await this.binary.getToken(hash, "PUT", 60, {
        model: "WebdaDemo/ImageUser",
        uuid: user.getUUID(),
        attribute: "images",
        info: { name: "s.txt", size: content.length, mimetype: "text/plain" }
      });
      const ctx = await this.newContext(content);
      ctx.setParameters({ hash, token });
      fs.mkdirSync(path.dirname(data), { recursive: true });
      await this.binary.storeBinary(ctx);
    };
    try {
      for (const attach of [
        (user: any) => this.binary.store(user, "images", file()),
        async (user: any) => this.binary.putRedirectUrl(user, "images", info, await this.newContext()),
        upload
      ]) {
        const seen = new Set<boolean>();
        const count = await everyOrder(
          async () => {
            await ImageUser.create({ uuid: "same", displayName: "same" } as any);
            const get = () => ImageUser.ref("same").get();
            await this.binary.store(await get(), "images", file());
            const [first, second] = [await get(), await get()];
            return [() => attach(first), () => this.binary.delete(second, "images", 0)];
          },
          async order => {
            const linked = (await this.images("same")).length > 0;
            seen.add(linked);
            assert.strictEqual(fs.existsSync(data) || !linked, true, `content lost with ${order}`);
            if (linked) {
              assert.strictEqual(fs.readFileSync(data, "utf8"), content);
              assert.strictEqual(await this.binary.getUsageCount(hash), 1, order);
            }
            await ImageUser.ref("same").delete();
            fs.rmSync(path.dirname(data), { recursive: true, force: true });
          },
          3
        );
        assert.ok(count > 20, `${count} orders`);
        assert.ok(seen.has(true));
      }
      // A proof without its content attaches nothing
      const user = await ImageUser.create({ uuid: "proof", displayName: "proof" } as any);
      await this.binary.store(user, "images", file());
      await user.patch({ images: [] } as any);
      fs.rmSync(data);
      const res = await this.binary.putRedirectUrl(user, "images", info, await this.newContext());
      assert.strictEqual(res?.method, "PUT");
      assert.deepStrictEqual(await this.images("proof"), []);
    } finally {
      Object.assign(repository, original);
    }
  }

  /**
   * A file that cannot be written is used by no object
   */
  @test
  async failedWriteLeavesNoUsage() {
    const content = "content that cannot be read";
    const { hash } = await this.hashes(content);
    const user = await ImageUser.create({ displayName: "holder" } as any);
    const file = new MemoryBinaryFile(Buffer.from(content), { name: "h.txt" });
    await file.getHashes();
    const hashes = vi.spyOn(this.binary as any, "verifiedHashes").mockResolvedValue(await this.hashes(content));
    file.get = async () => {
      throw new Error("unreadable");
    };
    try {
      await assert.rejects(() => this.binary.store(user, "images", file), /unreadable/);
    } finally {
      hashes.mockRestore();
    }
    assert.strictEqual(await this.binary.getUsageCount(hash), 0);
    assert.deepStrictEqual(await this.images(user.getUUID()), []);
  }

  /**
   * The upload itself attaches (storeBinary): completing resolves once the hash is linked, 412 before
   */
  @test
  async completeResolvesOnlyAfterTheUpload() {
    const content = `complete content ${Date.now()}`;
    const { hash } = await this.hashes(content);
    for (const attribute of ["images", "profile"]) {
      const user = await ImageUser.create({ displayName: "completer" } as any);
      const info: any = { hash, challenge: "unknown", size: content.length, name: "c.txt", mimetype: "text/plain" };
      const res = await this.binary.putRedirectUrl(user, attribute, info, await this.newContext());
      assert.ok(res?.url);
      await assert.rejects(
        () => this.binary.completeUpload(user as any, attribute, hash),
        (err: WebdaError.HttpError) => err.getResponseCode() === 412
      );
      const upload = await this.newContext(content);
      upload.setParameters({ hash, token: res.url.split("token=")[1] });
      await this.binary.storeBinary(upload);
      const stored: any = await ImageUser.ref(user.getUUID()).get();
      await this.binary.completeUpload(stored, attribute, hash);
    }
  }

  @test
  async downloadTokensAreNotUploadTokens() {
    const { hash } = await this.storedFor("downloadable");
    // An upload token does not download
    const putToken = await this.binary.getToken(hash, "PUT");
    const download: WebContext = await this.newContext();
    download.setParameters({ hash, token: putToken });
    await assert.rejects(() => this.binary.downloadBinaryLink(download), WebdaError.Forbidden);
    // A download token does not upload
    const getToken = await this.binary.getToken(hash, "GET");
    const upload = await this.newContext("downloadable");
    upload.setParameters({ hash, token: getToken });
    await assert.rejects(() => this.binary.storeBinary(upload), WebdaError.Forbidden);
    // A download token downloads
    const ok: WebContext = await this.newContext();
    ok.setParameters({ hash, token: getToken });
    await this.binary.downloadBinaryLink(ok);
    assert.strictEqual(ok.statusCode, 200);
  }
  /**
   * Proofs written before every proof was computed by the service (`proof_<challenge>`) are ignored: a matching
   * challenge gets an upload URL, nothing is attached
   */
  @test
  async legacyProofIsIgnored() {
    const { hash } = await this.storedFor("legacy proof");
    const { challenge } = await this.hashes("legacy proof");
    fs.unlinkSync(this.binary._getPath(hash, `vproof_${challenge}`));
    this.binary._touch(this.binary._getPath(hash, `proof_${challenge}`));
    assert.strictEqual(this.binary.challenge(hash, challenge), false);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1, "a legacy proof is no usage");
    const holder = await ImageUser.create({ displayName: "holder" } as any);
    const info: any = { hash, challenge, size: 12, name: "l.txt", mimetype: "text/plain" };
    const res = await this.binary.putRedirectUrl(holder, "images", info, await this.newContext());
    assert.ok(res?.url, "an upload is required");
    assert.deepStrictEqual(await this.images(holder.getUUID()), []);
  }

  /**
   * `store` computes the hashes from the bytes: a preset hash that does not match is rejected and attaches nothing
   */
  @test
  async storeRejectsAPresetWrongHash() {
    const { hash } = await this.storedFor("someone else's content");
    const user = await ImageUser.create({ displayName: "forger" } as any);
    await assert.rejects(
      () => this.binary.store(user, "images", new MemoryBinaryFile(Buffer.from("mine"), { name: "m.txt", hash })),
      (err: WebdaError.HttpError) => err.getResponseCode() === 400
    );
    assert.deepStrictEqual(await this.images(user.getUUID()), []);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    assert.ok(!fs.existsSync(this.binary._getPath((await this.hashes("mine")).hash)), "nothing stored");
  }

  /**
   * `store` writes the proof of the challenge it computed, never a preset one, also when the data already exists
   */
  @test
  async storeWritesTheComputedProofOnly() {
    const { challenge, hash } = await this.hashes("proven");
    for (const name of ["first", "second"]) {
      const user = await ImageUser.create({ displayName: name } as any);
      await this.binary.store(
        user,
        "images",
        new MemoryBinaryFile(Buffer.from("proven"), { name: "p.txt", hash: hash.toUpperCase(), challenge: "forged" })
      );
      assert.strictEqual((await this.images(user.getUUID()))[0].hash, hash);
    }
    const proofs = fs.readdirSync(this.binary._getPath(hash)).filter(f => f.includes("proof_"));
    assert.deepStrictEqual(proofs, [`vproof_${challenge}`]);
  }

  /**
   * `store` writes the data when a challenge created the folder but the upload never came
   */
  @test
  async storeFillsAPendingFolder() {
    const { hash, challenge } = await this.hashes("awaited");
    const announcer = await ImageUser.create({ displayName: "announcer" } as any);
    const info: any = { hash, challenge, size: 7, name: "a.txt", mimetype: "text/plain" };
    assert.ok((await this.binary.putRedirectUrl(announcer, "images", info, await this.newContext()))?.url);
    assert.ok(fs.existsSync(this.binary._getPath(hash)) && !fs.existsSync(this.binary._getPath(hash, "data")));
    const user = await ImageUser.create({ displayName: "storer" } as any);
    await this.binary.store(user, "images", new MemoryBinaryFile(Buffer.from("awaited"), { name: "a.txt" }));
    assert.strictEqual(fs.readFileSync(this.binary._getPath(hash, "data")).toString(), "awaited");
  }

  /**
   * Hashes are lower case: an upper-case challenge uses the lower-case folder and upload URL
   */
  @test
  async upperCaseHashesAreNormalised() {
    const { hash } = await this.storedFor("casing");
    const { challenge: proof } = await this.hashes("casing");
    const other = await ImageUser.create({ displayName: "other" } as any);
    const info: any = { hash: hash.toUpperCase(), challenge: proof.toUpperCase(), size: 6, name: "c.txt" };
    assert.strictEqual(await this.binary.putRedirectUrl(other, "images", info, await this.newContext()), undefined);
    assert.strictEqual((await this.images(other.getUUID()))[0].hash, hash);
    const fresh = await this.hashes("fresh casing");
    const res = await this.binary.putRedirectUrl(
      other,
      "images",
      { hash: fresh.hash.toUpperCase(), challenge: fresh.challenge.toUpperCase(), size: 12, name: "f.txt" } as any,
      await this.newContext()
    );
    assert.ok(res?.url.includes(`/upload/data/${fresh.hash}?`), res?.url);
  }

  /**
   * Without an explicit body the challenge is read from the operation input; the hash, the object identifier and the
   * model identifier are required
   */
  @test
  async challengeFromTheOperationInput() {
    const user = await ImageUser.create({ displayName: "input" } as any);
    const { hash, challenge } = await this.hashes("from input");
    const ctx: any = { getInput: async () => ({ hash: hash.toUpperCase(), challenge, size: 10, name: "i.txt" }) };
    const res = await this.binary.putRedirectUrl(user, "images", undefined, ctx);
    assert.ok(res?.url.includes(`/upload/data/${hash}?`), res?.url);
    const rejects = (promise: Promise<unknown>, message: RegExp) =>
      assert.rejects(promise, (e: any) => e instanceof WebdaError.BadRequest && message.test(e.message));
    await rejects(this.binary.putRedirectUrl(user, "images", undefined, undefined), /Missing binary hash/);
    const anonymous: any = { constructor: ImageUser, getUUID: () => undefined };
    await rejects(this.binary.putRedirectUrl(anonymous, "images", { hash } as any), /Missing object identifier/);
    const getModelId = vi.spyOn(useApplication(), "getModelId").mockReturnValue(undefined);
    try {
      await rejects(this.binary.putRedirectUrl(user, "images", { hash } as any), /Missing model identifier/);
    } finally {
      getModelId.mockRestore();
    }
  }

  /**
   * A delete needs the binary hash, the object identifier and its model identifier
   */
  @test
  async deleteRequiresTheIdentifiers() {
    const { user } = await this.storedFor("delete identifiers");
    const stored: any = await ImageUser.ref(user.getUUID()).get();
    const rejects = (promise: Promise<unknown>, message: RegExp) =>
      assert.rejects(promise, (e: any) => e instanceof WebdaError.BadRequest && message.test(e.message));
    await rejects(this.binary.delete(stored, "images"), /Missing binary hash/);
    const anonymous: any = { constructor: ImageUser, getUUID: () => undefined, images: stored.images };
    await rejects(this.binary.delete(anonymous, "images", 0), /Missing object identifier/);
    const getModelId = vi.spyOn(useApplication(), "getModelId").mockReturnValue(undefined);
    try {
      await rejects(this.binary.delete(stored, "images", 0), /Missing model identifier/);
    } finally {
      getModelId.mockRestore();
    }
    assert.strictEqual((await this.images(user.getUUID())).length, 1, "nothing removed");
  }

  /**
   * The usage cleanup of an unknown hash is a no-op; without attribute or model, or for an absent marker, no marker
   * is removed
   */
  @test
  async cleanUsageOfUnknownHashOrWithoutAttribute() {
    await this.binary._cleanUsage("0123456789abcdef0123456789abcdef", "u", "images", "WebdaDemo/ImageUser");
    const { user, hash } = await this.storedFor("clean usage");
    await this.binary._cleanUsage(hash, user.getUUID(), undefined as any, "WebdaDemo/ImageUser");
    await this.binary._cleanUsage(hash, user.getUUID(), "images", undefined);
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    // Another owner's marker that does not exist: the stored usage is kept
    await this.binary._cleanUsage(hash, "someone-else", "images", "WebdaDemo/ImageUser");
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    await user.patch({ images: [] } as any);
    await this.binary._cleanUsage(hash, user.getUUID(), "images", "WebdaDemo/ImageUser");
    assert.strictEqual(await this.binary.getUsageCount(hash), 0);
  }

  @test
  async signedUrlPutUrlFromCtxAndMissingFolderPrecondition() {
    const ctx = await this.newContext();
    const signedUrl = await this.binary.getSignedUrlFromMap({ hash: "h1", mimetype: "text/plain" } as any, 60, ctx);
    assert.ok(signedUrl.includes("/download/data/h1?token="));

    const nonWebCtx: any = { getInput: async () => ({ hash: "h2" }) };
    const putUrl = await this.binary.getPutUrl(nonWebCtx);
    assert.ok(putUrl.includes("/upload/data/h2?token="));

    const realWebCtx = Object.assign(Object.create(WebContext.prototype), {
      getHttpContext: () => ctx.getHttpContext()
    });
    const absPutUrl = await this.binary.getPutUrl(realWebCtx, "h3");
    assert.ok(absPutUrl.includes("/upload/data/h3?token="));

    const content = "no-folder-content";
    const { hash } = await this.hashes(content);
    const token = await this.binary.getToken(hash, "PUT");
    const upload = await this.newContext(content);
    upload.setParameters({ hash, token });
    await assert.rejects(() => this.binary.storeBinary(upload), WebdaError.PreconditionFailed);
  }

  @test
  async uploadWithoutTargetOrForARemovedObject() {
    // A token without target (plain upload url): the content is stored, nothing is attached
    const content = "untargeted content";
    const { hash, challenge } = await this.hashes(content);
    fs.mkdirSync(this.binary._getPath(hash));
    const upload = await this.newContext(content);
    upload.setParameters({ hash, token: await this.binary.getToken(hash, "PUT") });
    await this.binary.storeBinary(upload);
    assert.strictEqual(fs.readFileSync(this.binary._getPath(hash, "data")).toString(), content);
    assert.ok(this.binary.challenge(hash, challenge));
    assert.strictEqual(await this.binary.getUsageCount(hash), 0);

    // The object is deleted between the challenge and the upload: stored, not attached
    const user = await ImageUser.create({ displayName: "leaver" } as any);
    const other = "content of a leaver";
    const otherHashes = await this.hashes(other);
    const res = await this.binary.putRedirectUrl(
      user,
      "images",
      { ...otherHashes, size: other.length, name: "o.txt", mimetype: "text/plain" } as any,
      await this.newContext()
    );
    await ImageUser.ref(user.getUUID()).delete();
    const late = await this.newContext(other);
    late.setParameters({ hash: otherHashes.hash, token: res!.url.split("token=")[1] });
    await this.binary.storeBinary(late);
    assert.ok(fs.existsSync(this.binary._getPath(otherHashes.hash, "data")));
    assert.strictEqual(await this.binary.getUsageCount(otherHashes.hash), 0);
  }

  @test
  async storeAndDeleteNeedAnIdentifiedModel() {
    const file = () => new MemoryBinaryFile(Buffer.from("identified content"), { name: "i.txt" });
    const { hash } = await this.hashes("identified content");
    // No identifier
    const noUuid: any = Object.create(ImageUser.prototype);
    noUuid.getUUID = () => undefined;
    noUuid.profile = { hash };
    await assert.rejects(() => this.binary.store(noUuid, "profile", file()), /Missing object identifier/);
    await assert.rejects(() => this.binary._store(file(), noUuid, "profile"), /Missing object identifier/);
    await assert.rejects(() => this.binary.delete(noUuid, "profile"), /Missing object identifier/);
    // Not a registered model
    const noModel: any = { getUUID: () => "plain", profile: { hash } };
    await assert.rejects(() => this.binary.store(noModel, "profile", file()), /Missing model identifier/);
    await assert.rejects(() => this.binary._store(file(), noModel, "profile"), /Missing model identifier/);
    await assert.rejects(() => this.binary.delete(noModel, "profile"), /Missing model identifier/);
    assert.ok(!fs.existsSync(this.binary._getPath(hash)), "nothing stored");
  }

  @test
  async deleteSingleBinary() {
    const user = await ImageUser.create({ displayName: "single" } as any);
    await this.binary.store(user, "profile", new MemoryBinaryFile(Buffer.from("profile content"), { name: "p.txt" }));
    const { hash } = await this.hashes("profile content");
    assert.strictEqual(await this.binary.getUsageCount(hash), 1);
    const stored: any = await ImageUser.ref(user.getUUID()).get();
    await this.binary.delete(stored, "profile");
    assert.strictEqual(await this.binary.getUsageCount(hash), 0);
    assert.ok(!fs.existsSync(this.binary._getPath(hash)));
  }
}
