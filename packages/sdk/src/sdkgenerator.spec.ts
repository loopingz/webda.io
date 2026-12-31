import { suite, test } from "@webda/test";
import * as assert from "assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { SAMPLE_APP, SampleAppTest } from "../test/sample-app.js";
import { SdkManifestBuilder } from "./manifest.js";
import { toolOf } from "./tools.js";
import { DEFAULT_SHARED_IMPORTS, SdkGenerator } from "./sdkgenerator.service.js";
import { useSchemaDefaults } from "@webda/core/lib/test/objects.js";

useSchemaDefaults();

@suite
class SdkGeneratorTest extends SampleAppTest {
  @test
  defaultsItsParameters() {
    const params = SdkGenerator.createConfiguration();
    assert.strictEqual(params.outDir, ".webda/sdk");
    assert.strictEqual(params.models, true);
    assert.deepStrictEqual(params.sharedImports, DEFAULT_SHARED_IMPORTS);
  }

  @test
  async writesTheSdkFromTheBuildHookAndTheCommand() {
    const root = mkdtempSync(join(tmpdir(), "webda-sdkgen-"));
    const params = this.generator.getParameters();
    const outDir = params.outDir;
    params.outDir = join(root, "default");
    params.package = { name: "@demo/sdk" };
    try {
      // Build hook and command without a folder: the `outDir` parameter
      await this.generator.build();
      const files = readdirSync(join(root, "default")).sort();
      assert.deepStrictEqual(files, [
        "index.ts",
        "manifest.json",
        "models.ts",
        "operations.ts",
        "package.json",
        "types.ts"
      ]);
      assert.strictEqual(JSON.parse(readFileSync(join(root, "default", "package.json"), "utf8")).name, "@demo/sdk");
      rmSync(join(root, "default"), { recursive: true });
      await this.generator.generate();
      assert.ok(existsSync(join(root, "default", "index.ts")));
      // Command with a folder
      await this.generator.generate(join(root, "other"));
      assert.ok(existsSync(join(root, "other", "operations.ts")));
    } finally {
      params.outDir = outDir;
      params.package = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  }

  @test
  async printsTheManifest() {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await this.generator.printManifest();
      const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
      const manifest = JSON.parse(output);
      assert.strictEqual(manifest.version, 1);
      assert.strictEqual(manifest.namespace, "WebdaDemo");
      assert.ok(manifest.operations["Company.Get"]);
    } finally {
      write.mockRestore();
    }
  }
}

@suite
class SdkGeneratorLanguagesTest extends SampleAppTest {
  @test
  async generatesAClientInAnotherLanguage() {
    const root = mkdtempSync(join(tmpdir(), "webda-sdkgen-"));
    const generator: any = this.generator;
    const params = generator.getParameters();
    const ran: Array<[string, string[]]> = [];
    const app = (path: string) => join(SAMPLE_APP, path);
    // A tool that is in the cache is not downloaded
    const version = "7.0.0@sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const jar = toolOf("openapi-generator", version);
    mkdirSync(join(root, jar.name, jar.version), { recursive: true });
    writeFileSync(join(root, jar.name, jar.version, jar.file), "");
    params.toolsCache = root;
    params.toolVersions = { "openapi-generator": version };
    const environment = generator.clientEnvironment();
    assert.deepStrictEqual(environment, { cache: root, versions: { "openapi-generator": version } });
    generator.clientEnvironment = () => ({
      ...environment,
      run: async (command: string, args: string[]) => void ran.push([command, args])
    });
    try {
      // The language as the `languages` parameter describes it
      params.languages = {
        go: { outDir: join(root, "go"), templates: "templates/go", arguments: ["--minimal-update"] }
      };
      await generator.generate(undefined, "go");
      assert.strictEqual(ran[0][0], "java");
      assert.deepStrictEqual(ran[0][1].slice(2), [
        "generate",
        "-g",
        "go",
        "-i",
        join(root, "go", "openapi.json"),
        "-o",
        join(root, "go"),
        "-t",
        app("templates/go"),
        "--minimal-update"
      ]);
      const document = JSON.parse(readFileSync(join(root, "go", "openapi.json"), "utf8"));
      assert.ok(document.paths["/companies"], "the OpenAPI document of the application");

      // The command line wins, and a language needs no parameter
      await assert.rejects(
        () => generator.generate(join(root, "rust"), "rust", "graphql"),
        /The application does not serve GraphQL/
      );
      assert.ok(!existsSync(join(root, "rust")), "no GraphQL service: nothing is written");
      assert.strictEqual(ran.length, 1);
      await assert.rejects(() => generator.generate(undefined, "go", "soap"), /Unknown transport 'soap'/);
      await assert.rejects(
        () => generator.writeClient("java", { transport: "grpc" }),
        /The application has no proto file/
      );
      // An application that serves gRPC and GraphQL
      const manifest = generator.manifest();
      this.stub(generator, "manifest").returns({
        ...manifest,
        transports: { ...manifest.transports, grpc: { package: "demo", protoFile: ".webda/app.proto" } }
      });
      this.stub(SdkManifestBuilder.prototype, "serviceNamed").returns({ schemaText: () => "type Query" });
      const sources = generator.clientSources();
      assert.deepStrictEqual(sources.proto(), { file: app(".webda/app.proto"), package: "demo" });
      assert.strictEqual(sources.graphqlSchema(), "type Query");
      assert.strictEqual(sources.manifest().namespace, "WebdaDemo");
      assert.strictEqual(await generator.writeClient("php", { transport: "graphql" }), app(".webda/sdk-php"));
      assert.ok(existsSync(app(".webda/sdk-php/operations.graphql")));
      // TypeScript stays the generated SDK
      const written = this.stub(generator, "write").resolves("");
      await generator.generate("somewhere", "typescript");
      assert.deepStrictEqual(written.firstCall.args, ["somewhere"]);
    } finally {
      delete generator.clientEnvironment;
      params.languages = params.toolsCache = params.toolVersions = undefined;
      rmSync(app(".webda/sdk-php"), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
}
