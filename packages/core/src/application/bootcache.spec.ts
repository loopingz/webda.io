import { suite, test } from "@webda/test";
import { WEBDA_MODULE_SCHEMA_URL } from "@webda/utils";
import * as assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BOOT_CACHE_FILE,
  BOOT_CACHE_VERSION,
  NO_BOOT_CACHE_ENV,
  clearBootCache,
  collectBootCacheInputs,
  computeActiveModdas,
  computeBootCacheFingerprint,
  createBootCacheMeta,
  fromBootCachePath,
  loadBootCache,
  saveBootCache,
  toBootCachePath
} from "./bootcache.js";
import { Application } from "./application.js";
import { ConfigurationService } from "../configurations/configuration.service.js";
import { getMachineId } from "../core/hooks.js";
import { runWithInstanceStorage, useInstanceStorage } from "../core/instancestorage.js";
import type { CachedModule, Configuration } from "./iconfiguration.js";
import { UnpackedApplication } from "./unpackedapplication.js";

@suite
class BootCacheTest {
  private dirs: string[] = [];

  private makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "webda-bootcache-"));
    this.dirs.push(dir);
    return dir;
  }

  async afterEach() {
    delete process.env[NO_BOOT_CACHE_ENV];
    for (const dir of this.dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  computesMinimalActiveModdas() {
    const cachedModules: CachedModule = {
      project: {
        deployment: { name: "" },
        package: { name: "demo", version: "1.0.0" },
        git: { branch: "", commit: "", short: "", tag: "", tags: [], version: "" },
        webda: { namespace: "Demo" }
      },
      beans: {},
      deployers: {},
      models: {},
      schemas: {},
      moddas: {
        "Webda/Router": { Import: "a" },
        "Webda/MemoryStore": { Import: "b" },
        "Webda/CryptoService": { Import: "c" },
        "Webda/TokenService": { Import: "d" },
        "Webda/CookieSessionManager": { Import: "e" },
        "Webda/HttpServer": { Import: "f" },
        "Webda/UnusedHeavyService": { Import: "g" },
        "Demo/CustomService": { Import: "h" },
        "Demo/UnusedService": { Import: "i" }
      }
    };
    const config: Configuration = {
      version: 4,
      parameters: {},
      services: {
        HttpServer: { type: "HttpServer" },
        Custom: { type: "CustomService" }
      }
    };
    const active = computeActiveModdas(config, cachedModules);
    assert.deepStrictEqual(active, [
      "Demo/CustomService",
      "Webda/CookieSessionManager",
      "Webda/CryptoService",
      "Webda/HttpServer",
      "Webda/MemoryStore",
      "Webda/Router",
      "Webda/TokenService"
    ]);
    assert.ok(!active.includes("Webda/UnusedHeavyService"));
    assert.ok(!active.includes("Demo/UnusedService"));

    const withExtra = computeActiveModdas(config, cachedModules, {
      extraModdas: ["", "UnusedService", "DoesNotExist"]
    });
    assert.ok(withExtra.includes("Demo/UnusedService"));

    // Service without explicit `type` infers modda from service key; configurationService is retained
    const inferred = computeActiveModdas(
      {
        version: 4,
        parameters: {},
        application: { configurationService: "CustomService" },
        services: { HttpServer: {} as any }
      },
      cachedModules
    );
    assert.ok(inferred.includes("Webda/HttpServer"));
    assert.ok(inferred.includes("Demo/CustomService"));

    // Missing cachedModules or services returns an empty active list
    assert.deepStrictEqual(computeActiveModdas({ version: 4, parameters: {} } as any, undefined), []);
  }

  @test
  fingerprintInvalidatesOnInputChangeOrEnvDisable() {
    const dir = this.makeDir();
    writeFileSync(join(dir, "webda.config.json"), JSON.stringify({ version: 4, parameters: {}, services: {} }));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    const inputs = ["package.json", "webda.config.json"];
    const fp = computeBootCacheFingerprint(dir, inputs, "");
    assert.ok(fp && fp.length === 64);

    const configuration: Configuration = {
      version: 4,
      parameters: {},
      services: {},
      cachedModules: {
        project: {
          deployment: { name: "" },
          package: { name: "demo", version: "1.0.0" },
          git: { branch: "", commit: "", short: "", tag: "", tags: [], version: "" },
          webda: { namespace: "Demo" }
        },
        beans: {},
        deployers: {},
        models: {},
        schemas: {},
        moddas: {}
      }
    };
    const meta = createBootCacheMeta(configuration, configuration.cachedModules);
    saveBootCache(dir, {
      version: BOOT_CACHE_VERSION,
      fingerprint: fp,
      deployment: "",
      inputs,
      moduleFiles: [],
      meta,
      configuration
    });
    assert.ok(existsSync(join(dir, BOOT_CACHE_FILE)));

    // Cache hit
    const loaded = loadBootCache(dir, "");
    assert.ok(loaded);
    assert.strictEqual(loaded.fingerprint, fp);

    // Wrong deployment misses
    assert.strictEqual(loadBootCache(dir, "production"), undefined);

    // WEBDA_NO_BOOT_CACHE=1 disables loading
    process.env[NO_BOOT_CACHE_ENV] = "1";
    assert.strictEqual(loadBootCache(dir, ""), undefined);
    delete process.env[NO_BOOT_CACHE_ENV];
    assert.ok(loadBootCache(dir, ""));

    // Editing any watched input invalidates immediately
    writeFileSync(
      join(dir, "webda.config.json"),
      JSON.stringify({ version: 4, parameters: { apiUrl: "https://changed.example.com" }, services: {} })
    );
    assert.strictEqual(loadBootCache(dir, ""), undefined);

    // Missing input file invalidates fingerprint
    assert.strictEqual(computeBootCacheFingerprint(dir, ["does-not-exist.json"], ""), undefined);

    // Corrupted JSON cache file is treated as a miss
    writeFileSync(join(dir, BOOT_CACHE_FILE), "{not valid json");
    assert.strictEqual(loadBootCache(dir, ""), undefined);

    // collectBootCacheInputs supports relative paths and $import entries
    writeFileSync(join(dir, "extra.json"), JSON.stringify({ services: {} }));
    const collected = collectBootCacheInputs(
      dir,
      "webda.config.json",
      { version: 4, parameters: {}, $import: ["extra.json", "missing.json"] },
      undefined,
      [join(dir, "package.json")]
    );
    assert.deepStrictEqual(collected, ["extra.json", "package.json", "webda.config.json"]);
    assert.deepStrictEqual(collectBootCacheInputs(dir, undefined, { version: 4, parameters: {} } as any, undefined), [
      "package.json"
    ]);

    // Clear removes file and is a no-op when already absent
    clearBootCache(dir);
    assert.ok(!existsSync(join(dir, BOOT_CACHE_FILE)));
    clearBootCache(dir);
  }

  @test
  async unpackedApplicationBuildsAndBootsFromBootCacheAndPrunesUnusedModdas() {
    const dir = this.makeDir();
    // Create a minimal app with two moddas where only one is configured
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "boot-demo", version: "1.0.0", type: "module" }));
    writeFileSync(
      join(dir, "used.js"),
      `export class UsedService { static __marker = "used"; resolve() { return this; } }\n`
    );
    writeFileSync(
      join(dir, "unused.js"),
      `globalThis.__WEBDA_UNUSED_MODDA_LOADED = true;\nexport class UnusedService {}\n`
    );
    writeFileSync(
      join(dir, "webda.module.json"),
      JSON.stringify({
        $schema: WEBDA_MODULE_SCHEMA_URL,
        namespace: "BootDemo",
        moddas: {
          "BootDemo/UsedService": { Import: "./used.js:UsedService" },
          "BootDemo/UnusedService": { Import: "./unused.js:UnusedService" }
        },
        models: {},
        beans: {},
        deployers: {},
        schemas: {}
      })
    );
    writeFileSync(
      join(dir, "webda.config.json"),
      JSON.stringify({
        version: 4,
        parameters: {},
        services: {
          Used: { type: "BootDemo/UsedService" }
        }
      })
    );

    // 1. Build the BootCache snapshot
    const snapshot = await runWithInstanceStorage({}, async () => {
      const builder = new UnpackedApplication(dir);
      const snap = await builder.buildBootCache();
      assert.strictEqual(builder.isBootCached(), false);
      return snap;
    });
    assert.ok(snapshot.meta.activeModdas?.includes("BootDemo/UsedService"));
    assert.ok(!snapshot.meta.activeModdas?.includes("BootDemo/UnusedService"));

    // 2. Cold boot from the precomputed BootCache — UnusedService must NOT be imported!
    delete (globalThis as any).__WEBDA_UNUSED_MODDA_LOADED;
    await runWithInstanceStorage({}, async () => {
      const cold = new UnpackedApplication(dir);
      const imported: string[] = [];
      const origImport = (cold as any).importFile.bind(cold);
      (cold as any).importFile = async (info: string, withExport?: boolean) => {
        imported.push(info);
        return origImport(info, withExport);
      };
      await cold.load();
      assert.strictEqual(cold.isBootCached(), true);
      assert.ok(cold.getModda("BootDemo/UsedService"), "Configured modda should be eagerly loaded");
      assert.ok(
        !imported.some(p => p.includes("unused.js")),
        `Unused modda should not be imported at cold boot, got: ${imported.join(", ")}`
      );

      // 3. On-demand lazy load via ensureModda() still works when needed (and handles hit/miss/no-cachedModules)
      assert.strictEqual(await cold.ensureModda("BootDemo/UsedService"), cold.getModda("BootDemo/UsedService"));
      const lazy = await cold.ensureModda("BootDemo/UnusedService");
      assert.ok(lazy, "ensureModda should lazily import skipped modda");
      assert.strictEqual(await cold.ensureModda("BootDemo/UnknownService"), undefined);
      const savedCached = (cold as any).baseConfiguration.cachedModules;
      (cold as any).baseConfiguration.cachedModules = undefined;
      assert.strictEqual(await cold.ensureModda("BootDemo/UnknownService"), undefined);
      (cold as any).baseConfiguration.cachedModules = savedCached;
    });
    assert.strictEqual(readFileSync(join(dir, BOOT_CACHE_FILE), "utf-8").includes("BootDemo/UsedService"), true);

    // 4. CLI command precomputeBootCache & --clear work end-to-end (including packaged app & empty-modda cache)
    await runWithInstanceStorage({}, async () => {
      const cliApp = new UnpackedApplication(dir);
      useInstanceStorage().application = cliApp;
      const summary = await ConfigurationService.precomputeBootCache(false);
      assert.ok(summary && summary.activeModdas >= 1 && summary.totalModdas >= 2);
      assert.ok(existsSync(join(dir, BOOT_CACHE_FILE)));
      await ConfigurationService.precomputeBootCache(true);
      assert.ok(!existsSync(join(dir, BOOT_CACHE_FILE)));

      // Packaged Application has no buildBootCache method
      useInstanceStorage().application = new Application(dir);
      assert.strictEqual(await ConfigurationService.precomputeBootCache(false), undefined);
    });

    // 5. Booting from a BootCache snapshot with no activeModdas (empty-modda config) covers fallback logging
    const emptyDir = this.makeDir();
    writeFileSync(join(emptyDir, "package.json"), JSON.stringify({ name: "empty-demo", version: "1.0.0" }));
    writeFileSync(join(emptyDir, "webda.config.json"), JSON.stringify({ version: 4, parameters: {}, services: {} }));
    await runWithInstanceStorage({}, async () => {
      const emptyApp = new UnpackedApplication(emptyDir);
      (emptyApp as any).findModules = async () => [];
      const snap = await emptyApp.buildBootCache();
      assert.strictEqual(snap.meta.activeModdas, undefined);
      useInstanceStorage().application = emptyApp;
      const emptySummary = await ConfigurationService.precomputeBootCache(false);
      assert.deepStrictEqual(emptySummary, { activeModdas: 0, totalModdas: 0 });
      const booted = new UnpackedApplication(emptyDir);
      await booted.load();
      assert.strictEqual(booted.isBootCached(), true);
    });
  }

  @test
  aCachedApplicationKeepsItsDeploymentAndItsModuleFiles() {
    return runWithInstanceStorage({}, () => this.checkCachedDeployment());
  }

  /**
   * Build and load the cache of an application with a deployment
   */
  async checkCachedDeployment() {
    // The path the system gives, not its real one (a link on macOS, a short name on Windows): the files found
    // through their real path are still the ones of the application
    const dir = this.makeDir();
    const write = (file: string, content: any) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(content));
    };
    write("package.json", { name: "boot-demo", version: "1.0.0", type: "module" });
    write("webda.module.json", {
      $schema: WEBDA_MODULE_SCHEMA_URL,
      namespace: "BootDemo",
      moddas: {},
      models: {},
      beans: {},
      deployers: {},
      schemas: {}
    });
    write("webda.config.json", { version: 4, parameters: { env: "base" }, services: {} });
    const deployment = {
      parameters: { env: "prod" },
      units: [{ name: "shipper", type: "BootDemo/Shipper" }],
      resources: {}
    };
    write("deployments/prod.json", deployment);
    const load = async (name?: string) => {
      const app = new UnpackedApplication(dir);
      if (name) app.setCurrentDeployment(name);
      await app.load();
      return app;
    };
    const first = await (await load("prod")).buildBootCache();
    assert.deepStrictEqual(first.inputs, [
      "deployments/prod.json",
      "package.json",
      "webda.config.json",
      "webda.module.json"
    ]);
    assert.deepStrictEqual(first.moduleFiles, ["webda.module.json"]);
    // The module files are restored as they are found: by their real path
    const real = realpathSync.native(dir);
    assert.strictEqual(toBootCachePath(dir, join(real, "deployments", "prod.json")), "deployments/prod.json");
    assert.strictEqual(fromBootCachePath(dir, "deployments/prod.json"), join(real, "deployments", "prod.json"));
    // One that is outside the application, and one that does not exist
    assert.strictEqual(
      toBootCachePath(dir, join(dirname(real), "other", "webda.module.json")),
      "../other/webda.module.json"
    );
    assert.strictEqual(toBootCachePath(join(dir, "missing"), "file.json"), "file.json");
    // The default key of the Registry is the id of the machine: each machine that loads the cache has its own
    assert.strictEqual(first.machineRegistryKey, true);
    assert.deepStrictEqual(first.configuration.services.Registry.persistence, { path: ".registry" });

    const cached = await load("prod");
    assert.strictEqual(cached.isBootCached(), true);
    assert.strictEqual(cached.getConfiguration().parameters.env, "prod");
    assert.strictEqual(cached.getConfiguration().services.Registry.persistence.key, getMachineId());
    assert.deepStrictEqual(cached.getDeployment()?.units, deployment.units);
    assert.strictEqual(cached.deploymentFile, join(dir, "deployments/prod.json"));
    assert.deepStrictEqual((cached as any).moduleFiles, [join(real, "webda.module.json")]);
    assert.strictEqual(cached.getProductionModules({}), cached.getConfiguration().cachedModules);
    // Built again from the cache, it watches the same files
    const second = await cached.buildBootCache();
    assert.deepStrictEqual(second.inputs, first.inputs);
    assert.deepStrictEqual(second.moduleFiles, first.moduleFiles);
    assert.strictEqual(second.fingerprint, first.fingerprint);
    assert.strictEqual(second.machineRegistryKey, true);
    // So a deployment or a module that changes is read again
    write("deployments/prod.json", { ...deployment, parameters: { env: "changed" } });
    const changed = await load("prod");
    assert.strictEqual(changed.isBootCached(), false);
    assert.strictEqual(changed.getConfiguration().parameters.env, "changed");
    await changed.buildBootCache();
    assert.strictEqual((await load("prod")).isBootCached(), true);
    write("webda.module.json", {
      ...JSON.parse(readFileSync(join(dir, "webda.module.json"), "utf-8")),
      capabilities: {}
    });
    assert.strictEqual((await load("prod")).isBootCached(), false);
    // Another deployment does not use it
    assert.strictEqual((await load()).isBootCached(), false);

    // A key of the application is written as it is, and a cache of a former format is not read
    write("webda.config.json", {
      version: 4,
      parameters: {},
      services: { Registry: { type: "Webda/MemoryStore", persistence: { path: ".registry", key: "mine" } } }
    });
    const own = await (await load()).buildBootCache();
    assert.strictEqual(own.machineRegistryKey, undefined);
    assert.strictEqual(own.configuration.services.Registry.persistence.key, "mine");
    const reloaded = await load();
    assert.strictEqual(reloaded.isBootCached(), true);
    assert.strictEqual(reloaded.getDeployment(), undefined);
    // An application given its modules has no module file to watch
    const given = new UnpackedApplication({
      parameters: {},
      services: {},
      cachedModules: reloaded.getConfiguration().cachedModules
    } as any);
    assert.deepStrictEqual((await given.buildBootCache({ cacheFile: join(dir, "given.json") })).moduleFiles, []);
    const { moduleFiles, ...former } = own;
    saveBootCache(dir, former as any);
    assert.strictEqual((await load()).isBootCached(), false);
  }
}
