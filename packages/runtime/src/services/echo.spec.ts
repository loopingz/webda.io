import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { installConfigurationFactories, useRouter } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { EchoService, EchoServiceParameters } from "./echo.service.js";

@suite
class EchoTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        Text: { type: "Webda/EchoService", url: "/text", result: "plop" },
        Json: { type: "Webda/EchoService", url: "/json", result: { obj: "plop" }, mime: "mine/json" }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(EchoService, EchoServiceParameters);
    app.addModda("Webda/EchoService", EchoService);
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    useRouter().remapRoutes();
  }

  @test
  async servesTheConfiguredResult() {
    const context: any = await this.newContext();
    assert.strictEqual(await this.http({ url: "/text", context }), "plop");
    assert.strictEqual(context.getResponseHeaders()["Content-Type"], undefined);
    assert.deepStrictEqual(await this.http({ url: "/json", context }), { obj: "plop" });
    assert.strictEqual(context.getResponseHeaders()["Content-Type"], "mine/json");
    await this.http({ url: "/text", method: "POST", context });
    assert.strictEqual(context.statusCode, 404);
  }
}

export { EchoTest };
