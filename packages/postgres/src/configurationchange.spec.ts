import { suite, test } from "@webda/test";
import * as assert from "assert";
import PostgresPubSubService, { PostgresPubSubParameters } from "./postgrespubsub.service.js";
import PostgresQueueService, { PostgresQueueParameters } from "./postgresqueue.service.js";
import { PostgresParameters, PostgresStore } from "./postgresstore.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class PostgresConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(PostgresPubSubService, new PostgresPubSubParameters()), [
      "postgresqlServer",
      "channel"
    ]);
    assert.deepStrictEqual(start(PostgresQueueService, new PostgresQueueParameters()), ["postgresqlServer", "usePool"]);
    assert.deepStrictEqual(start(PostgresStore, new PostgresParameters()), [
      "models",
      "strict",
      "postgresqlServer",
      "usePool"
    ]);
  }
}
