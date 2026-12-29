import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { HttpContext, Ident, SecretString, useService, type WebContext } from "@webda/core";
import { AuthTest } from "@webda/auth/lib/test/authtest.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { OAuth2Client } from "google-auth-library";
import { vi } from "vitest";
import { GoogleAuthentication, GoogleParameters, GoogleVerifier } from "./google-auth.service.js";

const WEB = "web-client.apps.googleusercontent.com";
const IOS = "ios-client.apps.googleusercontent.com";
const OK = "https://app.example.com/ok";
const KO = "https://app.example.com/ko";
const COOKIE = "webda_oauth_google";
/** Local server standing for the endpoints of Google */
const PORT = 21790;

/**
 * @param payload - ID token payload
 * @returns a LoginTicket-like object
 */
const ticket = (payload: any) => ({ getPayload: () => payload }) as any;

const payload = (sub: string, extra: any = {}) => ({
  iss: "https://accounts.google.com",
  aud: WEB,
  sub,
  email: `${sub}@gmail.com`,
  email_verified: true,
  name: `User ${sub}`,
  picture: `https://lh3.googleusercontent.com/${sub}`,
  locale: "en",
  ...extra
});

/**
 * @param name - describes the token to the mocked verification
 * @param claims - unverified claims to change
 * @returns an ID token of a mocked Google
 */
const idt = (name: string, claims: any = {}) =>
  `h.${Buffer.from(JSON.stringify({ iss: "accounts.google.com", aud: WEB, name, ...claims })).toString("base64url")}.s`;

/**
 * @param token - ID token of the mocked Google
 * @returns its name
 */
const nameOf = (token: string): string => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).name;

/**
 * @param pathname - what the endpoints of Google answer with, see `localGoogle`
 * @returns options of a client using them
 */
const endpoints = (pathname: string): any => {
  const url = `http://127.0.0.1:${PORT}${pathname}`;
  return { oauth2TokenUrl: url, oauth2FederatedSignonPemCertsUrl: url, oauth2FederatedSignonJwkCertsUrl: url };
};

@suite
class GoogleAuthTest extends AuthTest {
  google: GoogleAuthentication;
  getToken: any;
  verifyIdToken: any;
  generateAuthUrl: any;
  /** Nonce the mocked Google puts in the ID tokens of the code exchange */
  nonce: string;
  /** Pending login cookie of the browser */
  jar: Record<string, string> = {};
  /** GoogleAuth.Tokens events */
  events: any[] = [];

  async beforeEach() {
    await super.beforeEach();
    vi.restoreAllMocks();
    this.google = useService("google" as any);
    const params = this.google.getParameters();
    delete params.hostedDomain;
    delete params.allowedEmailDomains;
    delete params.auth_options;
    params.audiences = [IOS];
    const auth: any = useService("Authentication" as any);
    auth.getParameters().linking = "verified";
    this.jar = {};
    this.nonce = undefined;
    this.events = [];
    this.google.removeAllListeners("GoogleAuth.Tokens");
    this.google.on("GoogleAuth.Tokens", (evt: any) => {
      this.events.push(evt);
    });
    // Network calls are mocked: tokens are described by their value
    this.getToken = vi.spyOn(OAuth2Client.prototype, "getToken").mockImplementation((async (opts: any) => {
      if (opts.code === "bad") throw new Error(`invalid_grant: ${opts.code}`);
      if (opts.code === "noid") return { tokens: { access_token: "at" } } as any;
      return { tokens: { access_token: `at-${opts.code}`, id_token: idt(opts.code), refresh_token: "rt" } } as any;
    }) as any);
    this.verifyIdToken = vi.spyOn(OAuth2Client.prototype, "verifyIdToken").mockImplementation((async (opts: any) => {
      const [, sub, variant] = /^([^.]+)(?:\.(\w+))?$/.exec(nameOf(opts.idToken)) ?? [];
      // Like the library: the message contains the token
      if (!sub) throw new Error(`Wrong number of segments in token: ${opts.idToken}`);
      const extra: any = this.nonce ? { nonce: this.nonce } : {};
      if (variant === "unverified") return ticket(payload(sub, { ...extra, email_verified: false }));
      if (variant === "stringverified") return ticket(payload(sub, { ...extra, email_verified: "true" }));
      if (variant === "corp") return ticket(payload(sub, { ...extra, email: `${sub}@corp.com`, hd: "corp.com" }));
      if (variant === "nosub") return ticket(payload(undefined));
      if (variant === "othernonce") return ticket(payload(sub, { nonce: "other" }));
      if (variant === "nononce") return ticket(payload(sub));
      return ticket(payload(sub, extra));
    }) as any);
    this.generateAuthUrl = vi.spyOn(OAuth2Client.prototype, "generateAuthUrl");
  }

