import { suite, test } from "@webda/test";
import * as assert from "assert";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { AUDIENCE, ISSUER, OIDCTest } from "../test/fixture.js";
import { useOIDCClient, useOIDCIssuer, useOIDCVerifier } from "./hooks.js";
import { FileTokenSource } from "./sources/file.js";

@suite
class OidcParameterChangesTest extends OIDCTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        CryptoService: { type: "Webda/CryptoService", autoCreate: true, url: "/jwks" },
        OIDCIssuer: {
          type: "Webda/OIDCIssuer",
          issuer: "https://orders.example.com",
          name: "orders",
          audiences: ["*"]
        },
        OIDCClient: { type: "Webda/OIDCClient" },
        OIDCVerifier: {
          type: "Webda/OIDCVerifier",
          audience: AUDIENCE,
          trustedIssuers: [
            { issuer: ISSUER, namespace: "idp", jwksUri: `${ISSUER}/keys`, claims: {} },
            { issuer: "https://other.example.com", namespace: "other", claims: {} }
          ]
        }
      }
    };
  }

  /**
   * What is applied with a warning. The others follow a change of the configuration: a new parameter is read when it
   * is needed or in a parameters.with() callback, or it goes there
   */
  @test
  whatDoesNotFollowAChange() {
    for (const name of ["OIDCClient", "OIDCVerifier"]) {
      assert.deepStrictEqual(getStartReads(name), [], name);
    }
    // The address of its routes
    assert.deepStrictEqual(getStartReads("OIDCIssuer"), ["url"]);
  }

  @test
  async theTokenSourceFollowsTheConfiguration() {
    const client: any = useOIDCClient();
    try {
      const token = await client.getToken(AUDIENCE);
      const former = client.source;
      // A source that does not exist is refused: the tokens still come from the former one
      for (const OIDCClient of [{ source: "file" }, { source: "unknown" }]) {
        const [message, ...others] = await changeParameters({ OIDCClient });
        assert.match(message, /ERROR OIDCClient refuses its new parameters and keeps the former ones/);
        assert.deepStrictEqual(others, []);
        assert.strictEqual(client.source.constructor, former.constructor);
        assert.strictEqual(client.getParameters().source, "self");
        assert.ok(await client.getToken(AUDIENCE));
      }
      // A token asked to the former source is not kept
      const late = client.getToken("https://late.example.com");
      assert.deepStrictEqual(
        await changeParameters({ OIDCClient: { source: "file", tokenFile: "/does/not/exist" } }),
        []
      );
      assert.ok(client.source instanceof FileTokenSource);
      assert.notStrictEqual(await late, token);
      assert.strictEqual(client.tokens.size, 0);
      await assert.rejects(() => client.getToken(AUDIENCE));
    } finally {
      await changeParameters({});
    }
  }

  @test
  async theIssuerRefusesWhatItCannotSign() {
    const issuer = useOIDCIssuer();
    for (const OIDCIssuer of [{ tokenTtl: 0 }, { algorithm: "HS256" }, { issuer: "http://orders.example.com" }]) {
      const [message] = await changeParameters({ OIDCIssuer });
      assert.match(message, /ERROR OIDCIssuer refuses its new parameters and keeps the former ones/);
      assert.strictEqual(issuer.getIssuer(), "https://orders.example.com");
      assert.strictEqual(issuer.getParameters().tokenTtl, 300);
      assert.strictEqual(issuer.getParameters().algorithm, "RS256");
    }
  }

  @test
  async theKeySetsFollowTheConfiguration() {
    const verifier: any = useOIDCVerifier();
    const states = () => [...verifier.issuers.values()];
    try {
      const [state] = states();
      await verifier.getKeySet(state);
      assert.ok(state.keys);
      assert.deepStrictEqual(await changeParameters({ OIDCVerifier: { jwksCacheTtl: 30, requestTimeout: 100 } }), []);
      // Created again with the new cache and timeout
      assert.strictEqual(state.keys, undefined);
      assert.deepStrictEqual(verifier.keySetOptions, { cacheMaxAge: 30000, timeoutDuration: 100 });
      // An issuer that is not valid is refused: the former ones stay trusted
      const [message] = await changeParameters({ OIDCVerifier: { trustedIssuers: [{ issuer: ISSUER }] } });
      assert.match(message, /ERROR OIDCVerifier refuses its new parameters and keeps the former ones/);
      assert.strictEqual(states().length, 2);
      assert.strictEqual(states()[0], state);
    } finally {
      await changeParameters({});
    }
  }
}
