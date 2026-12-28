import { useModelId } from "../application/hooks.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as sinon from "sinon";
import { CoreModel } from "../models/coremodel.model.js";
import { WebdaApplicationTest } from "../test/index.js";
import { BinaryFile, BinaryMap, BinaryMetadata, CoreModelWithBinary } from "./binary.service.js";
import { CloudBinary, CloudBinaryParameters } from "./cloudbinary.js";
import { MemoryRepository } from "@webda/models";
import { registerRepository } from "@webda/models";
import { ContentStorages } from "@webda/utils";
import { Readable } from "node:stream";
import * as WebdaError from "../errors/errors.js";

class CloudBinaryFakeService extends CloudBinary {
  readonly schemes = ["fake"];
  async getContent(): Promise<Readable> {
    return Readable.from([]);
  }
  async putContent(url: string) {
    return { url };
  }
  contentUrl(key: string): string {
    return this.getContentUrl(key);
  }
  static createConfiguration?: (params: any) => any = (params: any) => {
    return new CloudBinaryParameters().load(params);
  };
  store(object: CoreModel, property: string, file: BinaryFile, metadata?: BinaryMetadata): Promise<void> {
    throw new Error("Method not implemented.");
  }
  getUsageCount(hash: string): Promise<number> {
    throw new Error("Method not implemented.");
  }
  /**
   * Clean usage for a hash
   */
  async _cleanUsage(hash: string, uuid: string, attribute: string, model: string): Promise<void> {}

  /**
   * Return undefined
   * @returns
   */
  // @ts-ignore
  async _get() {
    return undefined;
  }

  /**
   * Retrieve one signed URL to download the file in parameter
   * @param {GetSignedUrlParams} params
   * @returns {string} URL in order to download the file
   */
  async getSignedUrlFromMap(map: BinaryMap, expires: number): Promise<string> {
    return `${map.hash}:${expires}`;
  }
}

@suite
export class FakeCloudBinaryTest extends WebdaApplicationTest {
  binaryService;

  @test
  async testDefaults() {
    const service = new CloudBinaryFakeService("fake", {});
    const binaryMap: any = { hash: "test", size: 10 };

    const spy = sinon.spy(service, "_cleanUsage");
    await service.cascadeDelete(binaryMap, "plop", "images", "Test/Model");
    // The exact usage of the deleted owner: hash, uuid, attribute and model
    assert.deepStrictEqual(spy.getCall(0).args, ["test", "plop", "images", "Test/Model"]);
    spy.restore();
    const stub = sinon.stub(service, "_cleanUsage").callsFake(() => {
      throw new Error();
    });
    // Should not fail even with exception
    await service.cascadeDelete(binaryMap, "plop", "images", "Test/Model");
    stub.restore();

    assert.strictEqual(service._getKey("0a5b"), "0a5b/data");
    service.getParameters().prefix = "prefix";
    assert.strictEqual(service._getKey("0a5b", "plop"), "prefix/0a5b/plop");

    assert.strictEqual(new CloudBinaryParameters().load({}).prefix, "");

    sinon.stub(service, "deleteSuccess").resolves();
    const model = new CoreModel();
    registerRepository(CoreModel, new MemoryRepository(CoreModel, ["uuid"]));
    model.load({ plop: [{}, { hash: "fake" }] });
    const clean = sinon.spy(service, "_cleanUsage");
    await service.delete(<CoreModelWithBinary>model, "plop", 1);
    // The exact usage: hash, uuid, attribute and the object's model
    assert.deepStrictEqual(clean.getCall(0).args, ["fake", model.getUUID(), "plop", useModelId(CoreModel)]);
  }

