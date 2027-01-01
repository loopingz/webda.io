import { suite, test } from "@webda/test";
import { EventRepository, MemoryRepository, registerRepository, useRepository, UuidModel } from "@webda/models";
import { FileUtils } from "@webda/utils";
import * as assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Core } from "../core/core.js";
import { runWithInstanceStorage, useInstanceStorage } from "../core/instancestorage.js";
import { getDeployedConfiguration } from "../deployers/packager.js";
import { Mapper } from "../services/mapper.service.js";
import { RelationIntegrity } from "../services/relationintegrity.service.js";
import { Application } from "./application.js";
import { CORE_DEFAULT_SERVICES } from "./bootcache.js";
import type { CachedModule } from "./iconfiguration.js";
import { UnpackedApplication } from "./unpackedapplication.js";

class BcCompany extends UuidModel {
  staff?: { uuid: string }[];
}
class BcStaff extends UuidModel {
  employer?: string;
}
class BcProject extends UuidModel {
  company: string;
}

const NS = "BootDemo";
const MODELS: [string, any, any][] = [
  [
    "BcCompany",
    BcCompany,
    { maps: [{ attribute: "staff", model: `${NS}/BcStaff`, targetLink: "employer", targetAttributes: ["uuid"] }] }
  ],
  ["BcStaff", BcStaff, { links: [{ attribute: "employer", model: `${NS}/BcCompany`, type: "LINK" }] }],
  ["BcProject", BcProject, { parent: { attribute: "company", model: `${NS}/BcCompany`, onDelete: "CASCADE" } }]
];
for (const [name, clazz] of MODELS) {
  clazz.registerSerializer?.(true, `${NS}/${name}`);
}

/**
 * The module of this package, with the sources in place of the compiled files
 * @param moduleFile - its webda.module.json
 * @returns the module
 */
