import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { McpOAuthAuthenticator } from "./oauth.service.js";
import { McpService } from "./mcpservice.service.js";

@suite
class McpParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/McpOAuthAuthenticator", McpOAuthAuthenticator, [], ["publicUrl", "resourceMetadataPath"]],
      [
        "Webda/McpService",
        McpService,
        ["operations", "url", "authenticator", "resources", "sessionTimeout", "abandonDelay"],
        ["stdio"]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
