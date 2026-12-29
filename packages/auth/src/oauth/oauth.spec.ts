import { suite, test } from "@webda/test";
import * as assert from "assert";
import { createHash } from "node:crypto";
import { HttpContext, Ident, runAsSystem, useCrypto, useRouter, useService, User, type WebContext } from "@webda/core";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { AuthTest } from "../test/authtest.js";
import { FakeOAuthProvider } from "../test/fakeoauth.service.js";
import { addStubProviders, stubProvidersConfig } from "../test/stubprovider.js";
import type { Authentication } from "../authentication.service.js";
import { OAuthProvider, OAuthProviderParameters, safeErrorReason } from "./oauth.service.js";

const OK = "https://app.example.com/ok";
const KO = "https://app.example.com/ko";
const COOKIE = "webda_oauth_fake";

/**
 * @param location - a redirect
 * @returns its query parameters
 */
const query = (location: string) => Object.fromEntries(new URL(location).searchParams.entries());

/** A browser: a session (cookie session) and the other cookies it holds */
interface Browser {
  /** Context holding the session */
  ctx: WebContext;
  /** Cookies sent with each request */
  jar: Record<string, string>;
  /** Path attribute of each cookie: a cookie is only sent below its path */
  paths?: Record<string, string>;
}

/** Result of a GET route */
interface RouteResult {
  /** Location header */
  location: string;
  /** Response headers */
  headers: any;
  /** Pending login cookie set by the response, if any */
  cookie?: { name: string; value: string; options: any; status: number; text: string };
}

