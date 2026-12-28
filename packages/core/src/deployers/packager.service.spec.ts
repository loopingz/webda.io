import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FileUtils } from "@webda/utils";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { vi } from "vitest";
import { WebdaApplicationTest } from "../test/index.js";
import { PACKAGED_CONFIGURATION, PACKAGED_MARKER } from "./packager.js";
import { ApplicationPackager } from "./packager.service.js";

/**
 * Write a file, creating its folders
 * @param file - the file path
 * @param content - the content, objects are written as JSON
 */
function write(file: string, content: any = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

@suite
class ApplicationPackagerTest extends WebdaApplicationTest {
  root: string;
  appPath: string;

  getTestConfiguration(): any {
    return { version: 4, parameters: {}, services: {} };
  }

  async beforeEach() {
    await super.beforeEach();
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "webda-package-command-")));
    this.appPath = join(this.root, "app");
    write(join(this.appPath, "package.json"), { name: "app", version: "1.0.0", dependencies: { a: "1" } });
    write(join(this.appPath, "lib/app.js"), "// app");
    write(join(this.appPath, "node_modules/a/package.json"), { name: "a", version: "1.0.0" });
    write(join(this.appPath, "node_modules/a/index.js"), "// a");
  }

  async afterEach() {
    rmSync(this.root, { recursive: true, force: true });
  }

  /**
   * Application with the "Prod" deployment applied, the packager injected by the CLI and a unit
   * @returns the fake application
   */
  getApp(): any {
    return {
      applicationPath: this.appPath,
      completeNamespace: (type: string) => type,
      getSchema: (type: string) =>
        type === "Webda/MemoryStore"
          ? { type: "object", properties: { key: { type: "string", "x-webda-secret": true } } }
          : undefined,
      getCurrentDeployment: () => "Prod",
      getDeployment: () => ({ units: [{ name: "Stack", type: "Webda/CloudFormationDeployer" }] }),
      getLoadedModules: () => [],
      getProductionModules() {
        return this.getConfiguration().cachedModules;
      },
      getConfiguration: () => ({
        version: 4,
        parameters: { apiUrl: "https://api.prod" },
        services: {
          store: { type: "Webda/MemoryStore", key: "plain-store-key" },
          Stack: { type: "Webda/CloudFormationDeployer" },
          packager: { type: "Webda/ApplicationPackager" }
        },
        cachedModules: {
          project: { package: { name: "app", version: "1.0.0" }, webda: {}, deployment: {} },
          moddas: { "App/Local": { Import: "lib/app:Local" } },
          beans: {},
          models: {},
          schemas: {}
        }
      })
    };
  }

  /**
   * Create the packager on the fake application
   * @returns the packager
   */
  getPackager(): ApplicationPackager {
    const packager = new ApplicationPackager("packager", { type: "Webda/ApplicationPackager" } as any);
    // @ts-ignore protected
    vi.spyOn(packager, "getApplication").mockReturnValue(this.getApp());
    return packager;
  }

  @test
  async packageFolder() {
    await this.getPackager().package("dist/webda");
    // Relative output is resolved from the application folder
    const output = join(this.appPath, "dist/webda");
    assert.ok(existsSync(join(output, PACKAGED_MARKER)));
    assert.ok(existsSync(join(output, "node_modules/a/index.js")));
    const configuration = JSON.parse(readFileSync(join(output, PACKAGED_CONFIGURATION), "utf-8"));
    assert.strictEqual(configuration.parameters.apiUrl, "https://api.prod");
    assert.deepStrictEqual(Object.keys(configuration.services), ["store"], "no unit, no injected packager");
    assert.strictEqual(configuration.cachedModules.project.deployment.name, "Prod");
  }

  @test
  async packageDefaultFolder() {
    // Without output the application is packaged in dist/webda
    await this.getPackager().package();
    assert.ok(existsSync(join(this.appPath, "dist/webda", PACKAGED_MARKER)));
    assert.ok(existsSync(join(this.appPath, "dist/webda", PACKAGED_CONFIGURATION)));
  }

  /**
   * Run `package --config-only` without output
   * @param packager - the packager
   * @param isTTY - whether the output is a terminal
   * @returns the result, or the error, with what is written on the standard error and on the output
   */
  async show(packager: ApplicationPackager, isTTY: boolean) {
    const previous = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const logger = new MemoryLogger(useWorkerOutput(), "TRACE", 2000, true);
    try {
      const [result] = await Promise.allSettled([packager.package(undefined, true)]);
      return {
        result: result.status === "fulfilled" ? result.value : undefined,
        error: result.status === "rejected" ? result.reason : undefined,
        stderr: stderr.mock.calls.map(([text]) => String(text)).join(""),
        output: logger.getMessages().filter(message => message.type === "output")
      };
    } finally {
      logger.close();
      stderr.mockRestore();
      if (previous) {
        Object.defineProperty(process.stdout, "isTTY", previous);
      } else {
        delete (process.stdout as any).isTTY;
      }
    }
  }

  @test
  async configOnlyMasksTheSecretsOfTheOutput() {
    const packager = this.getPackager();
    const terminal = await this.show(packager, true);
    const shown = String(terminal.result);
    assert.ok(!shown.includes("plain-store-key"));
    assert.strictEqual(JSON.parse(shown).services.store.key, "********");
    assert.strictEqual(terminal.output.length, 1);
    assert.match(terminal.stderr, /1 secret\(s\) masked.*--output <file>.*\n$/);

    // Redirected, the file would be a configuration with a public secret
    const redirected = await this.show(packager, false);
    assert.strictEqual(redirected.error.getCode(), "PACKAGE_MASKED_OUTPUT");
    assert.match(redirected.error.message, /-o <file>/);
    assert.deepStrictEqual(redirected.output, []);

    // Nothing to mask: any output
    const app = this.getApp();
    const configuration = app.getConfiguration();
    delete configuration.services.store.key;
    configuration.services.unknown = { type: "App/NoSchema" };
    app.getConfiguration = () => configuration;
    // @ts-ignore protected
    vi.spyOn(packager, "getApplication").mockReturnValue(app);
    const log = vi.spyOn(packager, "log").mockImplementation(() => {});
    const clean = await this.show(packager, false);
    assert.deepStrictEqual(Object.keys(JSON.parse(String(clean.result)).services), ["store", "unknown"]);
    assert.strictEqual(clean.stderr, "");
    assert.ok(log.mock.calls.some(([level, message]) => level === "WARN" && message.includes("App/NoSchema")));
    // @ts-ignore protected
    vi.spyOn(packager, "getApplication").mockReturnValue(this.getApp());

    // A file is made to run the application, a package too
    await packager.package("deployed.json", true);
    assert.ok(readFileSync(join(this.appPath, "deployed.json"), "utf-8").includes("plain-store-key"));
    await packager.package("dist/webda");
    assert.ok(
      readFileSync(join(this.appPath, "dist/webda", PACKAGED_CONFIGURATION), "utf-8").includes("plain-store-key")
    );
  }

  @test
  async configOnly() {
    const packager = this.getPackager();
    const configuration = JSON.parse(String((await this.show(packager, true)).result));
    assert.deepStrictEqual(Object.keys(configuration.services), ["store"]);
    // The packaged marker of a configuration that runs
    assert.strictEqual(configuration.$packaged.deployment, "Prod");
    assert.strictEqual(configuration.$packaged.package.name, "app");
    assert.strictEqual(configuration.cachedModules.moddas["App/Local"].Import, "lib/app:Local");
    assert.ok(!existsSync(join(this.appPath, "dist")), "nothing written without output");

    await packager.package("prod.json", true);
    configuration.services.store.key = "plain-store-key";
    assert.deepStrictEqual(JSON.parse(readFileSync(join(this.appPath, "prod.json"), "utf-8")), configuration);
  }

  @test
  async configOnlyOfAYAMLFile() {
    const app = this.getApp();
    write(
      join(this.appPath, "webda.config.yaml"),
      `services:
  store:
    type: Webda/MemoryStore
    server:
      user: me
      password: plain-password
    keys:
      - id: 1
        secret: plain-list-secret
`
    );
    const { services } = FileUtils.load(join(this.appPath, "webda.config.yaml"));
    app.getConfiguration = () => ({ ...this.getApp().getConfiguration(), services });
    app.getSchema = () => ({ type: "object", "x-webda-secret": ["server.password", "keys.secret"] });
    const packager = this.getPackager();
    // @ts-ignore protected
    vi.spyOn(packager, "getApplication").mockReturnValue(app);
    const store = (password: string, secret: string) => ({
      store: { type: "Webda/MemoryStore", server: { user: "me", password }, keys: [{ id: 1, secret }] }
    });
    const terminal = await this.show(packager, true);
    assert.deepStrictEqual(JSON.parse(String(terminal.result)).services, store("********", "********"));
    assert.strictEqual((await this.show(packager, false)).error?.getCode(), "PACKAGE_MASKED_OUTPUT");
    await packager.package("prod.json", true);
    assert.deepStrictEqual(
      JSON.parse(readFileSync(join(this.appPath, "prod.json"), "utf-8")).services,
      store("plain-password", "plain-list-secret")
    );
  }

  @test
  async configOnlyRefusesActiveConfiguration() {
    // Overwriting the configuration of the source tree would switch it to packaged mode
    write(join(this.appPath, "webda.config.json"), { version: 4, parameters: {}, services: {} });
    const packager = this.getPackager();
    await assert.rejects(() => packager.package("webda.config.json", true), /--force/);
    assert.deepStrictEqual(JSON.parse(readFileSync(join(this.appPath, "webda.config.json"), "utf-8")).services, {});
    await packager.package("webda.config.json", true, true);
    assert.strictEqual(
      JSON.parse(readFileSync(join(this.appPath, "webda.config.json"), "utf-8")).$packaged.deployment,
      "Prod"
    );
    // Another file is fine, even a webda.config.json shadowed by the active webda.config.jsonc
    write(join(this.appPath, "webda.config.jsonc"), { version: 4, parameters: {}, services: {} });
    await packager.package("webda.config.json", true);
  }

  // Windows has no permission for the group and the others
  @test({ execution: process.platform === "win32" ? "skip" : "default" })
  async configOnlyIsAsPrivateAsItsSource() {
    const configurationFile = join(this.appPath, "webda.config.json");
    write(configurationFile, { version: 4 });
    chmodSync(configurationFile, 0o600);
    const packager = this.getPackager();
    // @ts-ignore protected
    vi.spyOn(packager, "getApplication").mockReturnValue({ ...this.getApp(), configurationFile });
    write(join(this.appPath, "old.json"), {});
    for (const file of ["new.json", "old.json"]) {
      await packager.package(file, true);
      assert.strictEqual(statSync(join(this.appPath, file)).mode & 0o777, 0o600);
    }
  }

  @test
  async refusesNonEmptyOutput() {
    write(join(this.appPath, "dist/webda/old.txt"), "old");
    await assert.rejects(() => this.getPackager().package("dist/webda"), /not empty/);
    assert.strictEqual(readFileSync(join(this.appPath, "dist/webda/old.txt"), "utf-8"), "old");
  }
}
