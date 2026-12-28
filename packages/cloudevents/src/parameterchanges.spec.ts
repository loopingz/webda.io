import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import { CloudEventsReceiver } from "./services/cloudeventsreceiver.service.js";
import { KnativeBrokerPubSub } from "./services/knativebrokerpubsub.service.js";

@suite
class CloudeventsParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/CloudEventsReceiver", CloudEventsReceiver, [], ["url"]],
      ["Webda/KnativeBrokerPubSub", KnativeBrokerPubSub, [], ["broker", "namespace", "receiver"]]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
