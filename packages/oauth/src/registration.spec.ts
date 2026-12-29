import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  HttpContext,
  registerProtectedResource,
  runWithContext,
  unregisterProtectedResource,
  useRouter,
  useService
} from "@webda/core";
import type { WebContext } from "@webda/core";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { OAuthTest, query, registerTestOperations, unregisterTestOperations } from "./test/oauthtest.js";
import { OAuthCode, OAuthGrant, OAuthRegisteredClient } from "./models.model.js";

const LOOPBACK = "http://127.0.0.1:5555/callback";

@suite
class RegistrationTest extends OAuthTest {
  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    registerProtectedResource({ path: "/mcp" });
    for await (const c of OAuthRegisteredClient.iterate("uuid != ''", [])) await c.ref().delete();
    for await (const c of OAuthCode.iterate("hash != ''", [])) await c.ref().delete();
    for await (const g of OAuthGrant.iterate("uuid != ''", [])) await g.ref().delete();
  }

  /** @override */
  async afterEach() {
    unregisterProtectedResource("/mcp");
    delete (useService<any>("OAuthServer").getParameters() as any).registrationRedirectPatterns;
    unregisterTestOperations();
    await super.afterEach();
  }

  /**
   * @param body - JSON registration body
   * @returns the response
   */
  async register(body: unknown, ip: string = "127.0.0.1") {
    const http = new HttpContext("test.webda.io", "POST", "/oauth/register", "http", 80, {
      "content-type": "application/json"
    });
    http.setBody(JSON.stringify(body));
    http.setClientIp(ip);
    const call = await this.newWebContext<WebContext>(http);
    await runWithContext(call, () => useRouter().execute(call));
    return {
      status: call.statusCode,
      body: JSON.parse(call.getResponseBody()!.toString()),
      headers: call.getResponseHeaders() as any
    };
  }

  async count(): Promise<number> {
    let n = 0;
    for await (const _ of OAuthRegisteredClient.iterate("uuid != ''", [])) n++;
    return n;
  }

  /**
   * Authorize a registered client (consent forced) and exchange the code
   * @param clientId - client
   * @param redirect - redirect URI
   * @returns the token response
   */
  async flow(clientId: string, redirect: string) {
    const browser = await this.browser();
    await this.login(browser, "u1");
    const res = await this.authorize(browser, {
      client_id: clientId,
      redirect_uri: redirect,
      scope: "Task.*",
      prompt: "consent"
    });
    assert.strictEqual(res.headers.Location, "http://test.webda.io/oauth/consent", res.headers.Location);
    const req = await this.op(browser, "OAuth.Consent.Get");
    const { redirect: back } = await this.op(browser, "OAuth.Consent.Decide", {
      allow: true,
      operations: req.operations.flatMap((g: any) => g.ids.map((i: any) => i.id)),
      csrf: req.csrf
    });
    return this.tokenRequest({
      grant_type: "authorization_code",
      code: query(back).code,
      code_verifier: browser.verifier,
      client_id: clientId,
      redirect_uri: redirect
    });
  }

  @test
  async registerLoopbackClient() {
    const res = await this.register({ client_name: "Loop", redirect_uris: [LOOPBACK], scope: "Task.* bogus" });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body.client_id.startsWith("dcr_"));
    assert.strictEqual(res.body.token_endpoint_auth_method, "none");
    assert.deepStrictEqual(res.body.grant_types, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(res.body.response_types, ["code"]);
    assert.strictEqual(res.body.scope, "Task.*");
    assert.strictEqual(res.headers["Cache-Control"], "no-store");
    const stored = await OAuthRegisteredClient.ref(res.body.client_id).get();
    assert.strictEqual(stored.ip, "127.0.0.1");
    assert.ok(stored.expiresAt > Date.now());
    const browser = await this.browser();
    await this.login(browser, "u1");
    const auth = await this.authorize(browser, { client_id: res.body.client_id, redirect_uri: LOOPBACK });
    assert.strictEqual(auth.status, 302);
    assert.ok(!query(auth.headers.Location).error, auth.headers.Location);
  }

  @test
  async redirectSchemeAndNameAreChecked() {
    const status = async (uri: string) => (await this.register({ redirect_uris: [uri] })).status;
    for (const uri of [
      "view-source:https://a/",
      "intent:x",
      "ms-settings:privacy",
      "mailto:a@b.c",
      "x:y",
      "windsurf://x/cb"
    ]) {
      assert.strictEqual(await status(uri), 400, uri);
    }
    for (const uri of [
      "com.example.app:/cb",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "vscode-insiders://x/cb"
    ]) {
      assert.strictEqual(await status(uri), 201, uri);
    }
    const res = await this.register({ client_name: "App\u202Eevil\u200b\n", redirect_uris: [LOOPBACK] });
    assert.strictEqual(res.body.client_name, "Appevil");
    const unnamed = await this.register({ client_name: "\u200b", redirect_uris: [LOOPBACK] });
    assert.strictEqual(unnamed.body.client_name, "Unnamed client");
    const blank = await this.register({ client_name: "\u3164\u2800", redirect_uris: [LOOPBACK] });
    assert.strictEqual(blank.body.client_name, "Unnamed client");
    // A client registered by an earlier version is shown with a clean name too
    await OAuthRegisteredClient.ref(res.body.client_id).patch({ name: "App\u202Eevil" } as any);
    const server = useService<any>("OAuthServer");
    assert.strictEqual((await server.clients.get(res.body.client_id)).name, "Appevil");
    await OAuthRegisteredClient.ref(res.body.client_id).patch({ name: "\u200b" } as any);
    assert.strictEqual((await server.clients.get(res.body.client_id)).name, "Unnamed client");
  }

  @test
  async aClientMayAskForMoreThanItGets() {
    const metadata = async () => (await this.get(await this.browser(), "/.well-known/oauth-authorization-server")).body;
    const device = "urn:ietf:params:oauth:grant-type:device_code";
    const parameters = useService<any>("OAuthServer").getParameters();
    const { clients } = parameters;
    // Every client is refused the device grant: it is not announced
    parameters.clients = { ...clients, "webda-cli": null };
    let announced = await metadata();
    assert.deepStrictEqual(announced.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.strictEqual(announced.device_authorization_endpoint, undefined);
    parameters.clients = clients;
    announced = await metadata();
    assert.deepStrictEqual(announced.grant_types_supported, ["authorization_code", "refresh_token", device]);
    assert.strictEqual(announced.device_authorization_endpoint, "http://test.webda.io/oauth/device_authorization");
    // An editor asks for what is announced
    const res = await this.register({
      client_name: "Visual Studio Code",
      client_uri: "https://code.visualstudio.com",
      grant_types: announced.grant_types_supported,
      response_types: ["code", "id_token"],
      redirect_uris: ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1:33418/"],
      token_endpoint_auth_method: "none",
      application_type: "native"
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.grant_types, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(res.body.response_types, ["code"]);
    const refused = await this.form("/oauth/device_authorization", { client_id: res.body.client_id, scope: "Task.*" });
    assert.strictEqual(refused.body.error, "unauthorized_client", JSON.stringify(refused.body));
  }

  @test
  async registerEchoesClientAndLogoUri() {
    const res = await this.register({
      client_name: "Site",
      redirect_uris: [LOOPBACK],
      client_uri: "https://client.example.com/",
      logo_uri: "https://client.example.com/logo.png"
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    // RFC 7591 §3.2.1: the response carries the registered metadata
    assert.strictEqual(res.body.client_uri, "https://client.example.com/");
    assert.strictEqual(res.body.logo_uri, "https://client.example.com/logo.png");
    const stored = await OAuthRegisteredClient.ref(res.body.client_id).get();
    assert.strictEqual(stored.clientUri, res.body.client_uri);
    assert.strictEqual(stored.logoUri, res.body.logo_uri);
    // Absent when not registered
    const bare = await this.register({ redirect_uris: [LOOPBACK] });
    assert.ok(!("client_uri" in bare.body) && !("logo_uri" in bare.body), JSON.stringify(bare.body));
  }

  @test
  async registerCustomScheme() {
    const uri = "cursor://anysphere.cursor-retrieval/oauth/callback";
    const res = await this.register({ client_name: "Cursor", redirect_uris: [uri] });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const browser = await this.browser();
    await this.login(browser, "u1");
    const auth = await this.authorize(browser, { client_id: res.body.client_id, redirect_uri: uri, scope: "Task.*" });
    assert.ok(!query(auth.headers.Location).error, auth.headers.Location);
  }

  @test
  async registerHttpsCallback() {
    const uri = "https://claude.ai/api/mcp/auth_callback";
    const res = await this.register({ client_name: "Claude", redirect_uris: [uri] });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const browser = await this.browser();
    await this.login(browser, "u1");
    const auth = await this.authorize(browser, { client_id: res.body.client_id, redirect_uri: uri, scope: "Task.*" });
    assert.ok(!query(auth.headers.Location).error, auth.headers.Location);
  }

  @test
  async registeredClientDefaultsToOnlyResource() {
    const res = await this.register({ client_name: "Loop", redirect_uris: [LOOPBACK] });
    const tokens = await this.flow(res.body.client_id, LOOPBACK);
    assert.strictEqual(tokens.status, 200, JSON.stringify(tokens.body));
    const ctx = await this.newWebContext<WebContext>(new HttpContext("test.webda.io", "GET", "/", "http", 80, {}));
    const audience = `${useService<any>("OAuthServer").issuer(ctx)}/mcp`;
    const service = useService("TokenService");
    assert.ok(await service.verifyAccess(tokens.body.access_token, { audience }));
    assert.strictEqual(await service.verifyAccess(tokens.body.access_token), undefined);
  }

  @test
  async registrationOffByDefaultWithoutResources() {
    unregisterProtectedResource("/mcp");
    const res = await this.register({ redirect_uris: [LOOPBACK] });
    assert.strictEqual(res.status, 404);
    const browser = await this.browser();
    const meta = await this.get(browser, "/.well-known/oauth-authorization-server");
    assert.strictEqual(meta.body.registration_endpoint, undefined);
    assert.strictEqual(await this.count(), 0);
  }

  @test
  async metadataAdvertisesRegistration() {
    const browser = await this.browser();
    const meta = await this.get(browser, "/.well-known/oauth-authorization-server");
    assert.strictEqual(meta.body.registration_endpoint, "http://test.webda.io/oauth/register");
  }

  @test
  async registrationRejectsBadMetadata() {
    const ok = [LOOPBACK];
    const cases: [any, string][] = [
      [["x"], "invalid_client_metadata"],
      [{ redirect_uris: ok, token_endpoint_auth_method: "client_secret_basic" }, "invalid_client_metadata"],
      [{ redirect_uris: ok, grant_types: ["implicit"] }, "invalid_client_metadata"],
      [{ redirect_uris: ok, grant_types: ["client_credentials"] }, "invalid_client_metadata"],
      [{ redirect_uris: ok, grant_types: "authorization_code" }, "invalid_client_metadata"],
      [{ redirect_uris: ["not a url"] }, "invalid_redirect_uri"],
      [{ redirect_uris: [1] }, "invalid_redirect_uri"],
      [{ redirect_uris: ok, response_types: ["token"] }, "invalid_client_metadata"],
      [{ redirect_uris: ok, client_uri: "http://client.example.com" }, "invalid_client_metadata"],
      [{ redirect_uris: ok, logo_uri: "javascript:alert(1)" }, "invalid_client_metadata"],
      [{ redirect_uris: ok, client_name: "x".repeat(101) }, "invalid_client_metadata"],
      [{ redirect_uris: ok, scope: ["Task.*"] }, "invalid_client_metadata"],
      [{ redirect_uris: [] }, "invalid_redirect_uri"],
      [{}, "invalid_redirect_uri"],
      [{ redirect_uris: ["http://evil.example/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["javascript:alert(1)"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://a.example/cb#frag"] }, "invalid_redirect_uri"],
      [{ redirect_uris: Array.from({ length: 21 }, (_, i) => `https://a.example/${i}`) }, "invalid_redirect_uri"]
    ];
    for (const [body, error] of cases) {
      const res = await this.register(body);
      assert.strictEqual(res.status, 400, JSON.stringify(body));
      assert.strictEqual(res.body.error, error, JSON.stringify(body));
    }
    // Not JSON
    const form = await this.form("/oauth/register", { redirect_uris: LOOPBACK });
    assert.strictEqual(form.status, 400);
    assert.strictEqual(await this.count(), 0);
    // An empty list asks for nothing in particular
    const empty = await this.register({ redirect_uris: ok, grant_types: [], response_types: [] }, "192.0.2.9");
    assert.deepStrictEqual(empty.body.grant_types, ["authorization_code", "refresh_token"], JSON.stringify(empty.body));
    // Unknown fields are ignored
    assert.strictEqual((await this.register({ redirect_uris: ok, unknown: 1 })).status, 201);
  }

  @test
  async registrationWithoutClientAddressOrKnownScope() {
    const http = new HttpContext("test.webda.io", "POST", "/oauth/register", "http", 80, {
      "content-type": "application/json"
    });
    http.setBody(JSON.stringify({ redirect_uris: [LOOPBACK], scope: "bogus other" }));
    const call = await this.newWebContext<WebContext>(http);
    await runWithContext(call, () => useRouter().execute(call));
    assert.strictEqual(call.statusCode, 201);
    const body = JSON.parse(call.getResponseBody()!.toString());
    // No requested scope is advertised by the server: none is registered
    assert.ok(!("scope" in body), JSON.stringify(body));
    assert.strictEqual((await OAuthRegisteredClient.ref(body.client_id).get()).ip, "unknown");
    assert.deepStrictEqual([...useService<any>("OAuthServer").registrationRequests.keys()], ["ip:unknown"]);
  }

  @test
  async registrationPatterns() {
    (useService<any>("OAuthServer").getParameters() as any).registrationRedirectPatterns = ["http://127.0.0.1/*"];
    const bad = await this.register({ redirect_uris: ["https://evil.example/cb"] });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.error, "invalid_redirect_uri");
    assert.strictEqual(await this.count(), 0);
    assert.strictEqual((await this.register({ redirect_uris: ["http://127.0.0.1/cb"] })).status, 201);
    // Loopback: any port
    assert.strictEqual((await this.register({ redirect_uris: ["http://127.0.0.1:5555/callback"] })).status, 201);
    // A private-use scheme without authority is matched as a whole
    const params = useService<any>("OAuthServer").getParameters() as any;
    params.registrationRedirectPatterns = ["com.example.app:/oauth/*"];
    assert.strictEqual((await this.register({ redirect_uris: ["com.example.app:/oauth/callback"] })).status, 201);
    assert.strictEqual((await this.register({ redirect_uris: ["com.example.other:/oauth/callback"] })).status, 400);
  }

  @test
  async registrationPatternsCannotBeBypassed() {
    (useService<any>("OAuthServer").getParameters() as any).registrationRedirectPatterns = ["https://*.example.com/*"];
    for (const uri of [
      "https://evil.com?.example.com/cb",
      "https://evil.com\\.example.com/cb",
      "https://evil.com:443?x.example.com/cb"
    ]) {
      const res = await this.register({ redirect_uris: [uri] });
      assert.strictEqual(res.status, 400, uri);
      assert.strictEqual(res.body.error, "invalid_redirect_uri", uri);
    }
    assert.strictEqual(await this.count(), 0);
    assert.strictEqual((await this.register({ redirect_uris: ["https://app.example.com/cb"] })).status, 201);
  }

  @test
  async registerLongPathCanonical() {
    // A non canonical string is refused even without patterns
    const res = await this.register({ redirect_uris: ["https://EXAMPLE.com/a/../cb"] });
    assert.strictEqual(res.status, 400);
  }

  @test
  async theServerFollowsTheConfiguration() {
    const change = async (OAuthServer: any) =>
      assert.deepStrictEqual(
        (await changeParameters({ OAuthServer })).filter(message => !/not a registered operation/.test(message)),
        []
      );
    const metadata = async () => (await this.get(await this.browser(), "/.well-known/oauth-authorization-server")).body;
    const registration = { redirect_uris: [LOOPBACK] };
    const authorize = async (redirect: string) => {
      const browser = await this.browser();
      await this.login(browser, "u1");
      return (await this.authorize(browser, { redirect_uri: redirect, scope: "Task.*", prompt: "consent" })).status;
    };
    const device = async () =>
      (await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" })).body;
    const allowed = "https://moved.example.com/callback";
    try {
      const before = await metadata();
      assert.strictEqual((await this.register(registration)).status, 201);
      assert.strictEqual(await authorize("http://127.0.0.1:1234/callback"), 302);
      assert.strictEqual(await authorize(allowed), 400);
      await change({ registration: "off", issuer: "https://auth.example.com", scopesSupported: ["Task.List"] });
      const after = await metadata();
      assert.strictEqual(after.issuer, "https://auth.example.com");
      assert.deepStrictEqual(after.scopes_supported.includes("Task.List"), true);
      assert.notDeepStrictEqual(after.scopes_supported, before.scopes_supported);
      assert.ok(before.registration_endpoint && !after.registration_endpoint);
      assert.notStrictEqual((await this.register(registration)).status, 201);
      // The addresses of a client
      await change({ clients: { app: { redirect_uris: [allowed] } }, devicePollInterval: 17, accessTtl: 120 });
      assert.strictEqual(await authorize(allowed), 302);
      assert.strictEqual((await device()).interval, 17);
      await change({ accessTtl: 120 });
      assert.strictEqual(await authorize(allowed), 400);
      assert.strictEqual(((await this.fullTokens({ scope: "Task.*" })) as any).expires_in, 120);
      useService<any>("OAuthServer").registrationRequests.clear();
      await change({ registrationRateLimit: 1 });
      assert.strictEqual((await this.register(registration, "192.0.2.1")).status, 201);
      assert.strictEqual((await this.register(registration, "192.0.2.1")).status, 429);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async registrationRateLimited() {
    for (let i = 0; i < 20; i++) {
      assert.strictEqual((await this.register({ redirect_uris: [LOOPBACK] })).status, 201, `${i}`);
    }
    const res = await this.register({ redirect_uris: [LOOPBACK] });
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.body.error, "slow_down");
    assert.strictEqual(await this.count(), 20);
  }

  @test
  async registrationRateLimitedPerIPv6Prefix() {
    // Every address of a /64 is one bucket: a single host usually owns the whole prefix
    for (let i = 0; i < 20; i++) {
      const res = await this.register({ redirect_uris: [LOOPBACK] }, `2001:db8:1:2::${(i + 1).toString(16)}`);
      assert.strictEqual(res.status, 201, `${i}`);
    }
    const same = await this.register({ redirect_uris: [LOOPBACK] }, "2001:0db8:0001:0002:ffff:ffff:ffff:ffff");
    assert.strictEqual(same.status, 429);
    // Another /64 has its own bucket
    const other = await this.register({ redirect_uris: [LOOPBACK] }, "2001:db8:1:3::1");
    assert.strictEqual(other.status, 201);
    // IPv4 stays per address
    assert.strictEqual((await this.register({ redirect_uris: [LOOPBACK] }, "192.0.2.1")).status, 201);
  }
}
