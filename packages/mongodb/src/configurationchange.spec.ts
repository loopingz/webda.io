import { suite, test } from "@webda/test";
import * as assert from "assert";
import { MongoParameters, MongoStore } from "./mongodb.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class MongoConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(MongoStore, new MongoParameters()), [
      "models",
      "strict",
      "mongoUrl",
      "options",
      "database",
      "databaseOptions",
      "collection"
    ]);
  }
}
