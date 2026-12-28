import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { ClusterService } from "./services/cluster.service.js";
import { EchoService } from "./services/echo.service.js";
import { InvitationService } from "./services/invitationservice.service.js";
import { ProxyService } from "./services/proxy.service.js";
import { VersionService } from "./services/version.service.js";

@suite
class RuntimeParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/ClusterService", ClusterService, [], ["keepAlive", "pubsub", "ttl"]],
      ["Webda/EchoService", EchoService, [], ["url"]],
      [
        "Webda/InvitationService",
        InvitationService,
        [],
        [
          "attribute",
          "authenticationService",
          "invitationStore",
          "mapAttribute",
          "model",
          "multiple",
          "notification",
          "notificationFields",
          "notificationService",
          "pendingAttribute",
          "revisionAttribute",
          "url"
        ]
      ],
      ["Webda/ProxyService", ProxyService, [], ["url"]],
      ["Webda/VersionService", VersionService, [], ["url", "version"]]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
