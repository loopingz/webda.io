import { suite, test } from "@webda/test";
import * as assert from "assert";
import { stub } from "sinon";
import { vi } from "vitest";
import { TestApplication, WebdaInternalSimpleTest } from "../test/index.js";
import {
  ConfigurationProvider,
  ConfigurationService,
  ConfigurationServiceParameters
} from "./configuration.service.js";
import { UnpackedConfiguration } from "../application/iconfiguration.js";
import { useCore, useDynamicService, useService } from "../core/hooks.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useCoreEvents } from "../events/events.js";

class TestConfigurationProvider extends Service implements ConfigurationProvider {
  static createConfiguration = () => new ServiceParameters();
  static filterParameters = (params: any) => params;
  async getConfiguration(id: string): Promise<{ [key: string]: any }> {
    return this.configurations[id] || this.defaults[id] || {};
  }
  canTriggerConfiguration(id: string, callback: () => void, defaultValue?: any): boolean {
    this.callbacks[id] = callback;
    this.defaults[id] = defaultValue;
    return true;
  }
  setConfiguration(id: string, cfg: any) {
    this.configurations[id] = cfg;
    this.callbacks[id]?.();
  }
  configurations: Record<string, any> = {};
  callbacks: Record<string, () => void> = {};
  defaults: Record<string, any> = {};
}

/** Parameters of a service that refuses a level */
class PickyParameters extends ServiceParameters {
  /** Refused when it is `bad` */
  level?: string;
}

/** A service that refuses the level `bad` */
class Picky extends Service<PickyParameters> {
  static createConfiguration = (params: any) => new PickyParameters().load(params);
  static filterParameters = (params: any) => params;
  /** The level it runs with */
  level?: string;

  /** @override */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ level }) => {
      if (level === "bad") throw new Error("bad level");
      this.level = level;
    });
    return this;
  }
}

