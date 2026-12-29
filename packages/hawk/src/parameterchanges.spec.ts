import { suite, test } from "@webda/test";
import * as assert from "assert";
import { installConfigurationFactories } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { getStartReads } from "@webda/core/lib/test/index.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { ApiKey } from "./apikey.model.js";
import HawkService, { HawkServiceParameters } from "./hawk.service.js";
import { HawkNonce } from "./hawknonce.model.js";

@suite
class HawkParameterChangesTest extends WebdaApplicationTest {
  /**
   * Register the hawk models and service from sources
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("Webda/ApiKey", ApiKey, app.getModel("Webda/ApiKey").Metadata);
    app.addModel("Webda/HawkNonce", HawkNonce, app.getModel("Webda/HawkNonce").Metadata);
    installConfigurationFactories(HawkService, HawkServiceParameters);
    app.addModda("Webda/Hawk", HawkService);
  }

  /**
   * What is applied with a warning. The others follow a change of the configuration: a new parameter is read when it
   * is needed or in a parameters.with() callback, or it goes there
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("HawkService"), ["nonceModel"]);
  }
}