  async afterEach() {
    vi.restoreAllMocks();
  }

  /**
   * Call a GET route like a browser (session + pending login cookie)
   * @param ctx - context holding the session
   * @param method - route
   * @param params - query parameters
   * @returns the redirect
   */
  async route(ctx: WebContext, method: "login" | "callback", params: any = {}): Promise<string> {
    const cookie = Object.entries(this.jar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    const path = method === "login" ? "/auth/google" : "/auth/google/callback";
    const call = await this.newWebContext<WebContext>(
      new HttpContext("localhost", "GET", path, "http", 80, cookie ? { cookie } : {})
    );
    call.setSession(ctx.getSession());
    call.setParameters(params);
    await this.inContext(call, () => (this.google as any)[method](call));
    ctx.setSession(call.getSession());
    const set = (call.getResponseCookies() as any)?.[COOKIE];
    if (set?.value && set.options.maxAge > 0) this.jar[COOKIE] = set.value;
    else if (set) delete this.jar[COOKIE];
    return call.getResponseHeaders().Location as string;
  }

  /**
   * Start a login; the mocked Google will put its nonce in the ID token
   * @param ctx - context
   * @param redirect - redirect parameter
   * @returns the authorization url
   */
  async start(ctx: WebContext, redirect?: string): Promise<URL> {
    const url = new URL(await this.route(ctx, "login", redirect ? { redirect } : {}));
    this.nonce = url.searchParams.get("nonce");
    return url;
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
      logger.close();
    }
    return JSON.stringify(logger.getLogs());
  }

  @test
  defaults() {
    const params = new GoogleParameters().load({ client_id: "a", client_secret: "b" });
    assert.deepStrictEqual(params.scope, ["openid", "email", "profile"]);
    assert.strictEqual(params.access_type, "online");
    assert.deepStrictEqual(params.audiences, []);
    assert.strictEqual(this.google.providerName, "google");
    assert.deepStrictEqual(this.google.getPublicInfo(), { name: "google", type: "oauth", startUrl: "/auth/google" });
  }

  @test
  async theSecretAndTheDomainFollowTheConfiguration() {
    const secrets = async (code: string) => {
      const ctx = await this.ctx();
      const url = await this.start(ctx);
      this.getToken.mockClear();
      await this.route(ctx, "callback", { code, state: url.searchParams.get("state") });
      this.nonce = undefined;
      return this.getToken.mock.contexts.map((client: any) => client._clientSecret);
    };
    const login = async (name: string) =>
      (await this.op<any>("Auth.Google.Token", { token: idt(name) }).catch(err => ({ status: err.code }))).status;
    try {
      assert.deepStrictEqual(await secrets("c1"), ["web-secret"]);
      assert.strictEqual(await login("c2"), "ok");
      const google = { client_secret: "rotated", hostedDomain: "corp.com" };
      assert.deepStrictEqual(await changeParameters({ google }), []);
      assert.deepStrictEqual(await secrets("c3.corp"), ["rotated"]);
      assert.notStrictEqual(await login("c4"), "ok");
      assert.strictEqual(await login("c5.corp"), "ok");
      // It cannot be removed
      const messages = await changeParameters({ google: { client_secret: "" } });
      assert.match(messages.join(), /^ERROR google refuses its new parameters.*client_secret/);
      assert.deepStrictEqual(await secrets("c6.corp"), ["rotated"]);
    } finally {
      await changeParameters({});
    }
  }

  @test
  encryptedClientSecret() {
    // An encrypted client secret reaches the Google client as a plain string
    this.google.getParameters().client_secret = new SecretString("plainSecret", "test");
    const client: any = (this.google as any).getClient("https://app.example.com/callback");
    assert.strictEqual(client._clientSecret, "plainSecret");
  }

