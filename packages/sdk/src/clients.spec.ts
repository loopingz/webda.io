import { suite, test } from "@webda/test";
import * as assert from "assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProgram, generateClient, graphqlDocuments, runProgram, type ClientSources } from "./clients.js";
import { toolOf, TOOL_VERSIONS, type ToolName } from "./tools.js";

/** The SHA-256 of an empty file: what the tools of these tests are */
const EMPTY = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const EMPTY_7_0_0 = `7.0.0@${EMPTY}`;
/** The tested versions, as empty files */
const EMPTY_TOOLS = Object.fromEntries(
  Object.entries(TOOL_VERSIONS).map(([name, version]) => [name, `${version}@${EMPTY}`])
);

@suite
class ClientsTest {
  root: string;
  cache: string;
  ran: Array<[string, string[]]>;

  beforeEach() {
    this.root = mkdtempSync(join(tmpdir(), "webda-clients-"));
    this.cache = join(this.root, "cache");
    this.ran = [];
  }

  afterEach() {
    rmSync(this.root, { recursive: true, force: true });
  }

  /**
   * Put a tool in the cache, as a former download left it
   * @param name - the tool
   * @param version - its version
   * @returns its path
   */
  cached(name: ToolName, version?: string): string {
    const tool = toolOf(name, version ?? EMPTY_TOOLS[name]);
    const path = join(this.cache, name, tool.version, tool.file);
    mkdirSync(join(this.cache, name, tool.version), { recursive: true });
    writeFileSync(path, "");
    return path;
  }

  /**
   * @param grpc - whether the application serves gRPC
   * @returns what an application describes
   */
  sources(grpc: boolean = true): ClientSources {
    const proto = join(this.root, "app", "app.proto");
    mkdirSync(join(this.root, "app"), { recursive: true });
    if (grpc) writeFileSync(proto, 'syntax = "proto3";');
    else rmSync(proto, { force: true });
    return {
      openapi: () => ({ openapi: "3.0.3" }),
      proto: () => ({ file: proto, package: "my.app" }),
      graphqlSchema: () => "type Query { tasks: [Task] }",
      manifest: () =>
        <any>{
          operations: {
            "Task.Get": {
              graphql: { kind: "query", name: "Task", args: { uuid: "String!" }, selection: { uuid: 1, name: 1 } }
            },
            "Task.Close": { graphql: { kind: "mutation", name: "taskClose" } },
            "Task.Export": {}
          }
        }
    };
  }

  /**
   * @param more - what this generation needs
   * @returns an environment that runs nothing and downloads nothing
   */
  env(more: object = {}) {
    return {
      cache: this.cache,
      run: async (command: string, args: string[]) => void this.ran.push([command, args]),
      fetcher: <any>(async (url: string) => assert.fail(`downloads ${url}`)),
      versions: EMPTY_TOOLS,
      path: join(this.root, "bin"),
      ...more
    };
  }

  @test
  async restRunsTheOpenAPIGenerator() {
    const jar = this.cached("openapi-generator", EMPTY_7_0_0);
    const outDir = join(this.root, "out");
    const files = await generateClient(
      { language: "go", transport: "rest", outDir, templates: "/templates", arguments: ["--skip-validate-spec"] },
      this.sources(),
      this.env({ versions: { "openapi-generator": EMPTY_7_0_0 } })
    );
    const document = join(outDir, "openapi.json");
    assert.deepStrictEqual(files, [document]);
    assert.deepStrictEqual(JSON.parse(readFileSync(document, "utf8")), { openapi: "3.0.3" });
    assert.deepStrictEqual(this.ran, [
      [
        "java",
        ["-jar", jar, "generate", "-g", "go", "-i", document, "-o", outDir, "-t", "/templates", "--skip-validate-spec"]
      ]
    ]);
    // The tested version, without templates
    this.ran = [];
    const tested = this.cached("openapi-generator");
    await generateClient({ language: "rust", transport: "rest", outDir }, this.sources(), this.env());
    assert.deepStrictEqual(this.ran[0][1], ["-jar", tested, "generate", "-g", "rust", "-i", document, "-o", outDir]);
  }

