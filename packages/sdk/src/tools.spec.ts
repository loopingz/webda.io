import { suite, test } from "@webda/test";
import * as assert from "assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fetchTool, toolOf, toolsCache, TOOL_VERSIONS } from "./tools.js";

/** A digest that is the one of no file */
const DIGEST = "a".repeat(64);

@suite
class ToolsTest {
  @test
  describesTheDownloadOfEachTool() {
    assert.deepStrictEqual(toolOf("openapi-generator", "7.10.0"), {
      name: "openapi-generator",
      version: "7.10.0",
      url: "https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/7.10.0/openapi-generator-cli-7.10.0.jar",
      file: "openapi-generator-cli-7.10.0.jar",
      sha256: ["615e014705af34861e789e0b2a11075d3c80db134f881e937265479a4a83996e"],
      executable: false
    });
    const names = (name: any, platform: string, arch: string) => toolOf(name, undefined, platform, arch).file;
    assert.strictEqual(names("buf", "darwin", "arm64"), "buf-Darwin-arm64");
    assert.strictEqual(names("buf", "linux", "arm64"), "buf-Linux-aarch64");
    assert.strictEqual(names("buf", "linux", "x64"), "buf-Linux-x86_64");
    assert.strictEqual(names("buf", "win32", "x64"), "buf-Windows-x86_64.exe");
    assert.strictEqual(names("protoc", "darwin", "arm64"), `protoc-${TOOL_VERSIONS.protoc}-osx-aarch_64.exe`);
    assert.strictEqual(names("protoc", "win32", "x64"), `protoc-${TOOL_VERSIONS.protoc}-windows-x86_64.exe`);
    const buf = toolOf("buf", `1.2.3@sha256:${DIGEST}`, "linux", "x64");
    assert.strictEqual(buf.url, "https://github.com/bufbuild/buf/releases/download/v1.2.3/buf-Linux-x86_64");
    assert.deepStrictEqual([buf.version, buf.sha256], ["1.2.3", [DIGEST]]);
    assert.strictEqual(
      toolOf("grpc-java", "1.68.1", "linux", "x64").url,
      "https://repo1.maven.org/maven2/io/grpc/protoc-gen-grpc-java/1.68.1/protoc-gen-grpc-java-1.68.1-linux-x86_64.exe"
    );
    assert.strictEqual(toolOf("protoc").version, TOOL_VERSIONS.protoc);
    assert.throws(
      () => toolOf("buf", `1.0.0@sha256:${DIGEST}`, "sunos", "x64"),
      /No download for the platform 'sunos'/
    );
    assert.throws(
      () => toolOf("protoc", `1.0.0@sha256:${DIGEST}`, "linux", "mips"),
      /No download for the architecture 'mips'/
    );
    // A version is a part of the URL
    assert.throws(() => toolOf("buf", "../1.0.0"), /Invalid version/);
    assert.throws(() => toolOf("buf", "1.0.0/../x"), /Invalid version/);
    assert.throws(() => toolOf("buf", `1.0.0@sha256:${DIGEST}@x`), /Invalid version/);
    assert.strictEqual(toolsCache({ XDG_CACHE_HOME: "/cache" }), join("/cache", "webda", "tools"));
    assert.strictEqual(toolsCache({}), join(homedir(), ".cache", "webda", "tools"));
  }

