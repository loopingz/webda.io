import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Script } from "node:vm";
import { useCrypto, useService } from "@webda/core";
import {
  type Browser,
  OAuthTest,
  query,
  registerTestOperations,
  unregisterTestOperations,
  WEB_CALLBACK
} from "./test/oauthtest.js";
import { parsePrompt } from "./prompt.js";
import { PENDING_CONTEXT } from "./pending.js";

const HOUR = 3600_000;
const CONSENT = "http://test.webda.io/oauth/consent";
const LOGIN = `/login?redirect=${encodeURIComponent(CONSENT)}&prompt=login`;

/** What the `prompt` and `max_age` of a request ask of the user */
@suite
class PromptTest extends OAuthTest {
  /** Browser of a user who logged in an hour ago and whose consent is remembered */
  user: Browser;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    this.user = await this.browser();
    await this.login(this.user, "u1");
    await this.ask({ prompt: "consent" });
    await this.decide(true);
    this.age(HOUR);
  }

  /** @override */
  async afterEach() {
    unregisterTestOperations();
    await super.afterEach();
  }

  /**
   * Send an authorization request a remembered consent answers
   * @param extra - parameters to add or override
   * @param browser - browser
   * @returns where the browser goes
   */
  async ask(extra: Record<string, string | undefined>, browser: Browser = this.user): Promise<string> {
    const res = await this.authorize(browser, { redirect_uri: WEB_CALLBACK, scope: "Task.Get", ...extra });
    assert.strictEqual(res.status, 302, res.text);
    return res.headers.Location;
  }

  /**
   * Accept the pending request
   * @param remember - remember the consent
   * @returns the query of the redirection to the client
   */
  async decide(remember: boolean = false): Promise<Record<string, string>> {
    const { csrf } = await this.op(this.user, "OAuth.Consent.Get");
    const decision = { allow: true, operations: ["Task.Get"], csrf, remember };
    return query((await this.op(this.user, "OAuth.Consent.Decide", decision)).redirect);
  }

  /**
   * Set the age of the login of the user
   * @param ms - age
   */
  age(ms: number): void {
    this.user.ctx.getSession().authAt = Date.now() - ms;
  }

  @test
  async theConsentIsRememberedWithoutPrompt() {
    assert.ok(query(await this.ask({})).code);
    assert.ok(query(await this.ask({ prompt: "none" })).code);
    assert.ok(query(await this.ask({ prompt: "", max_age: "" })).code);
  }

  @test
  async consentIsAskedAnywhereInTheList() {
    assert.strictEqual(await this.ask({ prompt: "consent" }), CONSENT);
    assert.strictEqual(await this.ask({ prompt: " consent  consent" }), CONSENT);
    for (const prompt of ["login consent", "consent login", "consent select_account"]) {
      assert.strictEqual(await this.ask({ prompt }), LOGIN, prompt);
    }
  }

  @test
  async whatIsNotImplementedIsRefused() {
    const refused: Record<string, string>[] = [
      { prompt: "none login" },
      { prompt: "consent none" },
      { prompt: "bogus" },
      { prompt: "login create" },
      { prompt: "Login" },
      { max_age: "-1" },
      { max_age: "1.5" },
      { max_age: "soon" }
    ];
    for (const extra of refused) {
      const answer = query(await this.ask(extra));
      assert.strictEqual(answer.error, "invalid_request", JSON.stringify(extra));
      assert.strictEqual(answer.code, undefined);
    }
    // One of the values would be ignored
    for (const repeated of ["prompt=login&prompt=consent", "max_age=0&max_age=60"]) {
      assert.throws(() => parsePrompt(new URLSearchParams(repeated), 0), /Repeated/);
    }
    const metadata = await this.get(this.user, "/.well-known/oauth-authorization-server");
    assert.deepStrictEqual(metadata.body.prompt_values_supported, ["none", "login", "consent", "select_account"]);
  }

  @test
  async aNewLoginIsAskedAndCheckedWhenTheRequestIsAccepted() {
    for (const extra of [{ prompt: "login" }, { prompt: "select_account" }, { max_age: "0" }, { max_age: "600" }]) {
      const reason = JSON.stringify(extra);
      this.age(HOUR);
      assert.strictEqual(await this.ask(extra as any), LOGIN, reason);
      // The login page sends the user back without a new login: the request is not answered, and nothing loops
      const page = await this.get(this.user, "/oauth/consent");
      assert.strictEqual(page.status, 200);
      await assert.rejects(() => this.op(this.user, "OAuth.Consent.Get"), /401 Reauthentication required/, reason);
      const { csrf } = await useCrypto().decrypt(this.user.jar["webda_oauth_pending"], PENDING_CONTEXT);
      const decision = { allow: true, operations: ["Task.Get"], csrf };
      await assert.rejects(() => this.op(this.user, "OAuth.Consent.Decide", decision), /401 Reauth/, reason);
      // A session whose login has no known time is not a new login
      delete this.user.ctx.getSession().authAt;
      await assert.rejects(() => this.op(this.user, "OAuth.Consent.Get"), /401 Reauthentication required/, reason);
      await this.login(this.user, "u1");
      assert.ok((await this.decide()).code, reason);
    }
  }

  @test
  async aLoginThatBecomesOldBeforeTheDecisionIsRefused() {
    await this.ask({ prompt: "login" });
    await this.login(this.user, "u1");
    const { csrf } = await this.op(this.user, "OAuth.Consent.Get");
    // The browser is back to its earlier session
    this.age(HOUR);
    const decision = { allow: true, operations: ["Task.Get"], csrf };
    await assert.rejects(() => this.op(this.user, "OAuth.Consent.Decide", decision), /401 Reauthentication required/);
  }

  @test
  async aRecentLoginAnswersMaxAge() {
    this.age(60_000);
    assert.ok(query(await this.ask({ max_age: "600" })).code);
    assert.ok(query(await this.ask({ max_age: "600", prompt: "none" })).code);
    // Whatever its age for a login asked explicitly
    assert.strictEqual(await this.ask({ prompt: "login", max_age: "600" }), LOGIN);
    // The time to read the consent page is not counted
    assert.strictEqual(await this.ask({ max_age: "600", prompt: "consent" }), CONSENT);
    assert.ok((await this.decide()).code);
  }

  @test
  async noLoginIsAskedWithPromptNone() {
    assert.strictEqual(query(await this.ask({ prompt: "none", max_age: "600" })).error, "login_required");
  }

  @test
  async anotherUserMayLogIn() {
    await this.ask({ prompt: "select_account" });
    await assert.rejects(() => this.op(this.user, "OAuth.Consent.Get"), /401/);
    await this.login(this.user, "u2");
    assert.strictEqual((await this.op(this.user, "OAuth.Consent.Get")).user.id, "u2");
    // The consent u1 gave is not theirs: the page is shown, and the tokens are the ones of u2
    const { code } = await this.decide();
    const res = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: this.user.verifier,
      client_id: "app",
      redirect_uri: WEB_CALLBACK
    });
    const claims: any = await useService("TokenService").verifyAccess(res.body.access_token);
    assert.strictEqual(claims.sub, "u2");
    assert.strictEqual(await this.ask({}), CONSENT);
  }

  @test
  async theTokensCarryTheTimeOfTheLogin() {
    this.age(HOUR);
    const { authAt } = this.user.ctx.getSession();
    const code = query(await this.ask({ scope: "Task.Get" })).code;
    const res = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: this.user.verifier,
      client_id: "app",
      redirect_uri: WEB_CALLBACK
    });
    const claims: any = await useService("TokenService").verifyAccess(res.body.access_token);
    assert.strictEqual(claims.auth_time, Math.floor(authAt! / 1000));
  }

  @test
  async aPendingRequestWithAMalformedLimitIsIgnored() {
    await this.ask({ prompt: "consent" });
    const pending = await useCrypto().decrypt(this.user.jar["webda_oauth_pending"], PENDING_CONTEXT);
    this.user.jar["webda_oauth_pending"] = await useCrypto().encrypt(
      { ...pending, requireAuthAfter: "never" },
      PENDING_CONTEXT
    );
    await assert.rejects(() => this.op(this.user, "OAuth.Consent.Get"), /400 No pending authorization request/);
  }

  @test
  async theConsentPageLeadsToTheLogin() {
    const { text } = await this.get(this.user, "/oauth/consent");
    assert.ok(text.includes(`data-login="${LOGIN.replace("&", "&amp;")}"`), text.slice(-400));
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(text)![1];
    // It parses, and leaves the user the choice to go to the login page
    assert.ok(new Script(script));
    assert.match(script, /REAUTHENTICATION_REQUIRED/);
    assert.match(script, /link\.href = app\.dataset\.login/);
  }
}
