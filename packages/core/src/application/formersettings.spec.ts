import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { useCore } from "../core/hooks.js";
import { warnFormerSettings } from "./formersettings.js";
import { useModel } from "./hooks.js";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Store } from "../stores/store.js";
import { TestApplication, WebdaInternalSimpleTest } from "../test/index.js";
import { UnpackedApplication } from "./unpackedapplication.js";

/** A service with a parameter of its own that has the name of a former setting */
class ModelService extends Service {
  static createConfiguration = (params: any) => new ServiceParameters().load(params);
  static filterParameters = (params: any) => params;
}
/** A bean */
class FirstBean extends ModelService {}
/** Another one */
class SecondBean extends ModelService {}

@suite
class FormerSettingsTest extends WebdaInternalSimpleTest {
  configuration: any = {};

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return this.configuration;
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/ModelService", ModelService);
    (app as any).beans["WebdaDemo/FirstBean"] = FirstBean;
    (app as any).beans["WebdaDemo/SecondBean"] = SecondBean;
  }

  /** Each test starts its own application */
  async beforeAll(): Promise<void> {}

  /** Nothing to prepare */
  async beforeEach(): Promise<void> {}

  /**
   * Start an application
   * @param configuration - its configuration
   * @param run - called once it is started
   * @returns the messages logged by the start
   */
  async start(configuration: any, run: () => void = () => {}): Promise<string[]> {
    this.configuration = { version: 4, ...configuration };
    const logger = new MemoryLogger(useWorkerOutput(), "INFO");
    try {
      await runWithInstanceStorage({}, async () => {
        const core = await this.buildWebda();
        try {
          await core.init();
          run();
        } finally {
          await core.stop();
        }
      });
      return logger.getLogs().map(({ log }) => `${log!.level} ${log!.args.join(" ")}`);
    } finally {
      logger.close();
    }
  }

  @test
  async oneWarningNamesTheFormerSettings() {
    const messages = await this.start({
      imports: ["./other.json"],
      parameters: { configurationService: "Source", defaultStore: "Former" },
      application: { defaultStore: "Former" },
      services: {
        Former: {
          type: "Webda/MemoryStore",
          model: "Webda/User",
          additionalModels: ["Webda/Ident"],
          modelAliases: { Old: "Webda/User" },
          forceModel: true
        },
        Other: { type: "WebdaTest/ModelService", model: "Webda/User" }
      }
    });
    const warnings = messages.filter(message => message.includes("Settings of Webda 3"));
    assert.strictEqual(warnings.length, 1);
    assert.deepStrictEqual(
      warnings[0].split("\n").map(line => line.trim().split(": use")[0]),
      [
        "WARN Settings of Webda 3 without effect in the configuration:",
        "services.Former.model",
        "services.Former.additionalModels",
        "services.Former.modelAliases",
        "services.Former.forceModel",
        "imports",
        "parameters.defaultStore",
        "application.defaultStore",
        "parameters.configurationService"
      ]
    );
    assert.match(warnings[0], /Former\.model: use `models`/);
    assert.match(warnings[0], /parameters\.configurationService: use `application\.configurationService`/);
  }

  @test
  async nothingIsSaidOfTheCurrentSettings() {
    const messages = await this.start({
      services: { Current: { type: "Webda/MemoryStore", models: ["Webda/User"], strict: true } }
    });
    assert.deepStrictEqual(
      // The models of the framework are checked as the others: none declares a former hook
      messages.filter(message =>
        /Settings of Webda 3|in the `models` of|WARN Webda\/\S+ is a hook of Webda 3/.test(message)
      ),
      []
    );
  }

  @test
  aConfigurationWithoutServices() {
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      warnFormerSettings({}, () => true);
      assert.strictEqual(logger.getLogs().length, 0);
    } finally {
      logger.close();
    }
  }

  @test
  async twoStoresWithTheSameModel() {
    let store: string | undefined;
    const store1 = { type: "Webda/MemoryStore", models: ["Webda/User"] };
    const messages = await this.start({ services: { SameA: store1, SameB: store1 } }, () => {
      store = Store.storeOf(useModel("Webda/User") as any)?.getName();
    });
    const warnings = messages.filter(message => message.includes("in the `models` of SameA, SameB"));
    assert.strictEqual(warnings.length, 1);
    assert.ok(store && warnings[0].includes(`: ${store} serves it`), warnings[0]);
  }

  @test
  async ignoredBeansAreNotStarted() {
    const started = async (configuration: any) => {
      let names: string[] = [];
      const messages = await this.start(configuration, () => {
        names = Object.keys(useCore().getServices()).filter(name => /Bean$/i.test(name));
      });
      return { names, messages: messages.filter(message => message.includes("ignoreBeans")) };
    };
    assert.deepStrictEqual((await started({})).names, ["FirstBean", "SecondBean"]);
    assert.deepStrictEqual(await started({ parameters: { ignoreBeans: ["FirstBean"] } }), {
      names: ["SecondBean"],
      messages: ["INFO Beans not started because of ignoreBeans: WebdaDemo/FirstBean"]
    });
    assert.deepStrictEqual(await started({ application: { ignoreBeans: ["WebdaDemo/SecondBean", "Unknown"] } }), {
      names: ["FirstBean"],
      messages: [
        "WARN ignoreBeans names no bean of the application: Unknown",
        "INFO Beans not started because of ignoreBeans: WebdaDemo/SecondBean"
      ]
    });
    // A value that names nothing would start the beans it wants to keep out
    for (const ignoreBeans of ["FirstBean", "true", { FirstBean: true }, [1]]) {
      await assert.rejects(
        () => started({ parameters: { ignoreBeans } }),
        /ignoreBeans must be a boolean or a list of names/
      );
    }
    // The one the configuration declares runs
    assert.deepStrictEqual(
      (await started({ parameters: { ignoreBeans: true }, services: { myBean: { type: "WebdaDemo/FirstBean" } } }))
        .names,
      ["myBean"]
    );
  }

  @test
  async aServiceIsAnObject() {
    const dir = mkdtempSync(join(tmpdir(), "webda-services-"));
    const load = async (files: Record<string, string>, deployment?: string) => {
      for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
      const app = new UnpackedApplication(join(dir, "webda.config.yaml"));
      if (deployment) app.setCurrentDeployment(deployment);
      await app.load();
    };
    try {
      mkdirSync(join(dir, "deployments"));
      writeFileSync(join(dir, "package.json"), "{}");
      const main = "version: 4\nservices:\n  Good:\n    type: Webda/MemoryStore\n";
      await assert.rejects(
        () => load({ "webda.config.yaml": main + "  Empty:\n" }),
        /The service Empty of .*webda\.config\.yaml is null, it must be an object/
      );
      await assert.rejects(
        () => load({ "webda.config.yaml": main + "$import: [more.yaml]\n", "more.yaml": "services:\n  Off: false\n" }),
        /The service Off of more\.yaml is false/
      );
      await assert.rejects(
        () =>
          load({ "webda.config.yaml": main, "deployments/Production.yaml": "services:\n  Good: null\n" }, "Production"),
        /The service Good of .*Production\.yaml is null/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
