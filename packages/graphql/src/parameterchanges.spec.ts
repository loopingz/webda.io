import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { GraphQLService } from "./graphql.service.js";

@suite
class GraphqlParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      [
        "Webda/GraphQLService",
        GraphQLService,
        [
          "models",
          "nameTransfomer",
          "operationNaming",
          "operations",
          "queryMethod",
          "url",
          "introspection",
          "exposeGraphiQL"
        ],
        ["exposeMe", "exposeOperations", "globalSubscription", "userModel"]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
