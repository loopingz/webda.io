import { suite, test } from "@webda/test";
import { installConfigurationFactories, WebdaError } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { ApiKey } from "./apikey.model.js";
import { HawkService, HawkServiceParameters } from "./hawk.service.js";

/** An application whose only request filter cannot work */
@suite
class HawkStartupTest extends WebdaApplicationTest {
  hawk: any = {};

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return { version: 4, parameters: { ignoreBeans: true }, services: { Hawk: this.hawk } };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModel("Webda/ApiKey", ApiKey, app.getModel("Webda/ApiKey").Metadata);
    installConfigurationFactories(HawkService, HawkServiceParameters);
    app.addModda("Webda/Hawk", HawkService);
  }

  /** Each start is the one of the test */
  async beforeAll(): Promise<void> {}

  /** Nothing to prepare */
  async beforeEach(): Promise<void> {}

  @test
  async stopsTheStart() {
    for (const [hawk, message] of <[any, RegExp][]>[
      [{ type: "Webda/Hawks" }, /Hawk \(Webda\/Hawks\): unknown type/],
      [{ type: "Webda/Hawk", keyModel: "Webda/Unknown" }, /Hawk: .*Webda\/Unknown/],
      [{ type: "Webda/Hawk", keyModel: "" }, /Model must exists or dynamic session key/]
    ]) {
      this.hawk = hawk;
      const core = await this.buildWebda();
      try {
        await assert.rejects(
          () => core.init(),
          (err: Error) => {
            assert.ok(err instanceof WebdaError.FatalInitError, String(err));
            assert.match(err.message, message);
            return true;
          }
        );
      } finally {
        await core.stop();
      }
    }
  }

  @test
  async isPartOfTheHealth() {
    this.hawk = { type: "Webda/Hawk", keyModel: "Webda/ApiKey" };
    const core = await this.buildWebda();
    try {
      await core.init();
      const hawk = core.getService<any>("Hawk");
      assert.strictEqual(hawk.isCritical(), true);
      // Initialized again, after a subclass failed: the keys and the responses are listened to once
      const { unsubscribeKeys } = hawk;
      await hawk.init();
      assert.strictEqual(hawk.unsubscribeKeys, unsubscribeKeys);
      assert.strictEqual(hawk.unsubscribers.length, 1);
    } finally {
      await core.stop();
    }
  }
}
