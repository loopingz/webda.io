import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { EventService } from "./services/asyncevents.service.js";
import AsyncJobService from "./services/asyncjobservice.service.js";
import LocalRunner from "./services/localrunner.service.js";
import ServiceRunner from "./services/servicerunner.service.js";

@suite
class AsyncParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/AsyncEvents", EventService, [], ["queues", "sync"]],
      [
        "Webda/AsyncJobService",
        AsyncJobService,
        [],
        [
          "asyncActionModel",
          "asyncOperationDefinition",
          "asyncOperationModel",
          "concurrencyLimit",
          "heartbeatInterval",
          "heartbeatTimeout",
          "includeCron",
          "includeSchedulerInWorker",
          "localLaunch",
          "queue",
          "runners",
          "schedulerResolution",
          "url"
        ]
      ],
      ["Webda/LocalRunner", LocalRunner, [], []],
      ["Webda/ServiceRunner", ServiceRunner, [], []]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
