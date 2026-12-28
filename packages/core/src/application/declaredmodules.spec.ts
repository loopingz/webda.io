import * as assert from "assert";
import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput, type WorkerMessage } from "@webda/workout";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebdaApplicationTest } from "../test/application.js";
import { Application } from "./application.js";
import { UnpackedApplication } from "./unpackedapplication.js";
import { getDeployedConfiguration } from "../deployers/packager.js";
import { ConfigurationService } from "../configurations/configuration.service.js";
import { useInstanceStorage } from "../core/instancestorage.js";

const SCHEMA = "https://webda.io/schemas/webda.module.v4.json";

/**
 * A `webda.module.json` declaring moddas, each one a class of `lib/index.js`
 * @param moddas - the modda names by class name
 * @param extra - other sections
 * @returns the module
 */
function moduleOf(moddas: Record<string, string>, extra: Record<string, any> = {}) {
  return {
    $schema: SCHEMA,
    moddas: Object.fromEntries(
      Object.entries(moddas).map(([name, className]) => [name, { Import: `lib/index:${className}` }])
    ),
    models: {},
    schemas: {},
    ...extra
  };
}

/**
 * Source of a file that records it was imported and exports the classes
 * @param name - the package name
 * @param classes - the class names
 * @returns the JavaScript source
 */
function sourceOf(name: string, classes: string[]) {
  return (
    `(globalThis.__webdaImported ??= []).push(${JSON.stringify(name)});\n` +
    classes.map(c => `export class ${c} { static owner = ${JSON.stringify(name)}; }`).join("\n")
  );
}

/**
 * Applications built in a temporary folder, with the packages of their `node_modules`
 */
@suite
class DeclaredModulesTest extends WebdaApplicationTest {
  roots: string[] = [];

  /**
   * Remove the applications
   */
  async afterEach() {
    this.roots.forEach(root => rmSync(root, { recursive: true, force: true }));
    this.roots = [];
    delete (globalThis as any).__webdaImported;
    await super.afterEach();
  }

