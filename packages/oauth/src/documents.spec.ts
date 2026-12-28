import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useService } from "@webda/core";
import {
  type Browser,
  type BrowserResponse,
  OAuthTest,
  query,
  registerTestOperations,
  unregisterTestOperations
} from "./test/oauthtest.js";
import { ClientRegistry } from "./clients.js";

/** Host of the metadata documents of the specs */
const HOST = "https://docs.example.com";
/** Redirect URI of their clients */
const CALLBACK = "https://hosted.example.net/callback";

/** Clients described by a metadata document: nobody listed them in the configuration */
@suite
class DocumentClientsTest extends OAuthTest {
  /** Requests received by the host of the documents */
  hits: string[] = [];
  /** Answer of the host, the document of the address by default */
  answer: (url: string) => Promise<Response> | Response;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    this.hits = [];
    this.answer = url =>
      new Response(JSON.stringify({ client_id: url, client_name: "Webda CLI", redirect_uris: [CALLBACK] }));
    const server = useService<any>("OAuthServer");
    server.clients = new ClientRegistry(
      server.getParameters(),
      (async (url: string) => {
        this.hits.push(url);
        return this.answer(url);
      }) as any,
      async () => ["93.184.216.34"]
    );
  }

  /** @override */
  async afterEach() {
    unregisterTestOperations();
    await super.afterEach();
  }

  /**
   * Send an authorization request for a document client
   * @param browser - browser
   * @param path - path of the document
   * @param extra - parameters to add or override
   * @returns the response
   */
  start(browser: Browser, path: string, extra: Record<string, string | undefined> = {}): Promise<BrowserResponse> {
    return this.authorize(browser, {
      client_id: `${HOST}${path}`,
      redirect_uri: CALLBACK,
      scope: "Task.* offline_access",
      ...extra
    });
  }

  @test
  async aDocumentClientIsNotVerified() {
    const b = await this.browser();
    await this.login(b, "u1");
    await this.start(b, "/app");
    const { client } = await this.op(b, "OAuth.Consent.Get");
    assert.strictEqual(client.name, "Webda CLI");
    assert.strictEqual(client.host, "docs.example.com (redirects to hosted.example.net)");
    assert.strictEqual(client.verified, false);
    assert.strictEqual(client.published, true);
    // A client of the configuration is
    await this.authorize(b, { scope: "Task.*" });
    const listed = (await this.op(b, "OAuth.Consent.Get")).client;
    assert.strictEqual(listed.verified, true);
    assert.strictEqual(listed.published, false);
  }

  /**
   * Sign a user in to a document client
   * @param path - path of the document
   * @returns the token response
   */
  async tokens(path: string): Promise<any> {
    const b = await this.browser();
    await this.login(b, "u1");
    await this.start(b, path);
    const { csrf } = await this.op(b, "OAuth.Consent.Get");
    const { redirect } = await this.op(b, "OAuth.Consent.Decide", { allow: true, operations: ["Task.Get"], csrf });
    const res = await this.tokenRequest({
      grant_type: "authorization_code",
      code: query(redirect).code,
      code_verifier: b.verifier,
      client_id: `${HOST}${path}`,
      redirect_uri: CALLBACK
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  @test
  async anonymousRequestsForUnknownClientsAreLimited() {
    const anonymous = await this.browser();
    for (let i = 0; i < 20; i++) assert.strictEqual((await this.start(anonymous, `/x${i}`)).status, 302);
    const limited = await this.start(anonymous, "/x20");
    assert.strictEqual(limited.status, 429);
    assert.strictEqual(limited.headers.Location, undefined);
    assert.match(limited.text, /Too many requests: try again later/);
    assert.strictEqual(this.hits.length, 20);
    // A client already known, and the other addresses, are served
    assert.strictEqual((await this.start(anonymous, "/x3")).status, 302);
    this.clientIp = "192.0.2.7";
    assert.strictEqual((await this.start(anonymous, "/x20")).status, 302);
  }

  @test
  async aRequestWithoutATokenReadsNoDocument() {
    for (const token of ["garbage", undefined]) {
      const refresh = await this.tokenRequest({
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: `${HOST}/y`
      });
      assert.strictEqual(refresh.status, 400);
      assert.strictEqual(refresh.body.error, token ? "invalid_grant" : "invalid_request");
    }
    assert.strictEqual((await this.form("/oauth/revoke", { token: "garbage", client_id: `${HOST}/z` })).status, 200);
    // The token of another client is not one
    const { refresh_token } = await this.tokens("/app");
    this.hits = [];
    const other = await this.tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: `${HOST}/other` });
    assert.strictEqual(other.body.error, "invalid_grant");
    assert.deepStrictEqual(this.hits, []);
  }

  @test
  async tokensOutliveAnOutageOfTheHost() {
    const tokens = await this.tokens("/app");
    const { clients } = useService<any>("OAuthServer");
    const refresh = (refresh_token: string) =>
      this.tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: `${HOST}/app` });
    this.answer = () => new Response("", { status: 503 });
    clients.cache.clear();
    const refreshed = await refresh(tokens.refresh_token);
    assert.strictEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
    // Nothing known of the client, after a restart: later, and the refresh token is kept
    clients.lastKnown.clear();
    const later = await refresh(refreshed.body.refresh_token);
    assert.strictEqual(later.status, 503);
    assert.strictEqual(later.body.error, "temporarily_unavailable");
    clients.cache.clear();
    this.answer = url => new Response(JSON.stringify({ client_id: url, redirect_uris: [CALLBACK] }));
    const back = await refresh(refreshed.body.refresh_token);
    assert.strictEqual(back.status, 200, JSON.stringify(back.body));
    // The client was withdrawn: no refresh, and it can still end its tokens without its document
    this.answer = () => new Response("", { status: 404 });
    clients.cache.clear();
    const gone = await refresh(back.body.refresh_token);
    assert.strictEqual(gone.status, 401);
    assert.strictEqual(gone.body.error, "invalid_client");
    this.hits = [];
    clients.cache.clear();
    const revoke = await this.form("/oauth/revoke", {
      token: back.body.refresh_token,
      client_id: `${HOST}/app`
    });
    assert.strictEqual(revoke.status, 200);
    assert.deepStrictEqual(this.hits, []);
    assert.strictEqual(await useService("TokenService").verifyAccess(back.body.access_token), undefined);
  }
}
