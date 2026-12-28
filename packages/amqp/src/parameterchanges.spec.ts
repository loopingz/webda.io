import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import AMQPPubSubService from "./pubsub.service.js";
import AMQPQueue from "./queue.service.js";

@suite
class AmqpParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/AMQPPubSub", AMQPPubSubService, ["url", "channel", "exchange"], ["subscription"]],
      ["Webda/AMQPQueue", AMQPQueue, ["url", "queue", "queueOptions"], ["maxConsumers", "push"]]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
