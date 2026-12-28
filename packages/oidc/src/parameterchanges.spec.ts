import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { OIDCClient } from "./client.service.js";
import { OIDCIssuer } from "./issuer.service.js";
import { OIDCVerifier } from "./verifier.service.js";

@suite
class OidcParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/OIDCClient", OIDCClient, [], ["issuerService", "requestTimeout", "source", "tokenFile"]],
      ["Webda/OIDCIssuer", OIDCIssuer, [], ["algorithm"]],
      ["Webda/OIDCVerifier", OIDCVerifier, [], ["jwksCacheTtl", "requestTimeout"]]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
