import { suite, test } from "@webda/test";
import { installConfigurationFactories, useService, type UnpackedConfiguration } from "@webda/core";
import { changeParameters, getStartReads, WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { registerTemplateEngine, TemplateService, TemplateServiceParameters } from "./index.js";

const configured: any[] = [];
registerTemplateEngine("change-fake", {
  extensions: ["cfake"],
  configure: async (options: any) => {
    if (options.fail) throw new Error("configure failed");
    configured.push(options);
  },
  compile: source => () => `FAKE ${source}`
});

@suite
class TemplatesParameterChangesTest extends WebdaApplicationTest {
  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    installConfigurationFactories(TemplateService, TemplateServiceParameters, app.getSchema("Webda/TemplateService"));
    app.addModda("Webda/TemplateService", TemplateService);
  }

  /** @override */
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      parameters: { ignoreBeans: true },
      services: {
        TemplateService: {
          type: "Webda/TemplateService",
          folders: ["test/templates-a"],
          engines: { "change-fake": { x: 1 } }
        }
      }
    };
  }

  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("TemplateService"), []);
  }

  @test
  async theRendererFollowsItsParameters() {
    const service = useService<TemplateService>("TemplateService");
    const first = service.getRenderer();
    assert.strictEqual(await service.has("onlyb"), false);
    assert.deepStrictEqual(await changeParameters({ TemplateService: { folders: ["test/templates-b"] } }), []);
    assert.notStrictEqual(service.getRenderer(), first);
    assert.strictEqual(await service.has("onlyb"), true);
    assert.strictEqual(await service.has("withpartial"), false);

    assert.deepStrictEqual(await changeParameters({ TemplateService: { engine: "change-fake", cache: false } }), []);
    assert.strictEqual(await service.renderString("x"), "FAKE x");
    assert.strictEqual(await service.has("withpartial"), true);

    assert.deepStrictEqual(await changeParameters({ TemplateService: { folders: ["test/none"] } }), [
      "WARN [TemplateService] Template folder 'test/none' does not exist"
    ]);
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(await service.renderString("Hi {{n}}", { n: "x" }), "Hi x");
  }

  @test
  async theEnginesAreConfiguredAgain() {
    const service = useService<TemplateService>("TemplateService");
    assert.deepStrictEqual(configured, [{ x: 1 }]);
    assert.deepStrictEqual(await changeParameters({ TemplateService: { engines: { "change-fake": { x: 2 } } } }), []);
    assert.deepStrictEqual(configured, [{ x: 1 }, { x: 2 }]);
    const logs = await changeParameters({ TemplateService: { engines: { "change-fake": { fail: true } } } });
    assert.ok(
      logs.includes("ERROR TemplateService refuses its new parameters and keeps the former ones: configure failed"),
      logs.join("\n")
    );
    assert.deepStrictEqual(service.getParameters().engines, { "change-fake": { x: 2 } });
    assert.deepStrictEqual(configured, [{ x: 1 }, { x: 2 }, { x: 2 }]);
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.deepStrictEqual(configured.at(-1), { x: 1 });
  }
}
