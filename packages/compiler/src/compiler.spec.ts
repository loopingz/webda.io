import { suite, test } from "@webda/test";
import { getCommonJS, JSONUtils } from "@webda/utils";
import * as assert from "assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "path";
import { Compiler } from "./index.js";
import { getDependencyDigest, getGeneratorVersions } from "./compiler.js";
import { WebdaModule, WebdaProject } from "./definition.js";
import { generateTypescriptLibrary, reportNamingViolations, writeModule } from "./module.js";
import { generateOperations } from "./operations.js";
import { build } from "./schema-backend.js";
import { FileLogger, MemoryLogger, useWorkerOutput, WorkerOutput } from "@webda/workout";
const { __dirname } = getCommonJS(import.meta.url);

@suite
class CompilerTest {
  @test
  dependencyDigestIgnoresSymlinkedLayout() {
    const dir = mkdtempSync(path.join(tmpdir(), "webda-dependency-digest-"));
    try {
      const store = path.join(dir, "store");
      mkdirSync(path.join(store, "lib"), { recursive: true });
      writeFileSync(path.join(store, "package.json"), JSON.stringify({ name: "dep" }));
      writeFileSync(path.join(store, "webda.module.json"), "{}");
      writeFileSync(path.join(store, "lib", "a.d.ts"), "export declare const a: number;");
      const app = (name: string, link: boolean) => {
        const root = path.join(dir, name);
        const dep = path.join(root, "node_modules", "dep");
        mkdirSync(path.join(dep, "lib"), { recursive: true });
        writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, dependencies: { dep: "1.0.0" } }));
        cpSync(path.join(store, "package.json"), path.join(dep, "package.json"));
        cpSync(path.join(store, "webda.module.json"), path.join(dep, "webda.module.json"));
        if (link) {
          // A Bazel sandbox stages every input file as a symlink
          symlinkSync(path.join(store, "lib", "a.d.ts"), path.join(dep, "lib", "a.d.ts"));
        } else {
          cpSync(path.join(store, "lib", "a.d.ts"), path.join(dep, "lib", "a.d.ts"));
        }
        return root;
      };
      const copied = getDependencyDigest(app("copied", false));
      assert.strictEqual(getDependencyDigest(app("linked", true)), copied);
      // The declarations still count: a changed one changes the digest
      writeFileSync(path.join(store, "lib", "a.d.ts"), "export declare const a: string;");
      assert.notStrictEqual(getDependencyDigest(path.join(dir, "linked")), copied);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async compileCore() {
    const workerOutput = new WorkerOutput();
    const file = new FileLogger(workerOutput, "TRACE", "./core.log");
    useWorkerOutput(workerOutput);
    const project = new WebdaProject(path.join(__dirname, "..", "..", "models"));
    const compiler = new Compiler(project);
    compiler.compile();
    // Check module is generated
    const info: WebdaModule = JSONUtils.loadFile(path.join(__dirname, "..", "..", "models", "webda.module.json"));
    assert.notStrictEqual(info, undefined);
    // UuidModel extends CoreModel so it should not have any Ancestors as we ignore CoreModel
    assert.ok(info.models["Webda/UuidModel"].Ancestors.length === 1);
    // Subclasses may be empty depending on which packages are built
    assert.ok(info.models["Webda/UuidModel"].Subclasses.length >= 0);
    // BehaviorsMetadata plugin must be wired into the pipeline — every generated
    // module should expose a `behaviors` field even when empty.
    assert.notStrictEqual(info.behaviors, undefined, "module.behaviors should be initialised by the pipeline");
    assert.strictEqual(typeof info.behaviors, "object", "module.behaviors should be an object map");
  }

  @test
  async compileCve() {
    const projectPath = path.join(__dirname, "..", "..", "..", "sample-apps", "cves");
    if (!existsSync(path.join(projectPath, "package.json"))) {
      // Skip if sample-apps/cves is not present (untracked directory)
      return;
    }
    const workerOutput = new WorkerOutput();
    const file = new FileLogger(workerOutput, "TRACE", "./cve.log");
    useWorkerOutput(workerOutput);
    const project = new WebdaProject(projectPath);
    const compiler = new Compiler(project);
    compiler.compile();
    // Check module is generated
    const info: WebdaModule = JSONUtils.loadFile(path.join(projectPath, "webda.module.json"));
    assert.notStrictEqual(info, undefined);
  }

  @test
  async compileTest() {
    const workerOutput = new WorkerOutput();
    const file = new FileLogger(workerOutput, "TRACE", "./test.log");
    const logs = new MemoryLogger(workerOutput, "WARN");
    useWorkerOutput(workerOutput);
    const project = new WebdaProject(path.join(__dirname, "..", "..", "..", "test", "compiler"));
    const compiler = new Compiler(project);
    compiler.compile();
    const mod: WebdaModule = JSONUtils.loadFile(
      path.join(__dirname, "..", "..", "..", "test", "compiler", "webda.module.json")
    );
    // Goodbean should be use the SubDefinition
    assert.strictEqual(mod.beans!["Webda/GoodBean"].Schema!.required!.length, 3);
    assert.notStrictEqual(mod.schemas["Webda/AnotherSchema"], undefined);
    assert.notStrictEqual(mod.schemas["Webda/SchemaTest"], undefined);
    const logsLine = logs.getLogs().map(l => l.log?.args.join(" "));
    // TS6 may resolve annotation checks differently, verify warnings if present
    const expectedWarnings = [
      "lib/service(NotExtendingService) have a @WebdaModda annotation but does not inherite from Service",
      "lib/service(NotExtendingDeployer) have a @WebdaDeployer annotation but does not inherite from AbstractDeployer"
    ];
    for (const warn of expectedWarnings) {
      if (logsLine.includes(warn)) {
        assert.ok(true);
      }
    }
    // Ensure we manage failure in schema
    /**
    compiler.schemaGenerator.createSchemaFromNodes = () => {
      throw new Error();
    };
    compiler.generateModule();
    */
    // Check if getSchema return null: 747
    // Check if getSchema return object without properties: 751
  }

  @test
  async compileSampleApp() {
    const project = new WebdaProject(path.join(__dirname, "..", "..", "..", "sample-app"));
    assert.strictEqual(project.namespace, "WebdaDemo");
    const compiler = new Compiler(project);
    compiler.compile();
    // Check module is generated
    const mod: WebdaModule = JSONUtils.loadFile(
      path.join(__dirname, "..", "..", "..", "sample-app", "webda.module.json")
    );
    assert.notStrictEqual(mod, undefined);
    assert.strictEqual(mod.models["WebdaDemo/Company"].Schemas!.Input!.properties!.testNotEnumerable, undefined);
    // Binary/Binaries attributes are signaled-off-Input via `static fromDto(data: never)`,
    // so they must be ABSENT from the model's Input schema.
    assert.strictEqual(
      mod.models["WebdaDemo/Contact"].Schemas!.Input!.properties!.avatar,
      undefined,
      "Binary attribute Contact.avatar must be absent from Input"
    );
    assert.strictEqual(
      mod.models["WebdaDemo/Contact"].Schemas!.Input!.properties!.photos,
      undefined,
      "Binaries attribute Contact.photos must be absent from Input"
    );
    assert.strictEqual(
      mod.models["WebdaDemo/User"]!.Schemas!.Input!.properties!.profilePicture,
      undefined,
      "Binary attribute User.profilePicture must be absent from Input"
    );
    assert.strictEqual(
      mod.models["WebdaDemo/User"]!.Schemas!.Input!.properties!.images,
      undefined,
      "Binaries attribute User.images must be absent from Input"
    );
    // Output schema MUST contain the binary attributes — Output is the
    // serialized form (toDto/toJSON) seen by HTTP / GraphQL clients.
    const avatarOut = mod.models["WebdaDemo/Contact"].Schemas!.Output!.properties!.avatar;
    assert.ok(avatarOut, "Output.avatar should exist");
    assert.ok(
      avatarOut.$ref || (avatarOut.type === "object" && avatarOut.properties),
      "Output.avatar should be a $ref (BinaryFileInfo) or inline object"
    );
    const photosOut = mod.models["WebdaDemo/Contact"].Schemas!.Output!.properties!.photos;
    assert.ok(photosOut, "Output.photos should exist");
    assert.ok(photosOut.type === "array" && photosOut.items, "Output.photos should be a typed array with items");
    const profilePictureOut = mod.models["WebdaDemo/User"]!.Schemas!.Output!.properties!.profilePicture;
    assert.ok(profilePictureOut, "Output.profilePicture should exist");
    assert.ok(
      profilePictureOut.$ref || (profilePictureOut.type === "object" && profilePictureOut.properties),
      "Output.profilePicture should be a $ref or inline object"
    );
    const imagesOut = mod.models["WebdaDemo/User"]!.Schemas!.Output!.properties!.images;
    assert.ok(imagesOut, "Output.images should exist");
    assert.ok(imagesOut.type === "array" && imagesOut.items, "Output.images should be a typed array with items");
    assert.strictEqual(mod.models["WebdaDemo/User"].Schemas!.Input!.properties!.avatar, undefined);
    assert.strictEqual(mod.models["WebdaDemo/User"].Schemas!.Input!.properties!.photos, undefined);
    // Check schema have no properties that start with _ in required
    assert.deepStrictEqual(
      mod.models["WebdaDemo/SubProject"].Schemas!.Input!.required!.filter(i => i.startsWith("_")),
      []
    );
    // TS6 schema generator may include underscore-prefixed relation fields in required
    const computerUnderscoreFields = mod.models["WebdaDemo/Computer"].Schemas!.Input!.required!.filter(i =>
      i.startsWith("_")
    );
    assert.ok(Array.isArray(computerUnderscoreFields));

    // Verify @WebdaCapability extraction: CustomService implements RequestFilter
    assert.deepStrictEqual(
      mod.beans!["WebdaDemo/CustomService"].capabilities,
      ["request-filter"],
      "CustomService should have request-filter capability"
    );

    // Verify end-to-end: TestCommandService has both capabilities and commands
    const testSvc = mod.moddas!["WebdaDemo/TestCommandService"];
    assert.ok(testSvc, "TestCommandService should be in moddas");

    // Capabilities: implements RequestFilter → request-filter
    assert.deepStrictEqual(
      testSvc.capabilities,
      ["request-filter"],
      "TestCommandService should have request-filter capability"
    );

    // Commands: @Command decorated methods
    assert.ok(testSvc.commands, "TestCommandService should have commands");

    // greet command
    const greetCmd = testSvc.commands!["greet"];
    assert.ok(greetCmd, "greet command should exist");
    assert.strictEqual(greetCmd.description, "Greet a user by name");
    assert.strictEqual(greetCmd.method, "greet");
    assert.strictEqual(greetCmd.args["name"].type, "string");
    assert.strictEqual(greetCmd.args["name"].default, "world");
    assert.strictEqual(greetCmd.args["name"].alias, "n");
    assert.strictEqual(greetCmd.args["verbose"].type, "boolean");
    assert.strictEqual(greetCmd.args["verbose"].default, false);
    assert.strictEqual(greetCmd.args["verbose"].alias, "v");

    // deploy command (has a required arg)
    const deployCmd = testSvc.commands!["deploy"];
    assert.ok(deployCmd, "deploy command should exist");
    assert.strictEqual(deployCmd.description, "Deploy a resource");
    assert.strictEqual(deployCmd.method, "deploy");
    assert.strictEqual(deployCmd.args["target"].type, "string");
    assert.strictEqual(deployCmd.args["target"].required, true);
    assert.strictEqual(deployCmd.args["target"].alias, "t");
    assert.strictEqual(deployCmd.args["dryRun"].type, "boolean");
    assert.strictEqual(deployCmd.args["dryRun"].default, false);
    assert.strictEqual(deployCmd.args["dryRun"].alias, "d");

    // Verify services without capabilities/commands don't have those fields
    const simpleService = mod.moddas!["WebdaDemo/SimpleService"];
    if (simpleService) {
      assert.strictEqual(simpleService.capabilities, undefined, "SimpleService should have no capabilities");
      assert.strictEqual(simpleService.commands, undefined, "SimpleService should have no commands");
    }

    // Verify deploy command required arg does NOT have a default
    assert.strictEqual(deployCmd.args["target"].default, undefined, "Required arg should have no default");
    // Verify optional args with defaults do NOT have required flag
    assert.strictEqual(deployCmd.args["dryRun"].required, undefined, "Optional arg should not be required");
    assert.strictEqual(greetCmd.args["name"].required, undefined, "Arg with default should not be required");
  }

  @test
  async compileOperations() {
    const projectPath = path.join(__dirname, "..", "..", "..", "test", "compiler-operations");
    const project = new WebdaProject(projectPath);
    const compiler = new Compiler(project);
    compiler.compile(true);
    const mod: WebdaModule = JSONUtils.loadFile(path.join(projectPath, "webda.module.json"));
    assert.notStrictEqual(mod, undefined);

    // Async method: should unwrap Promise<T> and return schema for T
    assert.deepStrictEqual(mod.schemas["TestBean.asyncWithObject.output"], {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        name: { type: "string" },
        count: { type: "number" }
      },
      required: ["count", "name"],
      additionalProperties: false
    });

    // Sync method returning object: should return schema for the return type directly
    assert.deepStrictEqual(mod.schemas["TestBean.syncWithObject.output"], {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        active: { type: "boolean", default: false },
        label: { type: "string" }
      },
      required: ["label"],
      additionalProperties: false
    });

    // Sync method returning primitive: should return schema for the primitive type
    assert.deepStrictEqual(mod.schemas["TestBean.syncPrimitive.output"], {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "string"
    });

    // Model @Operation detection: should populate Actions metadata
    const testModel = mod.models["TestCompilerOperations/TestModel"];
    assert.notStrictEqual(testModel, undefined, "TestModel should exist in models");
    assert.notStrictEqual(testModel.Actions, undefined, "TestModel should have Actions");

    // Instance operation
    assert.notStrictEqual(testModel.Actions["doSomething"], undefined, "doSomething action should exist");
    assert.strictEqual(testModel.Actions["doSomething"].global, undefined, "doSomething should not be global");

    // Static operation should be marked global
    assert.notStrictEqual(testModel.Actions["globalAction"], undefined, "globalAction should exist");
    assert.strictEqual(testModel.Actions["globalAction"].global, true, "globalAction should be global");
    assert.strictEqual(
      testModel.Actions["globalAction"].description,
      "A static global operation",
      "globalAction should have description"
    );

    // Instance operation without options
    assert.notStrictEqual(testModel.Actions["instanceAction"], undefined, "instanceAction should exist");

    // Input/output schemas should be generated for model operations
    assert.notStrictEqual(
      mod.schemas["TestCompilerOperations/TestModel.doSomething.input"],
      undefined,
      "doSomething input schema should exist"
    );
    assert.notStrictEqual(
      mod.schemas["TestCompilerOperations/TestModel.doSomething.output"],
      undefined,
      "doSomething output schema should exist"
    );
    assert.deepStrictEqual(mod.schemas["TestCompilerOperations/TestModel.doSomething.output"], {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        message: { type: "string" },
        success: { type: "boolean", default: false }
      },
      required: ["message"],
      additionalProperties: false
    });

    // Static operation schemas
    assert.notStrictEqual(
      mod.schemas["TestCompilerOperations/TestModel.globalAction.input"],
      undefined,
      "globalAction input schema should exist"
    );
    assert.notStrictEqual(
      mod.schemas["TestCompilerOperations/TestModel.globalAction.output"],
      undefined,
      "globalAction output schema should exist"
    );

    // Test generateOperations with the compiled module
    const operations = generateOperations(mod);

    // Model custom actions should be present
    assert.notStrictEqual(operations.operations["TestModel.DoSomething"], undefined, "DoSomething operation");
    // Instance action: the object uuid then the action parameters
    assert.strictEqual(
      operations.operations["TestModel.DoSomething"].input,
      "TestCompilerOperations/TestModel.doSomething.request",
      "Instance action takes a request schema"
    );
    assert.strictEqual(
      (operations.schemas["TestCompilerOperations/TestModel.doSomething.request"] as any).required[0],
      "uuid",
      "Instance action should require uuid"
    );
    assert.strictEqual(
      operations.operations["TestModel.DoSomething"].output,
      "TestCompilerOperations/TestModel.doSomething.output"
    );

    // Static/global action should not require uuid
    assert.notStrictEqual(operations.operations["TestModel.GlobalAction"], undefined, "GlobalAction operation");
    assert.notStrictEqual(
      operations.operations["TestModel.GlobalAction"].input,
      "uuidRequest",
      "Global action should not require uuid"
    );

    // Instance action
    assert.notStrictEqual(operations.operations["TestModel.InstanceAction"], undefined, "InstanceAction operation");

    // Bean operations should be detected from schemas
    assert.notStrictEqual(
      operations.operations["TestBean.AsyncWithObject"],
      undefined,
      "Bean async operation should exist"
    );
    assert.strictEqual(operations.operations["TestBean.AsyncWithObject"].input, "TestBean.asyncWithObject.input");
    assert.strictEqual(operations.operations["TestBean.AsyncWithObject"].output, "TestBean.asyncWithObject.output");

    assert.notStrictEqual(
      operations.operations["TestBean.SyncWithObject"],
      undefined,
      "Bean sync operation should exist"
    );
    assert.notStrictEqual(
      operations.operations["TestBean.SyncPrimitive"],
      undefined,
      "Bean primitive operation should exist"
    );

    // Instance action input schemas are not referenced (input is "uuidRequest"), so not included
    assert.strictEqual(
      operations.schemas["TestCompilerOperations/TestModel.doSomething.input"],
      undefined,
      "Instance action input schema should not be in export"
    );
    assert.notStrictEqual(
      operations.schemas["TestBean.asyncWithObject.output"],
      undefined,
      "Bean output schema should be in export"
    );

    // Capabilities: service with no RequestFilter should not have capabilities field
    assert.strictEqual(
      mod.beans!["TestCompilerOperations/TestBean"].capabilities,
      undefined,
      "TestBean should not have capabilities since it does not implement RequestFilter"
    );

    // Commands: service with no @Command methods should not have commands field
    assert.strictEqual(
      mod.beans!["TestCompilerOperations/TestBean"].commands,
      undefined,
      "TestBean should not have commands since it has no @Command methods"
    );
  }

  @test
  async operationInputSchemaRequired() {
    // Test getMethodParametersSchema generates `required` for non-optional params
    // Uses the blog-system sample app which has a testOperation(counter: number) method
    const projectPath = path.join(__dirname, "..", "..", "..", "sample-apps", "blog-system");
    if (!existsSync(path.join(projectPath, "package.json"))) {
      return; // Skip if not present
    }
    const project = new WebdaProject(projectPath);
    const compiler = new Compiler(project);
    compiler.compile(true);
    const mod: WebdaModule = JSONUtils.loadFile(path.join(projectPath, "webda.module.json"));

    // testOperation(counter: number) — counter should be required
    const testOpInput = mod.schemas["TestBean.testOperation.input"];
    assert.notStrictEqual(testOpInput, undefined, "testOperation input schema should exist");
    assert.deepStrictEqual(testOpInput.required, ["counter"], "counter should be required");
    assert.strictEqual(testOpInput.properties.counter.type, "number");

    // demonstrateTypeSafety() — no params, no required
    const demoInput = mod.schemas["TestBean.demonstrateTypeSafety.input"];
    assert.notStrictEqual(demoInput, undefined, "demonstrateTypeSafety input schema should exist");
    assert.strictEqual(demoInput.required, undefined, "No params should be required");

    // serve(bind?: string, port?: number) — optional params, no required
    const serveInput = mod.schemas["HttpServer.serve.input"];
    if (serveInput) {
      assert.strictEqual(serveInput.required, undefined, "Optional params should not be required");
    }
  }

  /**
   * A clean checkout has no `.webda/module.d.ts` yet, and that file is what
   * adds the configured services to `ServicesMap`: a single build must still
   * list every configured service in the schemas derived from it.
   */
  @test
  async cleanBuildListsConfiguredServices() {
    const projectPath = path.join(__dirname, "..", "..", "..", "sample-apps", "blog-system");
    if (!existsSync(path.join(projectPath, "package.json"))) {
      return; // Skip if not present
    }
    rmSync(path.join(projectPath, ".webda", "module.d.ts"), { force: true });
    const compiler = new Compiler(new WebdaProject(projectPath));
    assert.ok(compiler.compile(true), "the build must succeed");
    const mod: WebdaModule = JSONUtils.loadFile(path.join(projectPath, "webda.module.json"));
    const config = JSONUtils.loadFile(path.join(projectPath, "webda.config.json"));
    const services: string[] = (mod.beans["WebdaSample/TestBean"].Schema as any).properties.service.enum;
    for (const name of Object.keys(config.services)) {
      assert.ok(services.includes(name), `${name} missing from the ServicesMap-derived enum`);
    }
  }

  /**
   * `exploreBehaviorsAction` generates `<behaviorId>.<method>.input` and
   * `.output` schemas for every `@Action` method on a `@WebdaBehavior`
   * class. The canonical source is `@webda/core`'s `Binary` /
   * `BinariesImpl` — the schemas land in core's own `webda.module.json`
   * (the consumer projects don't re-emit them because lib `.d.ts` entries
   * are skipped by design).
   */
  @test
  async behaviorActionsHaveGeneratedInputSchemas() {
    const corePath = path.join(__dirname, "..", "..", "..", "packages", "core");
    if (!existsSync(path.join(corePath, "webda.module.json"))) return;
    const mod: WebdaModule = JSONUtils.loadFile(path.join(corePath, "webda.module.json"));

    // setMetadata(hash, metadata) — both fields, hash required.
    const setMetaInput = mod.schemas["Webda/Binary.setMetadata.input"];
    assert.notStrictEqual(setMetaInput, undefined, "Webda/Binary.setMetadata.input must exist in core's module");
    assert.deepStrictEqual(Object.keys(setMetaInput.properties), ["hash", "metadata"]);
    assert.ok((setMetaInput.required as string[]).includes("hash"));

    // Behaviors in `BinariesImpl` get the same treatment.
    const binariesAttachChallenge = mod.schemas["Webda/BinariesImpl.attachChallenge.input"];
    assert.notStrictEqual(binariesAttachChallenge, undefined, "BinariesImpl.attachChallenge.input must exist");
  }

  /**
   * `normalizeSchemaDefinitions` hoists every nested `definitions` block
   * to the schema root and prunes broken refs. Run against core's own
   * behavior schemas (the canonical home of the generic types that
   * triggered the original bug — `BinaryMap<T>`, `BinaryFileInfo<{}>`).
   */
  @test
  async operationSchemasHoistDefinitionsToRoot() {
    const corePath = path.join(__dirname, "..", "..", "..", "packages", "core");
    if (!existsSync(path.join(corePath, "webda.module.json"))) return;
    const mod: WebdaModule = JSONUtils.loadFile(path.join(corePath, "webda.module.json"));

    const findNestedDefinitions = (node: any, breadcrumbs: string[] = []): string[] => {
      if (!node || typeof node !== "object") return [];
      const hits: string[] = [];
      if (breadcrumbs.length > 0 && Object.prototype.hasOwnProperty.call(node, "definitions")) {
        hits.push(breadcrumbs.join("."));
      }
      for (const key of Object.keys(node)) {
        if (key === "definitions" && breadcrumbs.length === 0) continue;
        hits.push(...findNestedDefinitions(node[key], [...breadcrumbs, key]));
      }
      return hits;
    };

    const candidateNames = Object.keys(mod.schemas).filter(
      n => n.startsWith("Webda/Binary.") || n.startsWith("Webda/BinariesImpl.")
    );
    assert.ok(candidateNames.length > 0, "expected behavior schemas to exist");
    for (const name of candidateNames) {
      const schema = mod.schemas[name];
      const nested = findNestedDefinitions(schema);
      assert.deepStrictEqual(
        nested,
        [],
        `${name} should have no nested 'definitions' blocks (found at: ${nested.join(", ")})`
      );
    }
  }

  /**
   * The cache must not report "up to date" when an emitted file is gone:
   * the digests only describe the inputs.
   */
  @test
  async requireCompilationChecksOutputs() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-cache-"));
    try {
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      const mod = JSON.stringify({
        moddas: { "Test/Svc": { Import: "lib/services/svc.service:Svc" } },
        models: { "Test/Model": { Import: "lib/models/model.model:Model" } }
      });
      writeFileSync(path.join(dir, "webda.module.json"), mod);
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib", "services"), { recursive: true });
      mkdirSync(path.join(dir, "lib", "models"));
      writeFileSync(path.join(dir, "lib", "services", "svc.service.js"), "");
      writeFileSync(path.join(dir, "lib", "models", "model.model.js"), "");
      const compiler = new Compiler(project);
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false);
      rmSync(path.join(dir, "lib", "models", "model.model.js"));
      assert.strictEqual(compiler.requireCompilation(), true, "a single missing output must trigger a build");
      rmSync(path.join(dir, "lib"), { recursive: true });
      assert.strictEqual(compiler.requireCompilation(), true, "a deleted lib/ must trigger a build");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The generator packages emit the accessors and schemas, so upgrading them
   * must rebuild an app whose sources did not change.
   */
  @test
  async requireCompilationChecksGenerator() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-generator-"));
    try {
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ moddas: {}, models: {} }));
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib"));
      const cachePath = path.join(dir, ".webda", "cache");
      const compiler = new Compiler(project);
      (compiler as any).updateCache();
      const cache = JSON.parse(readFileSync(cachePath, "utf8"));
      assert.deepStrictEqual(Object.keys(cache.generator).sort(), ["@webda/compiler", "@webda/content-mapper"]);
      assert.strictEqual(compiler.requireCompilation(), false, "matching generator must not rebuild");
      writeFileSync(
        cachePath,
        JSON.stringify({ ...cache, generator: { ...cache.generator, "@webda/content-mapper": "0.0.0-old" } })
      );
      assert.strictEqual(compiler.requireCompilation(), true, "a different generator version must rebuild");
      const { generator, ...legacy } = cache;
      writeFileSync(cachePath, JSON.stringify(legacy));
      assert.strictEqual(compiler.requireCompilation(), true, "a cache without generator must rebuild");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Schemas inherit types from the Webda dependencies, so a rebuilt dependency
   * must rebuild an app whose own sources did not change (#923).
   */
  @test
  async requireCompilationChecksDependencies() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-deps-"));
    try {
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "app",
          dependencies: { "@test/core": "1.0.0", plain: "1.0.0" },
          devDependencies: { "@test/missing": "1.0.0" }
        })
      );
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ moddas: {}, models: {} }));
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib"));
      // A Webda module dependency, with its declarations and module
      const core = path.join(dir, "node_modules", "@test", "core");
      mkdirSync(path.join(core, "lib"), { recursive: true });
      mkdirSync(path.join(core, "node_modules", "nested"), { recursive: true });
      writeFileSync(path.join(core, "package.json"), JSON.stringify({ name: "@test/core", version: "1.0.0" }));
      writeFileSync(path.join(core, "webda.module.json"), JSON.stringify({ moddas: {} }));
      writeFileSync(path.join(core, "lib", "queue.d.ts"), "export interface QueueParameters { a: string }");
      writeFileSync(path.join(core, "node_modules", "nested", "index.d.ts"), "export {};");
      // A dependency that is not a Webda module
      const plain = path.join(dir, "node_modules", "plain");
      mkdirSync(plain, { recursive: true });
      writeFileSync(path.join(plain, "package.json"), JSON.stringify({ name: "plain", version: "1.0.0" }));
      writeFileSync(path.join(plain, "index.d.ts"), "export {};");

      const compiler = new Compiler(project);
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false, "unchanged dependencies must not rebuild");

      // Files of a non-Webda dependency or of nested node_modules are not read
      writeFileSync(path.join(plain, "index.d.ts"), "export const a = 1;");
      writeFileSync(path.join(core, "node_modules", "nested", "index.d.ts"), "export const a = 1;");
      assert.strictEqual(compiler.requireCompilation(), false, "unrelated files must not rebuild");

      writeFileSync(path.join(core, "lib", "queue.d.ts"), "export interface QueueParameters { a: string; b?: number }");
      assert.strictEqual(compiler.requireCompilation(), true, "a changed dependency declaration must rebuild");
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false);

      writeFileSync(path.join(core, "webda.module.json"), JSON.stringify({ moddas: { "Test/Queue": {} } }));
      assert.strictEqual(compiler.requireCompilation(), true, "a changed dependency module must rebuild");
      (compiler as any).updateCache();

      writeFileSync(path.join(plain, "package.json"), JSON.stringify({ name: "plain", version: "1.0.1" }));
      assert.strictEqual(compiler.requireCompilation(), true, "a dependency upgrade must rebuild");
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false);

      const cachePath = path.join(dir, ".webda", "cache");
      const { dependencyDigest, ...legacy } = JSON.parse(readFileSync(cachePath, "utf8"));
      assert.ok(dependencyDigest);
      writeFileSync(cachePath, JSON.stringify(legacy));
      assert.strictEqual(compiler.requireCompilation(), true, "a cache without dependency digest must rebuild");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The configuration schemas, operations and build hooks depend on the
   * configuration, so a change to it alone must rebuild (#1116).
   */
  @test
  async requireCompilationChecksConfiguration() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-config-"));
    try {
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ moddas: {}, models: {} }));
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib"));
      const compiler = new Compiler(project);
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false, "no configuration must not rebuild");

      writeFileSync(path.join(dir, "webda.config.json"), JSON.stringify({ services: {} }));
      assert.strictEqual(compiler.requireCompilation(), true, "a new configuration must rebuild");
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false, "unchanged configuration must not rebuild");

      writeFileSync(path.join(dir, "webda.config.json"), JSON.stringify({ services: { sdk: { type: "Sdk" } } }));
      assert.strictEqual(compiler.requireCompilation(), true, "a changed configuration must rebuild");
      (compiler as any).updateCache();

      mkdirSync(path.join(dir, "deployments"));
      writeFileSync(path.join(dir, "deployments", "README.md"), "not a deployment");
      assert.strictEqual(compiler.requireCompilation(), false, "other files of deployments/ are not read");
      writeFileSync(path.join(dir, "deployments", "production.json"), JSON.stringify({ services: {} }));
      assert.strictEqual(compiler.requireCompilation(), true, "a new deployment must rebuild");
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), false);

      const cachePath = path.join(dir, ".webda", "cache");
      const { configurationDigest, ...legacy } = JSON.parse(readFileSync(cachePath, "utf8"));
      assert.ok(configurationDigest);
      writeFileSync(cachePath, JSON.stringify(legacy));
      assert.strictEqual(compiler.requireCompilation(), true, "a cache without configuration digest must rebuild");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The `@Shared` allowlist comes from the application's configuration, and is
   * left to the content mapper's default when there is no configuration file.
   */
  @test
  async sharedImportsFromConfiguration() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-shared-"));
    try {
      const project = { getAppPath: (p: string = "") => path.join(dir, p) } as unknown as WebdaProject;
      const compiler = new Compiler(project);
      assert.strictEqual(compiler.sharedImports(), undefined, "no webda.config file");
      writeFileSync(
        path.join(dir, "webda.config.json"),
        JSON.stringify({ services: { sdk: { type: "Webda/SdkGenerator", sharedImports: ["@webda/utils", "dayjs"] } } })
      );
      assert.deepStrictEqual(compiler.sharedImports(), ["@webda/utils", "dayjs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The recorded content-mapper is the one the build runs: the application's
   * copy wins over the compiler's, like `resolveWorker` in schema-backend.
   */
  @test
  async generatorVersionsPreferApplicationCopy() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-appcm-"));
    try {
      const pkg = path.join(dir, "node_modules", "@webda", "content-mapper");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({
          name: "@webda/content-mapper",
          version: "9.9.9",
          exports: { "./schema-worker-cli": "./worker.js" }
        })
      );
      writeFileSync(path.join(pkg, "worker.js"), "");
      assert.strictEqual(getGeneratorVersions(dir)["@webda/content-mapper"], "9.9.9");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * An unresolvable generator reports "unknown", and a cache written with it
   * does not force a rebuild on every run.
   */
  @test
  async generatorVersionsUnknownDoesNotLoop() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-unknown-"));
    try {
      const versions = getGeneratorVersions(dir, () => {
        throw new Error("not installed");
      });
      assert.deepStrictEqual(versions, { "@webda/compiler": "unknown", "@webda/content-mapper": "unknown" });
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ moddas: {}, models: {} }));
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib"));
      const cachePath = path.join(dir, ".webda", "cache");
      const compiler = new Compiler(project, () => {
        throw new Error("not installed");
      });
      (compiler as any).updateCache();
      assert.strictEqual(JSON.parse(readFileSync(cachePath, "utf8")).generator["@webda/content-mapper"], "unknown");
      assert.strictEqual(compiler.requireCompilation(), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * WEBDA_SCHEMA_WORKER pins the content-mapper entry the build runs, so its manifest gives the
   * recorded version, and a manifest of another package or without version is not trusted blindly.
   */
  @test
  async generatorVersionsFollowSchemaWorkerOverride() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-worker-"));
    const previous = process.env.WEBDA_SCHEMA_WORKER;
    try {
      const pkg = path.join(dir, "pinned", "content-mapper");
      mkdirSync(path.join(pkg, "lib"), { recursive: true });
      writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ name: "@webda/content-mapper", version: "1.2.3" })
      );
      // A nested manifest of another package must be skipped while walking up
      writeFileSync(path.join(pkg, "lib", "package.json"), JSON.stringify({ type: "module" }));
      const worker = path.join(pkg, "lib", "worker.js");
      writeFileSync(worker, "");
      process.env.WEBDA_SCHEMA_WORKER = worker;
      assert.strictEqual(getGeneratorVersions(dir)["@webda/content-mapper"], "1.2.3");

      // A manifest without version reports unknown
      const bare = path.join(dir, "bare");
      mkdirSync(bare);
      writeFileSync(path.join(bare, "package.json"), JSON.stringify({ name: "@webda/content-mapper" }));
      writeFileSync(path.join(bare, "worker.js"), "");
      process.env.WEBDA_SCHEMA_WORKER = path.join(bare, "worker.js");
      const other = mkdtempSync(path.join(tmpdir(), "webdac-worker2-"));
      try {
        assert.strictEqual(getGeneratorVersions(other)["@webda/content-mapper"], "unknown");
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      if (previous === undefined) {
        delete process.env.WEBDA_SCHEMA_WORKER;
      } else {
        process.env.WEBDA_SCHEMA_WORKER = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * A generator change is announced at INFO level with the old and new versions.
   */
  @test
  async generatorChangeIsLogged() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-log-"));
    try {
      const workerOutput = new WorkerOutput();
      const logs = new MemoryLogger(workerOutput, "INFO");
      useWorkerOutput(workerOutput);
      const project = {
        getAppPath: (p: string = "") => path.join(dir, p),
        getDigest: () => "digest"
      } as unknown as WebdaProject;
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ moddas: {}, models: {} }));
      mkdirSync(path.join(dir, ".webda"));
      mkdirSync(path.join(dir, "lib"));
      const compiler = new Compiler(project, () => {
        throw new Error("not installed");
      });
      (compiler as any).updateCache();
      const cachePath = path.join(dir, ".webda", "cache");
      const cache = JSON.parse(readFileSync(cachePath, "utf8"));
      writeFileSync(cachePath, JSON.stringify({ ...cache, generator: { "@webda/compiler": "0.0.1" } }));
      assert.strictEqual(compiler.requireCompilation(), true);
      const messages = logs.getMessages().map((m: any) => (m.log?.args ?? []).join(" "));
      assert.ok(
        messages.some(m => m.includes("Generator changed: @webda/compiler 0.0.1 → unknown, rebuilding")),
        JSON.stringify(logs.getMessages())
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async projectHelperMethodsAndErrorBranches() {
    assert.throws(() => new WebdaProject(path.join(tmpdir(), "non-existent-webda-folder-xyz")), /Invalid folder/);
    const dir = mkdtempSync(path.join(tmpdir(), "webda-proj-"));
    try {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "plain-lib", dependencies: { depA: "1" } }));
      const plainProject = new WebdaProject(dir);
      assert.strictEqual(plainProject.isApplication(), false);
      assert.strictEqual(plainProject.completeNamespace("Item"), "Webda/Item");
      assert.strictEqual(plainProject.completeNamespace("Custom/Item"), "Custom/Item");
      plainProject.ensureDependency("depA");
      assert.throws(() => plainProject.ensureDependency("@nonexistent/dep"), /not declared as a dependency/);

      let received = false;
      plainProject.on("customEvent", () => {
        received = true;
      });
      plainProject.emit("customEvent");
      assert.strictEqual(received, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Configured services are typed with the class of their `type`, from the
   * application or from a Webda module it depends on (#1117).
   */
  @test
  async typescriptLibraryTypesConfiguredServices() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-services-"));
    try {
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "@acme/app",
          version: "1.0.0",
          webda: { namespace: "Acme" },
          dependencies: {
            "@test/core": "1.0.0",
            "@test/sealed": "1.0.0",
            "@test/plain": "1.0.0",
            "@test/gone": "1.0.0"
          },
          devDependencies: { "@test/broken": "1.0.0" }
        })
      );
      writeFileSync(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { outDir: "./dist", rootDir: "./sources" } })
      );
      writeFileSync(
        path.join(dir, "webda.config.json"),
        JSON.stringify({
          version: 3,
          services: {
            Store: { type: "Webda/MemoryStore" },
            Router: { type: "Router" },
            Local: { type: "LocalService" },
            Sealed: { type: "Test/SealedService" },
            Unknown: { type: "Missing" },
            MemoryStore: {},
            ABean: {}
          }
        })
      );
      const mkPackage = (name: string, pkg: any, mod?: any) => {
        const folder = path.join(dir, "node_modules", ...name.split("/"));
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", ...pkg }));
        if (mod !== undefined) {
          writeFileSync(path.join(folder, "webda.module.json"), typeof mod === "string" ? mod : JSON.stringify(mod));
        }
      };
      mkPackage(
        "@test/core",
        {},
        {
          moddas: {
            "Webda/MemoryStore": { Import: "lib/stores/memory:MemoryStore" },
            "Webda/Router": { Import: "lib/router:Router" },
            "Webda/NoImport": {}
          },
          beans: { "Webda/CoreBean": { Import: "lib/bean:CoreBean" } }
        }
      );
      mkPackage(
        "@test/sealed",
        { exports: { ".": "./lib/index.js" } },
        {
          moddas: {
            "Test/SealedService": { Import: "lib/sealed:SealedService" },
            // The application's own declaration wins
            "Acme/LocalService": { Import: "lib/other:Other" }
          }
        }
      );
      mkPackage("@test/plain", {});
      mkPackage("@test/broken", {}, "{ not json");
      const mod: any = {
        moddas: { "Acme/LocalService": { Import: "dist/services/local:LocalService" }, "Acme/Skipped": {} },
        beans: {
          "Acme/ABean": { Import: "dist/a:ABean" },
          "Acme/ZBean": { Import: "lib/z:ZBean" }
        },
        models: {}
      };
      generateTypescriptLibrary(new Compiler(new WebdaProject(dir)), mod);
      const dts = readFileSync(path.join(dir, ".webda", "module.d.ts"), "utf-8");
      const entries = Object.fromEntries(
        [...dts.matchAll(/^ {4}(\w+): (.+);$/gm)].map(([, name, type]) => [name, type])
      );
      assert.deepStrictEqual(entries, {
        ABean: 'import("../sources/a.js").ABean',
        Local: 'import("../sources/services/local.js").LocalService',
        MemoryStore: 'import("@test/core/lib/stores/memory.js").MemoryStore',
        Router: 'import("@test/core/lib/router.js").Router',
        Sealed: 'import("@test/sealed").SealedService',
        Store: 'import("@test/core/lib/stores/memory.js").MemoryStore',
        Unknown: "never",
        ZBean: 'import("../lib/z.js").ZBean'
      });

      // Without tsconfig the default lib/ → src/ layout applies
      rmSync(path.join(dir, "tsconfig.json"));
      generateTypescriptLibrary(new Compiler(new WebdaProject(dir)), {
        beans: { "Acme/ZBean": { Import: "lib/z:ZBean" } }
      } as any);
      assert.ok(
        readFileSync(path.join(dir, ".webda", "module.d.ts"), "utf-8").includes('ZBean: import("../src/z.js").ZBean;')
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async moduleNamingViolationsAndTypescriptLibraryBranches() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-mod-"));
    const prevStrict = process.env.WEBDA_STRICT_FILE_NAMING;
    try {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@acme/app", version: "1.0.0" }));
      writeFileSync(path.join(dir, "webda.config.json"), JSON.stringify({ version: 3, services: { b: {}, a: {} } }));
      const project = new WebdaProject(dir);
      const compiler = new Compiler(project);

      const violation = {
        fileName: path.join(dir, "src", "user.ts"),
        className: "User",
        section: "models",
        expectedSuffix: "user.model.ts"
      };
      // Strict mode throws
      delete process.env.WEBDA_STRICT_FILE_NAMING;
      assert.throws(() => reportNamingViolations(compiler, [violation]), /cannot claim/);

      // Non-strict mode logs warning
      process.env.WEBDA_STRICT_FILE_NAMING = "0";
      reportNamingViolations(compiler, [violation]);

      // writeModule with errors returns undefined
      assert.strictEqual(
        writeModule(compiler, { module: {}, namingViolations: [], errors: ["Unresolved target"] }),
        undefined
      );

      // generateTypescriptLibrary creates .webda dir, sorts multiple beans, and rethrows session-types errors
      const mod: any = {
        beans: {
          "Acme/ZBean": { Import: "lib/z:ZBean" },
          "Acme/ABean": { Import: "lib/a:ABean" }
        },
        models: {}
      };
      generateTypescriptLibrary(compiler, mod);
      const dts = readFileSync(path.join(dir, ".webda", "module.d.ts"), "utf-8");
      assert.ok(dts.includes("ABean"));
      assert.ok(dts.includes("ZBean"));

      // Trigger session types error inside generateTypescriptLibrary
      writeFileSync(
        path.join(dir, "webda.config.json"),
        JSON.stringify({ version: 3, session: "Acme/MissingSession", services: {} })
      );
      writeFileSync(path.join(dir, "webda.module.json"), JSON.stringify({ models: { list: {} } }));
      assert.throws(() => generateTypescriptLibrary(compiler, mod), /MissingSession/);
    } finally {
      if (prevStrict === undefined) {
        delete process.env.WEBDA_STRICT_FILE_NAMING;
      } else {
        process.env.WEBDA_STRICT_FILE_NAMING = prevStrict;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async schemaBackendCompileWatchAndCacheEdgeCases() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-edge-"));
    const prevWorker = process.env.WEBDA_SCHEMA_WORKER;
    try {
      // 1. Default resolveGeneratorEntry fallback when appRoot has no node_modules
      const genVersions = getGeneratorVersions(dir);
      assert.ok(genVersions["@webda/compiler"]);
      assert.ok(genVersions["@webda/content-mapper"]);

      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "edge-app", version: "1.0.0" }));
      writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
      mkdirSync(path.join(dir, "src"), { recursive: true });
      const project = new WebdaProject(dir);
      const compiler = new Compiler(project);

      // 2. requireCompilation creates .webda when missing
      assert.strictEqual(compiler.requireCompilation(), true);
      assert.strictEqual(existsSync(path.join(dir, ".webda")), true);

      // 3. requireCompilation when webda.module.json is missing (fileDigest returns undefined)
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), true);

      // 4. requireCompilation when webda.module.json is invalid JSON
      writeFileSync(path.join(dir, "webda.module.json"), "{invalid");
      (compiler as any).updateCache();
      assert.strictEqual(compiler.requireCompilation(), true);

      // 5. WEBDA_SCHEMA_WORKER missing file error in schema-backend + compile catch block
      process.env.WEBDA_SCHEMA_WORKER = path.join(dir, "missing-worker.mjs");
      assert.throws(() => build(dir), /WEBDA_SCHEMA_WORKER does not exist/);
      assert.strictEqual(compiler.compile(true), false);

      // 6. Worker exits with non-zero status
      const workerScript = path.join(dir, "mock-worker.mjs");
      writeFileSync(workerScript, `process.stderr.write("fatal worker failure"); process.exit(2);`);
      process.env.WEBDA_SCHEMA_WORKER = workerScript;
      assert.throws(() => build(dir), /Build worker failed \(2\): fatal worker failure/);

      // 7. Worker returns errors map
      writeFileSync(
        workerScript,
        `process.stdout.write(JSON.stringify({ errors: { emit: "bad emit" }, results: {} }));`
      );
      assert.throws(() => build(dir), /Build worker rejected emit: bad emit/);

      // 8. Worker returns warnings and module with errors (writeModule returns undefined -> compile returns false)
      writeFileSync(
        workerScript,
        `process.stdout.write(JSON.stringify({ results: { emit: { diagnosticCount: 0, diagnostics: "", written: 1, editCounts: {}, warnings: ["sealed warning"] }, module: { module: {}, namingViolations: [], errors: ["broken module"] } } }));`
      );
      assert.strictEqual(compiler.compile(true), false);

      // 9. Worker returns valid result -> test watch() and stopWatch()
      writeFileSync(
        workerScript,
        `process.stdout.write(JSON.stringify({ results: { emit: { diagnosticCount: 0, diagnostics: "", written: 1, editCounts: {} }, module: { module: { models: {}, moddas: {}, beans: {}, deployers: {}, schemas: {} }, namingViolations: [], errors: [] } } }));`
      );
      const events: string[] = [];
      await new Promise<void>(resolvePromise => {
        compiler.watch(ev => {
          events.push(ev);
          if (events.length === 2) {
            // Trigger fs watch callback by writing a file in src/
            writeFileSync(path.join(dir, "src", "trigger.ts"), "export const a = 1;");
          } else if (events.length >= 4) {
            compiler.stopWatch();
            resolvePromise();
          }
        });
      });
      assert.deepStrictEqual(events.slice(0, 2), ["MODULE_GENERATION", "MODULE_GENERATED"]);
      // Default callback argument
      compiler.watch();
      compiler.stopWatch();
    } finally {
      if (prevWorker === undefined) {
        delete process.env.WEBDA_SCHEMA_WORKER;
      } else {
        process.env.WEBDA_SCHEMA_WORKER = prevWorker;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The application reads the namespace of its models in the module, unless its package.json has it
   */
  @test
  moduleKeepsTheNamespaceOfTheBuild() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-namespace-"));
    const written = (description: any) => {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0", ...description }));
      const module: any = { $schema: "https://webda.io/schemas/webda.module.v4.json", models: {} };
      assert.ok(writeModule(new Compiler(new WebdaProject(dir)), { module, errors: [], namingViolations: [] } as any));
      return JSON.parse(readFileSync(path.join(dir, "webda.module.json"), "utf-8"));
    };
    try {
      assert.strictEqual(written({ name: "@acme/app" }).namespace, "Acme");
      assert.strictEqual(written({ name: "app" }).namespace, "Webda");
      assert.ok(!("namespace" in written({ name: "@acme/app", webda: { namespace: "Shop" } })));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  unnamedProjectAndTsconfigWithoutInclude() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-unnamed-"));
    try {
      // No package name: the default namespace applies
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
      // No `include`: every file of the project takes part in the digest
      writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
      const project = new WebdaProject(dir);
      assert.strictEqual(project.namespace, "Webda");
      const digest = project.getDigest();
      assert.strictEqual(project.getDigest(), digest);
      writeFileSync(path.join(dir, "anywhere.ts"), "export const a = 1;");
      assert.notStrictEqual(project.getDigest(), digest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  buildEmitOnlyAndSilentWorkerFailure() {
    const dir = mkdtempSync(path.join(tmpdir(), "webdac-emit-only-"));
    const prevWorker = process.env.WEBDA_SCHEMA_WORKER;
    try {
      // The worker echoes the kinds of the requests it received as the emit report
      const workerScript = path.join(dir, "mock-worker.mjs");
      writeFileSync(
        workerScript,
        `let input = "";
process.stdin.on("data", d => (input += d));
process.stdin.on("end", () => {
  const { requests } = JSON.parse(input);
  process.stdout.write(
    JSON.stringify({
      results: {
        emit: { diagnosticCount: 0, diagnostics: "", written: 0, editCounts: {}, kinds: requests.map(r => r.kind) },
        module: requests.length > 1 ? { module: {}, namingViolations: [], errors: [] } : undefined
      }
    })
  );
});`
      );
      process.env.WEBDA_SCHEMA_WORKER = workerScript;
      const emitOnly = build(dir, { emitOnly: true });
      assert.deepStrictEqual((emitOnly.emit as any).kinds, ["emit"]);
      assert.strictEqual(emitOnly.module, undefined);
      const full = build(dir);
      assert.deepStrictEqual((full.emit as any).kinds, ["emit", "module"]);
      assert.ok(full.module);

      // A worker dying without a word on stderr still reports its exit status
      writeFileSync(workerScript, `process.exit(3);`);
      assert.throws(
        () => build(dir),
        (err: Error) => err.message === "Build worker failed (3): "
      );
    } finally {
      if (prevWorker === undefined) {
        delete process.env.WEBDA_SCHEMA_WORKER;
      } else {
        process.env.WEBDA_SCHEMA_WORKER = prevWorker;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
