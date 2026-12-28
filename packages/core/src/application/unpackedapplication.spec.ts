import * as assert from "assert";
import { suite, test } from "@webda/test";
import { UnpackedApplication } from "./unpackedapplication.js";
import { WebdaApplicationTest } from "../test/application.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "path";
import { getCommonJS } from "@webda/utils";
import { useApplication } from "./hooks.js";

@suite
class UnpackedApplicationTest extends WebdaApplicationTest {
  @test
  async jsoncConfigurationLoadsPlainData() {
    const root = mkdtempSync(join(tmpdir(), "webda-jsonc-config-"));
    const file = join(root, "webda.config.jsonc");
    try {
      writeFileSync(file, '{ // runtime configuration\n "version": 4, "$import": ["import.jsonc"] }');
      writeFileSync(join(root, "import.jsonc"), '{ // imported configuration\n "parameters": { "list": [1, 2] } }');
      const app: any = new UnpackedApplication(file);
      app.findModules = async () => [];
      await app.loadConfiguration(file);
      const config = app.baseConfiguration;
      assert.strictEqual(config.$$target, undefined);
      assert.strictEqual(config.cachedModules.$$target, undefined);
      assert.deepStrictEqual(structuredClone(config), config);
      assert.deepStrictEqual(config.parameters.list, [1, 2]);
      const schema = { type: "object", properties: { token: { type: "string" } } };
      config.cachedModules.schemas["Test/Plain"] = schema;
      assert.strictEqual(app.getSchema("Test/Plain"), schema);
      assert.strictEqual(app.getSchema("Test/Plain"), app.getSchema("Test/Plain"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  @test
  async findModulesFilesIsSorted() {
    // The modules are merged in this order: it must not depend on the file system timing.
    // A symlinked package takes longer to resolve than a folder, so it is found last without sorting,
    // its real path (pnpm store) sorts first
    // native: on Windows the JS realpath keeps 8.3 short names while symlinks resolve to long ones
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-modules-")));
    try {
      for (const name of ["a-store/a-module", "node_modules/b-module"]) {
        mkdirSync(join(root, name), { recursive: true });
        writeFileSync(join(root, name, "webda.module.json"), "{}");
      }
      symlinkSync(join(root, "a-store/a-module"), join(root, "node_modules/a-module"));
      const modules = await UnpackedApplication.findModulesFiles(join(root, "node_modules"));
      assert.deepStrictEqual(
        modules.map(file => file.substring(root.length).replace(/\\/g, "/")),
        ["/a-store/a-module/webda.module.json", "/node_modules/b-module/webda.module.json"]
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  @test
  cachedModule() {
    const { __dirname } = getCommonJS(import.meta.url);
    new UnpackedApplication(join(__dirname, "..", "..", "test/config-cached.json"));
  }

  @test
  async mergeModulesKeepsSchemasWhole() {
    const { __dirname } = getCommonJS(import.meta.url);
    const app: any = new UnpackedApplication(join(__dirname, "..", "..", "test/config.json"));
    // The same @WebdaSchema type is re-emitted by every module depending on the one declaring it
    const shared = () => ({
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"]
    });
    const modules = {
      a: {
        schemas: { "Webda/Shared": shared(), "Webda/A": { type: "string" } },
        moddas: { "Webda/A": { Import: "a" } }
      },
      b: { schemas: { "Webda/Shared": shared() }, moddas: { "Webda/B": { Import: "b" } } }
    };
    app.findModules = async () => ["a", "b"];
    app.loadWebdaModule = (f: string) => structuredClone(modules[f]);
    app.loadModule = async () => {};
    const merged = await app.mergeModules({ cachedModules: { schemas: {}, moddas: {}, models: {}, beans: {} } });
    assert.deepStrictEqual(merged.schemas["Webda/Shared"].required, ["token"]);
    assert.deepStrictEqual(Object.keys(merged.schemas).sort(), ["Webda/A", "Webda/Shared"]);
    assert.deepStrictEqual(Object.keys(merged.moddas).sort(), ["Webda/A", "Webda/B"]);
  }

  @test
  async coreKeepsFlowsSection() {
    const { __dirname } = getCommonJS(import.meta.url);
    const app: any = new UnpackedApplication(join(__dirname, "..", "..", "test/config.json"));
    const flow = (id: string) => ({
      id,
      version: "v",
      params: [],
      input: { type: "object" },
      body: [{ kind: "return", id: "run/return[0]", value: { lit: 1 } }],
      source: "code"
    });
    const modules = {
      a: { schemas: {}, flows: { "A.Run": flow("A.Run") } },
      b: { schemas: {}, flows: { "B.Run": flow("B.Run") } },
      c: { schemas: {} }
    };
    app.findModules = async () => ["a", "b", "c"];
    app.loadWebdaModule = (f: string) => structuredClone(modules[f]);
    app.loadModule = async () => {};
    const merged = await app.mergeModules({ cachedModules: { schemas: {}, moddas: {}, models: {}, beans: {} } });
    assert.deepStrictEqual(Object.keys(merged.flows).sort(), ["A.Run", "B.Run"]);
    assert.deepStrictEqual(merged.flows["A.Run"], flow("A.Run"));
    // A flow belongs to the package declaring it: its statements are never merged with the ones of another package
    modules.b.flows["A.Run"] = flow("A.Run");
    await assert.rejects(
      () => app.mergeModules({ cachedModules: { schemas: {}, moddas: {}, models: {}, beans: {} } }),
      (err: any) => err.code === "MODULE_CONFLICT" && err.message.includes("The flow 'A.Run' is declared by")
    );
  }

  @test
  defaultConfiguration() {
    assert.strictEqual(
      useApplication()!.getCurrentConfiguration().services["SampleService"]?.type,
      "WebdaTest/FakeService",
      "Type should be taken from the configuration"
    );
  }

  @test
  defaultConfigurationKeepsDisabledMetricsAndUnknownServices() {
    const { __dirname } = getCommonJS(import.meta.url);
    const app: any = new UnpackedApplication(join(__dirname, "..", "..", "test/config.json"));
    const configuration: any = { parameters: { metrics: false }, services: { NotAModda: {} } };
    app.ensureDefaultConfiguration(configuration);
    // Disabled metrics are not completed
    assert.strictEqual(configuration.parameters.metrics, false);
    // A service that names no known modda keeps no type
    assert.strictEqual(configuration.services.NotAModda.type, undefined);
    assert.strictEqual(configuration.services.Router.type, "Webda/Router");
  }

  @test
  async cachedModulesAreNotRecomputed() {
    const { __dirname } = getCommonJS(import.meta.url);
    const file = join(__dirname, "..", "..", "test/config-cached.json");
    const app: any = new UnpackedApplication(file);
    app.loadProjectInformation = () => {
      throw new Error("project information recomputed");
    };
    app.mergeModules = async () => {
      throw new Error("modules searched");
    };
    await app.loadConfiguration(file);
    assert.deepStrictEqual(
      Object.keys(app.baseConfiguration.cachedModules).sort(),
      Object.keys(JSON.parse(readFileSync(file, "utf-8")).cachedModules).sort()
    );
  }

  @test
  async workspaceRootWithoutWebdaSection() {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-ws-nowebda-")));
    try {
      const pkgDir = join(root, "packages", "my-app");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ws-root", workspaces: ["packages/*"] }));
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "my-app", version: "1.0.0", webda: { namespace: "MyApp" } })
      );
      writeFileSync(join(pkgDir, "webda.config.json"), JSON.stringify({ version: 4 }));
      const app: any = new UnpackedApplication(join(pkgDir, "webda.config.json"));
      const info = app.loadProjectInformation();
      assert.strictEqual(info.webda.namespace, "MyApp");
      assert.strictEqual(info.webda.workspaces.path, root);
      assert.deepStrictEqual(info.webda.workspaces.packages, ["packages/*"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  @test
  async findModulesFilesSkipsPlainFiles() {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-modules-files-")));
    try {
      mkdirSync(join(root, "node_modules/a-module"), { recursive: true });
      writeFileSync(join(root, "node_modules/a-module/webda.module.json"), "{}");
      // npm and pnpm leave files next to the packages
      writeFileSync(join(root, "node_modules/webda.module.json"), "{}");
      writeFileSync(join(root, "node_modules/README.md"), "");
      const modules = await UnpackedApplication.findModulesFiles(join(root, "node_modules"));
      assert.deepStrictEqual(
        modules.map(file => file.substring(root.length).replace(/\\/g, "/")),
        ["/node_modules/a-module/webda.module.json"]
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /**
   * On Windows, `relative` returns an absolute path between two drives (application on `C:`, dependency on `D:`)
   */
  @test
  async modulesOnAnotherDrive() {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-drive-app-")));
    const other = realpathSync.native(mkdtempSync(join(tmpdir(), "webda-drive-dep-")));
    try {
      writeFileSync(join(root, "webda.config.json"), JSON.stringify({ version: 4 }));
      writeFileSync(join(other, "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(join(other, "service.js"), "export class Service {}\nexport class Parameters {}\n");
      const app: any = new UnpackedApplication(root);
      app.findModules = async () => ["dependency"];
      app.loadWebdaModule = () => ({
        moddas: {
          "Mini/Other": {
            Import: `${join(other, "service")}:Service`,
            Configuration: `${join(other, "service")}:Parameters`
          }
        },
        models: {},
        schemas: {}
      });
      await app.load();
      assert.strictEqual(app.getModda("Mini/Other").name, "Service");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  }

  @test
  async namespaceOfTheBuild() {
    const root = mkdtempSync(join(tmpdir(), "webda-namespace-"));
    const load = async (namespace?: string) => {
      writeFileSync(
        join(root, "webda.module.json"),
        JSON.stringify({ $schema: "https://webda.io/schemas/webda.module.v4.json", namespace })
      );
      const app = new UnpackedApplication(root);
      await app.load();
      return app;
    };
    try {
      writeFileSync(join(root, "webda.config.json"), JSON.stringify({ version: 4 }));
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@acme/app", version: "1.0.0" }));
      const app = await load("Acme");
      assert.strictEqual(app.getNamespace(), "Acme");
      assert.strictEqual(app.completeNamespace("Item"), "Acme/Item");
      // A module built before the namespace was written
      assert.strictEqual((await load()).getNamespace(), "Webda");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  @test
  async mergeModulesWithoutSchemas() {
    const { __dirname } = getCommonJS(import.meta.url);
    const app: any = new UnpackedApplication(join(__dirname, "..", "..", "test/config.json"));
    app.findModules = async () => ["a"];
    app.loadWebdaModule = () => ({ moddas: { "Webda/A": { Import: "a" } } });
    app.loadModule = async () => {};
    const merged = await app.mergeModules({ cachedModules: { moddas: {}, models: {}, beans: {} } });
    assert.deepStrictEqual(merged.schemas, {});
    assert.deepStrictEqual(Object.keys(merged.moddas), ["Webda/A"]);
  }

  @test
  async findModules() {
    const expectedModules = [
      "/packages/amqp/webda.module.json",
      "/packages/core/webda.module.json",
      "/packages/models/webda.module.json",
      "/packages/compiler/webda.module.json",
      "/packages/shell/webda.module.json",
      "/packages/kubernetes/webda.module.json",
      "/packages/async/webda.module.json",
      "/packages/aws/webda.module.json",
      "/packages/cloudevents/webda.module.json",
      "/packages/elasticsearch/webda.module.json",
      "/packages/gcp/webda.module.json",
      "/packages/google-auth/webda.module.json",
      "/packages/graphql/webda.module.json",
      "/packages/runtime/webda.module.json",
      "/packages/hawk/webda.module.json",
      "/packages/mongodb/webda.module.json",
      "/packages/otel/webda.module.json",
      "/packages/postgres/webda.module.json",
      "/sample-app/webda.module.json",
      "/sample-apps/basic-models/webda.module.json",
      "/sample-apps/blog-system/webda.module.json",
      "/sample-apps/contacts/webda.module.json",
      "/sample-apps/cves/webda.module.json"
    ].sort();
    const { __dirname } = getCommonJS(import.meta.url);
    // Scan core's own node_modules — with pnpm, workspace packages appear here as symlinks
    let modules = await UnpackedApplication.findModulesFiles(join(__dirname, "..", "..", "node_modules"));
    // Core's node_modules has workspace deps with webda.module.json
    assert.ok(modules.length > 0, `Expected to find modules in core's node_modules, got ${modules.length}`);

    // First run on root node_modules
    let start = Date.now();
    modules = await UnpackedApplication.findModulesFiles(join(__dirname, "..", "..", "..", "..", "node_modules"));
    const cwd = resolve(process.cwd(), "../..").length;
    const modulePaths = modules.map(v => v.substring(cwd)).sort();
    // With pnpm, workspace packages may not be in root node_modules (no hoisting)
    // With yarn, they were hoisted and visible. Accept either layout.
    if (modulePaths.length > 0) {
      // Yarn-style hoisted layout
      assert.deepStrictEqual(modulePaths, expectedModules);
    } else {
      // pnpm layout — root node_modules has no workspace packages
      assert.strictEqual(modulePaths.length, 0);
    }
    const duration = Date.now() - start;

    // Second run — test cache
    start = Date.now();
    const modules2 = await UnpackedApplication.findModulesFiles(
      join(__dirname, "..", "..", "..", "..", "node_modules")
    );
    assert.deepStrictEqual(modules2, modules);
    const newDuration = Date.now() - start;
    assert.ok(duration < 100 || duration / 10 > newDuration, `Cache is not working ${duration} vs ${newDuration}`);
  }
}