@suite
class TestConfigurationService extends WebdaInternalSimpleTest {
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/ConfigurationProvider", TestConfigurationProvider);
    app.addModda("WebdaTest/Picky", Picky);
  }

  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      application: {
        ignoreBeans: true,
        configurationService: "ConfigurationService"
      },
      services: {
        SampleService: {
          type: "WebdaTest/FakeService",
          successRedirect: "https://webda.io/user.html",
          failureRedirect: "/login-error",
          email: {
            from: "",
            subject: "",
            html: "",
            text: "Test",
            mailer: "DefinedMailer",
            postValidation: false
          }
        },
        DefinedMailer: {
          type: "WebdaTest/Mailer"
        },
        Open: { type: "WebdaTest/Picky", level: "a" },
        Strict: { type: "WebdaTest/Picky", level: "a" },
        ConfigurationProvider: {
          type: "WebdaTest/ConfigurationProvider"
        },
        ConfigurationService: {
          source: "ConfigurationProvider:test",
          checkInterval: 2,
          default: {
            services: {
              SampleService: {
                providers: {
                  email: {
                    text: "Test"
                  }
                }
              }
            }
          }
        }
      }
    };
  }
  @test
  async getConfiguration() {
    const service = new ConfigurationService("name", new ConfigurationServiceParameters().load({}));
    await assert.rejects(
      () => service.getConfiguration("id"),
      /ConfigurationService cannot be used as ConfigurationProvider/
    );
  }

  @test
  async initialLoad() {
    const auth = useDynamicService<any>("SampleService");
    assert.strictEqual(auth.getParameters().email!.text, "Test");
    assert.strictEqual(auth.getParameters().email!.mailer, "DefinedMailer");
    const test = {
      uuid: "test",
      services: {
        SampleService: {
          email: {
            text: "Plop"
          }
        }
      }
    };
    const configurationProvider = useService<TestConfigurationProvider>("ConfigurationProvider");
    await new Promise(async resolve => {
      useCoreEvents("Webda.Configuration.Applied", resolve, true);
      configurationProvider.setConfiguration("test", test);
    });
    assert.strictEqual(auth.getParameters().email!.text, "Plop");
    assert.strictEqual(auth.getParameters().email!.mailer, "DefinedMailer");
    const service = this.webda.getService<ConfigurationService>("ConfigurationService");
    // @ts-ignore
    await service.checkUpdate();
    // A source that cannot be read: logged, the configuration is kept and the next check runs
    let reads = 0;
    // @ts-ignore
    const mock = stub(service, "loadConfiguration").callsFake(async () => {
      if (++reads === 1) throw new Error("source unavailable");
      // @ts-ignore
      return service.configuration;
    });
    const errors: any[][] = [];
    const log = stub(service, "log").callsFake((...args: any[]) => {
      if (args[0] === "ERROR") errors.push(args);
    });
    try {
      // @ts-ignore
      const first = service.onSourceChange();
      // Asked once the first one started
      await Promise.resolve();
      // @ts-ignore
      await Promise.all([first, service.onSourceChange()]);
    } finally {
      mock.restore();
      log.restore();
    }
    // One after the other, the second one after the failure of the first
    assert.strictEqual(reads, 2);
    assert.strictEqual(errors.length, 1);
    assert.match(String(errors[0][1]), /Configuration refresh failed, the current configuration is kept/);
    assert.strictEqual(auth.getParameters().email!.text, "Plop");
  }

  @test
  async aConfigurationThatFailsToApplyIsTriedAgain() {
    const service: any = this.webda.getService<ConfigurationService>("ConfigurationService");
    const auth = useDynamicService<any>("SampleService");
    const provider = useService<TestConfigurationProvider>("ConfigurationProvider");
    const former = auth.getParameters().email!.text;
    const errors: any[][] = [];
    const log = stub(service, "log").callsFake((...args: any[]) => {
      if (args[0] === "ERROR") errors.push(args);
    });
    // An encrypter that is not available for the first check
    let decrypts = 0;
    const decrypt = stub(service, "decryptConfiguration").callsFake(async (configuration: any) => {
      if (++decrypts === 1) throw new Error("encrypter unavailable");
      return configuration;
    });
    // A listener is awaited: the configuration is applied after it
    const loaded: string[] = [];
    service.on("Configuration.Loaded", async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      loaded.push(auth.getParameters().email!.text);
    });
    try {
      provider.configurations.test = { services: { SampleService: { email: { text: "Retried" } } } };
      await service.onSourceChange();
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(auth.getParameters().email!.text, former);
      // The same configuration at the next check: it is applied
      await service.onSourceChange();
      assert.strictEqual(auth.getParameters().email!.text, "Retried");
      assert.strictEqual(decrypts, 2);
      assert.deepStrictEqual(loaded, [former, former]);
      // And only once
      await service.onSourceChange();
      assert.strictEqual(decrypts, 2);

      // The checks asked while one waits for its source are done as one
      let release: () => void;
      const hung = new Promise<void>(resolve => (release = resolve));
      let reads = 0;
      const load = stub(service, "loadConfiguration").callsFake(async () => {
        reads++;
        await hung;
        return service.configuration;
      });
      try {
        const checks = [service.onSourceChange(), service.onSourceChange()];
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.strictEqual(reads, 1);
        // The source may have changed since the running check read it: one more check, not one for each
        checks.push(service.onSourceChange(), service.onSourceChange(), service.onSourceChange());
        release!();
        await Promise.all(checks);
        assert.strictEqual(reads, 2);
      } finally {
        load.restore();
      }
    } finally {
      decrypt.restore();
      log.restore();
    }
  }

  @test
  async aConfigurationThatAServiceRefusesIsAppliedAgain() {
    const service: any = this.webda.getService<ConfigurationService>("ConfigurationService");
    const provider = useService<TestConfigurationProvider>("ConfigurationProvider");
    const applied = service.serializedConfiguration;
    const messages: string[] = [];
    const log = stub(service, "log").callsFake((...args: any[]) => {
      if (args[0] !== "DEBUG") messages.push(args.join(" "));
    });
    // The service refuses the configuration as long as the test says
    let refused: string[] = ["SampleService"];
    let updates = 0;
    const update = stub(useCore(), "updateConfiguration").callsFake(async () => {
      updates++;
      return { refused };
    });
    // A listener that waits on a timer would not end under the fake ones
    service.removeAllListeners("Configuration.Loaded");
    vi.useFakeTimers();
    try {
      provider.configurations.test = { services: { SampleService: { email: { text: "Refused" } } } };
      await service.onSourceChange();
      // Not the applied configuration: an operator can read who runs with its former parameters
      assert.strictEqual(service.serializedConfiguration, applied);
      assert.deepStrictEqual(service.getRefusedServices(), ["SampleService"]);
      assert.deepStrictEqual(messages, [
        "ERROR The configuration is refused by SampleService: they keep their former parameters. " +
          "It is applied again in 1000ms (attempt 1 of 5)"
      ]);
      // Applied again after 1s, 2s, then the check interval (2s) at most
      for (const [delay, attempt] of [
        [1000, 2],
        [2000, 3],
        [2000, 4],
        [2000, 5]
      ]) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        assert.strictEqual(updates, attempt - 1);
        await vi.advanceTimersByTimeAsync(1);
        await service.checking;
        assert.strictEqual(updates, attempt);
      }
      assert.match(messages.at(-1), /applied again in 2000ms \(attempt 5 of 5\)/);
      // The last one: the next check is the one of the interval, or of the source
      await vi.advanceTimersByTimeAsync(2000);
      await service.checking;
      assert.strictEqual(updates, 6);
      assert.match(messages.at(-1), /still refused by SampleService after 6 attempts.*at the next check/);
      await vi.advanceTimersByTimeAsync(60000);
      assert.strictEqual(updates, 6);
      await service.onSourceChange();
      assert.strictEqual(updates, 7);

      // Another configuration is counted from the start
      provider.configurations.test = { services: { SampleService: { email: { text: "Other" } } } };
      await service.onSourceChange();
      assert.match(messages.at(-1), /attempt 1 of 5/);
      // Accepted at the next attempt
      refused = [];
      await vi.advanceTimersByTimeAsync(1000);
      await service.checking;
      assert.strictEqual(messages.at(-1), "INFO The configuration is now applied by every service");
      assert.deepStrictEqual(service.getRefusedServices(), []);
      assert.notStrictEqual(service.serializedConfiguration, applied);
      const updated = updates;
      await vi.advanceTimersByTimeAsync(60000);
      assert.strictEqual(updates, updated);

      // A source that goes back to the applied configuration: applied again, some services may run with the refused one
      const current = provider.configurations.test;
      const accepted = service.serializedConfiguration;
      refused = ["SampleService"];
      provider.configurations.test = { services: { SampleService: { email: { text: "Third" } } } };
      await service.onSourceChange();
      assert.deepStrictEqual(service.getRefusedServices(), ["SampleService"]);
      provider.configurations.test = current;
      const third = updates;
      await service.onSourceChange();
      assert.strictEqual(updates, third + 1);
      // Refused as well: still reported, and counted from the start
      assert.deepStrictEqual(service.getRefusedServices(), ["SampleService"]);
      assert.match(messages.at(-1), /attempt 1 of 5/);
      refused = [];
      await vi.advanceTimersByTimeAsync(1000);
      await service.checking;
      assert.strictEqual(updates, third + 2);
      assert.deepStrictEqual(service.getRefusedServices(), []);
      assert.strictEqual(service.serializedConfiguration, accepted);
      await service.onSourceChange();
      assert.strictEqual(updates, third + 2);
      // A stop forgets the attempt that waits
      provider.configurations.test = { services: { SampleService: { email: { text: "Fourth" } } } };
      await service.onSourceChange();
      const before = updates;
      await service.stop();
      await vi.advanceTimersByTimeAsync(60000);
      assert.strictEqual(updates, before);
    } finally {
      vi.useRealTimers();
      update.restore();
      log.restore();
      provider.configurations.test = undefined;
      service.refusal = undefined;
    }
  }

  @test
  async sourcesBackToTheAppliedConfigurationAfterAPartialRefusal() {
    const service: any = this.webda.getService<ConfigurationService>("ConfigurationService");
    const provider = useService<TestConfigurationProvider>("ConfigurationProvider");
    const open = useDynamicService<Picky>("Open");
    const strict = useDynamicService<Picky>("Strict");
    const messages: string[] = [];
    const log = stub(service, "log").callsFake((...args: any[]) => {
      if (args[0] !== "DEBUG") messages.push(args.join(" "));
    });
    try {
      // What the sources give is what every service runs with
      await service.onSourceChange();
      const applied = service.serializedConfiguration;
      assert.deepStrictEqual([open.level, strict.level], ["a", "a"]);
      // One service accepts the configuration, the other one refuses it
      provider.configurations.test = { services: { Open: { level: "b" }, Strict: { level: "bad" } } };
      await service.onSourceChange();
      assert.deepStrictEqual([open.level, strict.level], ["b", "a"]);
      assert.deepStrictEqual(service.getRefusedServices(), ["Strict"]);
      assert.strictEqual(service.serializedConfiguration, applied);
      // The sources go back: the service that accepted it does too
      provider.configurations.test = undefined;
      await service.onSourceChange();
      assert.deepStrictEqual([open.level, strict.level], ["a", "a"]);
      assert.strictEqual(open.getParameters().level, "a");
      assert.deepStrictEqual(service.getRefusedServices(), []);
      assert.strictEqual(service.serializedConfiguration, applied);
      assert.strictEqual(messages.at(-1), "INFO The configuration is now applied by every service");
      // Nothing is applied anymore
      const update = stub(useCore(), "updateConfiguration");
      try {
        await service.onSourceChange();
        assert.strictEqual(update.callCount, 0);
      } finally {
        update.restore();
      }
    } finally {
      clearTimeout(service.retryTimer);
      log.restore();
      provider.configurations.test = undefined;
    }
  }

  @test
  async sourcesWithoutDefaultConfiguration() {
    const provider = useService<TestConfigurationProvider>("ConfigurationProvider");
    provider.setConfiguration("nodefault", { services: { SampleService: { email: { text: "FromSource" } } } });
    const service = new ConfigurationService(
      "NoDefaultConfig",
      new ConfigurationServiceParameters().load({ source: "ConfigurationProvider:nodefault" })
    );
    service.getParameters().default = undefined;
    service.resolve();
    // The sources are merged on an empty configuration
    assert.deepStrictEqual(await service["loadConfiguration"](), {
      services: { SampleService: { email: { text: "FromSource" } } },
      parameters: {}
    });
  }

  @test
  async additionalConfigurationCoverage() {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { FileConfigurationService } = await import("./fileconfiguration.service.js");
    const { KubernetesConfigurationParameters, KubernetesConfigurationService } =
      await import("./kubernetesconfiguration.service.js");

    const params = new ConfigurationServiceParameters().load({ sources: ["ConfigurationProvider:a", "selfId"] });
    assert.strictEqual(params.checkIntervalMs, 3600000);
    const service = new ConfigurationService("ConfigurationService", params);
    service.resolve();
    assert.strictEqual(
      service.canTriggerConfiguration("selfId", () => {}),
      false
    );

    // Invalid source service without getConfiguration
    const badParams = new ConfigurationServiceParameters().load({ source: "DefinedMailer:a" });
    const badService = new ConfigurationService("BadConfig", badParams);
    assert.throws(() => badService.resolve(), /is not implementing ConfigurationProvider interface/);

    // Only the first `:` separates the service from its id, and a Windows path has no service
    const sourceOf = (source: string) => (service as any).resolveSource(source, useDynamicService);
    for (const path of ["C:\\app\\config.json", "d:/app/config.json", "./config.json"]) {
      assert.deepStrictEqual([sourceOf(path).service === service, sourceOf(path).id], [true, path]);
    }
    assert.strictEqual(sourceOf("ConfigurationProvider:C:\\app\\config.json").id, "C:\\app\\config.json");
    assert.strictEqual(sourceOf("ConfigurationProvider:arn:aws:secret").id, "arn:aws:secret");
    const unknown = new ConfigurationService(
      "UnknownSource",
      new ConfigurationServiceParameters().load({ source: "Unknown:a" })
    );
    const missing = /UnknownSource: cannot read the configuration source 'Unknown:a': service 'Unknown' does not exist/;
    assert.throws(() => unknown.resolve(), missing);
    await assert.rejects(() => unknown.bootstrap(this.webda), missing);
    await assert.rejects(() => unknown.init(), missing);

    // Non-dynamic provider sets interval in init(), and deletes own service entry
    const provider = useService<TestConfigurationProvider>("ConfigurationProvider");
    provider.setConfiguration("a", {
      services: {
        SelfConfig: { type: "Webda/ConfigurationService" },
        SampleService: { email: { text: "FromA" } }
      }
    });
    provider.setConfiguration("b", {
      services: {
        SampleService: { email: { text: "FromB" } }
      }
    });
    const origCanTrigger = provider.canTriggerConfiguration;
    try {
      provider.canTriggerConfiguration = () => false;
      const multiParams = new ConfigurationServiceParameters().load({
        sources: ["ConfigurationProvider:a", "ConfigurationProvider:b"],
        checkInterval: 3600
      });
      const multiService = new ConfigurationService("SelfConfig", multiParams);
      await multiService.bootstrap(this.webda);
      await multiService.init();
      await multiService["checkUpdate"]();
      await multiService.stop();
    } finally {
      provider.canTriggerConfiguration = origCanTrigger;
    }

    // FileConfigurationService extensionless getFilePath and missing file without default
    const root = mkdtempSync(join(tmpdir(), "webda-cfg-cov-"));
    try {
      const existingJson = join(root, "existing.json");
      writeFileSync(existingJson, JSON.stringify({ services: {}, parameters: { k: 1 } }));
      const fileSvc = new FileConfigurationService(
        "FileCfg",
        new ConfigurationServiceParameters().load({ default: { services: {}, parameters: { k: 0 } } })
      );
      assert.strictEqual(fileSvc.getFilePath(join(root, "existing")), existingJson);
      assert.strictEqual(fileSvc.getFilePath(join(root, "created")), join(root, "created.yaml"));

      const noDefaultSvc = new FileConfigurationService("FileCfgNoDef", new ConfigurationServiceParameters().load({}));
      noDefaultSvc.getParameters().default = undefined;
      assert.throws(() => noDefaultSvc.getFilePath(join(root, "missing.json")), /Configuration file not found/);

      // KubernetesConfigurationParameters and KubernetesConfigurationService error branches
      assert.throws(
        () => new KubernetesConfigurationParameters().load({ default: { services: { S: {} } } }),
        /does not support default configuration/
      );
      const kubeSvc = new KubernetesConfigurationService("KubeCfg", new KubernetesConfigurationParameters().load({}));
      assert.throws(() => kubeSvc.getFilePath(join(root, "no-kube-dir")), /Kubernetes configuration source not found/);
      kubeSvc.sourcePaths["gone"] = join(root, "no-kube-dir");
      assert.throws(
        () => kubeSvc.canTriggerConfiguration("gone", () => {}),
        /Kubernetes configuration source not found/
      );
      // A second source mounted later: the first one is watched once, and not after stop()
      mkdirSync(join(root, "first"));
      const lateSvc = new KubernetesConfigurationService(
        "KubeLate",
        new KubernetesConfigurationParameters().load({ sources: [join(root, "first"), join(root, "late")] })
      );
      const watched = () => (lateSvc as any).watched.length;
      for (let i = 0; i < 3; i++) {
        await assert.rejects(() => lateSvc.retryInit(), /source not found/);
        assert.strictEqual(watched(), 1);
      }
      mkdirSync(join(root, "late"));
      await lateSvc.retryInit();
      assert.strictEqual((lateSvc as any).sources.length, 2);
      assert.strictEqual(watched(), 2);
      let changes = 0;
      // Asked by another service: kept when this one is initialized again
      lateSvc.canTriggerConfiguration(join(root, "first"), () => changes++);
      await lateSvc.retryInit();
      assert.strictEqual(watched(), 3);
      (lateSvc as any).watched[2].listener();
      assert.strictEqual(changes, 1);
      await lateSvc.stop();
      assert.strictEqual(watched(), 0);
      const watchedFile = new FileConfigurationService(
        "FileWatched",
        new ConfigurationServiceParameters().load({ source: existingJson })
      );
      const other = () => {};
      watchedFile.canTriggerConfiguration(existingJson, other);
      await watchedFile.init();
      await watchedFile.retryInit();
      assert.strictEqual((watchedFile as any).watched.length, 2);
      assert.strictEqual((watchedFile as any).watched[0].callback, other);
      await watchedFile.stop();
      const emptyKubeDir = join(root, "empty-kube");
      mkdirSync(emptyKubeDir, { recursive: true });
      await assert.rejects(() => kubeSvc.getConfiguration(emptyKubeDir), /Kubernetes configuration source not valid/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