  @test
  async authorizationUrl() {
    const ctx = await this.ctx();
    const url = await this.start(ctx, "https://app.example.com/after");
    assert.strictEqual(`${url.origin}${url.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.strictEqual(url.searchParams.get("client_id"), WEB);
    assert.strictEqual(url.searchParams.get("response_type"), "code");
    assert.strictEqual(url.searchParams.get("scope"), "openid email profile");
    assert.strictEqual(url.searchParams.get("access_type"), "online");
    assert.ok(url.searchParams.get("redirect_uri").endsWith("/auth/google/callback"));
    assert.ok(url.searchParams.get("state").length >= 32);
    assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256");
    assert.match(url.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(url.searchParams.get("nonce").length >= 16);
    assert.strictEqual(url.searchParams.get("hd"), null);
    // auth_options cannot override the protected fields
    this.google.getParameters().auth_options = {
      prompt: "select_account",
      state: "forced",
      redirect_uri: "https://x",
      nonce: "forced",
      code_challenge: "forced"
    };
    this.google.getParameters().hostedDomain = "corp.com";
    const next = await this.start(await this.ctx());
    assert.strictEqual(next.searchParams.get("prompt"), "select_account");
    for (const key of ["state", "redirect_uri", "nonce", "code_challenge"]) {
      assert.notStrictEqual(next.searchParams.get(key), key === "redirect_uri" ? "https://x" : "forced", key);
    }
    assert.strictEqual(next.searchParams.get("hd"), "corp.com");
  }

  @test
  async aNewLoginAsksForTheAccount() {
    const params = this.google.getParameters();
    const prompt = async (parameters: any) =>
      new URL(await this.route(await this.ctx(), "login", parameters)).searchParams.get("prompt");
    delete params.auth_options;
    assert.strictEqual(await prompt({}), null);
    assert.strictEqual(await prompt({ prompt: "login" }), "select_account");
    assert.strictEqual(await prompt({ prompt: "none" }), null);
    // Added to the configured one
    for (const [configured, sent] of [
      ["consent", "consent select_account"],
      ["none", "select_account"],
      ["select_account", "select_account"]
    ]) {
      params.auth_options = { prompt: configured };
      assert.strictEqual(await prompt({ prompt: "login" }), sent);
    }
    delete params.auth_options;
  }

  @test
  async callbackLogsInThroughAuthentication() {
    const ctx = await this.ctx();
    const url = await this.start(ctx, "https://app.example.com/after");
    const location = await this.route(ctx, "callback", {
      code: "u1",
      state: url.searchParams.get("state"),
      scope: "email profile openid"
    });
    assert.strictEqual(location, "https://app.example.com/after");
    assert.ok(ctx.getSession().isLogged());
    assert.strictEqual(ctx.getSession().provider, "google");
    // The code is exchanged with the redirect_uri and the PKCE verifier of the login
    assert.strictEqual(this.getToken.mock.calls.length, 1);
    const exchange = this.getToken.mock.calls[0][0];
    assert.strictEqual(exchange.code, "u1");
    assert.strictEqual(exchange.redirect_uri, url.searchParams.get("redirect_uri"));
    assert.strictEqual(
      createHash("sha256").update(exchange.codeVerifier).digest("base64url"),
      url.searchParams.get("code_challenge")
    );
    // The ID token is verified for the web client id
    assert.deepStrictEqual(this.verifyIdToken.mock.calls[0][0], { idToken: idt("u1"), audience: WEB });
    const ident: any = await Ident.ref(Ident.key("u1", "google")).get();
    assert.strictEqual(ident.getUser().toString(), ctx.getSession().userId);
    assert.ok(ident.isVerified());
    assert.strictEqual(ident.email, "u1@gmail.com");
    // The Google credentials are stored encrypted and published through GoogleAuth.Tokens
    const credentials = { access_token: "at-u1", id_token: idt("u1"), refresh_token: "rt" };
    assert.deepStrictEqual(await ident.tokens.get(), credentials);
    assert.strictEqual(this.events.length, 1);
    assert.deepStrictEqual(this.events[0].tokens, credentials);
    assert.strictEqual(this.events[0].context.getSession().userId, ctx.getSession().userId);
    const emailIdent = await Ident.ref(Ident.key("u1@gmail.com", "email")).get();
    assert.strictEqual(emailIdent.getUser().toString(), ctx.getSession().userId);
    const user: any = await (useService("Authentication" as any) as any)
      .getUserModel()
      .ref(ctx.getSession().userId)
      .get();
    assert.strictEqual(user.displayName, "User u1");
  }

  @test
  async callbackChecksTheNonce() {
    for (const code of ["u20.othernonce", "u21.nononce"]) {
      const ctx = await this.ctx();
      const url = await this.start(ctx);
      assert.strictEqual(
        await this.route(ctx, "callback", { code, state: url.searchParams.get("state") }),
        `${KO}?reason=TOKEN_INVALID`,
        code
      );
      assert.ok(!ctx.getSession().isLogged());
    }
    assert.strictEqual(this.events.length, 0);
  }

  @test
  async callbackFailures() {
    const ctx = await this.ctx();
    const start = async () => (await this.start(ctx)).searchParams.get("state");
    const logs = await this.logsOf(async () => {
      assert.strictEqual(
        await this.route(ctx, "callback", { code: "bad", state: await start() }),
        `${KO}?reason=TOKEN_INVALID`
      );
    });
    assert.ok(!logs.includes("invalid_grant"), logs);
    assert.strictEqual(
      await this.route(ctx, "callback", { code: "noid", state: await start() }),
      `${KO}?reason=TOKEN_INVALID`
    );
    await start();
    assert.strictEqual(
      await this.route(ctx, "callback", { code: "u2", state: "forged" }),
      `${KO}?reason=STATE_MISMATCH`
    );
    assert.ok(!ctx.getSession().isLogged());
    assert.strictEqual(this.events.length, 0);
  }

  @test
  async tokenOperation() {
    const ctx = await this.ctx();
    const res: any = await this.op("Auth.Google.Token", { token: idt("u3") }, ctx);
    assert.strictEqual(res.status, "ok");
    assert.ok(res.accessToken);
    assert.ok(ctx.getSession().isLogged());
    // The web and the additional (mobile) client ids are accepted audiences
    assert.deepStrictEqual(this.verifyIdToken.mock.calls[0][0], { idToken: idt("u3"), audience: [WEB, IOS] });
    assert.strictEqual(this.getToken.mock.calls.length, 0);
    assert.deepStrictEqual(
      this.events.map(e => e.tokens),
      [{ id_token: idt("u3") }]
    );
    this.google.getParameters().audiences = [];
    await this.op("Auth.Google.Token", { token: idt("u3") });
    assert.deepStrictEqual(this.verifyIdToken.mock.calls[1][0], { idToken: idt("u3"), audience: WEB });
    // Parameters built without the defaults have no additional audience at all
    this.google.getParameters().audiences = undefined;
    await this.op("Auth.Google.Token", { token: idt("u3") });
    assert.deepStrictEqual(this.verifyIdToken.mock.calls[2][0], { idToken: idt("u3"), audience: WEB });
  }

  @test
  async tokenOperationAcceptsTheV3TokensBody() {
    const credentials = {
      id_token: idt("u13"),
      access_token: "at-13",
      refresh_token: "rt-13",
      expiry_date: 1700000000000,
      token_type: "Bearer"
    };
    const ctx = await this.ctx();
    // Unknown keys, nulls and non-scalar values are dropped before storing or emitting
    const res: any = await this.op(
      "Auth.Google.Token",
      { tokens: { ...credentials, scope: null, extra: "dropped", nested: { a: 1 } } },
      ctx
    );
    assert.strictEqual(res.status, "ok");
    assert.deepStrictEqual(this.verifyIdToken.mock.calls[0][0], { idToken: idt("u13"), audience: [WEB, IOS] });
    const ident: any = await Ident.ref(Ident.key("u13", "google")).get();
    assert.deepStrictEqual(await ident.tokens.get(), credentials);
    assert.deepStrictEqual(
      this.events.map(e => e.tokens),
      [credentials]
    );
    // The same checks as a bare token
    this.google.getParameters().hostedDomain = "corp.com";
    await assert.rejects(() => this.op("Auth.Google.Token", { tokens: { id_token: idt("u14") } }), {
      code: "EMAIL_DOMAIN_NOT_ALLOWED"
    });
    for (const tokens of [{ access_token: "only-access" }, { id_token: "garbage" }, { id_token: 12 }]) {
      await assert.rejects(
        () => this.op("Auth.Google.Token", { tokens }),
        { code: "TOKEN_INVALID" },
        JSON.stringify(tokens)
      );
    }
    // Two different ID tokens are ambiguous
    await assert.rejects(
      () => this.op("Auth.Google.Token", { token: idt("u8.corp"), tokens: { id_token: idt("u9") } }),
      {
        code: "BAD_REQUEST"
      }
    );
  }

  @test
  async verificationReusesOneClient() {
    const ctx = await this.ctx();
    await this.op("Auth.Google.Token", { token: idt("u15") });
    await this.op("Auth.Google.Token", { tokens: { id_token: idt("u16") } });
    const url = await this.start(ctx);
    await this.route(ctx, "callback", { code: "u17", state: url.searchParams.get("state") });
    assert.strictEqual(this.verifyIdToken.mock.contexts.length, 3);
    const verifier = (this.google as any).verifier;
    assert.ok(verifier instanceof OAuth2Client);
    for (const client of this.verifyIdToken.mock.contexts) {
      assert.strictEqual(client, verifier);
    }
  }

  @test
  async invalidTokens() {
    for (const token of ["garbage-secret-token-text", idt("u4.nosub")]) {
      const ctx = await this.ctx();
      const logs = await this.logsOf(() =>
        assert.rejects(() => this.op("Auth.Google.Token", { token }, ctx), { code: "TOKEN_INVALID" }, token)
      );
      assert.ok(!logs.includes(token), logs);
      assert.ok(!logs.includes("Wrong number of segments"), logs);
      assert.ok(!ctx.getSession().isLogged());
    }
    assert.strictEqual(this.events.length, 0);
    await assert.rejects(() => (this.google as any).verifyIdToken(idt("u4"), []), { code: "TOKEN_INVALID" });
  }

  @test
  async unverifiedEmail() {
    const ctx = await this.ctx();
    await this.op("Auth.Google.Token", { token: idt("u5.unverified") }, ctx);
    const ident: any = await Ident.ref(Ident.key("u5", "google")).get();
    assert.ok(!ident.isVerified());
    assert.ok(!(await Ident.ref(Ident.key("u5@gmail.com", "email")).exists()));
    await this.op("Auth.Google.Token", { token: idt("u6.stringverified") });
    assert.ok(!(await Ident.ref(Ident.key("u6@gmail.com", "email")).exists()));
    await this.op("Auth.Google.Token", { token: idt("owner") });
    assert.ok(await Ident.ref(Ident.key("owner@gmail.com", "email")).exists());
    this.verifyIdToken.mockImplementationOnce(async () =>
      ticket(payload("other", { email: "owner@gmail.com", email_verified: false }))
    );
    await assert.rejects(() => this.op("Auth.Google.Token", { token: idt("other") }), { code: "ACCOUNT_EXISTS" });
    assert.ok(!(await Ident.ref(Ident.key("other", "google")).exists()));
  }

  @test
  async hostedDomain() {
    this.google.getParameters().hostedDomain = "Corp.com";
    await assert.rejects(() => this.op("Auth.Google.Token", { token: idt("u7") }), {
      code: "EMAIL_DOMAIN_NOT_ALLOWED"
    });
    assert.ok(!(await Ident.ref(Ident.key("u7", "google")).exists()));
    const res: any = await this.op("Auth.Google.Token", { token: idt("u8.corp") });
    assert.strictEqual(res.status, "ok");
    const ident: any = await Ident.ref(Ident.key("u8", "google")).get();
    assert.strictEqual(ident.email, "u8@corp.com");
    const ctx = await this.ctx();
    const url = await this.start(ctx);
    assert.strictEqual(
      await this.route(ctx, "callback", { code: "u9", state: url.searchParams.get("state") }),
      `${KO}?reason=EMAIL_DOMAIN_NOT_ALLOWED`
    );
    assert.ok(!ctx.getSession().isLogged());
  }

  @test
  async emailPolicyParameters() {
    this.google.getParameters().allowedEmailDomains = ["corp.com"];
    await assert.rejects(() => this.op("Auth.Google.Token", { token: idt("u10") }), {
      code: "EMAIL_DOMAIN_NOT_ALLOWED"
    });
    assert.strictEqual((await this.op("Auth.Google.Token", { token: idt("u11.corp") })).status, "ok");
  }

  @test
  async addressGoogleIsAuthoritativeFor() {
    const auth: any = useService("Authentication" as any);
    const verified = (email: string | undefined, hd?: string, email_verified: any = true) =>
      (this.google as any).toIdentity(payload("v", { email, hd, email_verified })).emailVerified;
    assert.deepStrictEqual(
      [
        verified("a@gmail.com"),
        verified("A@Gmail.com"),
        verified("a@corp.com", "Corp.com"),
        verified("a@corp.com"),
        verified("a@corp.com", "other.com"),
        verified("a@sub.corp.com", "corp.com"),
        verified("a@notgmail.com"),
        verified(undefined, "corp.com"),
        verified("a@gmail.com", undefined, "true")
      ],
      [true, true, true, false, false, false, false, false, false]
    );
    // The account of an address Google does not manage is not opened: its owner logs in, then links
    const owner = await auth.getUserModel().create({ email: "g1@example.org", displayName: "Owner" });
    const email = new Ident({
      ...Ident.key("g1@example.org", "email"),
      email: "g1@example.org",
      verifiedAt: new Date()
    } as any);
    email.setUser(owner.getUUID());
    await Ident.getRepository().create(email);
    this.verifyIdToken.mockImplementation(async () => ticket(payload("g1", { email: "g1@example.org" })));
    await assert.rejects(() => this.op("Auth.Google.Token", { token: idt("g1") }), { code: "ACCOUNT_EXISTS" });
    const ctx = await this.ctx();
    ctx.getSession().login(owner.getUUID(), email.getUUID());
    await this.op("Auth.Google.Token", { token: idt("g1"), link: true }, ctx);
    const ident: any = await Ident.ref(Ident.key("g1", "google")).get();
    assert.strictEqual(ident.getUser().toString(), owner.getUUID());
    assert.strictEqual(ident.isVerified(), false);
  }

  @test
  async tokenForSomebodyElseIsRefusedAtOnce() {
    for (const token of [
      idt("u1", { iss: "https://other.example" }),
      idt("u1", { aud: "other-client" }),
      idt("u1", { aud: undefined }),
      "h.bm90LWpzb24.s",
      "h"
    ]) {
      await assert.rejects(() => this.op("Auth.Google.Token", { token }), { code: "TOKEN_INVALID" }, token);
    }
    assert.strictEqual(this.verifyIdToken.mock.calls.length, 0);
    // Verified by the library once it is for this application
    await this.op("Auth.Google.Token", { token: idt("u1", { aud: IOS }) });
    assert.strictEqual(this.verifyIdToken.mock.calls.length, 1);
  }

  @test
  async googleThatDoesNotAnswer() {
    vi.restoreAllMocks();
    // Both clients of the service give up
    assert.strictEqual((this.google as any).getClient("https://x").transporter.defaults.timeout, 3000);
    assert.strictEqual((this.google as any).verifier.transporter.defaults.timeout, 3000);
    let requests = 0;
    let failing = true;
    const server = createServer((req, res) => {
      requests++;
      if (req.url === "/hang") return;
      res.statusCode = failing ? 400 : 200;
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    await new Promise<void>(resolve => server.listen(PORT, "127.0.0.1", resolve));
    const clock = vi.spyOn(Date, "now");
    try {
      const hanging = new GoogleVerifier({ endpoints: endpoints("/hang"), transporterOptions: { timeout: 50 } });
      await assert.rejects(() => hanging.getFederatedSignonCertsAsync());
      requests = 0;
      const verifier = new GoogleVerifier({ endpoints: endpoints("/certs") });
      const get = () => verifier.getFederatedSignonCertsAsync();
      const results = await Promise.allSettled([get(), get(), get()]);
      assert.ok(results.every(r => r.status === "rejected"));
      await assert.rejects(get);
      assert.strictEqual(requests, 1, "one download, and its failure is remembered");
      failing = false;
      await assert.rejects(get);
      const later = Date.now() + 11000;
      clock.mockImplementation(() => later);
      await Promise.all([get(), get()]);
      assert.strictEqual(requests, 2);
    } finally {
      clock.mockRestore();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  @test
  async successDefault() {
    const ctx = await this.ctx();
    const url = await this.start(ctx);
    assert.strictEqual(await this.route(ctx, "callback", { code: "u12", state: url.searchParams.get("state") }), OK);
  }

  @test
  async aChangeOfTheClientApplies() {
    const service: any = this.google;
    const verifier = service.verifier;
    try {
      assert.deepStrictEqual(await changeParameters({ google: { client_id: IOS } }), []);
      assert.notStrictEqual(service.verifier, verifier);
      assert.strictEqual(service.verifier._clientId, IOS);
      const refused = await changeParameters({ google: { client_id: "" } });
      assert.match(refused.join(), /requires the 'client_id' parameter/);
      assert.strictEqual(service.verifier._clientId, IOS);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(service.verifier._clientId, WEB);
  }

  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("google"), ["url"]);
  }
}