  @test
  async deleteOfASingleBinary() {
    const service = new CloudBinaryFakeService("fake", {});
    sinon.stub(service, "deleteSuccess").resolves();
    const model = new CoreModel();
    registerRepository(CoreModel, new MemoryRepository(CoreModel, ["uuid"]));
    model.load({ avatar: { hash: "single" } });
    const clean = sinon.spy(service, "_cleanUsage");
    // Without index the attribute holds the binary itself
    await service.delete(<CoreModelWithBinary>model, "avatar", undefined);
    assert.deepStrictEqual(clean.getCall(0).args, ["single", model.getUUID(), "avatar", useModelId(CoreModel)]);
  }

  @test
  async contentStorageRegistrationLifecycle() {
    const params = new CloudBinaryParameters().load({ bucket: "example", contentStorage: { default: true } });
    const service = this.registerService(new CloudBinaryFakeService("content-fake", params)).resolve();
    assert.strictEqual(service.getContentBucket(), "example");
    assert.strictEqual(service.contentUrl("/some/key"), "fake://example/some/key");
    await service.init();
    assert.strictEqual(ContentStorages.resolve("fake://example/key"), service);
    await service.stop();
    assert.throws(() => ContentStorages.resolve("fake://example/key"));
  }

  @test
  async contentUrlWithoutBucketAndOptedOutRegistration() {
    const params = new CloudBinaryParameters().load({ contentStorage: { register: false } });
    const service = this.registerService(new CloudBinaryFakeService("unregistered-fake", params)).resolve();
    assert.strictEqual(service.contentUrl("/some/key"), "fake:/some/key");
    service.schemes.splice(0);
    assert.strictEqual(service.contentUrl("key"), "s3:/key");
    await service.init();
    assert.throws(() => ContentStorages.resolve("fake:/key"));
    await service.stop();
  }

  /**
   * Every key of a content is `<prefix>/<hash>/<suffix>`: a value that is not a hash, or a suffix that would leave
   * the hash once the key is normalised, builds no key
   */
  @test
  async keysStayUnderTheHash() {
    const service = new CloudBinaryFakeService("keys-fake", new CloudBinaryParameters().load({ prefix: "prefix" }));
    const hash = "d41d8cd98f00b204e9800998ecf8427e";
    const hostile: any[] = [
      "..",
      "../other",
      "%2e%2e%2fother",
      "/absolute",
      "abc\0def",
      "..\\other",
      "abc/def",
      "a".repeat(5000),
      `${hash}z`,
      [hash],
      { a: 1 },
      42,
      "",
      null,
      undefined
    ];
    for (const value of hostile) {
      const label = `${JSON.stringify(value)?.substring(0, 30)}`;
      assert.throws(() => service._getKey(value), WebdaError.BadRequest, `hash ${label}`);
      assert.throws(() => service._getKey(value, ""), WebdaError.BadRequest, `prefix of ${label}`);
    }
    for (const suffix of ["..", ".", "../other/data", "images_a/../../other/data", "a/./b", 42, null, ["data"]]) {
      assert.throws(() => service._getKey(hash, suffix as any), WebdaError.BadRequest, `suffix ${suffix}`);
    }
    assert.strictEqual(service._getKey(hash), `prefix/${hash}/data`);
    assert.strictEqual(service._getKey(hash, ""), `prefix/${hash}`);
    // Names holding dots or slashes that are no `.` or `..` segment stay keys under the hash
    assert.strictEqual(service._getKey(hash, "images_a..b/c.d"), `prefix/${hash}/images_a..b/c.d`);
    assert.strictEqual(service._getKey(hash.toUpperCase(), "@m_a_.."), `prefix/${hash.toUpperCase()}/@m_a_..`);
  }

  /**
   * Without an explicit expiry the redirect url expires after `urlExpiry`
   */
  @test
  async redirectUrlDefaultsToUrlExpiry() {
    const service = new CloudBinaryFakeService("expiry-fake", new CloudBinaryParameters().load({ urlExpiry: 120 }));
    assert.strictEqual(await service.getRedirectUrlFromObject({ hash: "h" } as any, undefined), "h:120");
    assert.strictEqual(await service.getRedirectUrlFromObject({ hash: "h" } as any, undefined, 5), "h:5");
  }
}
