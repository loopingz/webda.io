import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Readable } from "stream";
import { FileBinary, FileBinaryParameters } from "./filebinary.service.js";
import { BinaryNotFoundError } from "@webda/core";
import { useSchemaDefaults } from "@webda/core/lib/test";

useSchemaDefaults();

/**
 * Helper to create a FileBinary instance with proper parameters,
 * bypassing the full Webda application bootstrap.
 */
function createFileBinary(folder: string, opts: Record<string, any> = {}): FileBinary {
  const params = new FileBinaryParameters().load({ folder, ...opts });
  const binary = new FileBinary("testFileBinary", params);
  // Ensure the folder exists
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return binary;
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
class FileBinaryParametersTest {
  @test
  folderTrailingSlash() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test" });
    assert.strictEqual(params.folder, "/tmp/test/");
  }

  @test
  folderAlreadyHasTrailingSlash() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test/" });
    assert.strictEqual(params.folder, "/tmp/test/");
  }

  @test
  defaultMaxSize() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test" });
    assert.strictEqual(params.maxSize, 10 * 1024 * 1024);
  }

  @test
  customMaxSize() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test", maxSize: 5000 });
    assert.strictEqual(params.maxSize, 5000);
  }

  @test
  urlTrailingSlashRemoved() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test", url: "http://localhost:8080/" });
    assert.strictEqual(params.url, "http://localhost:8080");
  }

  @test
  urlWithoutTrailingSlash() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test", url: "http://localhost:8080" });
    assert.strictEqual(params.url, "http://localhost:8080");
  }

  @test
  urlUndefined() {
    const params = new FileBinaryParameters().load({ folder: "/tmp/test" });
    assert.strictEqual(params.url, undefined);
  }
}

@suite
class FileBinaryUnitTest {
  tmpDir: string;
  binary: FileBinary;

  beforeEach() {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-test-"));
    // Note: FileBinaryParameters.load adds trailing slash
    this.binary = createFileBinary(this.tmpDir);
  }

  afterEach() {
    rmrf(this.tmpDir);
  }

  @test
  async missingHashesAreRejected() {
    assert.throws(() => this.binary._getPath(undefined), /Missing binary hash/);
    await assert.rejects(() => this.binary.getPutUrl(undefined), /Missing binary hash/);
    assert.strictEqual(this.binary.challenge(undefined, "proof"), false);
    assert.strictEqual(this.binary.challenge("0a5b", undefined), false);
  }

  @test
  getPathWithoutPostfix() {
    const p = this.binary._getPath("abc123");
    assert.strictEqual(p, this.binary.getParameters().folder + "abc123");
  }

  @test
  getPathWithPostfix() {
    const p = this.binary._getPath("abc123", "data");
    assert.strictEqual(p, this.binary.getParameters().folder + "abc123/data");
  }

  @test
  getPathWithUndefinedPostfix() {
    const p = this.binary._getPath("abc123", undefined);
    assert.strictEqual(p, this.binary.getParameters().folder + "abc123");
  }

  @test
  touchCreatesFile() {
    const filePath = path.join(this.tmpDir, "touchfile");
    assert.ok(!fs.existsSync(filePath));
    this.binary._touch(filePath);
    assert.ok(fs.existsSync(filePath));
  }

  @test
  touchDoesNotOverwrite() {
    const filePath = path.join(this.tmpDir, "touchfile2");
    fs.writeFileSync(filePath, "original");
    this.binary._touch(filePath);
    // File should still contain original content
    assert.strictEqual(fs.readFileSync(filePath, "utf-8"), "original");
  }

  @test
  touchIdempotent() {
    const filePath = path.join(this.tmpDir, "touchfile3");
    this.binary._touch(filePath);
    // Second touch should not throw
    this.binary._touch(filePath);
    assert.ok(fs.existsSync(filePath));
  }

  @test
  challengeReturnsFalseForMissingHash() {
    const result = this.binary.challenge("00aa06", "challenge123");
    assert.strictEqual(result, false);
  }

  @test
  challengeReturnsFalseForMissingChallenge() {
    const hashDir = path.join(this.binary.getParameters().folder, "00aa01");
    fs.mkdirSync(hashDir);
    const result = this.binary.challenge("00aa01", "missingchallenge");
    assert.strictEqual(result, false);
  }

