import { suite, test } from "@webda/test";
import * as assert from "assert";
import jwt from "jsonwebtoken";
import { MemoryRepository, ModelNotFoundError, registerRepository } from "@webda/models";
import { Session } from "./session.js";
import { SessionCache } from "../cache/cache.js";
import { CookieOptions, cookiePurpose } from "./cookie.js";
import { CookieSessionParameters, SessionManager, SessionModel } from "./manager.model.js";
import { WebdaApplicationTest } from "../test/application.js";
import { registerUserResolver, useCore, useService } from "../core/hooks.js";
import { emitCoreEvent } from "../events/events.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { useCrypto } from "../services/cryptoservice.service.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";
import { runWithContext } from "../contexts/execution.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";

const DAY = 86400000;

/**
 * Session records kept in memory
 */
class MemorySessions {
  records = new Map<string, any>();
  /**
   * @param uuid - key
   * @returns whether the record exists
   */
  async exists(uuid: string) {
    return this.records.has(uuid);
  }
  /**
   * @param uuid - key
   * @returns the record
   */
  async get(uuid: string) {
    if (!this.records.has(uuid)) {
      throw new ModelNotFoundError(uuid);
    }
    return this.records.get(uuid);
  }
  /**
   * @param data - record
   */
  async create(data: any) {
    this.records.set(data.uuid, JSON.parse(JSON.stringify(data)));
  }
  /**
   * @param data - record
   */
  async update(data: any) {
    await this.create(data);
  }
  /**
   * @param uuid - key
   */
  async delete(uuid: string) {
    this.records.delete(uuid);
  }
}

@suite
class SessionLifetimeTest extends WebdaApplicationTest {
  restoreClock?: () => void;
  sessions?: MemorySessions;

