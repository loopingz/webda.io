import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { useRouter, useService } from "@webda/core";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { OAuthTest } from "./test/oauthtest.js";

/**
 * @param message - a message of a change
 * @returns false for the scopes of the test clients, which name operations that the test does not register
 */
const known = (message: string) => !/not a registered operation/.test(message);

@suite
class OauthParameterChangesTest extends OAuthTest {
  /**
   * What is applied with a warning. The others follow a change of the configuration: a new parameter is read when it
   * is needed or in a parameters.with() callback, or it goes there
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("OAuthServer"), []);
  }

  @test
  async theEndpointsFollowTheUrl() {
    const status = async (path: string) => (await this.form(path, { client_id: "webda-cli", scope: "Task.*" })).status;
    const metadata = async () => (await this.get(await this.browser(), "/.well-known/oauth-authorization-server")).body;
    const routes = (url: string) =>
      Object.entries(useRouter().getRoutes())
        .filter(([route, served]) => route.startsWith(`${url}/`) && served.length > 0)
        .map(([route]) => route.slice(url.length))
        .sort();
    const served = routes("/oauth");
    assert.strictEqual(served.length, 11);
    try {
      assert.strictEqual(await status("/oauth/device_authorization"), 200);
      assert.deepStrictEqual((await changeParameters({ OAuthServer: { url: "/moved" } })).filter(known), []);
      assert.match((await metadata()).device_authorization_endpoint, /\/moved\/device_authorization$/);
      assert.strictEqual(await status("/moved/device_authorization"), 200);
      // The former addresses are not served anymore
      assert.strictEqual(await status("/oauth/device_authorization"), 404);
      assert.deepStrictEqual(routes("/oauth"), []);
      assert.deepStrictEqual(routes("/moved"), served);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(await status("/oauth/device_authorization"), 200);
    assert.strictEqual(await status("/moved/device_authorization"), 404);
    assert.deepStrictEqual(routes("/oauth"), served);
  }

  @test
  async theLimitsFollowTheConfiguration() {
    const server = useService<any>("OAuthServer");
    const places = () => [server.clients.unknownPlaces.max, server.clients.knownPlaces.max];
    const keep = vi.spyOn(server.tokenService(), "keepUserRevocations");
    const set = vi.spyOn(globalThis, "setInterval");
    const cleared = vi.spyOn(globalThis, "clearInterval");
    try {
      assert.deepStrictEqual(places(), [20, 20]);
      // A request in progress keeps its place, the next ones find the new number of places
      const release = await server.clients.unknownPlaces.take([], 0);
      const { sweepTimer } = server;
      const changed = await changeParameters({
        OAuthServer: { clientMetadataMaxRequests: 1, codeTtl: 30, deviceCodeTtl: 900 }
      });
      assert.deepStrictEqual(changed.filter(known), []);
      assert.deepStrictEqual(places(), [1, 1]);
      assert.throws(() => server.clients.unknownPlaces.take([], 0));
      release();
      // The revocations are kept as long as a code lives, and the expired codes are removed at their pace
      assert.deepStrictEqual(keep.mock.calls.at(-1), [900]);
      assert.ok(cleared.mock.calls.some(([timer]) => timer === sweepTimer));
      assert.strictEqual(set.mock.calls.at(-1)![1], 300000);
      assert.notStrictEqual(server.sweepTimer, sweepTimer);
      // What is not a number of places or a duration is refused
      for (const OAuthServer of [{ clientMetadataMaxRequests: 0 }, { codeTtl: 0 }, { deviceCodeTtl: "10m" }]) {
        const messages = (await changeParameters({ OAuthServer })).filter(known);
        const message = messages.find(text => text.startsWith("ERROR")) ?? "";
        const others = messages.filter(text => text !== message);
        assert.match(message, /ERROR OAuthServer refuses its new parameters and keeps the former ones: Invalid OAuth/);
        // The schema reports the value of another type, before the server refuses it
        assert.deepStrictEqual(
          others,
          typeof OAuthServer.deviceCodeTtl === "string"
            ? [
                "WARN Service OAuthServer (Webda/OAuthServer) has parameters that its schema refuses: " +
                  "'deviceCodeTtl' must be number"
              ]
            : []
        );
        assert.deepStrictEqual(places(), [1, 1]);
        assert.strictEqual(server.getParameters().codeTtl, 30);
        assert.strictEqual(server.getParameters().deviceCodeTtl, 900);
      }
    } finally {
      vi.restoreAllMocks();
      await changeParameters({});
    }
    assert.deepStrictEqual(places(), [20, 20]);
  }
}
