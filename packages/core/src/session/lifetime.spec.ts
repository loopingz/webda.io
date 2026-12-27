import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Session } from "./session.js";
import { CookieOptions } from "./cookie.js";
import { CookieSessionParameters, SessionManager } from "./manager.model.js";
import { WebdaApplicationTest } from "../test/application.js";
import { useService } from "../core/hooks.js";
import { useCrypto } from "../services/cryptoservice.service.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";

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

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.configured = this.manager().getParameters().cookie;
    this.manager().getParameters().cookie = new CookieOptions({});
  }

  /** @override */
  async afterEach() {
    this.restoreClock?.();
    this.restoreClock = undefined;
    this.manager().sessionModel = undefined;
    this.manager().getParameters().cookie = this.configured;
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
   * @returns the saved session, the cookie value to send next and its Set-Cookie header
   */
  async request(
    cookie?: string,
    use: (session: Session) => Session | void = () => {},
    protocol: "http" | "https" = "http"
  ): Promise<{ session: Session; cookie: string; header: string }> {
    const ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/", protocol));
    if (cookie) {
      ctx.getHttpContext().cookies = { webda: cookie };
    }
    const loaded = await this.manager().load(ctx);
    const session = use(loaded) ?? loaded;
    await this.manager().save(ctx, session);
    return {
      session,
      cookie: ctx.getResponseCookies().webda.value,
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
    const anonymous = await this.request();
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
    assert.strictEqual(this.manager().getSessionTtl(), 3600);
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
    assert.ok(long.header.includes("Max-Age=2592000"));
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
    const forged = await useCrypto().jwtSign(content);
    this.elapse(2 * DAY);
    assert.ok(!(await this.load(forged)).isLogged());
  }

  @test
  async cookieOfAnEarlierVersion() {
    const legacy = { userId: "u1", identUsed: "a@b.c:email", mfa: "none", amr: ["pwd"] };
    // No expiry and no identifier: accepted while it is younger than the idle lifetime, then given both
    const cookie = await useCrypto().jwtSign(legacy);
    const next = await this.request(cookie);
    assert.ok(next.session.isLogged());
    assert.ok(next.session.sid);
    assert.ok(next.session.authAt);
    assert.ok(this.claims(next.cookie).exp);
    const old = await useCrypto().jwtSign({ ...legacy, iat: Math.floor((Date.now() - 8 * DAY) / 1000) });
    assert.ok(!(await this.load(old)).isLogged());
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
    assert.ok(entry.expiresAt >= Date.now() + 7 * DAY - 5000);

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
    assert.ok(entry.expiresAt >= Date.now() + 7 * DAY - 5000);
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
}
