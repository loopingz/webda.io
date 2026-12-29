import { suite, test } from "@webda/test";
import * as assert from "assert";
import { emitCoreEvent, HttpContext, installConfigurationFactories, useService, WebContext } from "@webda/core";
import { changeParameters, WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { DebugService, DebugServiceParameters } from "./debugservice.service.js";

@suite
class DebugConfigurationChangeTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return { parameters: {}, services: { Debug: { type: "Webda/DebugService" } } };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    installConfigurationFactories(DebugService, DebugServiceParameters);
    app.addModda("Webda/DebugService", DebugService as any);
  }

  @test
  async theRedactionFollowsTheConfiguration() {
    const service: any = useService("Debug" as any);
    const captured = async () => {
      const context = new WebContext(new HttpContext("test.webda.io", "GET", "/orders?tracking=ABC123"));
      await emitCoreEvent("Webda.Request", { context } as any);
      return service.requestLog.getEntries().at(-1).url;
    };
    await service.startDebugServer(0);
    try {
      assert.strictEqual(await captured(), "/orders?tracking=ABC123");
      assert.deepStrictEqual(await changeParameters({ Debug: { redaction: { keys: ["tracking"] } } }), []);
      const url = await captured();
      assert.ok(!url.includes("ABC123"), url);
      await changeParameters({});
      assert.strictEqual(await captured(), "/orders?tracking=ABC123");
    } finally {
      await changeParameters({});
      await service.stop();
    }
  }
}
