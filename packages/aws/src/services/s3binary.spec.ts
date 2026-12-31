import { DeleteObjectsCommandInput, HeadObjectCommand, ListObjectsV2Command, S3 } from "@aws-sdk/client-s3";
import { BinaryService, MemoryBinaryFile, User } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mockClient } from "aws-sdk-client-mock";
import { localstackParams, WebdaAwsTest } from "../../test/fixture.js";
import { S3Binary, S3BinaryParameters } from "./s3binary.service.js";

const Bucket = "webda-test";

@suite
class S3BinaryTest extends WebdaAwsTest {
  binary: S3Binary;

  async beforeEach() {
    await super.beforeEach();
    await this.install();
    await this.cleanData();
    this.binary = this.registerService(
      new S3Binary(
        "binary",
        new S3BinaryParameters().load({
          ...localstackParams,
          bucket: Bucket,
          forcePathStyle: true
        })
      )
    ).resolve();
    await this.binary.init();
  }

  getS3() {
    return new S3({ ...localstackParams, forcePathStyle: true });
  }

  async cleanData() {
    const s3 = this.getS3();
    // For test we do not have more than 1k objects
    const data = await s3.listObjectsV2({ Bucket });
    const params: DeleteObjectsCommandInput = {
      Bucket,
      Delete: {
        Objects: (data.Contents ?? []).map(c => ({ Key: c.Key }))
      }
    };
    if (params.Delete.Objects.length === 0) {
      return;
    }
    await s3.deleteObjects(params);
  }

  async install() {
    const s3 = this.getS3();
    try {
      await s3.headBucket({ Bucket });
    } catch (err) {
      if (err.name === "NotFound") {
        await s3.createBucket({ Bucket });
      } else {
        throw err;
      }
    }
  }

