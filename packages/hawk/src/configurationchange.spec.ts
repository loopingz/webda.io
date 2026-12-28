import { suite, test } from "@webda/test";
import * as assert from "assert";
import HawkService, { HawkServiceParameters } from "./hawk.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class HawkConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(HawkService, new HawkServiceParameters()), [
      "timestampSkewSec",
      "nonceCacheSize",
      "nonceModel",
      "keyModel",
      "redirectUrl"
    ]);
  }
}
