import { suite, test } from "@webda/test";
import * as assert from "assert";
import { RefreshToken, registerUserResolver, useService } from "@webda/core";
import {
  type Browser,
  type BrowserResponse,
  OAuthTest,
  query,
  registerTestOperations,
  unregisterTestOperations,
  WEB_CALLBACK
} from "./test/oauthtest.js";
import { ClientRegistry } from "./clients.js";
import { OAuthError } from "./errors.js";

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
  async anErrorOfAnUnlistedClientDoesNotRedirect() {
    const errors: Record<string, string | undefined>[] = [
      { response_type: "x" },
      { scope: "" },
      { code_challenge: undefined },
      { resource: "https://unknown.example.com" },
      { prompt: "none" }
    ];
    const anonymous = await this.browser();
    const logged = await this.browser();
    await this.login(logged, "u3");
    for (const extra of errors) {
      for (const browser of [anonymous, logged]) {
        const res = await this.start(browser, "/app", extra);
        assert.strictEqual(res.status, 400, JSON.stringify(extra));
        assert.strictEqual(res.headers.Location, undefined);
        assert.match(res.text, /The application sent a request that cannot be answered \([a-z_]+\)/);
        // On the machine of the user: nowhere to lead them to
        this.answer = url => new Response(JSON.stringify({ client_id: url, redirect_uris: ["http://127.0.0.1/cb"] }));
        const local = await this.start(browser, "/local", { redirect_uri: "http://127.0.0.1:4321/cb", ...extra });
        assert.ok(local.headers.Location?.startsWith("http://127.0.0.1:4321/cb?error="), JSON.stringify(extra));
        this.answer = url => new Response(JSON.stringify({ client_id: url, redirect_uris: [CALLBACK] }));
      }
      // A client of the configuration is told
      const listed = await this.authorize(anonymous, { redirect_uri: WEB_CALLBACK, scope: "Task.*", ...extra });
      assert.ok(listed.headers.Location.startsWith(`${WEB_CALLBACK}?error=`), JSON.stringify(extra));
    }
  }

  @test
  async promptNoneAnswersAClientTheUserAccepted() {
    const tokens = await this.tokens("/app");
    const b = await this.browser();
    const silent = () => this.start(b, "/app", { prompt: "none" });
    // Nobody is logged in: nothing tells that the client was accepted
    assert.strictEqual((await silent()).status, 400);
    await this.login(b, "u1");
    assert.strictEqual(query((await silent()).headers.Location).error, "consent_required");
    // The other errors are shown
    assert.strictEqual((await this.start(b, "/app", { response_type: "x" })).status, 400);
    // Not for another user, nor once revoked
    const other = await this.browser();
    await this.login(other, "u3");
    assert.strictEqual((await this.start(other, "/app", { prompt: "none" })).status, 400);
    await this.form("/oauth/revoke", { token: tokens.refresh_token, client_id: `${HOST}/app` });
    assert.strictEqual((await silent()).status, 400);
  }

  @test
  async everyAuthorizationResponseNamesTheIssuer() {
    const { issuer } = (await this.get(await this.browser(), "/.well-known/oauth-authorization-server")).body;
    const b = await this.browser();
    const authorize = (extra: any) => this.authorize(b, { redirect_uri: WEB_CALLBACK, scope: "Task.Get", ...extra });
    const failed = await authorize({ response_type: "x" });
    assert.strictEqual(query(failed.headers.Location).iss, issuer);
    await this.login(b, "u4");
    for (const allow of [false, true]) {
      await authorize({});
      const { csrf } = await this.op(b, "OAuth.Consent.Get");
      const operations = ["Task.Get"];
      const { redirect } = await this.op(b, "OAuth.Consent.Decide", { allow, operations, csrf, remember: true });
      assert.ok(query(redirect)[allow ? "code" : "error"]);
      assert.strictEqual(query(redirect).iss, issuer);
    }
    // Without the consent page
    const remembered = await authorize({});
    assert.ok(query(remembered.headers.Location).code, remembered.headers.Location);
    assert.strictEqual(query(remembered.headers.Location).iss, issuer);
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
  async anAuthorizationReadsItsDocumentOnce() {
    const parameters = useService<any>("OAuthServer").getParameters();
    const { clientMetadataCacheTtl } = parameters;
    parameters.clientMetadataCacheTtl = 0;
    try {
      await this.tokens("/app");
      assert.deepStrictEqual(this.hits, [`${HOST}/app`]);
      // The next one reads it again
      await this.tokens("/app");
      assert.strictEqual(this.hits.length, 2);
    } finally {
      parameters.clientMetadataCacheTtl = clientMetadataCacheTtl;
    }
  }

  @test
  async anApplicationThatCannotBeCheckedIsNotTheFaultOfTheUser() {
    const server = useService<any>("OAuthServer");
    const { get } = server.clients;
    const logged: any[] = [];
    const { log } = server;
    server.log = (...args: any[]) => logged.push(args);
    try {
      for (const [error, status] of [
        [new OAuthError("temporarily_unavailable", "No place", 503), 503],
        [new TypeError("store is down"), 500]
      ] as const) {
        server.clients.get = async () => {
          throw error;
        };
        const res = await this.start(await this.browser(), "/app");
        assert.strictEqual(res.status, status);
        assert.match(res.text, /The application cannot be checked now: try again later/);
        assert.doesNotMatch(res.text, /Too many requests|store is down/);
      }
    } finally {
      server.clients.get = get;
      server.log = log;
    }
    assert.strictEqual(logged.length, 1);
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
  async aRefreshRefusedByTheLimitsKeepsItsToken() {
    const { refresh_token } = await this.tokens("/app");
    const { clients } = useService<any>("OAuthServer");
    // Nothing known of the client, as after a restart, and the address has used its share
    clients.cache.clear();
    clients.lastKnown.clear();
    const anonymous = await this.browser();
    while ((await this.start(anonymous, `/x${this.hits.length}`)).status !== 429);
    this.hits = [];
    const refresh = () => this.tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: `${HOST}/app` });
    const limited = await refresh();
    assert.strictEqual(limited.status, 429, JSON.stringify(limited.body));
    assert.strictEqual(limited.body.error, "slow_down");
    assert.deepStrictEqual(this.hits, []);
    // The token was not used: it works from an address that has its share
    this.clientIp = "192.0.2.8";
    const served = await refresh();
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
  }

  @test
  async aDeletedUserHasNoAccessLeft() {
    const users = new Set(["u1"]);
    registerUserResolver({ resolve: async (id: string) => (users.has(id) ? { id } : undefined) } as any);
    try {
      const { refresh_token, access_token } = await this.tokens("/app");
      const service = useService("TokenService");
      const claims: any = await service.verifyAccess(access_token);
      assert.ok(claims.auth_time);
      // A consent whose code is not exchanged yet
      const b = await this.browser();
      await this.login(b, "u1");
      b.ctx.getSession().hadUser = true;
      await this.start(b, "/app");
      const { csrf } = await this.op(b, "OAuth.Consent.Get");
      const { redirect } = await this.op(b, "OAuth.Consent.Decide", { allow: true, operations: ["Task.Get"], csrf });
      // The document cannot be read: the last one answers the refreshes
      this.answer = () => new Response("", { status: 503 });
      const { clients } = useService<any>("OAuthServer");
      clients.cache.clear();
      const client_id = `${HOST}/app`;
      const refresh = (token: string) =>
        this.tokenRequest({ grant_type: "refresh_token", refresh_token: token, client_id });
      const refreshed = await refresh(refresh_token);
      assert.strictEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
      const count = (await RefreshToken.query("")).results.length;
      // Deleted in the database: no event ended the tokens
      users.clear();
      const exchange = await this.tokenRequest({
        grant_type: "authorization_code",
        code: query(redirect).code,
        code_verifier: b.verifier,
        client_id,
        redirect_uri: CALLBACK
      });
      for (const res of [exchange, await refresh(refreshed.body.refresh_token)]) {
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error, "invalid_grant");
      }
      assert.strictEqual((await RefreshToken.query("")).results.length, count);
      for (const token of [access_token, refreshed.body.access_token]) {
        assert.strictEqual(await service.verifyAccess(token), undefined);
      }
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async tokensOutliveAnOutageOfTheHost() {
    const tokens = await this.tokens("/app");
    const { clients } = useService<any>("OAuthServer");
    const refresh = (refresh_token: string) =>
      this.tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: `${HOST}/app` });
    this.answer = () => new Response("", { status: 503 });
    clients.cache.clear();
    // The document was kept when the tokens were issued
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
    // A redirect URI that is not accepted any more is not used by a refresh
    this.answer = url => new Response(JSON.stringify({ client_id: url, redirect_uris: ["myapp:/cb"] }));
    clients.cache.clear();
    const kept = await refresh(back.body.refresh_token);
    assert.strictEqual(kept.status, 200, JSON.stringify(kept.body));
    back.body = kept.body;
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