  @test
  async grpcRunsBufWithThePluginsOfTheMachine() {
    const buf = this.cached("buf");
    const protoc = this.cached("protoc");
    const grpcJava = this.cached("grpc-java");
    const outDir = join(this.root, "out");
    const template = () => JSON.parse(this.ran[0][1][3]);

    // The plugins of Go are installed by Go
    await assert.rejects(
      () => generateClient({ language: "go", transport: "grpc", outDir }, this.sources(), this.env()),
      (err: Error) => {
        assert.strictEqual(
          err.message,
          "Install the go plugins first:\n" +
            "  go install google.golang.org/protobuf/cmd/protoc-gen-go@latest\n" +
            "  go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest"
        );
        return true;
      }
    );
    const bin = join(this.root, "bin");
    mkdirSync(bin);
    for (const name of ["protoc-gen-go", "protoc-gen-go-grpc.exe"]) writeFileSync(join(bin, name), "");
    assert.deepStrictEqual(
      await generateClient(
        { language: "go", transport: "grpc", outDir, arguments: ["--debug"] },
        this.sources(),
        this.env()
      ),
      []
    );
    assert.ok(existsSync(outDir));
    assert.strictEqual(this.ran[0][0], buf);
    assert.deepStrictEqual(
      [...this.ran[0][1].slice(0, 3), ...this.ran[0][1].slice(4)],
      ["generate", join(this.root, "app"), "--template", "-o", outDir, "--debug"]
    );
    const opt = ["paths=source_relative", "Mapp.proto=./;my_app"];
    assert.deepStrictEqual(template(), {
      version: "v2",
      plugins: [
        { local: join(bin, "protoc-gen-go"), out: ".", opt },
        { local: join(bin, "protoc-gen-go-grpc.exe"), out: ".", opt }
      ]
    });

    // Java: the generator of protoc, and a plugin that is downloaded
    this.ran = [];
    await generateClient({ language: "java", transport: "grpc", outDir }, this.sources(), this.env());
    assert.deepStrictEqual(template().plugins, [
      { protoc_builtin: "java", protoc_path: protoc, out: "." },
      { local: grpcJava, out: "." }
    ]);

    // Your own template, for any language
    this.ran = [];
    await generateClient(
      { language: "swift", transport: "grpc", outDir, templates: "/app/buf.gen.yaml" },
      this.sources(),
      this.env()
    );
    assert.strictEqual(this.ran[0][1][3], "/app/buf.gen.yaml");
    await assert.rejects(
      () => generateClient({ language: "swift", transport: "grpc", outDir }, this.sources(), this.env()),
      /No gRPC plugins known for 'swift' \(go, rust, java, php, python, csharp, ruby, kotlin\): give your own buf.gen.yaml/
    );
    // No proto file: gRPC is not served, or the application is not built
    await assert.rejects(
      () => generateClient({ language: "java", transport: "grpc", outDir }, this.sources(false), this.env()),
      /The application has no proto file/
    );
    await assert.rejects(
      () =>
        generateClient(
          { language: "java", transport: "grpc", outDir },
          { ...this.sources(), proto: () => undefined },
          this.env()
        ),
      /The application has no proto file/
    );
  }

  @test
  async graphqlWritesTheSchemaAndADocumentPerOperation() {
    const outDir = join(this.root, "out");
    const files = await generateClient({ language: "go", transport: "graphql", outDir }, this.sources(), this.env());
    assert.deepStrictEqual(files, [join(outDir, "schema.graphql"), join(outDir, "operations.graphql")]);
    assert.strictEqual(readFileSync(files[0], "utf8"), "type Query { tasks: [Task] }");
    assert.strictEqual(
      readFileSync(files[1], "utf8"),
      "# Task.Get\nquery Task_Get($uuid: String!) {\n  Task(uuid: $uuid) { uuid name }\n}\n\n" +
        "# Task.Close\nmutation Task_Close {\n  taskClose\n}\n"
    );
    assert.deepStrictEqual(this.ran, []);
    assert.strictEqual(graphqlDocuments(<any>{ operations: {} }), "");
    // Nothing to run or download: no environment is needed
    rmSync(outDir, { recursive: true });
    await generateClient({ language: "go", transport: "graphql", outDir }, this.sources());
    assert.ok(existsSync(files[1]));
    await assert.rejects(
      () =>
        generateClient(
          { language: "go", transport: "graphql", outDir },
          { ...this.sources(), graphqlSchema: () => undefined },
          this.env()
        ),
      /The application does not serve GraphQL/
    );
  }

  @test
  async runsAProgramAndFindsItOnThePath() {
    await runProgram(process.execPath, ["-e", "process.exit(0)"]);
    await assert.rejects(() => runProgram(process.execPath, ["-e", "process.exit(3)"]), /ended with 3/);
    await assert.rejects(
      () => runProgram(join(this.root, "missing-program"), []),
      /Cannot run missing-program: .*ENOENT/
    );
    const bin = join(this.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "tool"), "");
    chmodSync(join(bin, "tool"), 0o755);
    const previous = process.env.PATH;
    try {
      process.env.PATH = [join(this.root, "nothing"), bin].join(process.platform === "win32" ? ";" : ":");
      assert.strictEqual(findProgram("tool"), join(bin, "tool"));
      assert.strictEqual(findProgram("other"), undefined);
      delete process.env.PATH;
      assert.strictEqual(findProgram("tool"), undefined);
    } finally {
      process.env.PATH = previous;
    }
  }
}