  @test
  async storeAndGet() {
    const user = await User.ref("s3user").create({} as any);
    const file = new MemoryBinaryFile(Buffer.from("plop"), { name: "plop.txt", mimetype: "text/plain" });
    await this.binary.store(user, "images", file);
    assert.strictEqual((user as any).images.hash, file.hash);
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 1);
    assert.ok(await this.binary._exists(file.hash));
    assert.strictEqual(
      (await BinaryService.streamToBuffer(await this.binary._get((user as any).images))).toString(),
      "plop"
    );
    // Storing again only add the usage marker
    const user2 = await User.ref("s3user2").create({} as any);
    await this.binary.store(user2, "images", new MemoryBinaryFile(Buffer.from("plop"), { name: "plop.txt" }));
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 2);
    // Signed url to download
    const url = await this.binary.getRedirectUrlFromObject((user as any).images, undefined, 30);
    assert.ok(url.includes(`/${Bucket}/${file.hash}/data?`), url);
    // Delete the usage
    await this.binary.delete(user2 as any, "images");
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 1);
    // Cascade delete removes the deleted owner's usages only: the shared data stays
    const user3 = await User.ref("s3user3").create({} as any);
    await this.binary.store(user3, "images", new MemoryBinaryFile(Buffer.from("plop"), { name: "plop.txt" }));
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 2);
    await this.binary.cascadeDelete({ hash: file.hash } as any, user3.getUUID(), "images", "Webda/User");
    assert.ok(await this.binary._exists(file.hash));
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 1);
    // The last owner's cascade removes the data
    await this.binary.cascadeDelete({ hash: file.hash } as any, user.getUUID(), "images", "Webda/User");
    assert.ok(!(await this.binary._exists(file.hash)));
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 0);
  }

  @test
  async putRedirectUrl() {
    const user = await User.ref("s3redirect").create({} as any);
    const file = new MemoryBinaryFile(Buffer.from("redirect"), { name: "r.txt" });
    await file.getHashes();
    const info = file.toBinaryFileInfo();
    // Nothing uploaded yet: get a signed PUT url to a staging key
    let res = await this.binary.putRedirectUrl(user, "images", info);
    assert.strictEqual(res.method, "PUT");
    assert.ok(res.url.includes(`/${Bucket}/_staging/`), res.url);
    assert.strictEqual(res.headers["Content-MD5"], Buffer.from(file.hash, "hex").toString("base64"));
    assert.strictEqual((user as any).images, undefined, "attached only once the upload is complete");
    // Pending but no data yet: still need to upload, completing is refused
    res = await this.binary.putRedirectUrl(user, "images", info);
    assert.strictEqual(res.method, "PUT");
    await assert.rejects(
      () => this.binary.completeUpload(user as any, "images", file.hash),
      (e: any) => e.getResponseCode() === 412
    );
    // Uploaded to staging: completing verifies the object, promotes it to <hash>/data, and attaches it
    const stagingKey = new URL(res.url).pathname.slice(`/${Bucket}/`.length);
    await this.binary.putObject(stagingKey, "redirect");
    await this.binary.completeUpload(user as any, "images", file.hash);
    assert.strictEqual((user as any).images.hash, file.hash);
    // Data is there with the right challenge: no upload needed
    const user2 = await User.ref("s3redirect2").create({} as any);
    res = await this.binary.putRedirectUrl(user2, "images", info);
    assert.strictEqual(res, undefined);
    assert.strictEqual((user2 as any).images.hash, file.hash);
    // Marker and data exist
    assert.strictEqual(await this.binary.putRedirectUrl(user2, "images", info), undefined);
    // Data exists but the challenge does not match (a reader copying the hash): nothing is attached
    const user3 = await User.ref("s3redirect3").create({} as any);
    res = await this.binary.putRedirectUrl(user3, "images", { ...info, challenge: "not-the-challenge" });
    assert.strictEqual(res?.method, "PUT");
    assert.strictEqual((user3 as any).images, undefined, "nothing attached without the proof");
    assert.strictEqual(((await User.ref("s3redirect3").get()) as any).images, undefined);
    assert.strictEqual(await this.binary.getUsageCount(file.hash), 2);
  }

  @test
  async getARN() {
    const policies = this.binary.getARNPolicy("plop");
    assert.strictEqual(policies.Resource[0], "arn:aws:s3:::webda-test");
    assert.strictEqual(policies.Resource[1], "arn:aws:s3:::webda-test/*");
    assert.ok(!policies.Action.includes("s3:PutBucketAcl"));
    assert.ok(!policies.Action.includes("s3:PutObjectAcl"));
    assert.deepStrictEqual(this.binary.getCloudFormation({ getDefaultTags: tags => tags ?? [] }), {
      binaryBucket: {
        Type: "AWS::S3::Bucket",
        Properties: {
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true
          },
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }]
          },
          BucketName: "webda-test",
          Tags: []
        }
      }
    });
    this.binary.getParameters().CloudFormationSkip = true;
    assert.deepStrictEqual(this.binary.getCloudFormation(undefined), {});
  }

  @test
  async forEachFile() {
    let keys = [];
    let calls = 0;
    const mock = mockClient(S3);
    mock.on(ListObjectsV2Command).callsFake(async p => {
      if (calls++ % 2 === 0) {
        return {
          Contents: [
            { Key: "test/test.txt" },
            { Key: "test/test.json" },
            { Key: "test2/test.txt" },
            { Key: "loop.txt" }
          ].filter(i => {
            return i.Key.startsWith(p.Prefix);
          }),
          NextContinuationToken: "2"
        };
      }
      return { Contents: [] };
    });
    try {
      await this.binary.forEachFile(
        "myBucket",
        async (Key: string) => {
          keys.push(Key);
        },
        undefined,
        /.*\.txt/
      );
      assert.deepStrictEqual(keys, ["test/test.txt", "test2/test.txt", "loop.txt"]);
      keys = [];
      await this.binary.forEachFile(
        "myBucket",
        async (Key: string) => {
          keys.push(Key);
        },
        "test/"
      );
      assert.deepStrictEqual(keys, ["test/test.txt", "test/test.json"]);
    } finally {
      mock.restore();
    }
  }

  @test
  params() {
    assert.throws(() => new S3BinaryParameters().load({}), /Need to define a bucket at least/);
  }

  @test
  async signedUrl() {
    const urls = [
      this.binary.getSignedUrl("plop/test", "putObject", {
        Bucket: "myBuck"
      }),
      this.binary.getSignedUrl("plop/test")
    ];
    (await Promise.all(urls)).forEach(url => {
      assert.ok(
        url.match(/http:\/\/localhost:\d+\/(myBuck|webda-test)\/plop\/test\?.*Signature=.*/),
        `'${url}' does not match expected`
      );
    });
  }

  @test
  async exists() {
    assert.ok(!(await this.binary._exists("b0020f")));
    await this.binary.putObject(this.binary._getKey("b0020f"), "plop");
    assert.ok(await this.binary._exists("b0020f"));
    assert.strictEqual(
      (await BinaryService.streamToBuffer(await this.binary.getObject(this.binary._getKey("b0020f")))).toString("utf8"),
      "plop"
    );
    assert.notStrictEqual(await this.binary.exists(this.binary._getKey("b0020f")), null);
    assert.strictEqual(await this.binary.exists(this.binary._getKey("b0020f2")), null);
  }

  @test
  async cleanHash() {
    for (let i = 0; i < 7; i++) {
      await this.binary.putObject(this.binary._getKey("b0020f", `marker${i}`), "plop");
    }
    const listed = async () => (await this.getS3().listObjectsV2({ Bucket, Prefix: "b0020f/" })).Contents?.length ?? 0;
    assert.strictEqual(await listed(), 7);
    await this.binary._cleanHash("b0020f");
    assert.strictEqual(await listed(), 0);
  }

  @test
  getKey() {
    let key = this.binary._getKey("b0020f", "two");
    assert.strictEqual(key, "b0020f/two");
    this.binary.getParameters().prefix = "plop";
    key = this.binary._getKey("b0020f", "two");
    assert.strictEqual(key, "plop/b0020f/two");
  }

  @test
  async cascadeDelete() {
    const original = this.binary._s3.deleteObject;
    this.binary._s3.deleteObject = () => {
      throw new Error();
    };
    try {
      // Errors are logged, not thrown
      await this.binary.cascadeDelete({ hash: "bb" } as any, "pp", "images", "Webda/User");
    } finally {
      this.binary._s3.deleteObject = original;
    }
  }

  @test
  async badErrors() {
    const mock = mockClient(S3);
    mock.on(HeadObjectCommand).rejects(new Error("Fake"));
    try {
      // The store's own error, not the refusal of a value that is not a hash
      await assert.rejects(() => this.binary._getS3("b10b"), /Fake/);
      await assert.rejects(() => this.binary._exists("b10b"), /Fake/);
      await assert.rejects(() => this.binary.exists("plop"), /Fake/);
      assert.strictEqual(mock.commandCalls(HeadObjectCommand).length, 3);
    } finally {
      mock.restore();
    }
  }
}
