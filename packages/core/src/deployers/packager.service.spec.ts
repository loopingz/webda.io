import { suite, test } from "@webda/test";
import * as assert from "assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  @test
  async configOnlyMasksTheSecretsOfTheOutput() {
    const packager = this.getPackager();
    const log = vi.spyOn(packager, "log").mockImplementation(() => {});
    const shown = await packager.package(undefined, true);
    assert.ok(!String(shown).includes("plain-store-key"));
    assert.strictEqual(JSON.parse(String(shown)).services.store.type, "Webda/MemoryStore");
    assert.ok(log.mock.calls.some(([level, message]) => level === "WARN" && /--output/.test(message)));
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
    const json = await packager.package(undefined, true);
    const configuration = JSON.parse(json);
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

  @test
  async refusesNonEmptyOutput() {
    write(join(this.appPath, "dist/webda/old.txt"), "old");
    await assert.rejects(() => this.getPackager().package("dist/webda"), /not empty/);
    assert.strictEqual(readFileSync(join(this.appPath, "dist/webda/old.txt"), "utf-8"), "old");
  }
}
