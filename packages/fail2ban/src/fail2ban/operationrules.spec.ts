import { suite, test } from "@webda/test";
import { registerOperation, Service, useCore } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import * as assert from "node:assert";
import { Fail2BanService } from "./fail2ban.service.js";

/** The rules of fail2ban must name operations that exist */
@suite
class Fail2BanOperationRulesTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  /**
   * @param params - the parameters of the service
   * @returns the check of the start of the application
   */
  check(params: any): () => void {
    const core = useCore() as any;
    core.getServices()["Shop"] = new Service("Shop", {} as any);
    registerOperation("Orders.Query", { service: "Shop", method: "getName", input: "void", output: "void" } as any);
    core.getServices()["Fail2Ban"] = new Fail2BanService("Fail2Ban", params);
    return () => core.checkOperationRules();
  }

  @test
  aPatternThatMatchesNoOperationStopsTheStart() {
    const rule = { id: "orders", match: { operations: ["^Order\\.Query$"] } };
    const params = {
      enabled: true,
      rules: [rule, { id: "scan", match: {} }],
      requireCaptchaOperations: ["^Order\\."],
      ignoreOperations: ["Health"]
    };
    assert.throws(this.check(params), {
      name: "FatalInitError",
      message:
        "Operation rules without effect:\n" +
        " - The rule orders of Fail2Ban names ^Order\\.Query$, which is not a registered operation\n" +
        " - The requireCaptchaOperations of Fail2Ban names ^Order\\., which is not a registered operation\n" +
        " - The ignoreOperations of Fail2Ban names Health, which is not a registered operation" +
        "\nIf the module of an operation is absent on purpose, name the operation in parameters.optionalOperations"
    });
    this.check({ ...params, enabled: false })();
    this.check({
      enabled: true,
      rules: [{ ...rule, match: { operations: ["^Orders?\\.Query$"] } }],
      requireCaptchaOperations: [".*"],
      ignoreOperations: ["Query$"]
    })();
  }
}