  @test
  challengeReturnsTrueWhenExists() {
    const hash = "00aa02";
    const challenge = "testchallenge";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, `vproof_${challenge}`), "");
    const result = this.binary.challenge(hash, challenge);
    assert.strictEqual(result, true);
  }

  @test
  async getUsageCountNoDirectory() {
    const count = await this.binary.getUsageCount("00aa06");
    assert.strictEqual(count, 0);
  }

  @test
  async getUsageCountWithFiles() {
    const hash = "00aa03";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    // data file + challenge file = 2 "overhead" files
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    // Usage markers
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid1"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid2"), "");
    const count = await this.binary.getUsageCount(hash);
    // files.length - 2 = 4 - 2 = 2
    assert.strictEqual(count, 2);
  }

  @test
  async getUsageCountEmptyDir() {
    const hash = "00aa04";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    const count = await this.binary.getUsageCount(hash);
    // 0 files - 2 = -2
    assert.strictEqual(count, 0);
  }

  @test
  async cleanHashRemovesDirectory() {
    const hash = "00aa05";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");

    assert.ok(fs.existsSync(hashDir));
    await this.binary._cleanHash(hash);
    assert.ok(!fs.existsSync(hashDir));
  }

  @test
  async cleanHashNonExistent() {
    // Should not throw
    await this.binary._cleanHash("00aa06");
  }

  @test
  async cleanUsageNonExistent() {
    // Should not throw
    await this.binary._cleanUsage("00aa06", "uuid1", "attr", "Store");
  }

  @test
  async cleanUsageRemovesMarker() {
    const hash = "00aa07";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid1"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid2"), "");

    await this.binary._cleanUsage(hash, "uuid1", "attr", "Store");
    // The marker for uuid1 should be removed
    assert.ok(!fs.existsSync(path.join(hashDir, "Store_attr_uuid1")));
    // The other marker should still exist
    assert.ok(fs.existsSync(path.join(hashDir, "Store_attr_uuid2")));
  }

  @test
  async cleanUsageWithLeadingUnderscore() {
    const hash = "00aa08";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr__uuid1"), "");

    // UUID starting with underscore should not be double-prefixed
    await this.binary._cleanUsage(hash, "_uuid1", "attr", "Store");
    assert.ok(!fs.existsSync(path.join(hashDir, "Store_attr__uuid1")));
  }

  @test
  async cleanUsageCleansHashWhenOnlyThreeFiles() {
    const hash = "00aa09";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid1"), "");

    // With exactly 3 files and we remove one usage marker, it should clean the whole hash
    await this.binary._cleanUsage(hash, "uuid1", "attr", "Store");
    assert.ok(!fs.existsSync(hashDir));
  }

  @test
  async getThrowsBinaryNotFoundForMissing() {
    await assert.rejects(() => this.binary._get({ hash: "00aa06" } as any), BinaryNotFoundError);
  }

  @test
  async getReturnsReadableStream() {
    const hash = "00aa0a";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "hello binary content");

    const stream = await this.binary._get({ hash } as any);
    assert.ok(stream instanceof Readable);

    // Read the stream content
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    assert.strictEqual(Buffer.concat(chunks).toString(), "hello binary content");
  }

  @test
  createFolderCreatesFolder() {
    const newDir = path.join(this.tmpDir, "new", "nested", "folder");
    const binary = createFileBinary(newDir);
    rmrf(newDir);
    assert.ok(!fs.existsSync(newDir));
    binary.createFolder(binary.getParameters().folder);
    assert.ok(fs.existsSync(newDir));
  }

  @test
  createFolderExistingFolder() {
    // Should not throw if folder already exists
    this.binary.createFolder(this.binary.getParameters().folder);
    assert.ok(fs.existsSync(this.binary.getParameters().folder));
  }

  @test
  async cascadeDeleteCallsCleanUsage() {
    const hash = "00aa0b";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_myuuid"), "");

    await this.binary.cascadeDelete({ hash } as any, "myuuid", "attr", "Store");
    // Should have cleaned the usage
    assert.ok(!fs.existsSync(path.join(hashDir, "Store_attr_myuuid")));
  }

  @test
  parametersNormalizeTheFolder() {
    const result = new FileBinaryParameters().load({ folder: "/tmp/bintest", maxSize: 999 });
    assert.ok(result instanceof FileBinaryParameters);
    assert.strictEqual(result.folder, "/tmp/bintest/");
    assert.strictEqual(result.maxSize, 999);
  }

  @test
  parametersDefaults() {
    const result = new FileBinaryParameters().load({ folder: "/tmp/bintest2" });
    assert.strictEqual(result.maxSize, 10 * 1024 * 1024);
    assert.strictEqual(result.folder, "/tmp/bintest2/");
  }

  @test
  async cleanUsageWithoutAttribute() {
    const hash = "00aa0c";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "_challenge"), "");
    fs.writeFileSync(path.join(hashDir, "Store_attr_uuid1"), "");
    fs.writeFileSync(path.join(hashDir, "Other_thing_uuid1"), "");

    // Without the attribute and the model the exact marker is unknown: a suffix match could remove the marker of
    // another owner (`my_uuid1`), so nothing is removed
    await this.binary._cleanUsage(hash, "uuid1");
    // No attribute, the model given
    await this.binary._cleanUsage(hash, "uuid1", undefined as any, "Store");
    // No model, the attribute given
    await this.binary._cleanUsage(hash, "uuid1", "attr");
    assert.ok(fs.existsSync(path.join(hashDir, "Store_attr_uuid1")));
    assert.ok(fs.existsSync(path.join(hashDir, "Other_thing_uuid1")));
    assert.ok(fs.existsSync(path.join(hashDir, "data")));
  }

  @test
  async cascadeDeleteKeepsSuffixSharingOwners() {
    const hash = "00aa0d";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    fs.writeFileSync(path.join(hashDir, "vproof_challenge"), "");
    // Owners `page` and `my_page` of the same model, `page` of another model, all sharing the hash on `files`
    const page = path.join(hashDir, "WebdaDemo-Page_files_page");
    const myPage = path.join(hashDir, "WebdaDemo-Page_files_my_page");
    const otherModel = path.join(hashDir, "WebdaDemo-Other_files_page");
    [page, myPage, otherModel].forEach(f => fs.writeFileSync(f, ""));

    await this.binary.cascadeDelete({ hash } as any, "page", "files", "WebdaDemo/Page");
    assert.ok(!fs.existsSync(page), "the deleted owner's marker removed");
    assert.ok(fs.existsSync(myPage), "my_page marker kept");
    assert.ok(fs.existsSync(otherModel), "same uuid in another model kept");
    assert.ok(fs.existsSync(path.join(hashDir, "data")), "data still referenced kept");

    await this.binary.cascadeDelete({ hash } as any, "my_page", "files", "WebdaDemo/Page");
    assert.ok(fs.existsSync(otherModel));
    assert.ok(fs.existsSync(path.join(hashDir, "data")), "data still referenced by the other model kept");

    await this.binary.cascadeDelete({ hash } as any, "page", "files", "WebdaDemo/Other");
    assert.ok(!fs.existsSync(hashDir), "data and proofs gone with the last usage");
  }

  @test
  async cleanDataMethod() {
    const hash = "00aa0e";
    const hashDir = path.join(this.binary.getParameters().folder, hash);
    fs.mkdirSync(hashDir);
    fs.writeFileSync(path.join(hashDir, "data"), "content");
    assert.ok(fs.existsSync(hashDir));

    await this.binary.___cleanData();
    // Folder should be empty after clean
    const files = fs.readdirSync(this.binary.getParameters().folder);
    assert.strictEqual(files.length, 0);
  }

  @test
  async missingHashOnGetDeleteAndCascade() {
    await assert.rejects(() => this.binary._get({} as any), /Missing binary hash/);
    await assert.rejects(() => this.binary.cascadeDelete({} as any, "uuid", "attr", "Store"), /Missing binary hash/);
    // A collection needs the index of the binary to delete
    const object: any = { images: [{ hash: "h1" }], getUUID: () => "uuid" };
    await assert.rejects(() => this.binary.delete(object, "images"), /Missing binary hash/);
  }

  @test
  async contentUrlAndPutWithoutMetrics() {
    // No metrics are registered before the service is initialized
    assert.strictEqual((this.binary as any).metrics, undefined);
    const withSlash = (this.binary as any).getContentUrl("/sub/file.txt");
    assert.strictEqual(withSlash, `file://${this.binary.getParameters().folder}sub/file.txt`);
    const info = await this.binary.putContent(withSlash, "content");
    assert.strictEqual(info.url, withSlash);
    assert.strictEqual(fs.readFileSync(path.join(this.tmpDir, "sub", "file.txt"), "utf-8"), "content");
    // A folder set without its trailing slash still gives a valid url
    this.binary.getParameters().folder = this.tmpDir;
    assert.strictEqual((this.binary as any).getContentUrl("file.txt"), `file://${this.tmpDir}/file.txt`);
  }

  @test
  async initEarlyReturnWithoutUrl() {
    // When url is undefined, init should return early without adding routes
    assert.strictEqual(this.binary.getParameters().url, undefined);
    // Should not throw
    await this.binary.init();
  }

  @test
  async getPathConsistency() {
    // Verify the folder has trailing slash and paths are correctly built
    const folder = this.binary.getParameters().folder;
    assert.ok(folder.endsWith("/"));
    const hashPath = this.binary._getPath("00aa01");
    assert.strictEqual(hashPath, folder + "00aa01");
    const dataPath = this.binary._getPath("00aa01", "data");
    assert.strictEqual(dataPath, folder + "00aa01/data");
  }
}

export { FileBinaryParametersTest, FileBinaryUnitTest };
