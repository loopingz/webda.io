import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { installConfigurationFactories, useRouter } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { getStartReads } from "@webda/core/lib/test/index.js";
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

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Text"), ["url"]);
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
