import { suite, test } from "@webda/test";
import * as assert from "assert";
import { TemplateService, TemplateServiceParameters } from "./template.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class TemplatesConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(TemplateService, new TemplateServiceParameters()), [
      "folders",
      "engine",
      "engines",
      "cache"
    ]);
  }
}