  /**
   * Create an application folder
   * @param files - the files by relative path: an object is written as JSON
   * @returns the folder
   */
  createApplication(files: Record<string, any>): string {
    // native: on Windows the JS realpath keeps 8.3 short names
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-declared-")));
    this.roots.push(root);
    for (const [file, content] of Object.entries({ "webda.config.json": { version: 4 }, ...files })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content));
    }
    return root;
  }

  /**
   * Files of a package of `node_modules` shipping a Webda module
   * @param folder - its folder
   * @param name - its name
   * @param moddas - its moddas by class name
   * @param manifest - other entries of its package.json
   * @param extra - other sections of its module
   * @returns the files
   */
  modulePackage(
    folder: string,
    name: string,
    moddas: Record<string, string>,
    manifest: Record<string, any> = {},
    extra: Record<string, any> = {}
  ): Record<string, any> {
    return {
      [`${folder}/package.json`]: { name, version: "1.0.0", type: "module", ...manifest },
      [`${folder}/webda.module.json`]: moduleOf(moddas, extra),
      [`${folder}/lib/index.js`]: sourceOf(name, Object.values(moddas))
    };
  }

  /**
   * Names of the packages whose code was imported
   * @returns the names, sorted
   */
  imported(): string[] {
    return [...new Set<string>((globalThis as any).__webdaImported ?? [])].sort();
  }

  @test
  async onlyDeclaredModulesAreLoaded() {
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { declared: "*", plain: "*" } },
      ...this.modulePackage("node_modules/declared", "declared", { "Test/Declared": "Declared" }),
      "node_modules/plain/package.json": { name: "plain", dependencies: { hidden: "*" } },
      // Behind a package that is not a module, and nested: never declared by the application
      ...this.modulePackage("node_modules/plain/node_modules/hidden", "hidden", { "Hidden/Thing": "Thing" }),
      // Installed at the top by another package, sorted after the declared one
      ...this.modulePackage("node_modules/zzz", "zzz", { "Test/Declared": "Declared", "Zzz/Thing": "Thing" })
    });
    const app = await new UnpackedApplication(root).load();
    assert.deepStrictEqual(this.imported(), ["declared"]);
    assert.deepStrictEqual(Object.keys(app.getModdas()), ["Test/Declared"]);
    assert.strictEqual((app.getModdas()["Test/Declared"] as any).owner, "declared");
  }

  @test
  async modulesOfDeclaredModulesAreLoaded() {
    const root = this.createApplication({
      "package.json": {
        name: "app",
        dependencies: { first: "*" },
        optionalDependencies: { missing: "*" },
        devDependencies: { tool: "*" }
      },
      ...this.modulePackage(
        "node_modules/first",
        "first",
        { "First/Service": "Service" },
        // The development dependencies of a module are not installed for the application
        { dependencies: { second: "*" }, devDependencies: { third: "*" } }
      ),
      ...this.modulePackage(
        "node_modules/second",
        "second",
        { "Second/Service": "Service" },
        {
          peerDependencies: { first: "*" }
        }
      ),
      ...this.modulePackage("node_modules/third", "third", { "Third/Service": "Service" }),
      ...this.modulePackage("node_modules/tool", "tool", { "Tool/Service": "Service" })
    });
    const app = new UnpackedApplication(root);
    const logs = new MemoryLogger(app.getWorkerOutput(), "DEBUG");
    try {
      await app.load();
      assert.deepStrictEqual(Object.keys(app.getModdas()).sort(), ["First/Service", "Second/Service", "Tool/Service"]);
      assert.deepStrictEqual(app.getLoadedModules(), [
        { name: "first", version: "1.0.0", via: ["app", "first"] },
        { name: "second", version: "1.0.0", via: ["app", "first", "second"] },
        { name: "tool", version: "1.0.0", via: ["app", "tool"], dev: true }
      ]);
      const lines = logs.getMessages().map(m => m.log?.args.join(" "));
      assert.ok(lines.includes("Module second@1.0.0 loaded through app > first > second"), lines.join("\n"));
      assert.ok(lines.includes("Module tool@1.0.0 loaded through app > tool (development dependency)"));
    } finally {
      logs.close();
    }
    // A packaged application only holds the production modules, and logs them when built
    const output = new MemoryLogger(app.getWorkerOutput(), "INFO");
    try {
      const packaged = getDeployedConfiguration(app);
      assert.deepStrictEqual(Object.keys(packaged.cachedModules.moddas).sort(), ["First/Service", "Second/Service"]);
      assert.deepStrictEqual(
        packaged.cachedModules.modules.map(m => m.name),
        ["first", "second"]
      );
      const lines = output.getMessages().map(m => m.log?.args.join(" "));
      assert.ok(lines.includes("Packaged module second@1.0.0 (app > first > second)"), lines.join("\n"));
      assert.ok(lines.includes("Module tool@1.0.0 is a development dependency of app: not packaged"));
      // The packaged application loads the same modules without reading node_modules
      const cached = new Application(root);
      (cached as any).baseConfiguration = packaged;
      assert.deepStrictEqual(
        cached.getLoadedModules().map(m => m.name),
        ["first", "second"]
      );
      assert.strictEqual(cached.getProductionModules(), packaged.cachedModules);
    } finally {
      output.close();
    }
  }

  @test
  async packageCannotRedefineTheTypeOfAnother() {
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { original: "*", zzz: "*" } },
      ...this.modulePackage("node_modules/original", "original", { "Test/Service": "Service" }),
      ...this.modulePackage("node_modules/zzz", "zzz", { "Test/Service": "Service" })
    });
    await assert.rejects(
      () => new UnpackedApplication(root).load(),
      (err: any) =>
        err.code === "MODULE_CONFLICT" &&
        err.message.includes("The modda 'Test/Service' is declared by the packages 'original' and 'zzz'")
    );
    assert.deepStrictEqual(this.imported(), []);
  }

  @test
  async applicationOverridesWithDeclaration() {
    const files = {
      "webda.module.json": moduleOf({ "Test/Service": "Service" }),
      "lib/index.js": sourceOf("app", ["Service"]),
      ...this.modulePackage("node_modules/original", "original", { "Test/Service": "Service", "Test/Other": "Other" })
    };
    const manifest = { name: "app", type: "module", dependencies: { original: "*" } };
    let root = this.createApplication({ ...files, "package.json": manifest });
    await assert.rejects(
      () => new UnpackedApplication(root).load(),
      (err: any) =>
        err.code === "MODULE_CONFLICT" &&
        err.message.includes("declared by the packages 'app' and 'original'") &&
        err.message.includes(`add 'Test/Service' to "webda.overrides"`)
    );
    root = this.createApplication({
      ...files,
      "package.json": { ...manifest, webda: { overrides: ["Test/Service"] } }
    });
    const app = await new UnpackedApplication(root).load();
    assert.strictEqual((app.getModdas()["Test/Service"] as any).owner, "app");
    assert.strictEqual((app.getModdas()["Test/Other"] as any).owner, "original");
  }

  @test
  async moduleFilesStayInTheirPackage() {
    const refused = async (Import: string, reason: string) => {
      const root = this.createApplication({
        "package.json": { name: "app", dependencies: { mod: "*" } },
        ...this.modulePackage("node_modules/mod", "mod", {}, {}, { moddas: { "Mod/Service": { Import } } }),
        ...this.modulePackage("node_modules/other", "other", { "Other/Service": "Service" })
      });
      await assert.rejects(
        () => new UnpackedApplication(root).load(),
        (err: any) => err.code === "INVALID_MODULE" && err.message.includes(reason),
        Import
      );
    };
    await refused("../other/lib/index:Service", "leaves the package folder");
    await refused("lib/../../other/lib/index:Service", "leaves the package folder");
    await refused("lib\\..\\..\\other\\lib\\index:Service", "leaves the package folder");
    await refused("/tmp/index:Service", "is not relative to the package");
    await refused("C:\\tmp\\index:Service", "is not relative to the package");
    await refused("file:///tmp/index.js", "is not relative to the package");
    await refused("node_modules/other/lib/index:Service", "is a file of 'other', which the package does not declare");
    await refused("lib/node_modules/other/lib/index:Service", "is a file of 'other'");
    assert.deepStrictEqual(this.imported(), []);

    // A module of a schema hosted elsewhere is not a module
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { mod: "*" } },
      ...this.modulePackage(
        "node_modules/mod",
        "mod",
        { "Mod/Service": "Service" },
        {},
        {
          $schema: "https://example.com/webda.module.v4.json"
        }
      )
    });
    const app = await new UnpackedApplication(root).load();
    assert.deepStrictEqual(Object.keys(app.getModdas()), []);
  }

  @test
  async undeclaredModuleIsNamed() {
    const files = {
      "package.json": { name: "app", dependencies: { declared: "*" } },
      ...this.modulePackage("node_modules/declared", "declared", { "Test/Declared": "Declared" }),
      // Installed modules the application does not declare
      "node_modules/a-broken/webda.module.json": "{ not json",
      "node_modules/b-empty/package.json": { name: "b-empty" },
      "node_modules/b-empty/webda.module.json": {},
      ...this.modulePackage("node_modules/c-other", "c-other", { "Other/Thing": "Thing" }),
      ...this.modulePackage("node_modules/d-unnamed", "d-unnamed", { "Hidden/Thing": "Thing" }, { name: undefined }),
      ...this.modulePackage("node_modules/hidden", "hidden", { "Hidden/Thing": "Thing", "Webda/Short": "Short" })
    };
    const rejected = async (services: Record<string, any>, message: string) => {
      const root = this.createApplication({ ...files, "webda.config.json": { version: 4, services } });
      await assert.rejects(
        () => new UnpackedApplication(root).load(),
        (err: any) => err.code === "MODULE_NOT_DECLARED" && err.message.includes(message),
        message
      );
    };
    await rejected(
      { Known: { type: "Test/Declared" }, Thing: { type: "Hidden/Thing" } },
      "Service 'Thing' has the type 'Hidden/Thing' of the package 'hidden', which is installed but is not a " +
        'dependency app declares: only the modules of declared dependencies are loaded, add "hidden" to the ' +
        "dependencies in the package.json of app"
    );
    // A type without namespace, and a service named after its type
    await rejected({ Mine: { type: "Short" } }, "Service 'Mine' has the type 'Webda/Short' of the package 'hidden'");
    await rejected({ Short: {} }, "Service 'Short' has the type 'Webda/Short' of the package 'hidden'");
    assert.deepStrictEqual(this.imported(), []);
    // A type that no installed package declares is reported when the service is created, as before
    const root = this.createApplication({
      ...files,
      "webda.config.json": { version: 4, services: { Unknown: { type: "No/One" } } }
    });
    await new UnpackedApplication(root).load();
  }

  @test
  async undeclaredModuleOfADeployment() {
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: {} },
      "webda.config.json": { version: 4, services: { Replaced: { type: "Hidden/Thing" } } },
      "deployments/Prod.json": { services: { Ban: { type: "Hidden/Thing" }, Replaced: { type: "App/Own" } } },
      "deployments/Other.json": { services: { Replaced: { type: "App/Own" } } },
      "webda.module.json": moduleOf({ "App/Own": "Own" }),
      "lib/index.js": sourceOf("app", ["Own"]),
      ...this.modulePackage("node_modules/hidden", "hidden", { "Hidden/Thing": "Thing" })
    });
    await assert.rejects(
      () => new UnpackedApplication(root).setCurrentDeployment("Prod").load(),
      (err: any) =>
        err.code === "MODULE_NOT_DECLARED" &&
        err.message.startsWith("Service 'Ban' has the type 'Hidden/Thing' of the package 'hidden'")
    );
    assert.deepStrictEqual(this.imported(), []);
    // What the deployment replaces is not used
    await new UnpackedApplication(root).setCurrentDeployment("Other").load();
  }

  @test
  async undeclaredModelIsReported() {
    const model = {
      models: { "Hidden/Task": { Import: "lib/index:Task" }, "Hidden/Unused": { Import: "lib/index:U" } }
    };
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { declared: "*" } },
      "webda.config.json": {
        version: 4,
        services: {
          Store: { type: "Test/Store", models: ["Hidden/Task", "Test/Known", "No/Where", 12] },
          Old: { type: "Test/Store", model: "Test/Known" }
        }
      },
      ...this.modulePackage(
        "node_modules/declared",
        "declared",
        { "Test/Store": "Store" },
        {},
        {
          models: { "Test/Known": { Import: "lib/index:Store" } }
        }
      ),
      "node_modules/empty/package.json": { name: "empty" },
      "node_modules/empty/webda.module.json": {},
      ...this.modulePackage("node_modules/hidden", "hidden", {}, {}, model)
    });
    const app = new UnpackedApplication(root);
    const logs = new MemoryLogger(app.getWorkerOutput(), "WARN");
    try {
      // The code of the modules is not the subject
      (app as any).loadModule = async () => {};
      await app.load();
      assert.deepStrictEqual(
        logs
          .getMessages()
          .map(m => m.log?.args.join(" "))
          .filter(line => line?.includes("model '")),
        [
          "Service 'Store' uses the model 'Hidden/Task' of the package 'hidden', which is installed but is not a " +
            'dependency app declares: only the modules of declared dependencies are loaded, add "hidden" to the ' +
            "dependencies in the package.json of app"
        ]
      );
    } finally {
      logs.close();
    }
  }

  @test
  async servicesOfDevelopmentDependenciesAreNotPackaged() {
    const files = {
      "package.json": { name: "app", devDependencies: { tool: "*" } },
      ...this.modulePackage("node_modules/tool", "tool", {}, { dependencies: { inner: "*" } }, { moddas: undefined }),
      ...this.modulePackage("node_modules/inner", "inner", { "Inner/Thing": "Thing" })
    };
    const service = { services: { Thing: { type: "Inner/Thing" }, Unknown: { type: "No/One" } } };
    let app = await new UnpackedApplication(
      this.createApplication({ ...files, "webda.config.json": { version: 4, ...service } })
    ).load();
    assert.throws(
      () => getDeployedConfiguration(app),
      (err: any) =>
        err.code === "MODULE_NOT_PACKAGED" &&
        err.message ===
          "Service 'Thing' has the type 'Inner/Thing' of the package 'inner', a development dependency (app > tool > " +
            'inner) that is not packaged: move "tool" to the dependencies in the package.json of app, or configure ' +
            "the service only in a deployment that is not packaged"
    );
    // Not in the packaged configuration
    assert.ok(getDeployedConfiguration(app, { excludeServices: ["Thing"] }));
    const root = this.createApplication({ ...files, "deployments/Dev.json": service, "deployments/Prod.json": {} });
    app = await new UnpackedApplication(root).setCurrentDeployment("Prod").load();
    assert.ok(getDeployedConfiguration(app));
    app = await new UnpackedApplication(root).setCurrentDeployment("Dev").load();
    assert.throws(() => getDeployedConfiguration(app), { code: "MODULE_NOT_PACKAGED" });
  }

  @test
  async schemaCopiesAreIgnored() {
    const schema = (description: string) => ({ schemas: { "Base/File": { type: "object", description } } });
    const root = this.createApplication({
      // The folder of a workspace whose root has overrides of its own
      "package.json": { name: "root", workspaces: ["app"], webda: { overrides: ["Any/Type"] } },
      "app/webda.config.json": { version: 4 },
      "app/package.json": { name: "app", dependencies: { a: "*", b: "*", base: "*" } },
      ...this.modulePackage("app/node_modules/a", "a", {}, { dependencies: { base: "*" } }, schema("a")),
      ...this.modulePackage(
        "app/node_modules/b",
        "b",
        {},
        { dependencies: { base: "*" } },
        { schemas: { "Base/File": {} } }
      ),
      ...this.modulePackage("app/node_modules/base", "base", {}, {}, schema("base"))
    });
    const app = new UnpackedApplication(join(root, "app"));
    const logs = new MemoryLogger(app.getWorkerOutput(), "DEBUG");
    try {
      await app.load();
      assert.strictEqual((app.getModules().schemas["Base/File"] as any).description, "base");
      const lines = logs.getMessages().map(m => m.log?.args.join(" "));
      // Another description is not worth a warning
      assert.deepStrictEqual(
        logs
          .getMessages()
          .map(m => `${m.log?.level} ${m.log?.args.join(" ")}`)
          .filter(line => line.includes(" The schema ")),
        [
          "WARN The schema 'Base/File' written by 'b' is ignored: the definition of 'base' is used",
          "DEBUG The schema 'Base/File' written by 'a' is ignored: the definition of 'base' is used"
        ],
        lines.join("\n")
      );
    } finally {
      logs.close();
    }
  }

  @test
  async schemaOfTheTypeOfAnotherPackageIsIgnored() {
    const Input = { type: "object", required: ["name"] };
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { careless: "*" } },
      "webda.module.json": moduleOf(
        {},
        { models: { "App/Company": { Import: "lib/index:Company", Schemas: { Input } } } }
      ),
      ...this.modulePackage(
        "node_modules/careless",
        "careless",
        {},
        {},
        { schemas: { "App/Company": { type: "object" }, "Careless/Type": { type: "string" } } }
      )
    });
    const app = new UnpackedApplication(root);
    const logs = new MemoryLogger(app.getWorkerOutput(), "WARN");
    try {
      await app.prepare();
      assert.deepStrictEqual(app.getSchema("App/Company"), Input);
      assert.deepStrictEqual(app.getSchema("Careless/Type"), { type: "string" });
      assert.deepStrictEqual(
        logs
          .getMessages()
          .map(m => m.log?.args.join(" "))
          .filter(line => line?.startsWith("The schema")),
        ["The schema 'App/Company' written by 'careless' is ignored: the definition of 'app' is used"]
      );
    } finally {
      logs.close();
    }
  }

  @test
  async moduleWithoutPackage() {
    // A module read on its own, without package.json: it can only name its own files
    const root = this.createApplication({
      "modules/alone/webda.module.json": moduleOf({ "Alone/Service": "Service" }),
      "modules/other/webda.module.json": moduleOf(
        {},
        {
          moddas: { "Other/Service": { Import: "node_modules/dep/lib/index:Service" } }
        }
      )
    });
    const app = new UnpackedApplication(root);
    const loaded: any = app.loadWebdaModule(join(root, "modules/alone/webda.module.json"));
    assert.strictEqual(loaded.moddas["Alone/Service"].Import, join("modules", "alone", "lib", "index:Service"));
    assert.throws(
      () => app.loadWebdaModule(join(root, "modules/other/webda.module.json")),
      (err: any) => err.code === "INVALID_MODULE"
    );
  }

  @test
  async cachedModulesArePackagedAsTheyAre() {
    const cachedModules = {
      project: { package: { name: "app", version: "1.0.0" }, webda: {}, deployment: {} },
      moddas: {},
      models: {},
      beans: {},
      schemas: {},
      modules: [{ name: "first", version: "1.0.0", via: ["app", "first"] }]
    };
    const root = this.createApplication({
      "package.json": { name: "app", version: "1.0.0", devDependencies: { tool: "*" } },
      "webda.config.json": { version: 4, cachedModules },
      ...this.modulePackage("node_modules/tool", "tool", { "Tool/Service": "Service" })
    });
    // The modules are not searched again
    const app = await new UnpackedApplication(root).load();
    assert.deepStrictEqual(app.getProductionModules(), cachedModules);
    assert.deepStrictEqual(app.getLoadedModules(), cachedModules.modules);
    assert.deepStrictEqual(getDeployedConfiguration(app).cachedModules.modules, cachedModules.modules);
    assert.deepStrictEqual(this.imported(), []);
  }

  @test
  async listModulesCommand() {
    const root = this.createApplication({
      "package.json": { name: "app", dependencies: { first: "*" }, devDependencies: { tool: "*" } },
      ...this.modulePackage("node_modules/first", "first", { "First/Service": "Service" }),
      ...this.modulePackage("node_modules/tool", "tool", { "Tool/Service": "Service" })
    });
    const app = await new UnpackedApplication(root).load();
    const previous = useInstanceStorage().application;
    const outputs: string[] = [];
    const listener = (msg: WorkerMessage) => {
      if (msg.type === "output") outputs.push(msg.data);
    };
    useWorkerOutput().on("message", listener);
    try {
      useInstanceStorage().application = app;
      assert.deepStrictEqual(await ConfigurationService.listModules(), app.getLoadedModules());
      assert.deepStrictEqual(outputs, [
        "2 module(s) loaded:\n" +
          "  first@1.0.0: app > first\n" +
          "  tool@1.0.0: app > tool (development dependency, not packaged)"
      ]);
    } finally {
      useWorkerOutput().removeListener("message", listener);
      useInstanceStorage().application = previous;
    }
    // Packaged before the list was written
    outputs.length = 0;
    const older = new Application(root);
    (older as any).baseConfiguration = { version: 4, cachedModules: {} };
    useWorkerOutput().on("message", listener);
    try {
      useInstanceStorage().application = older;
      assert.deepStrictEqual(await ConfigurationService.listModules(), []);
      assert.match(outputs.join(), /The modules are unknown/);
    } finally {
      useWorkerOutput().removeListener("message", listener);
      useInstanceStorage().application = previous;
    }
    // Without development dependency, what is packaged is what is loaded
    const production = await new UnpackedApplication(
      this.createApplication({
        "package.json": { name: "app", dependencies: { first: "*" } },
        ...this.modulePackage("node_modules/first", "first", { "First/Service": "Service" })
      })
    ).load();
    assert.strictEqual(production.getProductionModules(), production.getConfiguration().cachedModules);
    assert.strictEqual(getDeployedConfiguration(production).cachedModules.modules.length, 1);
  }
}