function sourceModule(moduleFile: string): CachedModule {
  const module = FileUtils.load(moduleFile);
  const toSource = (value: string) => join(dirname(moduleFile), value.replace(/^lib\//, "src/").replace(":", ".ts:"));
  for (const section of ["moddas", "beans", "deployers", "models"]) {
    for (const entry of Object.values<any>(module[section] ?? {})) {
      entry.Import = toSource(entry.Import);
      if (entry.Configuration) entry.Configuration = toSource(entry.Configuration);
    }
  }
  return module;
}

/**
 * An application that depends on this package only, as an installed one would
 */
class DemoApplication extends UnpackedApplication {
  /**
   * @override
   */
  async findModules(): Promise<string[]> {
    return [join(process.cwd(), "webda.module.json")];
  }

  /**
   * @override
   */
  loadWebdaModule(moduleFile: string): CachedModule {
    return sourceModule(moduleFile);
  }
}

/**
 * Start an application, write objects and tell what the default services did
 * @param app - the application
 * @returns what was observed
 */
async function exercise(app: Application) {
  useInstanceStorage().application = app;
  await app.load();
  for (const [name, clazz, relations] of MODELS) {
    app.addModel(`${NS}/${name}`, clazz, {
      Identifier: `${NS}/${name}`,
      Ancestors: [],
      Subclasses: [],
      Relations: relations,
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: name + "s",
      Reflection: {}
    } as any);
    registerRepository(clazz, new EventRepository(clazz, ["uuid"], new MemoryRepository(clazz, ["uuid"])) as any);
  }
  const core = new Core(app);
  await core.init();
  try {
    await BcCompany.create({ uuid: "c1" } as any);
    await BcStaff.create({ uuid: "s1", employer: "c1" } as any);
    await BcProject.create({ uuid: "p1", company: "c1" } as any);
    const staff = (await useRepository(BcCompany).get("c1")).staff;
    await (await useRepository(BcCompany).get("c1")).delete();
    return {
      moddas: Object.keys(app.getModdas()),
      integrity: core.getService<RelationIntegrity>("RelationIntegrity"),
      mapper: core.getService<Mapper>("Mapper"),
      staff,
      projectLeft: await useRepository(BcProject).exists("p1")
    };
  } finally {
    await core.stop();
  }
}

@suite
class BootCacheServicesTest {
  private dirs: string[] = [];

  private makeApp(): string {
    const dir = mkdtempSync(join(tmpdir(), "webda-bootcache-"));
    this.dirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "boot-demo", version: "1.0.0", type: "module" }));
    writeFileSync(
      join(dir, "webda.config.json"),
      JSON.stringify({ version: 4, parameters: {}, services: { Registry: { type: "Webda/MemoryStore" } } })
    );
    return dir;
  }

  async afterEach() {
    for (const dir of this.dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private check(seen: Awaited<ReturnType<typeof exercise>>) {
    assert.ok(seen.integrity instanceof RelationIntegrity);
    assert.ok(seen.mapper instanceof Mapper);
    assert.deepStrictEqual(seen.staff, [{ uuid: "s1" }], "the mapped list is maintained");
    assert.strictEqual(seen.projectLeft, false, "the cascade delete policy is applied");
    assert.deepStrictEqual(
      { ...seen.integrity.getParameters() },
      { type: "Webda/RelationIntegrity", enabled: true, maxDepth: 16, concurrency: 10 }
    );
    assert.deepStrictEqual(
      { ...seen.mapper.getParameters() },
      { type: "Webda/Mapper", enabled: true, attempts: 3, readBack: true }
    );
  }

  @test
  async bootCachedApplicationRunsTheDefaultServices() {
    const dir = this.makeApp();
    const snapshot = await runWithInstanceStorage({}, () => new DemoApplication(dir).buildBootCache());
    for (const type of Object.values(CORE_DEFAULT_SERVICES)) {
      assert.ok(snapshot.meta.activeModdas.includes(type), `${type} is active`);
    }
    await runWithInstanceStorage({}, async () => {
      const app = new DemoApplication(dir);
      const seen = await exercise(app);
      assert.strictEqual(app.isBootCached(), true);
      // The boot cache still keeps the unused services out
      assert.ok(!seen.moddas.includes("Webda/HttpServer"));
      this.check(seen);
    });
  }

  @test
  async packagedApplicationRunsTheDefaultServices() {
    const dir = this.makeApp();
    const configuration = await runWithInstanceStorage({}, async () =>
      getDeployedConfiguration(await new DemoApplication(dir).load())
    );
    assert.ok(configuration.cachedModules.bootCache.activeModdas.length > 0);
    const packaged = this.makeApp();
    writeFileSync(join(packaged, "webda.config.json"), JSON.stringify(configuration));
    await runWithInstanceStorage({}, async () => {
      const seen = await exercise(new Application(packaged));
      assert.ok(!seen.moddas.includes("Webda/HttpServer"));
      this.check(seen);
    });
  }

  /**
   * @returns the folder of a packaged application whose list of active moddas is the one of a former package
   */
  private async makePackaged(): Promise<string> {
    const configuration = await runWithInstanceStorage({}, async () =>
      getDeployedConfiguration(await new DemoApplication(this.makeApp()).load())
    );
    configuration.cachedModules.bootCache.activeModdas = ["Webda/MemoryStore", "Webda/Router"];
    // Added once the list was computed, as a packager does for its server
    configuration.services.Sms = { type: "Webda/DebugSmsSender" };
    const packaged = this.makeApp();
    writeFileSync(join(packaged, "webda.config.json"), JSON.stringify(configuration));
    return packaged;
  }

  @test
  async servicesNamedAfterTheListWasComputedAreLoaded() {
    const packaged = await this.makePackaged();
    await runWithInstanceStorage({}, async () => {
      const app = new Application(packaged);
      const seen = await exercise(app);
      this.check(seen);
      assert.ok(app.getModda("Webda/DebugSmsSender"));
      assert.ok(!seen.moddas.includes("Webda/DebugMailer"));

      // A service added once the application is loaded
      app.getConfiguration().services.Mailer = { type: "Webda/DebugMailer" };
      assert.throws(() => app.getModda("Webda/DebugMailer"), /Undefined modda/);
      await app.ensureConfiguredModdas();
      assert.ok(app.getModda("Webda/DebugMailer"));
    });
    // Nothing is skipped without a boot cache
    await new Application({ version: 4, services: {} } as any).ensureConfiguredModdas();
  }

  @test
  async defaultServiceNeverStartsWithoutItsDefaults() {
    const packaged = await this.makePackaged();
    await runWithInstanceStorage({}, async () => {
      const app = new Application(packaged);
      useInstanceStorage().application = app;
      await app.load();
      // Not loaded by the application: the class, with the schema of the module
      delete app.getModdas()["Webda/Mapper"];
      const core = new Core(app);
      core.registerDefaultServices();
      assert.strictEqual(core["moddas"].Mapper, Mapper);
      assert.strictEqual((Mapper as any).createConfiguration(core["configuration"].Mapper).attempts, 3);

      // Without any schema it would be disabled silently
      delete app.getModules().moddas["Webda/Mapper"].Schema;
      const bare = new Core(app);
      assert.throws(() => bare.registerDefaultServices(), /Mapper \(Webda\/Mapper\) has no schema/);
      assert.strictEqual(bare["moddas"].Mapper, undefined);
    });
  }
}
