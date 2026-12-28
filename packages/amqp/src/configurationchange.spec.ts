import { suite, test } from "@webda/test";
import * as assert from "assert";
import AMQPPubSubService, { AMQPPubSubParameters } from "./pubsub.service.js";
import AMQPQueue, { AMQPQueueParameters } from "./queue.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class AMQPConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(AMQPPubSubService, new AMQPPubSubParameters()), ["url", "channel", "exchange"]);
    assert.deepStrictEqual(start(AMQPQueue, new AMQPQueueParameters()), ["url", "queue", "queueOptions"]);
  }
}