  configured: CookieOptions;
  renewAfter: number;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.configured = this.manager().getParameters().cookie;
    this.manager().getParameters().cookie = new CookieOptions({});
    this.renewAfter = this.manager().getParameters().renewAfter;
  }

  /** @override */
  async afterEach() {
    this.restoreClock?.();
    this.restoreClock = undefined;
    this.manager().sessionModel = undefined;
    this.manager().getParameters().cookie = this.configured;
    this.manager().getParameters().renewAfter = this.renewAfter;
    useService("TokenService").getParameters().revocationCheck = true;
    await super.afterEach();
  }

  /**
   * Move the clock forward until the end of the test
   * @param ms - milliseconds
   */
  elapse(ms: number) {
    const current = Date.now;
    this.restoreClock ??= () => {
      Date.now = current;
    };
    Date.now = () => current() + ms;
  }

  /**
   * @returns the session manager
   */
  manager(): any {
    return useService("SessionManager");
  }

  /**
   * Keep the sessions in a model instead of the cookie
   * @returns the records
   */
  useSessionModel(): MemorySessions {
    this.sessions = new MemorySessions();
    this.manager().sessionModel = this.sessions;
    return this.sessions;
  }

  /**
   * One request: load the session, let the caller use it, save it
   * @param cookie - session cookie value of the browser
   * @param use - what the request does with the session; may return another session (`newSession`)
   * @param protocol - request protocol
   * @returns the saved session, the cookie value to send next (the one the browser had when the response sets none)
   * and its Set-Cookie header
   */
  async request(
    cookie?: string,
    use: (session: Session) => Session | void = () => {},
    protocol: "http" | "https" = "http"
  ): Promise<{ session: Session; cookie: string; header?: string }> {
    const ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/", protocol));
    if (cookie) {
      ctx.getHttpContext().cookies = { webda: cookie };
    }
    const loaded = await this.manager().load(ctx);
    const session = use(loaded) ?? loaded;
    await this.manager().save(ctx, session);
    return {
      session,
      cookie: ctx.getResponseCookies()?.["webda"]?.value ?? cookie,
      header: ctx.getSetCookieHeaders().find(h => h.startsWith("webda="))
    };
  }

  /**
   * @param cookie - session cookie value
   * @returns the claims of the cookie
   */
  claims(cookie: string): any {
    return JSON.parse(Buffer.from(cookie.split(".")[1], "base64url").toString());
  }

  /**
   * @param cookie - session cookie value
   * @returns the session a request carrying the cookie gets
   */
  async load(cookie: string): Promise<Session> {
    const ctx = await this.newContext<WebContext>();
    ctx.getHttpContext().cookies = { webda: cookie };
    return this.manager().load(ctx);
  }

  @test
  async cookieAttributes() {
    const plain = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    assert.deepStrictEqual(plain.header.split("; ").slice(1).sort(), [
      "HttpOnly",
      "Max-Age=604800",
      "Path=/",
      "SameSite=Lax"
    ]);
    const secure = await this.request(undefined, s => s.login("u1", "a@b.c:email"), "https");
    assert.deepStrictEqual(secure.header.split("; ").slice(1).sort(), [
      "HttpOnly",
      "Max-Age=604800",
      "Path=/",
      "SameSite=Lax",
      "Secure"
    ]);
    // An anonymous session expires too
    const anonymous = await this.request(undefined, s => {
      s["cart"] = 1;
    });
    assert.ok(anonymous.header.includes("Max-Age=604800"));
    const claims = this.claims(anonymous.cookie);
    assert.strictEqual(claims.exp - claims.iat, 604800);

    this.manager().getParameters().cookie = new CookieOptions({ maxAge: "1h", domain: true, sameSite: "strict" });
    const custom = await this.request(undefined, s => s.login("u1", "a@b.c:email"), "https");
    assert.deepStrictEqual(custom.header.split("; ").slice(1).sort(), [
      "Domain=test.webda.io",
      "HttpOnly",
      "Max-Age=3600",
      "Path=/",
      "SameSite=Strict",
      "Secure"
    ]);
    // Longer than any cookie that could carry a revoked session
    assert.strictEqual(this.manager().getSessionTtl(), 30 * 86400);
    this.manager().getParameters().cookie = new CookieOptions({ maxAge: "60d" });
    assert.strictEqual(this.manager().getSessionTtl(), 60 * 86400);
  }

  @test
  async theCookieFollowsTheConfiguration() {
    const login = () => this.request(undefined, s => s.login("u1", "a@b.c:email"));
    const change = async (cookie: any, extra: any = {}) =>
      assert.deepStrictEqual(
        await changeParameters({ SessionManager: { cookie: { name: "webda", ...cookie }, ...extra } }),
        []
      );
    assert.deepStrictEqual(getStartReads("SessionManager"), []);
    try {
      const { cookie } = await login();
      await change({ maxAge: "1h", sameSite: "strict" });
      const { header } = await login();
      assert.ok(header.includes("Max-Age=3600") && header.includes("SameSite=Strict"), header);
      assert.strictEqual((await this.load(cookie)).userId, "u1");
      // A cookie written before the change does not last more than the new life
      this.elapse(2 * 3600 * 1000);
      assert.strictEqual((await this.load(cookie)).userId, undefined);
      await change({ maxAge: "7d" }, { maxLifetime: "1h" });
      assert.strictEqual((await this.load(cookie)).userId, undefined);
      // Another name: the former cookie is not read anymore
      await change({ maxAge: "7d" }, { maxLifetime: "30d" });
      assert.strictEqual((await this.load(cookie)).userId, "u1");
      await change({ maxAge: "7d", name: "other" }, { maxLifetime: "30d" });
      assert.strictEqual((await this.load(cookie)).userId, undefined);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async responseCookiesKeepTheirMaxAge() {
    const ctx = await this.newContext<WebContext>();
    ctx.cookie("gone", "", new CookieOptions({ maxAge: 0 }, ctx.getHttpContext()));
    ctx.cookie("short", "v", new CookieOptions({ maxAge: 600 }, ctx.getHttpContext()));
    ctx.cookie("plain", "v", { maxAge: 30 });
    ctx.cookie("bare", "v");
    assert.deepStrictEqual(ctx.getSetCookieHeaders(), [
      "gone=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
      "short=v; Max-Age=600; Path=/; HttpOnly; SameSite=Lax",
      "plain=v; Max-Age=30",
      "bare=v"
    ]);
  }

  @test
  async parameters() {
    assert.strictEqual(new CookieSessionParameters().load({}).maxLifetime, 30 * 86400);
    assert.strictEqual(new CookieSessionParameters().load({ maxLifetime: "12h" }).maxLifetime, 43200);
    assert.strictEqual(new CookieSessionParameters().load({ maxLifetime: 600 }).maxLifetime, 600);
    // A tenth of the idle lifetime unless configured
    assert.strictEqual(new CookieSessionParameters().load({}).renewAfter, 60480);
    assert.strictEqual(new CookieSessionParameters().load({ cookie: { maxAge: "1h" } }).renewAfter, 360);
    assert.strictEqual(new CookieSessionParameters().load({ renewAfter: "1d" }).renewAfter, 86400);
    assert.strictEqual(new CookieSessionParameters().load({ renewAfter: 0 }).renewAfter, 0);
    // A manager that keeps no session asks nothing of the denylist
    assert.strictEqual(SessionManager.prototype.getSessionTtl.call({}), 0);
  }

  @test
  async idleAndLongestLifetime() {
    const login = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    assert.ok((await this.load(login.cookie)).isLogged());
    assert.strictEqual((await this.load(login.cookie))["exp"], undefined);
    this.elapse(6 * DAY);
    const renewed = await this.request(login.cookie);
    assert.ok(renewed.session.isLogged());
    assert.strictEqual(renewed.session.sid, login.session.sid);
    this.elapse(2 * DAY);
    assert.ok(!(await this.load(login.cookie)).isLogged());
    assert.ok((await this.load(renewed.cookie)).isLogged());

    // A session never outlives its longest lifetime, even with an idle lifetime that would allow it
    this.manager().getParameters().cookie = new CookieOptions({ maxAge: "60d" });
    const long = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    const longest = Number(/Max-Age=(\d+)/.exec(long.header)[1]);
    assert.ok(longest > 2591900 && longest <= 2592000, long.header);
    this.elapse(29 * DAY);
    const late = await this.request(long.cookie);
    assert.ok(late.session.isLogged());
    const left = Number(/Max-Age=(\d+)/.exec(late.header)[1]);
    assert.ok(left > 86100 && left <= 86400, late.header);
    // Signed while the lifetime ends: valid for the shortest time
    const ending = await this.request(late.cookie, s => {
      s.authAt -= DAY;
    });
    assert.ok(ending.header.includes("Max-Age=1;"), ending.header);
    // The cookie signature alone does not extend it
    const { iat, exp, ...content } = this.claims(long.cookie);
    assert.ok(exp > iat);
    const forged = await useCrypto().jwtSign(content, { purpose: cookiePurpose("webda") });
    this.elapse(2 * DAY);
    assert.ok(!(await this.load(forged)).isLogged());
  }

  @test
  async cookieOfAnEarlierVersion() {
    const legacy = { userId: "u1", identUsed: "a@b.c:email", mfa: "none", amr: ["pwd"] };
    // No expiry and no identifier: accepted while it is younger than the idle lifetime, then given both
    const crypto = useCrypto();
    const prevLegacyTokens = crypto.getParameters().legacyTokens;
    crypto.getParameters().legacyTokens = true;
    try {
      delete crypto.keys[crypto.current].v;
      const { id, keys } = await crypto.getCurrentKeys();
      const sign = (claims: object) => jwt.sign(claims, keys.symetric, { algorithm: "HS256", keyid: `S${id}` });
      const cookie = sign(legacy);
      const next = await this.request(cookie);
      assert.ok(next.session.isLogged());
      assert.ok(next.session.sid);
      // When its user logged in is unknown: it lives from now on, but is not a recent login
      assert.strictEqual(next.session.authAt, undefined);
      assert.ok(Date.now() - next.session.firstSeenAt! < 60000);
      assert.ok(this.claims(next.cookie).exp);
      const old = sign({ ...legacy, iat: Math.floor((Date.now() - 8 * DAY) / 1000) });
      assert.ok(!(await this.load(old)).isLogged());
    } finally {
      crypto.getParameters().legacyTokens = prevLegacyTokens;
    }
  }

  @test
  async replacedSessionsAreRevoked() {
    const login = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    // Saving twice in a request revokes nothing
    const ctx = await this.newContext<WebContext>();
    ctx.getHttpContext().cookies = { webda: login.cookie };
    const session = await this.manager().load(ctx);
    await this.manager().save(ctx, session);
    await this.manager().save(ctx, session);
    assert.ok((await this.load(login.cookie)).isLogged());

    // Second factor: the session goes on under another identifier
    const stepUp = await this.request(login.cookie, s => s.markMfaVerified(["totp"]));
    assert.notStrictEqual(stepUp.session.sid, login.session.sid);
    assert.ok(!(await this.load(login.cookie)).isLogged());
    assert.ok((await this.load(stepUp.cookie)).isLogged());
    const entry = await RevokedAccess.ref({ key: `sid:${login.session.sid}` } as any).get();
    assert.ok(entry.expiresAt >= Date.now() + 30 * DAY - 5000);

    // Logout through a new session
    const out = await this.request(stepUp.cookie, () => new Session());
    assert.ok(!out.session.isLogged());
    assert.ok(!(await this.load(stepUp.cookie)).isLogged());

    // Without the revocation check only the expiry ends a session
    const other = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    await this.request(other.cookie, s => s.logout());
    assert.ok(!(await this.load(other.cookie)).isLogged());
    useService("TokenService").getParameters().revocationCheck = false;
    assert.ok((await this.load(other.cookie)).isLogged());
  }

  /**
   * Start a request and keep it in flight
   * @param cookie - session cookie value of the browser
   * @returns its session, and what answers it
   */
  async start(
    cookie?: string
  ): Promise<{ session: Session; ctx: WebContext; answer: () => Promise<string | undefined> }> {
    const ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/", "http"));
    if (cookie) {
      ctx.getHttpContext().cookies = { webda: cookie };
    }
    ctx.setSession(await this.manager().load(ctx));
    return {
      session: ctx.getSession(),
      ctx,
      answer: async () => {
        await this.manager().save(ctx, ctx.getSession());
        return ctx.getResponseCookies()?.["webda"]?.value;
      }
    };
  }

  /**
   * What another instance knows of the revocations: nothing before it reads the store
   */
  forgetRevocations() {
    const tokens: any = useService("TokenService");
    tokens.revocationHits.clear();
    tokens.revocationMisses.clear();
  }

  @test
  async renewedOnlyWhenPartOfTheLifetimePassed() {
    assert.strictEqual((await this.request()).header, undefined);
    const login = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    assert.strictEqual((await this.request(login.cookie)).header, undefined);
    // A change is written at once, once
    const changed = await this.start(login.cookie);
    changed.session["cart"] = 1;
    const cookie = await changed.answer();
    assert.strictEqual(this.claims(cookie).cart, 1);
    assert.strictEqual(await changed.answer(), cookie);
    this.elapse(16 * 3600000);
    assert.strictEqual((await this.request(login.cookie)).header, undefined);
    this.elapse(3600000);
    assert.ok((await this.request(login.cookie)).header.includes("Max-Age=604800"));
    this.manager().getParameters().renewAfter = 0;
    const now = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    assert.ok((await this.request(now.cookie)).header);
  }

  @test
  async lateAnswerNeverWritesAnEndedSession() {
    const tokens = useService("TokenService");
    const events: [string, (cookie: string) => Promise<any>][] = [
      ["login", c => this.request(c, s => s.login("late1", "a@b.c:email"))],
      ["second factor", c => this.request(c, s => s.markMfaVerified(["totp"]))],
      ["logout", c => this.request(c, () => new Session())],
      ["user", () => tokens.revokeUser("late1")],
      ["family", () => tokens.revokeFamily(family)]
    ];
    let family: string;
    for (const model of [false, true]) {
      family = `late-${model}`;
      const records = model ? this.useSessionModel().records : undefined;
      for (const [name, end] of events) {
        const login = await this.request(undefined, s => {
          s.login("late1", "a@b.c:email");
          s.refreshFamily = name === "family" ? family : undefined;
        });
        this.elapse(DAY);
        // Due for a renewal, changed by the request, or going on with a second factor
        const late = [await this.start(login.cookie), await this.start(login.cookie), await this.start(login.cookie)];
        // Another instance answered them: it cached that the session was not revoked
        const misses = new Map((<any>tokens).revocationMisses);
        await end(login.cookie);
        this.forgetRevocations();
        for (const [key, until] of misses) (<any>tokens).revocationMisses.set(key, until);
        late[1].session["cart"] = 1;
        if (name !== "user") late[2].session.markMfaVerified(["totp"]);
        const before = records && [...records.keys()].filter(k => k !== login.session.uuid);
        for (const request of name === "family" || name === "user" ? late.slice(0, 2) : late) {
          assert.strictEqual(await request.answer(), undefined, `${name}, session model: ${model}`);
        }
        if (records)
          assert.deepStrictEqual(
            [...records.keys()].filter(k => k !== login.session.uuid),
            before
          );
        // The late requests did not extend it either
        this.forgetRevocations();
        assert.ok(!(await this.load(login.cookie)).isLogged(), name);
      }
    }
  }

  @test
  async sessionEndedWhileItsCookieIsSigned() {
    const crypto = useCrypto();
    const sign = crypto.jwtSign;
    for (const model of [false, true]) {
      const records = model ? this.useSessionModel().records : undefined;
      const login = await this.request(undefined, s => s.login("late2", "a@b.c:email"));
      const late = await this.start(login.cookie);
      late.session["cart"] = 1;
      crypto.jwtSign = async (...args) => {
        crypto.jwtSign = sign;
        await this.request(login.cookie, s => s.logout());
        return sign.apply(crypto, args);
      };
      try {
        assert.strictEqual(await late.answer(), undefined);
      } finally {
        crypto.jwtSign = sign;
      }
      assert.ok(!records?.has(login.session.uuid));
      assert.ok(!(await this.load(login.cookie)).isLogged());
    }
  }

  @test
  async anonymousSessionKeepsItsRecord() {
    const sessions = this.useSessionModel();
    const visit = await this.start();
    // A new anonymous session has no record name: it takes the one of the request
    visit.ctx.newSession()["cart"] = 1;
    const cookie = await visit.answer();
    assert.deepStrictEqual([...sessions.records.keys()], [this.claims(cookie).sub]);
    // Saved for a context the manager did not load
    const ctx = await this.newContext<WebContext>();
    const session = new Session();
    session["cart"] = 2;
    await this.manager().save(ctx, session);
    assert.strictEqual(sessions.records.get(session.uuid).session.cart, 2);
  }

  @test
  async lateAnonymousAnswerDoesNotReplaceTheLogin() {
    const visit = await this.request(undefined, s => {
      s["cart"] = 1;
    });
    const late = await this.start(visit.cookie);
    const other = await this.start(visit.cookie);
    late.session["cart"] = 2;
    const login = await this.request(visit.cookie, s => s.login("u1", "a@b.c:email"));
    assert.strictEqual(await late.answer(), undefined);
    assert.strictEqual(await other.answer(), undefined);
    // A cookie that arrives after its session was replaced is answered as anonymous, and sets nothing
    const out = await this.request(login.cookie, s => s.markMfaVerified(["totp"]));
    const arrived = await this.start(login.cookie);
    assert.ok(!arrived.session.isLogged());
    assert.strictEqual(await arrived.answer(), undefined);
    assert.ok((await this.load(out.cookie)).isLogged());
    // Kept as long as a request can last: this session gives no access
    const entry = await RevokedAccess.ref({ key: `sid:${this.claims(visit.cookie).sid}` } as any).get();
    assert.ok(entry.expiresAt <= Date.now() + DAY);
  }

  @test
  async endedSessionStaysEndedUntilItsLongestLifetime() {
    const login = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    this.manager().getParameters().renewAfter = 0;
    let cookie = login.cookie;
    for (const days of [6, 6]) {
      this.elapse(days * DAY);
      cookie = (await this.request(cookie)).cookie;
    }
    // Copies used until the revocation, then presented on each day a cookie of this session may still be valid
    await this.request(cookie, s => s.logout());
    for (let day = 0; day < 20; day++) {
      this.forgetRevocations();
      await useService("TokenService").sweepRevoked();
      const answer = await this.request(cookie);
      assert.ok(!answer.session.isLogged(), `day ${day}`);
      assert.strictEqual(answer.header, undefined);
      const { iat: _iat, exp: _exp, ...claims } = this.claims(cookie);
      // Whatever its expiry is
      assert.ok(!(await this.load(await useCrypto().jwtSign(claims))).isLogged(), `day ${day}`);
      this.elapse(DAY);
    }
  }

  @test
  async cookieOfAnEarlierVersionCanBeEnded() {
    const cookie = await useCrypto().jwtSign({ userId: "u1", identUsed: "a@b.c:email", mfa: "none", amr: ["pwd"] });
    const late = await this.start(cookie);
    await this.request(cookie, () => new Session());
    assert.ok(!(await this.load(cookie)).isLogged());
    assert.strictEqual(await late.answer(), undefined);
  }

  /**
   * Answer a request while the denylist cannot be written
   * @param cookie - session cookie value of the browser
   * @param use - what the request does with its session
   * @returns the ended context
   */
  async withoutDenylist(cookie: string, use: (ctx: WebContext) => void): Promise<WebContext> {
    const { ctx } = await this.start(cookie);
    ctx.setExtension("http", ctx.getHttpContext());
    const create = RevokedAccess.create;
    (RevokedAccess as any).create = async () => {
      throw new Error("store down");
    };
    try {
      await runWithContext(ctx, async () => {
        use(ctx);
        ctx.write("done");
        await ctx.end();
      });
    } finally {
      (RevokedAccess as any).create = create;
    }
    return ctx;
  }

  @test
  async revocationThatCannotBeRecorded() {
    const login = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    // Logout: the browser forgets the session, the answer tells that a copy of the cookie is still valid
    const out = await this.withoutDenylist(login.cookie, ctx => ctx.newSession());
    assert.strictEqual(out.getResponseCode(), 503);
    assert.strictEqual(JSON.parse(<string>out.getResponseBody()).error.code, "SESSION_NOT_ENDED");
    assert.strictEqual(this.claims(out.getResponseCookies()["webda"].value).userId, undefined);
    // Login: the new session is not refused because the previous one could not be ended
    const again = await this.withoutDenylist(login.cookie, ctx => ctx.getSession().login("u2", "b@b.c:email"));
    assert.strictEqual(again.getResponseCode(), 200);
    assert.strictEqual(this.claims(again.getResponseCookies()["webda"].value).userId, "u2");
    // Second factor: it goes on with a session that may have been ended
    const stepUp = await this.withoutDenylist(login.cookie, ctx => ctx.getSession().markMfaVerified(["totp"]));
    assert.strictEqual(stepUp.getResponseCode(), 503);
    assert.strictEqual(stepUp.getResponseCookies(), undefined);
    assert.ok((await this.load(login.cookie)).isLogged());

    // Session model: the record that cannot be deleted
    const sessions = this.useSessionModel();
    const stored = await this.request(undefined, s => s.login("u1", "a@b.c:email"));
    sessions.delete = async () => {
      throw new Error("store down");
    };
    const { ctx } = await this.start(stored.cookie);
    ctx.setExtension("http", ctx.getHttpContext());
    ctx.newSession();
    await ctx.end();
    assert.strictEqual(ctx.getResponseCode(), 503);
    assert.ok(ctx.getResponseCookies()["webda"]);
  }

  @test
  async sessionThatCannotBeSaved() {
    const { ctx } = await this.start();
    ctx.setExtension("http", ctx.getHttpContext());
    ctx.getSession().login("u1", "a@b.c:email");
    const sign = useCrypto().jwtSign;
    useCrypto().jwtSign = async () => {
      throw new Error("no key");
    };
    try {
      await ctx.end();
    } finally {
      useCrypto().jwtSign = sign;
    }
    assert.strictEqual(ctx.getResponseCookies(), undefined);
    assert.strictEqual(ctx.getResponseCode(), 204);
  }

  @test
  async userRevocation() {
    const tokens = useService("TokenService");
    const first = await this.request(undefined, s => s.login("r1", "a@b.c:email"));
    const second = await this.request(undefined, s => s.login("r1", "a@b.c:email"));
    const stranger = await this.request(undefined, s => s.login("u2", "d@e.f:email"));
    this.elapse(10);
    await tokens.revokeUser("r1");
    // The entry outlives every cookie that could still be presented
    const entry = await RevokedAccess.ref({ key: "user:r1" } as any).get();
    assert.ok(entry.expiresAt >= Date.now() + 30 * DAY - 5000);
    // A session that proves its second factor after the revocation goes on
    this.elapse(10);
    const kept = new Session();
    Object.assign(kept, first.session);
    kept.markMfaVerified(["totp"]);
    assert.strictEqual(await tokens.isSessionRevoked(kept), false);
    assert.ok(!(await this.load(first.cookie)).isLogged());
    assert.ok(!(await this.load(second.cookie)).isLogged());
    assert.ok((await this.load(stranger.cookie)).isLogged());
    // A session without any stamp is refused when in doubt
    const bare = new Session();
    bare.userId = "r1";
    assert.strictEqual(await tokens.isSessionRevoked(bare), true);
    // A revoked refresh family ends the cookie session that shares it
    const family = await this.request(undefined, s => {
      s.login("u3", "g@h.i:email");
      s.refreshFamily = "fam-1";
    });
    await tokens.revokeFamily("fam-1");
    assert.ok(!(await this.load(family.cookie)).isLogged());
  }

  @test
  async sessionEndsWithItsUser() {
    const users = new Set(["d1"]);
    let down = false;
    registerUserResolver({
      resolve: async (id: string) => {
        if (down) throw new Error("store down");
        return users.has(id) ? { id } : undefined;
      }
    } as any);
    try {
      const login = (user: string) => (s: Session) => {
        s.login(user, "a@b.c:email");
        s.authAt = Date.now();
      };
      for (const model of [false, true]) {
        if (model) this.useSessionModel();
        users.add("d1");
        const { cookie, session } = await this.request(undefined, login("d1"));
        assert.strictEqual(session.hadUser, true);
        const tokens = await useService("TokenService").issue(session);
        const bearer = async (): Promise<Session> => {
          const ctx = await this.newContext<WebContext>();
          ctx.getHttpContext().headers["authorization"] = `Bearer ${tokens.accessToken}`;
          return this.manager().load(ctx);
        };
        assert.ok((await this.load(cookie)).isLogged());
        assert.ok((await bearer()).isLogged());
        // Ignored while the users cannot be read, not ended
        down = true;
        assert.ok(!(await this.load(cookie)).isLogged());
        down = false;
        assert.ok((await this.load(cookie)).isLogged());
        users.delete("d1");
        assert.ok(!(await this.load(cookie)).isLogged());
        assert.ok(!(await bearer()).isLogged());

        // An application without user objects
        const free = await this.request(undefined, login("d2"));
        assert.strictEqual(free.session.hadUser, undefined);
        assert.ok((await this.load(free.cookie)).isLogged());
        // Seen later, as for a session of an earlier version: the next cookie knows it
        users.add("d2");
        const learned = await this.request(free.cookie);
        users.delete("d2");
        assert.ok(!(await this.load(learned.cookie)).isLogged());
      }
      // Neither a logout nor another login keeps it
      const other = new Session();
      other.hadUser = true;
      other.login("d3", "x:y");
      assert.strictEqual(other.hadUser, undefined);
      other.hadUser = true;
      other.logout();
      assert.strictEqual(other.hadUser, undefined);
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async sessionStoreWithoutEffect() {
    const core: any = useCore();
    const configuration = core.applicationConfiguration;
    const start = async (update: any) => {
      core.applicationConfiguration = {
        ...configuration,
        services: { ...configuration.services, ...update.services },
        parameters: { ...configuration.parameters, ...update.parameters }
      };
      const logger = new MemoryLogger(useWorkerOutput(), "WARN");
      try {
        await this.manager().init();
        await emitCoreEvent("Webda.Init.Services", {} as any);
        // The manager of an earlier application of this process can listen too
        const messages = logger.getLogs().map(({ log }) => log!.args.join(" "));
        return [...new Set(messages.filter(message => message.includes("sessions are not kept in a store")))];
      } finally {
        logger.close();
        core.applicationConfiguration = configuration;
      }
    };
    assert.deepStrictEqual(await start({}), []);
    const [service, ...others] = await start({ services: { SessionStore: { type: "Webda/MemoryStore" } } });
    assert.match(service, /the service SessionStore has no effect.*readable by its user.*`sessionModel`/);
    assert.deepStrictEqual(others, []);
    const both = await start({
      services: { sessionStore: {}, SessionManager: { ...configuration.services.SessionManager, sessionStore: "s" } },
      parameters: { sessionStore: "s" }
    });
    assert.match(
      both.join(),
      /service sessionStore and the parameter sessionStore and the parameter sessionStore of SessionManager has/
    );
    // The records are used
    this.useSessionModel();
    assert.deepStrictEqual(await start({ services: { SessionStore: {} } }), []);
    core.applicationConfiguration = undefined;
    this.manager().sessionModel = undefined;
    try {
      assert.doesNotThrow(() => this.manager().checkSessionStore());
    } finally {
      core.applicationConfiguration = configuration;
    }
  }

  @test
  async sessionModel() {
    const sessions = this.useSessionModel();
    // Anonymous visit: a record and a cookie that only names it
    const visit = await this.request(undefined, s => {
      s["cart"] = 1;
    });
    assert.deepStrictEqual([...sessions.records.keys()], [visit.session.uuid]);
    assert.strictEqual(this.claims(visit.cookie).sub, visit.session.uuid);
    assert.strictEqual(this.claims(visit.cookie).userId, undefined);
    const record = sessions.records.get(visit.session.uuid);
    assert.strictEqual(record.session.sub, undefined);
    assert.ok(record.ttl > Date.now() + 6 * DAY);
    // Same session on the next request, and a new anonymous session keeps the identifier
    const again = await this.request(visit.cookie, () => new Session());
    assert.strictEqual(again.session.uuid, visit.session.uuid);

    // Login: the identifier the browser had before is gone
    const login = await this.request(visit.cookie, s => s.login("m1", "a@b.c:email"));
    assert.notStrictEqual(login.session.uuid, visit.session.uuid);
    assert.deepStrictEqual([...sessions.records.keys()], [login.session.uuid]);
    assert.ok(!(await this.load(visit.cookie)).isLogged());
    assert.notStrictEqual((await this.load(visit.cookie)).uuid, visit.session.uuid);
    assert.ok((await this.load(login.cookie)).isLogged());

    // Second factor proved only by this request (not stored), then verified: a new identifier again
    const transient = await this.request(login.cookie, s => s.addTransientAmr("mtls"));
    assert.deepStrictEqual(sessions.records.get(login.session.uuid).session.amr, []);
    assert.strictEqual(transient.session.uuid, login.session.uuid);
    const stepUp = await this.request(login.cookie, s => {
      s.addTransientAmr("mtls");
      s.markMfaVerified(["totp"]);
    });
    assert.notStrictEqual(stepUp.session.uuid, login.session.uuid);
    assert.deepStrictEqual(sessions.records.get(stepUp.session.uuid).session.amr, ["totp"]);
    assert.deepStrictEqual([...sessions.records.keys()], [stepUp.session.uuid]);

    // Revocation of the user
    this.elapse(10);
    await useService("TokenService").revokeUser("m1");
    assert.ok(!(await this.load(stepUp.cookie)).isLogged());

    // Logout through a new session: the record is deleted, also when it already went away
    const relogin = await this.request(undefined, s => s.login("m1", "a@b.c:email"));
    const out = await this.request(relogin.cookie, () => new Session());
    assert.ok(!sessions.records.has(relogin.session.uuid));
    assert.ok(!(await this.load(relogin.cookie)).isLogged());
    const lost = await this.request(out.cookie, s => s.login("m1", "a@b.c:email"));
    await this.request(lost.cookie, s => {
      sessions.records.delete(lost.session.uuid);
      s.logout();
    });
    assert.ok(!(await this.load(lost.cookie)).isLogged());

    // The record ends with its lifetime
    const idle = await this.request(undefined, s => s.login("m1", "a@b.c:email"));
    sessions.records.get(idle.session.uuid).ttl = Date.now() - 1;
    const expired = await this.load(idle.cookie);
    assert.ok(!expired.isLogged());
    assert.notStrictEqual(expired.uuid, idle.session.uuid);
  }

  @test
  async sessionCacheFollowsTheSession() {
    let calls = 0;
    /** A service with a result computed once for a session */
    class Plans {
      parameters = {};
      /** @returns the name of the service */
      getName() {
        return "Plans";
      }
      @SessionCache()
      plan() {
        return ++calls;
      }
    }
    /**
     * @param session - the session of the request
     * @returns the plan, from another object of the service each time
     */
    const plan = (session: Session) => runWithContext(<any>{ getSession: () => session }, () => new Plans().plan());

    // In the cookie: computed by each request, and never written to what the user can read
    const browser = await this.request(undefined, s => s.login("cached", "c@b.c:email"));
    const sameBrowser = await this.request(browser.cookie, s => void plan(s));
    await this.request(sameBrowser.cookie, s => void plan(s));
    assert.strictEqual(calls, 2);
    assert.strictEqual(this.claims(sameBrowser.cookie).cache, undefined);

    // In a store: computed once, the record carries it to the next requests
    const sessions = this.useSessionModel();
    const login = await this.request(undefined, s => s.login("cached", "c@b.c:email"));
    const first = await this.request(login.cookie, s => void plan(s));
    assert.strictEqual(calls, 3);
    assert.deepStrictEqual(Object.keys(sessions.records.get(first.session.uuid).session.cache), ["service:Plans"]);
    assert.strictEqual(this.claims(first.cookie).cache, undefined);
    await this.request(first.cookie, s => assert.strictEqual(plan(s), 3));
    assert.strictEqual(calls, 3);
    // A visitor has no record written for a result
    await this.request(undefined, s => void plan(s));
    assert.strictEqual(calls, 4);
    assert.deepStrictEqual([...sessions.records.keys()], [first.session.uuid]);
  }

  @test
  async sessionModelInAStore() {
    SessionModel.registerSerializer?.();
    const repo: any = new MemoryRepository(SessionModel as any, ["uuid"], ":", new Map());
    registerRepository(SessionModel as any, repo);
    this.manager().sessionModel = repo;
    const login = await this.request(undefined, s => s.login("m2", "a@b.c:email"));
    const loaded = await this.load(login.cookie);
    assert.strictEqual(loaded.userId, "m2");
    assert.strictEqual(loaded.authAt, login.session.authAt);

    // Its record is gone: anonymous, and the browser can log in again
    await repo.delete(login.session.uuid);
    assert.ok(!(await this.load(login.cookie)).isLogged());
    const again = await this.request(login.cookie, s => s.login("m2", "a@b.c:email"));
    assert.notStrictEqual(again.session.uuid, login.session.uuid);
    assert.ok((await this.load(again.cookie)).isLogged());

    // A store that fails is not a session that ended
    this.manager().sessionModel = { get: async () => assert.fail("store unavailable") };
    await assert.rejects(this.load(again.cookie), /store unavailable/);
  }
}
