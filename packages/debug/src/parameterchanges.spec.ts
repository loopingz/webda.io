import { suite, test } from "@webda/test";
import * as assert from "assert";
import { installConfigurationFactories } from "@webda/core";
import { getStartReads, WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { DebugService, DebugServiceParameters } from "./debugservice.service.js";

@suite
class DebugParameterChangesTest extends WebdaApplicationTest {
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

  /**
   * A parameter that a service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Debug"), []);
  }
}