@suite
class OAuthProviderTest extends AuthTest {
  auth: Authentication;
  fake: FakeOAuthProvider;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess"]
        },
        Authentication: { type: "Webda/Authentication" },
        ...stubProvidersConfig("email"),
        fakeAuth: {
          type: "WebdaTest/FakeOAuth",
          client_id: "cid",
          client_secret: "secret",
          scope: ["openid", "email"],
          authorized_uris: ["https://app.example.com/after", "https://other.example.com/"],
          redirects: { success: OK, failure: KO }
        }
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModda("WebdaTest/FakeOAuth", FakeOAuthProvider as any);
    addStubProviders(app, "email");
  }

  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
    this.auth.getParameters().linking = "verified";
    this.auth.getParameters().registration = true;
    delete (this.auth as any).mfaMethods;
    this.fake = useService("fakeAuth" as any);
    this.fake.calls = [];
    const params = this.fake.getParameters();
    delete params.allowedEmailDomains;
    delete params.trustEmailVerification;
    delete params.redirect_uri;
    params.redirects = { success: OK, failure: KO };
    params.authorized_uris = ["https://app.example.com/after", "https://other.example.com/"];
  }

  /**
   * @returns a new browser with an empty session
   */
  async browser(): Promise<Browser> {
    return { ctx: await this.ctx(), jar: {} };
  }

  /**
   * Call a GET route of the provider like a browser: its session and cookies go with the request, the cookies of
   * the response update the jar
   * @param browser - browser
   * @param method - route
   * @param params - query parameters
   * @param https - https request
   * @param prefix - path prefix of the deployment (API Gateway stage, path-stripping proxy)
   * @param host - host of the request
   * @param sent - request headers
   * @returns the redirect
   */
  async route(
    browser: Browser,
    method: "login" | "callback",
    params: any = {},
    https: boolean = false,
    prefix: string = "",
    host: string = "localhost",
    sent: Record<string, string> = {}
  ): Promise<RouteResult> {
    const path = `${prefix}${method === "login" ? "/auth/fake" : "/auth/fake/callback"}`;
    browser.paths ??= {};
    const cookie = Object.entries(browser.jar)
      .filter(([k]) => path.startsWith(browser.paths[k] ?? "/"))
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    const http = new HttpContext(host, "GET", path, https ? "https" : "http", https ? 443 : 80, {
      ...sent,
      ...(cookie ? { cookie } : {})
    });
    if (prefix) http.setPrefix(prefix);
    const call = await this.newWebContext<WebContext>(http);
    call.setSession(browser.ctx.getSession());
    call.setParameters(params);
    await this.inContext(call, () => (this.fake as any)[method](call));
    browser.ctx.setSession(call.getSession());
    assert.ok([302, 503].includes(call.statusCode), `${method} must redirect, or show the page of a server not set up`);
    const cookies = call.getResponseCookies() as any;
    const name = Object.keys(cookies ?? {}).find(k => k.endsWith(COOKIE));
    const set = cookies?.[name];
    if (set) {
      if (set.value && set.options.maxAge > 0) {
        browser.jar[name] = set.value;
        browser.paths[name] = set.options.path;
      } else if (set.options.path === browser.paths[name]) {
        // A clearing cookie only replaces the cookie of the same path
        delete browser.jar[name];
      }
    }
    const headers = call.getResponseHeaders();
    return {
      location: headers.Location as string,
      headers,
      cookie: set,
      status: call.statusCode,
      text: call.getResponseBody()?.toString() ?? ""
    };
  }

  /**
   * Start a login
   * @param browser - browser
   * @param redirect - optional redirect parameter
   * @param link - optional link parameter
   * @returns the authorization url parameters
   */
  async start(browser: Browser, redirect?: string, link?: string): Promise<Record<string, string>> {
    const from = { "sec-fetch-site": "same-origin" };
    const { location } = await this.route(
      browser,
      "login",
      { ...(redirect ? { redirect } : {}), link },
      false,
      "",
      "localhost",
      from
    );
    assert.ok(location.startsWith("https://idp.example/authorize?"), location);
    return query(location);
  }

  /**
   * Capture the logs of fn
   * @param fn - code
   * @returns every log line, as text
   */
  async logsOf(fn: () => Promise<unknown>): Promise<string> {
    const logger = new MemoryLogger(useWorkerOutput(), "TRACE");
    try {
      await fn();
    } finally {
      logger.close?.();
    }
    return JSON.stringify(logger.getLogs());
  }

  @test
  async loginSetsAPendingLoginCookie() {
    const browser = await this.browser();
    const res = await this.route(browser, "login", { redirect: "https://app.example.com/after/page?x=1" }, true);
    const q = query(res.location);
    assert.ok(q.state && q.state.length >= 32, "random state");
    assert.ok(q.redirect_uri.endsWith("/auth/fake/callback"), q.redirect_uri);
    assert.strictEqual(q.scope, "openid email");
    assert.strictEqual(q.client_id, "cid");
    // PKCE and nonce
    assert.strictEqual(q.code_challenge_method, "S256");
    assert.match(q.code_challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(q.nonce && q.nonce.length >= 16);
    assert.strictEqual(res.headers["Cache-Control"], "no-store");
    // Dedicated short-lived cookie, encrypted
    assert.strictEqual(res.cookie.name, `__Secure-${COOKIE}`);
    assert.strictEqual(res.cookie.options.httpOnly, true);
    assert.strictEqual(res.cookie.options.secure, true);
    assert.strictEqual(res.cookie.options.sameSite, "lax");
    // Scoped to the callback path
    assert.strictEqual(res.cookie.options.path, "/auth/fake/callback");
    assert.strictEqual(res.cookie.options.maxAge, 600);
    for (const secret of [q.state, q.nonce, "app.example.com"]) {
      assert.ok(!res.cookie.value.includes(secret), "the cookie is encrypted");
    }
    // Nothing goes in the session
    assert.ok(!JSON.stringify(browser.ctx.getSession()).includes(q.state));
    assert.ok(!browser.ctx.getSession().isLogged());
    // Plain http: not Secure, unless the callback url is https
    assert.strictEqual((await this.route(await this.browser(), "login")).cookie.options.secure, false);
    this.fake.getParameters().redirect_uri = "https://test.webda.io/auth/fake/callback";
    assert.strictEqual((await this.route(await this.browser(), "login")).cookie.options.secure, true);
    // Another login gets other secrets
    const other = await this.start(await this.browser());
    assert.notStrictEqual(other.state, q.state);
    assert.notStrictEqual(other.nonce, q.nonce);
    assert.notStrictEqual(other.code_challenge, q.code_challenge);
  }

  @test
  async stateCookieIgnoresTheSessionCookieSameSite() {
    const sessions: any = useService("SessionManager" as any);
    const cookie = sessions.getParameters().cookie;
    const previous = cookie.sameSite;
    cookie.sameSite = "strict";
    try {
      const browser = await this.browser();
      const res = await this.route(browser, "login");
      assert.strictEqual(res.cookie.options.sameSite, "lax");
    } finally {
      cookie.sameSite = previous;
    }
  }

  @test
  async loginRefusesRedirectOutsideAllowList() {
    for (const redirect of [
      "https://evil.example.com/after",
      "https://app.example.com/afterwards",
      "https://app.example.com/other",
      "https://app.example.com.evil.com/after",
      "https://app.example.com@evil.com/after",
      "http://app.example.com/after",
      "https://app.example.com:8443/after",
      "https://app.example.com/after/../admin",
      "https://app.example.com/after/%2e%2e/admin",
      "https://app.example.com/after/%2F%2Fevil.com",
      "https://app.example.com/after/%2fx",
      "https://app.example.com/after/%5Cevil",
      "https://app.example.com/after/%5cx",
      "//evil.com/after",
      "/after",
      "javascript:alert(1)",
      "not a url"
    ]) {
      const browser = await this.browser();
      const res = await this.route(browser, "login", { redirect });
      assert.strictEqual(res.location, `${KO}?reason=REDIRECT_NOT_ALLOWED`, redirect);
      assert.strictEqual(res.headers["Cache-Control"], "no-store");
      assert.strictEqual(res.cookie, undefined, "no pending login");
      const back = await this.route(browser, "callback", { code: "1,a@x.com,1", state: "anything" });
      assert.strictEqual(back.location, `${KO}?reason=STATE_MISMATCH`);
    }
    // Overlong redirect: the pending cookie must stay a single cookie
    const long = `https://app.example.com/after/${"a".repeat(1024)}`;
    const refused = await this.route(await this.browser(), "login", { redirect: long });
    assert.strictEqual(refused.location, `${KO}?reason=REDIRECT_NOT_ALLOWED`);
    assert.strictEqual(refused.cookie, undefined);
    const longest = `https://app.example.com/after/${"a".repeat(1024 - 30)}`;
    assert.strictEqual(longest.length, 1024);
    const accepted = await this.route(await this.browser(), "login", { redirect: longest });
    // Value plus attributes under the 4096 split threshold of SecureCookie: never split into a second cookie
    assert.ok(accepted.cookie.value.length < 3500, `${accepted.cookie.value.length}`);
    // An encoded slash in the query is not a path
    assert.ok(await this.start(await this.browser(), "https://app.example.com/after?next=%2Fhome"));
    assert.strictEqual(this.fake.calls.length, 0);
  }

  @test
  async aNewLoginIsAskedOfTheProvider() {
    const asked: any[] = [];
    const original = this.fake.getAuthorizationUrl;
    this.fake.getAuthorizationUrl = async (request: any) => {
      asked.push(request.prompt);
      return original.call(this.fake, request);
    };
    try {
      for (const prompt of ["login", "none", undefined]) await this.route(await this.browser(), "login", { prompt });
    } finally {
      this.fake.getAuthorizationUrl = original;
    }
    assert.deepStrictEqual(asked, ["login", undefined, undefined]);
    // A user already logged in who comes back from the provider has a new login
    const browser = await this.browser();
    const login = async () =>
      this.route(browser, "callback", { code: "again,,0", state: (await this.start(browser)).state });
    await login();
    browser.ctx.getSession().authAt = Date.now() - 3600_000;
    const before = Date.now();
    await login();
    assert.ok(browser.ctx.getSession().authAt! >= before);
  }

  @test
  async anotherAccountOfTheProviderHasItsOwnSession() {
    const known = await this.browser();
    const visit = async (browser: Browser, sub: string) => {
      const { state } = query((await this.route(browser, "login", { prompt: "login" })).location);
      const { location } = await this.route(browser, "callback", { code: `${sub},${sub}@x.com,1`, state });
      assert.strictEqual(location, OK, sub);
      return browser.ctx.getCurrentUserId();
    };
    const other = await visit(known, "own2");
    const browser = await this.browser();
    const user = await visit(browser, "own1");
    const idents = async () => (await Ident.query("_user = ?", [user])).results.map(i => i.getUUID()).sort();
    const before = await idents();
    for (const age of [0, 3600_000]) {
      // Of nobody yet, then of another user; however old the login of the session is
      for (const sub of [`own3${age}`, "own2"]) {
        assert.strictEqual(await visit(browser, "own1"), user);
        browser.ctx.getSession().authAt = Date.now() - age;
        const chosen = await visit(browser, sub);
        assert.notStrictEqual(chosen, user, sub);
        if (sub === "own2") assert.strictEqual(chosen, other);
        assert.ok(browser.ctx.getSession().authAt! > Date.now() - 1800_000);
      }
    }
    assert.deepStrictEqual(await idents(), before);
  }

  @test
  aChangeIsCheckedAsTheStart() {
    const params: any = this.fake.getParameters();
    const { authorized_uris, client_id } = params;
    const change = (values: any) =>
      params.update(values, Object.fromEntries(Object.keys(values).map(name => [name, true])));
    try {
      assert.throws(() => change({ authorized_uris: ["not a url"] }), /authorized_uris entries must be absolute/);
      assert.throws(() => change({ authorized_uris, client_id: "" }), /requires the 'client_id' parameter/);
    } finally {
      change({ authorized_uris, client_id });
    }
  }

  @test
  async loginWithoutAllowList() {
    this.fake.getParameters().authorized_uris = [];
    const browser = await this.browser();
    assert.strictEqual(
      (await this.route(browser, "login", { redirect: "https://app.example.com/after" })).location,
      `${KO}?reason=REDIRECT_NOT_ALLOWED`
    );
    assert.ok(await this.start(browser));
    // Same without any list at all
    this.fake.getParameters().authorized_uris = undefined;
    assert.strictEqual(
      (await this.route(browser, "login", { redirect: "https://app.example.com/after" })).location,
      `${KO}?reason=REDIRECT_NOT_ALLOWED`
    );
  }

  @test
  async loginAcceptsAnyPathBelowAnAuthorizedRoot() {
    // An authorized uri ending with a slash covers everything below it
    const browser = await this.browser();
    const q = await this.start(browser, "https://other.example.com/deep/page?x=1");
    const res = await this.route(browser, "callback", { code: "sub20,,0", state: q.state });
    assert.strictEqual(res.location, "https://other.example.com/deep/page?x=1");
  }

  @test
  async failureRedirectKeepsItsFragmentAndIsRequired() {
    const params = this.fake.getParameters();
    params.redirects = { success: OK, failure: `${KO}?from=oauth#login` };
    const refused = await this.route(await this.browser(), "login", { redirect: "https://evil.example.com/" });
    assert.strictEqual(refused.location, `${KO}?from=oauth&reason=REDIRECT_NOT_ALLOWED#login`);
    // Removed after init: the failure cannot be reported
    params.redirects = { success: OK } as any;
    await assert.rejects(
      async () => this.route(await this.browser(), "login", { redirect: "https://evil.example.com/" }),
      /Missing OAuth failure redirect/
    );
  }

  @test
  async loginWithoutScopeAndWithANativeCallback() {
    const params = this.fake.getParameters();
    const scope = params.scope;
    params.scope = undefined;
    // A callback that is not an http(s) url (native application): the pending cookie is sent to every path
    params.redirect_uri = "com.example.app:/oauth/callback";
    try {
      const res = await this.route(await this.browser(), "login");
      const q = query(res.location);
      assert.strictEqual(q.scope, "");
      assert.strictEqual(q.redirect_uri, "com.example.app:/oauth/callback");
      assert.strictEqual(res.cookie.options.path, "/");
    } finally {
      params.scope = scope;
    }
  }

  @test
  async identityWithoutAmrIsAnOAuthLogin() {
    const handleToken = this.fake.handleToken.bind(this.fake);
    this.fake.handleToken = async request => ({ ...(await handleToken(request)), amr: undefined });
    try {
      const ctx = await this.ctx();
      const res: any = await this.op("Auth.Fake.Token", { token: "sub21,,0" }, ctx);
      assert.strictEqual(res.status, "ok");
      assert.deepStrictEqual(ctx.getSession().amr, ["oauth"]);
    } finally {
      delete (this.fake as any).handleToken;
    }
  }

  @test
  async tokenOperationOutsideHttp() {
    // Not an HTTP request (internal call): there is no content type to check
    (this.fake as any).requireJson(undefined);
    (this.fake as any).requireJson({ getHttpContext: () => undefined });
    // A request without any content type is refused
    assert.throws(
      () => (this.fake as any).requireJson({ getHttpContext: () => ({ getUniqueHeader: () => undefined }) }),
      {
        code: "UNSUPPORTED_MEDIA_TYPE"
      }
    );
  }

  @test
  async callbackStateMismatch() {
    const code = "1,a@x.com,1";
    // No pending login
    const browser = await this.browser();
    let res = await this.route(browser, "callback", { code, state: "x" });
    assert.strictEqual(res.location, `${KO}?reason=STATE_MISMATCH`);
    assert.strictEqual(res.headers["Cache-Control"], "no-store");
    // Wrong state: the pending login is cleared
    await this.start(browser);
    res = await this.route(browser, "callback", { code, state: "wrong" });
    assert.strictEqual(res.location, `${KO}?reason=STATE_MISMATCH`);
    assert.strictEqual(res.cookie.options.maxAge, 0, "the pending login cookie is cleared");
    assert.strictEqual(browser.jar[COOKIE], undefined);
    // Missing state
    const { state } = await this.start(browser);
    assert.strictEqual((await this.route(browser, "callback", { code })).location, `${KO}?reason=STATE_MISMATCH`);
    // Consumed by the failed attempt
    assert.strictEqual(
      (await this.route(browser, "callback", { code, state })).location,
      `${KO}?reason=STATE_MISMATCH`
    );
    // Tampered cookie
    const t = await this.start(browser);
    const [h, p, s] = browser.jar[COOKIE].split(".");
    browser.jar[COOKIE] = `${h}.${p.substring(0, p.length - 4)}AAAA.${s}`;
    assert.strictEqual(
      (await this.route(browser, "callback", { code, state: t.state })).location,
      `${KO}?reason=STATE_MISMATCH`
    );
    // A login starts while the stored keys cannot be read
    const crypto: any = useCrypto();
    const { keysRead } = crypto;
    crypto.keysRead = Date.now() - 600_000;
    try {
      await assert.rejects(() => crypto.encrypt("stored"), /Cannot encrypt/);
      assert.ok((await this.start(browser)).state);
    } finally {
      crypto.keysRead = keysRead;
    }
    // The same content encrypted for something else
    const e = await this.start(browser);
    const context = (this.fake as any).getPendingContext();
    browser.jar[COOKIE] = await useCrypto().encrypt(await useCrypto().decrypt(browser.jar[COOKIE], context));
    assert.strictEqual(
      (await this.route(browser, "callback", { code, state: e.state })).location,
      `${KO}?reason=STATE_MISMATCH`
    );
    // State of another browser
    const other = await this.browser();
    const otherState = (await this.start(other)).state;
    const mine = await this.browser();
    await this.start(mine);
    assert.strictEqual(
      (await this.route(mine, "callback", { code, state: otherState })).location,
      `${KO}?reason=STATE_MISMATCH`
    );
    // Pending login started anonymously cannot be consumed by a logged-in session
    const anon = await this.browser();
    const anonState = (await this.start(anon)).state;
    anon.ctx.getSession().login("victim-user", "ident-1");
    assert.strictEqual(
      (await this.route(anon, "callback", { code, state: anonState })).location,
      `${KO}?reason=STATE_MISMATCH`
    );
    assert.strictEqual(this.fake.calls.length, 0, "the code is never exchanged");
    for (const b of [browser, mine]) {
      assert.ok(!b.ctx.getSession().isLogged());
      assert.ok(!b.ctx.getSession().userId);
    }
  }

  @test
  async callbackExpiredState() {
    const browser = await this.browser();
    const now = Date.now();
    const { state } = await this.start(browser);
    const realNow = Date.now;
    try {
      Date.now = () => now + 10 * 60 * 1000 + 1000;
      assert.strictEqual(
        (await this.route(browser, "callback", { code: "1,a@x.com,1", state })).location,
        `${KO}?reason=STATE_MISMATCH`
      );
    } finally {
      Date.now = realNow;
    }
    assert.ok(!browser.ctx.getSession().isLogged());
  }

  @test
  async callbackLogsInWithPkceAndNonce() {
    const browser = await this.browser();
    const q = await this.start(browser, "https://app.example.com/after/page?x=1");
    const res = await this.route(browser, "callback", { code: "sub1,Sub1@X.com,1", state: q.state, scope: "openid" });
    assert.strictEqual(res.location, "https://app.example.com/after/page?x=1");
    assert.strictEqual(res.headers["Cache-Control"], "no-store");
    assert.strictEqual(res.cookie.options.maxAge, 0, "the pending login cookie is cleared");
    const session = browser.ctx.getSession();
    assert.ok(session.isLogged());
    assert.strictEqual(session.provider, "fake");
    assert.deepStrictEqual(session.amr, ["oauth"]);
    const ident = await Ident.ref(Ident.key("sub1", "fake")).get();
    assert.strictEqual(ident.getUser().toString(), session.userId);
    // The exchange gets the redirect_uri, the PKCE verifier and the nonce of the login
    assert.strictEqual(this.fake.calls.length, 1);
    const request = this.fake.calls[0].request;
    assert.strictEqual(request.code, "sub1,Sub1@X.com,1");
    assert.strictEqual(request.redirectUri, q.redirect_uri);
    assert.strictEqual(request.nonce, q.nonce);
    assert.strictEqual(createHash("sha256").update(request.codeVerifier).digest("base64url"), q.code_challenge);
  }

  @test
  async prefixedDeployment() {
    // API Gateway stage / path-stripping proxy: the public paths carry a prefix the routes do not see
    for (const redirectUri of [undefined, "https://api.example.com/prod/auth/fake/callback"]) {
      if (redirectUri) this.fake.getParameters().redirect_uri = redirectUri;
      const browser = await this.browser();
      const res = await this.route(browser, "login", { redirect: "https://app.example.com/after" }, true, "/prod");
      const q = query(res.location);
      assert.strictEqual(new URL(q.redirect_uri).pathname, "/prod/auth/fake/callback");
      assert.strictEqual(res.cookie.options.path, "/prod/auth/fake/callback");
      const back = await this.route(browser, "callback", { code: "sub30,,0", state: q.state }, true, "/prod");
      assert.strictEqual(back.location, "https://app.example.com/after", redirectUri);
      assert.strictEqual(back.cookie.options.path, "/prod/auth/fake/callback", "cleared on the same path");
      assert.deepStrictEqual(browser.jar, {});
      assert.ok(browser.ctx.getSession().isLogged());
    }
  }

  @test
  async theCallbackIsNeverBuiltFromTheHostOfTheRequest() {
    const login = async (host: string) =>
      this.route(await this.browser(), "login", { redirect: "https://app.example.com/after" }, true, "", host);
    // The user is told, without the reason nor the address
    for (const host of ["other.example.com", "[::1", "other.example.com, localhost"]) {
      const refused = await login(host);
      const callback = await this.route(await this.browser(), "callback", { code: "x" }, true, "", host);
      for (const res of [refused, callback]) {
        assert.strictEqual(res.location, undefined);
        assert.strictEqual(res.cookie, undefined, "no login is started");
        assert.strictEqual(res.status, 503);
        assert.match(res.text, /not configured for this address. Contact its administrator/);
        assert.doesNotMatch(res.text, /other|redirect_uri/);
      }
    }
    // A local development needs no configuration
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      assert.strictEqual(new URL(query((await login(host)).location).redirect_uri).hostname, host);
    }
    const missing = await this.logsOf(() => this.fake.init());
    assert.match(missing, /'redirect_uri' of .* is not set/);
    this.fake.getParameters().redirect_uri = "https://api.example.com/auth/fake/callback";
    assert.strictEqual(
      query((await login("other.example.com")).location).redirect_uri,
      "https://api.example.com/auth/fake/callback"
    );
    assert.doesNotMatch(await this.logsOf(() => this.fake.init()), /'redirect_uri' of .* is not set/);
  }

  @test
  async callbackWorksWithoutTheSessionCookie() {
    // A SameSite=Strict session cookie is not sent on the cross-site callback: only the pending login cookie is
    const browser = await this.browser();
    const q = await this.start(browser, "https://app.example.com/after");
    const strict: Browser = { ctx: await this.ctx(), jar: browser.jar };
    const res = await this.route(strict, "callback", { code: "sub10,,0", state: q.state });
    assert.strictEqual(res.location, "https://app.example.com/after");
    assert.ok(strict.ctx.getSession().isLogged());
  }

  @test
  async callbackDefaultsToSuccessAndConfiguredRedirectUri() {
    this.fake.getParameters().redirect_uri = "https://api.example.com/auth/fake/callback";
    const browser = await this.browser();
    const q = await this.start(browser);
    assert.strictEqual(q.redirect_uri, "https://api.example.com/auth/fake/callback");
    assert.strictEqual((await this.route(browser, "callback", { code: "sub2,,0", state: q.state })).location, OK);
    assert.strictEqual(this.fake.calls[0].request.redirectUri, "https://api.example.com/auth/fake/callback");
    assert.ok(browser.ctx.getSession().isLogged());
  }

  @test
  async callbackRefusedByAuthentication() {
    this.fake.getParameters().allowedEmailDomains = ["corp.com"];
    let browser = await this.browser();
    let q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "sub3,a@other.com,1", state: q.state })).location,
      `${KO}?reason=EMAIL_DOMAIN_NOT_ALLOWED`
    );
    assert.ok(!browser.ctx.getSession().isLogged());
    assert.ok(!(await Ident.ref(Ident.key("sub3", "fake")).exists()));
    delete this.fake.getParameters().allowedEmailDomains;

    const owner = await this.auth.getUserModel().create({ email: "owner@x.com" } as any);
    const emailIdent = new Ident({
      ...Ident.key("owner@x.com", "email"),
      email: "owner@x.com",
      verifiedAt: new Date()
    } as any);
    emailIdent.setUser(owner.getUUID());
    await Ident.getRepository().create(emailIdent);
    browser = await this.browser();
    q = await this.start(browser, "https://app.example.com/after");
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "sub4,owner@x.com,0", state: q.state })).location,
      `${KO}?reason=ACCOUNT_EXISTS`
    );
    assert.ok(!browser.ctx.getSession().isLogged());
  }

  @test
  async callbackProviderFailures() {
    const browser = await this.browser();
    let q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { error: "access_denied", state: q.state })).location,
      `${KO}?reason=PROVIDER_ERROR`
    );
    q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "bad", state: q.state })).location,
      `${KO}?reason=TOKEN_INVALID`
    );
    // Unexpected failure: generic reason, nothing of the error message in the url nor in the logs
    q = await this.start(browser);
    let location: string;
    const logs = await this.logsOf(async () => {
      location = (await this.route(browser, "callback", { code: "boom-secret-code-value", state: q.state })).location;
    });
    assert.strictEqual(location, `${KO}?reason=OAUTH_ERROR`);
    assert.ok(!logs.includes("boom-secret-code-value"), logs);
    assert.ok(!logs.includes("secret internal failure"), logs);
    q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { code: ",a@x.com,1", state: q.state })).location,
      `${KO}?reason=TOKEN_INVALID`
    );
    assert.ok(!browser.ctx.getSession().isLogged());
  }

  @test
  async callbackCannotImpersonateAnotherProvider() {
    const browser = await this.browser();
    const q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "uid9,victim@x.com,0,email", state: q.state })).location,
      OK
    );
    assert.ok(await Ident.ref(Ident.key("uid9", "fake")).exists());
    assert.ok(!(await Ident.ref(Ident.key("uid9", "email")).exists()));
    assert.strictEqual(browser.ctx.getSession().provider, "fake");
  }

  @test
  async callbackMfaRequired() {
    (this.auth as any).mfaMethods = () => ["totp"];
    const browser = await this.browser();
    let q = await this.start(browser, "https://app.example.com/after?x=1");
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "sub5,,0", state: q.state })).location,
      "https://app.example.com/after?x=1&mfa=required"
    );
    assert.ok(browser.ctx.getSession().isPending());
    const other = await this.browser();
    q = await this.start(other);
    assert.strictEqual(
      (await this.route(other, "callback", { code: "sub6,,0", state: q.state })).location,
      `${OK}?mfa=required`
    );
  }

  @test
  async callbackTellsAnUnverifiedAccountHoldsTheAddress() {
    const user = await runAsSystem(() => User.create({ displayName: "Holder" } as any));
    const held = new Ident({ ...Ident.key("held@x.com", "email"), email: "held@x.com" } as any);
    held.setUser(user.getUUID());
    await runAsSystem(() => held.getRepository().create(held));
    const browser = await this.browser();
    const q = await this.start(browser);
    assert.strictEqual(
      (await this.route(browser, "callback", { code: "sub-held,held@x.com,1", state: q.state })).location,
      `${OK}?unverifiedAccount=true`
    );
  }

  @test
  async linkStartsAndEndsInTheSameRecentSession() {
    const browser = await this.browser();
    const { user } = await this.op<any>("Auth.Fake.Token", { token: "link1,link1@x.com,1" }, browser.ctx);
    const session = browser.ctx.getSession();
    const linked = async () => !!(await runAsSystem(() => Ident.ref(Ident.key("sub-link", "fake")).getOrNull()));
    const end = async (q: any) =>
      (await this.route(browser, "callback", { code: "sub-link,link2@x.com,1", state: q.state })).location;
    // Another session, even of the same user
    let q = await this.start(browser, undefined, "1");
    session.authAt += 1;
    assert.strictEqual(await end(q), `${KO}?reason=STATE_MISMATCH`);
    // A session that did not log in recently
    const { authAt } = session;
    session.authAt = Date.now() - 3600_000;
    q = await this.start(browser, undefined, "1");
    assert.strictEqual(await end(q), `${KO}?reason=REAUTHENTICATION_REQUIRED`);
    assert.ok(!(await linked()));
    // It logs in again with an identity it has
    q = await this.start(browser);
    const back = await this.route(browser, "callback", { code: "link1,link1@x.com,1", state: q.state });
    assert.strictEqual(back.location, OK);
    browser.ctx.getSession().authAt = authAt;
    q = await this.start(browser, undefined, "1");
    assert.strictEqual(await end(q), OK);
    assert.ok(await linked());
    assert.strictEqual(browser.ctx.getSession().userId, user.uuid);
  }

  @test
  async tokenOperation() {
    const ctx = await this.ctx();
    const res: any = await this.op("Auth.Fake.Token", { token: "sub7,t@x.com,1" }, ctx);
    assert.strictEqual(res.status, "ok");
    assert.ok(res.accessToken);
    assert.ok(res.refreshToken);
    assert.ok(ctx.getSession().isLogged());
    assert.ok(await Ident.ref(Ident.key("sub7", "fake")).exists());
    assert.deepStrictEqual(
      this.fake.calls.map(c => c.request),
      [{ token: "sub7,t@x.com,1", tokens: undefined }]
    );
    (this.auth as any).mfaMethods = () => ["totp"];
    assert.deepStrictEqual(await this.op("Auth.Fake.Token", { token: "sub7,t@x.com,1" }), {
      status: "mfa_required",
      methods: ["totp"]
    });
  }

  @test
  async tokenOperationAcceptsTheTokensBody() {
    const tokens = { id_token: "sub11,,0", access_token: "at-11", refresh_token: "rt-11", expiry_date: 5 };
    // Only the known Credentials keys, as bounded strings or numbers, are kept (nulls, objects, extras dropped)
    const res: any = await this.op("Auth.Fake.Token", {
      tokens: {
        ...tokens,
        scope: null,
        token_type: { nested: true },
        extra: "dropped",
        __proto_like: "x",
        refresh_token_2: "y"
      }
    });
    assert.strictEqual(res.status, "ok");
    assert.deepStrictEqual(this.fake.calls[0].request, { token: undefined, tokens });
    // The received credentials are stored (encrypted) on the ident
    const ident = await Ident.ref(Ident.key("sub11", "fake")).get();
    assert.deepStrictEqual(await ident.tokens.get(), tokens);
    // Oversized values are dropped
    await this.op("Auth.Fake.Token", { tokens: { id_token: "sub11,,0", access_token: "x".repeat(10000) } });
    assert.deepStrictEqual(this.fake.calls[1].request.tokens, { id_token: "sub11,,0" });
  }

  @test
  async tokenOperationFailures() {
    await assert.rejects(() => this.op("Auth.Fake.Token", { token: "bad" }), { code: "TOKEN_INVALID" });
    await assert.rejects(() => this.op("Auth.Fake.Token", { token: ",a@x.com,1" }), { code: "TOKEN_INVALID" });
    // Unexpected verification failure: fails closed, and the token never reaches the logs
    const logs = await this.logsOf(() =>
      assert.rejects(() => this.op("Auth.Fake.Token", { token: "boom-secret-token-value" }), { code: "TOKEN_INVALID" })
    );
    assert.ok(!logs.includes("boom-secret-token-value"), logs);
    assert.ok(!logs.includes("secret internal failure"), logs);
    // Missing or malformed body
    await assert.rejects(() => this.op("Auth.Fake.Token", {}), { code: "BAD_REQUEST" });
    await assert.rejects(() => this.op("Auth.Fake.Token", { token: 12 }), { code: "BAD_REQUEST" });
    await assert.rejects(() => this.op("Auth.Fake.Token", { tokens: "x" }), { code: "BAD_REQUEST" });
    const rawCtx = await this.ctx();
    rawCtx.getHttpContext().headers["content-type"] = "application/json";
    await assert.rejects(() => this.inContext(rawCtx, () => this.fake.token(undefined, "x" as any)), {
      code: "BAD_REQUEST"
    });
    await assert.rejects(() => this.op("Auth.Fake.Token", { token: "" }), { code: "BAD_REQUEST" });
    this.fake.getParameters().allowedEmailDomains = ["corp.com"];
    const ctx = await this.ctx();
    await assert.rejects(() => this.op("Auth.Fake.Token", { token: "sub8,a@other.com,1" }, ctx), {
      code: "EMAIL_DOMAIN_NOT_ALLOWED"
    });
    assert.ok(!ctx.getSession().isLogged());
  }

  @test
  async tokenOperationRequiresJson() {
    for (const headers of [
      { "content-type": "text/plain" },
      { "content-type": "application/x-www-form-urlencoded" },
      { "content-type": "multipart/form-data; boundary=x" },
      { "content-type": "application/jsonp" },
      {}
    ]) {
      const ctx = await this.ctx();
      await assert.rejects(
        () => this.op("Auth.Fake.Token", { token: "sub12,,0" }, ctx, headers as any),
        { code: "UNSUPPORTED_MEDIA_TYPE" },
        JSON.stringify(headers)
      );
      assert.ok(!ctx.getSession().isLogged());
    }
    assert.strictEqual(this.fake.calls.length, 0);
    const res: any = await this.op("Auth.Fake.Token", { token: "sub12,,0" }, undefined, {
      "content-type": "Application/JSON; charset=utf-8"
    });
    assert.strictEqual(res.status, "ok");
  }

  @test
  async tokenOperationOnlyLinksWhenAsked() {
    // Logged in as A
    const ctx = await this.ctx();
    const a: any = await this.op("Auth.Fake.Token", { token: "a1,,0" }, ctx);
    const userA = a.user.uuid;
    const b: any = await this.op("Auth.Fake.Token", { token: "b1,,0" });
    const link = (token: string, target = ctx, headers = {}) =>
      this.op<any>("Auth.Fake.Token", { token, link: true }, target, {
        "content-type": "application/json",
        ...headers
      });
    // B's identity is not moved to A, the session stays A's
    await assert.rejects(() => link("b1,,0"), { code: "IDENT_LINKED_ELSEWHERE" });
    await assert.rejects(() => link("l1,,0", ctx, { "sec-fetch-site": "cross-site" }), { code: "FORBIDDEN" });
    await assert.rejects(() => link("l1,,0", ctx, { origin: "https://evil.example" }), { code: "FORBIDDEN" });
    await assert.rejects(async () => link("l1,,0", await this.ctx()), { code: "UNAUTHORIZED" });
    assert.strictEqual(ctx.getCurrentUserId(), userA);
    assert.strictEqual((await link("l1,,0", ctx, { "sec-fetch-site": "same-site" })).user.uuid, userA);
    // Without link, a login replaces the session: with the user of the identity, or a new one
    for (const [token, owner] of [
      ["b1,,0", b.user.uuid],
      ["c1,,0", undefined]
    ]) {
      const ctxA = await this.ctx();
      await this.op("Auth.Fake.Token", { token: "a1,,0" }, ctxA);
      const before = ctxA.getSession();
      before.roles = ["admin"];
      const res: any = await this.op("Auth.Fake.Token", { token }, ctxA);
      assert.notStrictEqual(res.user.uuid, userA);
      if (owner) assert.strictEqual(res.user.uuid, owner);
      assert.strictEqual(ctxA.getCurrentUserId(), res.user.uuid);
      assert.strictEqual(ctxA.getSession().roles, undefined, "nothing of the previous session is kept");
    }
    // An unowned ident is not adopted by the session user either
    await Ident.getRepository().create(new Ident({ ...Ident.key("d1", "fake") } as any));
    const d: any = await this.op("Auth.Fake.Token", { token: "d1,,0" }, ctx);
    assert.notStrictEqual(d.user.uuid, userA);
    const idents = (await Ident.query("_user = ?", [userA])).results.map(i => i.getUUID());
    assert.deepStrictEqual(idents.sort(), ["a1:fake", "l1:fake"]);
  }

  @test
  async browserLoginOnlyLinksWhenAsked() {
    const login = async () => {
      const browser = await this.browser();
      const { user } = await this.op<any>("Auth.Fake.Token", { token: "ba,ba@x.com,1" }, browser.ctx);
      return { browser, userA: user.uuid };
    };
    const back = async (browser: Browser, q: any, sub: string) =>
      (await this.route(browser, "callback", { code: `${sub},${sub}@x.com,1`, state: q.state })).location;
    const ownerOf = async (sub: string) =>
      (await runAsSystem(() => Ident.ref(Ident.key(sub, "fake")).get())).getUser().toString();
    for (const no of [undefined, "0", "false", ""]) {
      const { browser, userA } = await login();
      const sub = `bb${no}`;
      assert.strictEqual(await back(browser, await this.start(browser, undefined, no), sub), OK);
      assert.notStrictEqual(browser.ctx.getCurrentUserId(), userA);
      assert.strictEqual(await ownerOf(sub), browser.ctx.getCurrentUserId());
    }
    const { browser, userA } = await login();
    assert.strictEqual(await back(browser, await this.start(browser, undefined, "true"), "bc"), OK);
    assert.strictEqual(browser.ctx.getCurrentUserId(), userA);
    assert.strictEqual(await ownerOf("bc"), userA);
    // Another site, or nobody to link to
    const refused = await this.route(browser, "login", { link: "1" }, false, "", "localhost", {
      "sec-fetch-site": "cross-site"
    });
    assert.strictEqual(refused.location, `${KO}?reason=LINK_NOT_ALLOWED`);
    assert.strictEqual(refused.cookie, undefined);
    const other = await this.route(browser, "login", {}, false, "", "localhost", { "sec-fetch-site": "cross-site" });
    assert.ok(other.location.startsWith("https://idp.example/"));
    // An older browser says nothing: the page must be one of the application
    for (const [headers, allowed] of [
      [{}, false],
      [{ origin: "null" }, false],
      [{ referer: "https://evil.example/" }, false],
      [{ referer: "https://app.example.com/profile" }, true],
      [{ referer: "http://localhost/profile" }, true],
      [{ origin: "https://evil.example", referer: "https://app.example.com/profile" }, false]
    ] as [Record<string, string>, boolean][]) {
      const { location } = await this.route(browser, "login", { link: "1" }, false, "", "localhost", headers);
      assert.strictEqual(location.startsWith("https://idp.example/"), allowed, JSON.stringify(headers));
      if (!allowed) assert.strictEqual(location, `${KO}?reason=LINK_NOT_ALLOWED`);
    }
    const parameters: any = this.fake.getParameters();
    const { authorized_uris } = parameters;
    delete parameters.authorized_uris;
    const own = await this.route(browser, "login", { link: "1" }, false, "", "localhost", {
      referer: "http://localhost/"
    });
    parameters.authorized_uris = authorized_uris;
    assert.ok(own.location.startsWith("https://idp.example/"));
    // No HTTP request, no other site
    assert.strictEqual((this.fake as any).isForeignLink({}, false), false);
    const anonymous = await this.route(await this.browser(), "login", { link: "1" }, false, "", "localhost", {
      "sec-fetch-site": "same-origin"
    });
    assert.strictEqual(anonymous.location, `${KO}?reason=LOGIN_REQUIRED`);
  }

  @test
  safeErrorReasonNeverLeaksMessages() {
    const err: any = new Error("Wrong number of segments in token: eyJsecret");
    assert.strictEqual(safeErrorReason(err), "Error");
    err.code = "ERR_X";
    assert.strictEqual(safeErrorReason(err), "Error(ERR_X)");
    err.name = "Bad: eyJsecret";
    assert.strictEqual(safeErrorReason(err), "Error(ERR_X)");
    err.code = "eyJsecret.with spaces";
    assert.strictEqual(safeErrorReason(err), "Error");
    assert.strictEqual(safeErrorReason(undefined), "Error");
    // Numeric codes (HTTP status, errno) are kept
    assert.strictEqual(safeErrorReason(Object.assign(new TypeError("eyJsecret"), { code: 503 })), "TypeError(503)");
    assert.strictEqual(safeErrorReason(Object.assign(new Error("eyJsecret"), { code: NaN })), "Error");
  }

  @test
  async publicInfoAndRoutes() {
    assert.deepStrictEqual(this.fake.getPublicInfo(), { name: "fake", type: "oauth", startUrl: "/auth/fake" });
    const providers: any[] = await this.op("Auth.Providers");
    assert.deepStrictEqual(
      providers.find(p => p.name === "fake"),
      { name: "fake", type: "oauth", startUrl: "/auth/fake" }
    );
    const ctx = await this.ctx();
    const router = useRouter();
    assert.ok(router.getRouteFromUrl(ctx, "GET", "/auth/fake"));
    assert.ok(router.getRouteFromUrl(ctx, "GET", "/auth/fake?redirect=https%3A%2F%2Fapp.example.com%2Fafter"));
    assert.ok(router.getRouteFromUrl(ctx, "GET", "/auth/fake/callback?code=a&state=b&scope=email&authuser=0"));
    assert.ok(router.getRouteFromUrl(ctx, "GET", "/auth/fake/callback?error=access_denied"));
  }

  @test
  async initValidatesParameters() {
    const make = (params: any) => {
      const service = new FakeOAuthProvider("check", new OAuthProviderParameters().load(params) as any);
      return service.init();
    };
    const base = { client_id: "cid", client_secret: "secret", redirects: { failure: KO } };
    await assert.rejects(() => make({ ...base, client_id: undefined }), /client_id/);
    await assert.rejects(() => make({ ...base, client_secret: "" }), /client_secret/);
    await assert.rejects(() => make({ ...base, redirects: {} }), /redirects\.failure/);
    await assert.rejects(() => make({ ...base, authorized_uris: ["/relative"] }), /authorized_uris/);
    await assert.rejects(() => make({ ...base, authorized_uris: [42] }), /authorized_uris/);
    await make(base);
    // Without any authorized uri, and before resolve() defaulted the url
    const bare = new FakeOAuthProvider("bare", new OAuthProviderParameters().load(base) as any);
    bare.getParameters().authorized_uris = undefined;
    await bare.init();
    assert.deepStrictEqual(bare.getPublicInfo(), { name: "fake", type: "oauth", startUrl: "/auth/fake" });
    const origGetService = this.webda.getService.bind(this.webda);
    (this.webda as any).getService = (name: string) => (name === "Authentication" ? undefined : origGetService(name));
    try {
      await assert.rejects(() => make(base), /requires the Authentication service/);
    } finally {
      (this.webda as any).getService = origGetService;
    }
    const origAuthUrl = this.fake.getAuthorizationUrl.bind(this.fake);
    this.fake.getAuthorizationUrl = async () => {
      throw new Error("auth url failed");
    };
    try {
      const browser = await this.browser();
      const res = await this.route(browser, "login");
      assert.strictEqual(res.location, `${KO}?reason=OAUTH_ERROR`);
    } finally {
      this.fake.getAuthorizationUrl = origAuthUrl;
    }
    assert.ok(OAuthProvider);
  }
}
