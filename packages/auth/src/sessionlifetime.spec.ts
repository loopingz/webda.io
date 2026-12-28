import { suite, test } from "@webda/test";
import * as assert from "assert";
import { hotp, RevokedAccess, SessionModel, totpStep, useRouter, useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { AuthTest } from "./test/authtest.js";

const DAY = 86400000;
let port = 21700;

/**
 * Lifetime and revocation of cookie sessions, through HTTP requests against a started server
 */
@suite
class SessionLifetimeTest extends AuthTest {
  base: string;
  received = 0;
  restoreReads?: () => void;

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess", "Webda/SessionModel"]
        },
        DefinedMailer: { type: "WebdaTest/Mailer" },
        Authentication: { type: "Webda/Authentication" },
        emailAuth: {
          type: "Webda/EmailPasswordProvider",
          mailer: "DefinedMailer",
          baseUrl: "https://api.test",
          verification: "none",
          redirects: {
            verified: "https://app/v",
            failure: "https://app/f",
            register: "https://app/r",
            recover: "https://app/rec"
          }
        },
        HttpServer: { type: "Webda/HttpServer", port },
        Operations: { type: "Webda/OperationsTransport" },
        DomainService: { type: "Webda/DomainService", models: ["Webda/User"] },
        totpService: { type: "Webda/TotpService" },
        Rest: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  /** @override */
  async tweakApp(app: any) {
    await super.tweakApp(app);
    app.getNamespace = () => "Webda";
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    useRouter().remapRoutes();
    const http: any = useService("HttpServer" as any);
    port = port >= 21749 ? 21700 : port + 1;
    await http.start("127.0.0.1", port);
    for (let i = 0; i < 250 && !http.server?.listening; i++) await new Promise(r => setTimeout(r, 20));
    this.base = `http://127.0.0.1:${http.server.address().port}`;
  }

  /** @override */
  async afterEach() {
    this.restoreReads?.();
    await (useService("HttpServer" as any) as any).stop?.();
    await super.afterEach();
  }

  /**
   * Send a request
   * @param path - url path
   * @param cookie - Cookie header
   * @param body - JSON body, makes the request a POST
   * @param method - HTTP method
   * @returns status, parsed body, Set-Cookie headers, the Cookie header to send them back (the one sent when the answer
   * sets none) and the rank of the answer among the ones received
   */
  async req(path: string, cookie?: string, body?: any, method: string = body ? "POST" : "GET") {
    const res = await fetch(this.base + path, {
      method,
      redirect: "manual",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body ? { "content-type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const rank = ++this.received;
    const text = await res.text();
    // The login throttle also sets a cookie to recognize the device
    const setCookies = res.headers.getSetCookie().filter(c => !c.startsWith("webda-device="));
    return {
      status: res.status,
      body: text.startsWith("{") ? JSON.parse(text) : text,
      setCookies,
      cookie: setCookies.length ? setCookies.map(c => c.split(";")[0]).join("; ") : (cookie ?? ""),
      rank
    };
  }

  /**
   * Claims of the session cookie
   * @param cookie - Cookie header
   * @returns the JWT payload
   */
  claims(cookie: string): any {
    return JSON.parse(Buffer.from(cookie.split("=")[1].split(".")[1], "base64url").toString());
  }

  /**
   * Register a user and return its session
   * @param email - address
   * @returns the register answer
   */
  register(email: string) {
    return this.req("/auth/email/register", undefined, { email, password: "longenough" });
  }

  /**
   * Log in
   * @param email - address
   * @param cookie - Cookie header to send
   * @param password - password
   * @returns the login answer
   */
  login(email: string, cookie?: string, password: string = "longenough") {
    return this.req("/auth/email/login", cookie, { email, password });
  }

  /**
   * Whether a cookie is a logged session
   * @param cookie - Cookie header
   * @returns true when Auth.Me answers the user
   */
  async logged(cookie: string): Promise<boolean> {
    const { status } = await this.req("/auth/me", cookie);
    assert.ok(status < 500, `${status}`);
    return status === 200;
  }

  @test
  async cookieCarriesItsExpiry() {
    const reg = await this.register("a@x.com");
    assert.strictEqual(reg.status, 200);
    assert.strictEqual(reg.setCookies.length, 1);
    const attributes = reg.setCookies[0].split("; ").slice(1);
    assert.deepStrictEqual(attributes.sort(), ["HttpOnly", "Max-Age=604800", "Path=/", "SameSite=Lax"]);
    const claims = this.claims(reg.cookie);
    assert.strictEqual(claims.exp - claims.iat, 604800);
    assert.ok(claims.sid);
    assert.ok(await this.logged(reg.cookie));
  }

  @test
  async idleSessionExpires() {
    const reg = await this.register("b@x.com");
    this.elapse(8 * DAY);
    assert.strictEqual(await this.logged(reg.cookie), false);
  }

  @test
  async usedSessionIsRenewedUntilItsLongestLifetime() {
    const reg = await this.register("c@x.com");
    let cookie = reg.cookie;
    // Used every 6 days: each answer renews the cookie for the idle lifetime
    for (let day = 6; day <= 18; day += 6) {
      this.elapse(6 * DAY);
      const me = await this.req("/auth/me", cookie);
      assert.strictEqual(me.status, 200, `day ${day}`);
      assert.ok(me.setCookies[0].includes("Max-Age=604800"), me.setCookies[0]);
      cookie = me.cookie;
    }
    // The first cookie was not renewed by the later ones
    assert.strictEqual(await this.logged(reg.cookie), false);
    // Days 24 and 29: the cookie ends with the session, 30 days after the login
    let last: Awaited<ReturnType<typeof this.req>>;
    for (const [days, left] of [
      [6, 6],
      [5, 1]
    ]) {
      this.elapse(days * DAY);
      last = await this.req("/auth/me", cookie);
      assert.strictEqual(last.status, 200);
      const maxAge = Number(/Max-Age=(\d+)/.exec(last.setCookies[0])![1]);
      assert.ok(maxAge > left * 86400 - 300 && maxAge <= left * 86400, `Max-Age=${maxAge}`);
      const claims = this.claims(last.cookie);
      assert.strictEqual(claims.exp - claims.iat, maxAge);
      cookie = last.cookie;
    }
    this.elapse(2 * DAY);
    assert.strictEqual(await this.logged(last.cookie), false);
  }

  @test
  async logoutEndsTheSessionOnTheServer() {
    const reg = await this.register("d@x.com");
    const other = await this.login("d@x.com");
    const out = await this.req("/auth/logout", reg.cookie, undefined, "POST");
    assert.strictEqual(out.status, 204);
    assert.strictEqual(await this.logged(reg.cookie), false);
    assert.strictEqual(await this.logged(out.cookie), false);
    // Another login of the same user is not affected
    assert.ok(await this.logged(other.cookie));
  }

  /**
   * Cookie a browser holds after answers it received in any order
   * @param cookie - Cookie header before the requests
   * @param answers - the answers
   * @returns the Cookie header it sends next
   */
  after(cookie: string, answers: { rank: number; setCookies: string[]; cookie: string }[]): string {
    return answers
      .filter(a => a.setCookies.length)
      .sort((a, b) => a.rank - b.rank)
      .reduce((_, a) => a.cookie, cookie);
  }

  /**
   * Make each read of Auth.Me take a random time before and after its session is saved
   */
  slowReads() {
    const manager: any = useService("SessionManager");
    const { save } = manager;
    manager.save = async (ctx: any, session: any) => {
      if (ctx.getHttpContext().getRelativeUri().startsWith("/auth/me")) {
        await new Promise(r => setTimeout(r, Math.random() * 12));
      }
      return save.call(manager, ctx, session);
    };
    this.restoreReads = () => {
      manager.save = save;
    };
  }

  @test({ timeout: 240000 })
  async readsInFlightNeverPutTheReplacedSessionBack() {
    this.slowReads();
    const reg = await this.register("race@x.com");
    const uid = reg.body.user.uuid;
    /**
     * Send an action among reads that started just before or after it
     * @param cookie - Cookie header of the browser
     * @param action - what replaces or ends the session
     * @returns the answer of the action and the Cookie header the browser is left with
     */
    const among = async (cookie: string, action: () => ReturnType<typeof this.req>) => {
      const read = async () => {
        await new Promise(r => setTimeout(r, Math.random() * 6));
        return this.req("/auth/me", cookie);
      };
      const [answer, ...reads] = await Promise.all([action(), read(), read(), read()]);
      return { answer, cookie: this.after(cookie, [answer, ...reads]) };
    };
    const enroll = await this.req(`/users/${uid}/mfa.enroll`, reg.cookie, { method: "totp" });
    const totp = () => ({ method: "totp", code: hotp(enroll.body.secret, totpStep(Date.now(), 30)) });
    const confirm = await among(enroll.cookie, () => this.req(`/users/${uid}/mfa.confirm`, enroll.cookie, totp()));
    assert.strictEqual(confirm.answer.status, 200);
    assert.ok(await this.logged(confirm.cookie), "confirm");
    let { cookie } = confirm;
    for (let round = 0; round < 100; round++) {
      // Every other round the session is due for a renewal: each read may write it
      const due = round % 2 === 1;
      this.elapse(due ? DAY : 31000);
      const stepUp = await among(cookie, () => this.req(`/users/${uid}/mfa.verify`, cookie, totp()));
      assert.strictEqual(stepUp.answer.status, 200, `step-up ${round}`);
      assert.ok(await this.logged(stepUp.cookie), `step-up ${round}, due: ${due}`);
      assert.strictEqual(await this.logged(cookie), false);

      if (due) this.elapse(DAY);
      const out = await among(stepUp.cookie, () => this.req("/auth/logout", stepUp.cookie, undefined, "POST"));
      assert.strictEqual(out.answer.status, 204, `logout ${round}`);
      assert.strictEqual(await this.logged(out.cookie), false, `logout ${round}`);
      assert.strictEqual(await this.logged(stepUp.cookie), false, `logout ${round}`);

      this.elapse(31000);
      const login = await among(out.cookie, () => this.login("race@x.com", out.cookie));
      assert.strictEqual(login.answer.body.status, "mfa_required", `login ${round}`);
      assert.strictEqual(this.claims(login.cookie).userId, uid, `login ${round}`);
      const second = await among(login.cookie, () => this.req(`/users/${uid}/mfa.verify`, login.cookie, totp()));
      assert.strictEqual(second.answer.status, 200, `second factor ${round}`);
      assert.ok(await this.logged(second.cookie), `second factor ${round}`);
      cookie = second.cookie;
    }
  }

  @test
  async logoutThatCannotBeRecorded() {
    const reg = await this.register("i@x.com");
    const create = RevokedAccess.create;
    for (const path of ["/auth/logout", "/auth/logout/all"]) {
      (RevokedAccess as any).create = async () => {
        throw new Error("store down");
      };
      try {
        const out = await this.req(path, reg.cookie, undefined, "POST");
        assert.ok(out.status >= 500, `${path}: ${out.status}`);
        assert.strictEqual(out.setCookies.length, 1, path);
        assert.strictEqual(this.claims(out.cookie).userId, undefined, path);
      } finally {
        (RevokedAccess as any).create = create;
      }
    }
  }

  @test
  async logoutEverywhere() {
    const reg = await this.register("e@x.com");
    const other = await this.login("e@x.com");
    assert.strictEqual((await this.req("/auth/logout/all", undefined, undefined, "POST")).status, 401);
    const out = await this.req("/auth/logout/all", reg.cookie, undefined, "POST");
    assert.strictEqual(out.status, 204);
    assert.strictEqual(await this.logged(reg.cookie), false);
    assert.strictEqual(await this.logged(other.cookie), false);
    assert.strictEqual(await this.logged(out.cookie), false);
    // A login after it works
    assert.ok(await this.logged((await this.login("e@x.com")).cookie));
  }

  @test
  async cookiePlantedBeforeALoginIsNeverLogged() {
    const manager: any = useService("SessionManager" as any);
    const registered = await this.register("planted@x.com");
    try {
      for (const sessionModel of [undefined, SessionModel.getRepository()]) {
        manager.sessionModel = sessionModel;
        // An anonymous session, and an earlier session of the account
        const ctx: any = await this.newContext();
        const visitor = await manager.load(ctx);
        visitor.note = "planted";
        await manager.save(ctx, visitor);
        const anonymous = `webda=${ctx.getResponseCookies().webda.value}`;
        const { cookie: other } = await this.login("planted@x.com");
        for (const planted of [anonymous, other]) {
          const login = await this.login("planted@x.com", planted);
          assert.strictEqual(login.status, 200);
          let { cookie } = login;
          for (const wait of [0, 0, DAY, DAY]) {
            this.elapse(wait);
            const me = await this.req("/auth/me", cookie);
            assert.strictEqual(me.body.uuid, registered.body.user.uuid);
            ({ cookie } = me);
            assert.strictEqual(await this.logged(planted), false);
          }
          if (sessionModel) {
            assert.notStrictEqual(this.claims(cookie).sub, this.claims(planted).sub);
            assert.strictEqual(await sessionModel.exists(this.claims(planted).sub), false);
          }
        }
      }
    } finally {
      manager.sessionModel = undefined;
    }
  }

  @test
  async cookieOfARemovedRecordIsAnonymous() {
    const manager: any = useService("SessionManager" as any);
    manager.sessionModel = SessionModel.getRepository();
    try {
      const reg = await this.register("gone@x.com");
      assert.ok(await this.logged(reg.cookie));
      await manager.sessionModel.delete(this.claims(reg.cookie).sub);
      assert.strictEqual(await this.logged(reg.cookie), false);
      assert.strictEqual((await this.req("/auth/providers", reg.cookie)).status, 200);
      const again = await this.login("gone@x.com", reg.cookie);
      assert.strictEqual(again.status, 200);
      assert.notStrictEqual(this.claims(again.cookie).sub, this.claims(reg.cookie).sub);
      assert.ok(await this.logged(again.cookie));
      assert.strictEqual(await this.logged(reg.cookie), false);
    } finally {
      manager.sessionModel = undefined;
    }
  }

  @test
  async loginReplacesTheSession() {
    const reg = await this.register("f@x.com");
    const again = await this.login("f@x.com", reg.cookie);
    assert.strictEqual(again.status, 200);
    assert.notStrictEqual(this.claims(again.cookie).sid, this.claims(reg.cookie).sid);
    assert.ok(await this.logged(again.cookie));
    assert.strictEqual(await this.logged(reg.cookie), false);
  }

  @test
  async enablingMfaEndsTheOtherSessions() {
    const reg = await this.register("g@x.com");
    const other = await this.login("g@x.com");
    const uid = reg.body.user.uuid;
    const enroll = await this.req(`/users/${uid}/mfa.enroll`, reg.cookie, { method: "totp" });
    assert.strictEqual(enroll.status, 200);
    const code = hotp(enroll.body.secret, totpStep(Date.now(), 30));
    const confirm = await this.req(`/users/${uid}/mfa.confirm`, enroll.cookie, { method: "totp", code });
    assert.strictEqual(confirm.status, 200);
    // The session that proved the factor goes on, under a new identifier
    assert.ok(await this.logged(confirm.cookie));
    assert.strictEqual(this.claims(confirm.cookie).mfa, "verified");
    assert.notStrictEqual(this.claims(confirm.cookie).sid, this.claims(reg.cookie).sid);
    // Sessions opened before the factor existed are over, the previous cookie of this browser included
    assert.strictEqual(await this.logged(other.cookie), false);
    assert.strictEqual(await this.logged(reg.cookie), false);
  }

  @test
  async passwordChangeAndRecoveryEndTheOtherSessions() {
    const reg = await this.register("h@x.com");
    const other = await this.login("h@x.com");
    const change = await this.req("/auth/password/change", reg.cookie, { current: "longenough", next: "evenlonger1" });
    assert.strictEqual(change.status, 204);
    assert.ok(await this.logged(change.cookie));
    assert.strictEqual(await this.logged(other.cookie), false);

    const third = await this.login("h@x.com", undefined, "evenlonger1");
    assert.ok(await this.logged(third.cookie));
    this.mailer.sent = [];
    assert.strictEqual((await this.req("/auth/password/recovery", undefined, { email: "h@x.com" })).status, 204);
    await (useService("emailAuth" as any) as any).flushMails();
    const token = new URL(this.mailer.sent[0].replacements.url, this.base).searchParams.get("token");
    const recover = await this.req("/auth/password/recover", undefined, { token, password: "anotherone2" });
    assert.ok(recover.status < 300, `${recover.status}`);
    assert.strictEqual(await this.logged(third.cookie), false);
    assert.strictEqual(await this.logged(change.cookie), false);
  }
}
