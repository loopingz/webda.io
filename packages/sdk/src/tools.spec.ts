import { suite, test } from "@webda/test";
import * as assert from "assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fetchTool, toolOf, toolsCache, TOOL_VERSIONS } from "./tools.js";

@suite
class ToolsTest {
  @test
  describesTheDownloadOfEachTool() {
    assert.deepStrictEqual(toolOf("openapi-generator", "7.10.0"), {
      name: "openapi-generator",
      version: "7.10.0",
      url: "https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/7.10.0/openapi-generator-cli-7.10.0.jar",
      file: "openapi-generator-cli-7.10.0.jar",
      checksumUrl:
        "https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/7.10.0/openapi-generator-cli-7.10.0.jar.sha1",
      algorithm: "sha1",
      executable: false
    });
    const names = (name: any, platform: string, arch: string) => toolOf(name, undefined, platform, arch).file;
    assert.strictEqual(names("buf", "darwin", "arm64"), "buf-Darwin-arm64");
    assert.strictEqual(names("buf", "linux", "arm64"), "buf-Linux-aarch64");
    assert.strictEqual(names("buf", "linux", "x64"), "buf-Linux-x86_64");
    assert.strictEqual(names("buf", "win32", "x64"), "buf-Windows-x86_64.exe");
    assert.strictEqual(names("protoc", "darwin", "arm64"), `protoc-${TOOL_VERSIONS.protoc}-osx-aarch_64.exe`);
    assert.strictEqual(names("protoc", "win32", "x64"), `protoc-${TOOL_VERSIONS.protoc}-windows-x86_64.exe`);
    const buf = toolOf("buf", "1.2.3", "linux", "x64");
    assert.strictEqual(buf.url, "https://github.com/bufbuild/buf/releases/download/v1.2.3/buf-Linux-x86_64");
    assert.strictEqual(buf.checksumUrl, "https://github.com/bufbuild/buf/releases/download/v1.2.3/sha256.txt");
    assert.strictEqual(buf.entry, "buf-Linux-x86_64");
    assert.strictEqual(
      toolOf("grpc-java", "1.68.1", "linux", "x64").url,
      "https://repo1.maven.org/maven2/io/grpc/protoc-gen-grpc-java/1.68.1/protoc-gen-grpc-java-1.68.1-linux-x86_64.exe"
    );
    assert.strictEqual(toolOf("protoc").version, TOOL_VERSIONS.protoc);
    assert.throws(() => toolOf("buf", "1.0.0", "sunos", "x64"), /No download for the platform 'sunos'/);
    assert.throws(() => toolOf("protoc", "1.0.0", "linux", "mips"), /No download for the architecture 'mips'/);
    // A version is a part of the URL
    assert.throws(() => toolOf("buf", "../1.0.0"), /Invalid version/);
    assert.throws(() => toolOf("buf", "1.0.0/../x"), /Invalid version/);
    assert.strictEqual(toolsCache({ XDG_CACHE_HOME: "/cache" }), join("/cache", "webda", "tools"));
    assert.strictEqual(toolsCache({}), join(homedir(), ".cache", "webda", "tools"));
  }

  @test
  async keepsADownloadThatHasItsChecksum() {
    const cache = mkdtempSync(join(tmpdir(), "webda-tools-"));
    try {
      const content = Buffer.from("the tool");
      const hash = (algorithm: string) => createHash(algorithm).update(content).digest("hex");
      const asked: string[] = [];
      const serve =
        (answers: Record<string, string | Buffer | number>) =>
        async (url: any): Promise<any> => {
          asked.push(String(url));
          const key = Object.keys(answers).find(end => String(url).endsWith(end))!;
          const answer = answers[key];
          return typeof answer === "number"
            ? { ok: false, status: answer }
            : { ok: true, arrayBuffer: async () => Buffer.from(answer) };
        };
      const jar = toolOf("openapi-generator", "7.10.0");
      // Not what the publisher gives: nothing is kept
      await assert.rejects(
        () => fetchTool(jar, cache, serve({ ".jar": content, ".sha1": "0000" })),
        /does not have the checksum its publisher gives \(sha1 [0-9a-f]{40}\)/
      );
      await assert.rejects(() => fetchTool(jar, cache, serve({ ".jar": 404 })), /Cannot download .*\.jar: HTTP 404/);
      const path = await fetchTool(jar, cache, serve({ ".jar": content, ".sha1": `${hash("sha1").toUpperCase()}\n` }));
      assert.strictEqual(path, join(cache, "openapi-generator", "7.10.0", "openapi-generator-cli-7.10.0.jar"));
      assert.strictEqual(readFileSync(path, "utf8"), "the tool");
      // Kept: the next use downloads nothing
      asked.length = 0;
      assert.strictEqual(await fetchTool(jar, cache, serve({})), path);
      assert.deepStrictEqual(asked, []);

      // A checksum file that lists several files
      const buf = toolOf("buf", "1.76.0", "linux", "x64");
      const list = `1111  buf-Linux-aarch64\n${hash("sha256")}  buf-Linux-x86_64\n2222  buf-Linux-x86_64.tar.gz\n`;
      const program = await fetchTool(buf, cache, serve({ "buf-Linux-x86_64": content, "sha256.txt": list }));
      assert.ok(statSync(program).mode & 0o100, "a program can be run");
      await assert.rejects(
        () => fetchTool(toolOf("buf", "1.76.0", "darwin", "arm64"), cache, serve({ "-arm64": content, ".txt": list })),
        /does not have the checksum/
      );
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  }
}
