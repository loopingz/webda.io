import { suite, test } from "@webda/test";
import * as assert from "assert";
import ElasticSearchService, { ElasticSearchServiceParameters } from "./elasticsearch.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class ElasticSearchConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(ElasticSearchService, new ElasticSearchServiceParameters()), ["client", "indexes"]);
  }
}