  @test
  everyFileHasADigestThatDoesNotComeWithIt() {
    // The versions this release was tested with: their digests are in the sources, for each platform they exist for
    for (const name of Object.keys(TOOL_VERSIONS) as (keyof typeof TOOL_VERSIONS)[]) {
      for (const platform of ["darwin", "linux", "win32"]) {
        for (const arch of ["x64", "arm64"]) {
          if (platform === "win32" && arch === "arm64" && name !== "buf" && name !== "openapi-generator") {
            // Not published
            assert.throws(() => toolOf(name, undefined, platform, arch), /The SHA-256 of .* is not known/);
            continue;
          }
          const tool = toolOf(name, undefined, platform, arch);
          assert.strictEqual(tool.sha256.length, 1);
          assert.match(tool.sha256[0], /^[0-9a-f]{64}$/);
        }
      }
    }
    // Another version: nothing tells what its file must be, but who chose it
    assert.throws(
      () => toolOf("buf", "1.77.0", "linux", "x64"),
      /The SHA-256 of buf-Linux-x86_64 is not known: give it with the version, '1.77.0@sha256:<digest of the file>'/
    );
    assert.throws(() => toolOf("openapi-generator", "7.0.0"), /The SHA-256 of openapi-generator-cli-7.0.0.jar/);
    for (const digest of ["", "sha256:abcd", `sha1:${DIGEST}`, DIGEST, `sha256:${DIGEST},`]) {
      assert.throws(() => toolOf("buf", `1.77.0@${digest}`, "linux", "x64"), /Invalid digest in/);
    }
    // One digest per platform the clients are generated on, and the tested version with a digest of its own
    const other = DIGEST.replace(/a/g, "b");
    assert.deepStrictEqual(toolOf("buf", `1.77.0@sha256:${DIGEST.toUpperCase()}, sha256:${other}`).sha256, [
      DIGEST,
      other
    ]);
    assert.deepStrictEqual(toolOf("buf", `1.76.0@sha256:${DIGEST}`).sha256, [DIGEST]);
  }

  @test
  async keepsADownloadThatHasItsDigest() {
    const cache = mkdtempSync(join(tmpdir(), "webda-tools-"));
    try {
      const content = Buffer.from("the tool");
      const sha256 = createHash("sha256").update(content).digest("hex");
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
      // The file of the tested version is not this one, whatever is published next to it: nothing is kept
      const tested = toolOf("openapi-generator", "7.10.0");
      const sha1 = createHash("sha1").update(content).digest("hex");
      await assert.rejects(
        () => fetchTool(tested, cache, serve({ ".jar": content, ".sha1": sha1 })),
        new RegExp(`\\.jar does not have the expected SHA-256 \\(it has ${sha256}\\)`)
      );
      assert.deepStrictEqual(asked, [tested.url]);
      assert.ok(!existsSync(join(cache, "openapi-generator")));

      const jar = toolOf("openapi-generator", `7.10.0@sha256:${sha256}`);
      await assert.rejects(() => fetchTool(jar, cache, serve({ ".jar": 404 })), /Cannot download .*\.jar: HTTP 404/);
      const path = await fetchTool(jar, cache, serve({ ".jar": content }));
      assert.strictEqual(path, join(cache, "openapi-generator", "7.10.0", "openapi-generator-cli-7.10.0.jar"));
      assert.strictEqual(readFileSync(path, "utf8"), "the tool");
      // Kept: the next use downloads nothing
      asked.length = 0;
      assert.strictEqual(await fetchTool(jar, cache, serve({})), path);
      assert.deepStrictEqual(asked, []);
      // For the user alone
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(path).mode & 0o777, 0o600);
        assert.strictEqual(statSync(join(cache, "openapi-generator", "7.10.0")).mode & 0o777, 0o700);
      }
      // Changed since: it is not run, and not replaced silently either
      writeFileSync(path, "another program");
      await assert.rejects(
        () => fetchTool(jar, cache, serve({ ".jar": content })),
        /openapi-generator-cli-7.10.0.jar is not the file that was downloaded \(sha256 [0-9a-f]{64}\): remove it/
      );
      assert.deepStrictEqual(asked, []);

      const buf = toolOf("buf", `1.76.0@sha256:${DIGEST},sha256:${sha256}`, "linux", "x64");
      const program = await fetchTool(buf, cache, serve({ "buf-Linux-x86_64": content }));
      assert.ok(statSync(program).mode & 0o100, "a program can be run");
      await assert.rejects(
        () => fetchTool(toolOf("buf", "1.76.0", "darwin", "arm64"), cache, serve({ "-arm64": content })),
        /does not have the expected SHA-256/
      );
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  }
}
