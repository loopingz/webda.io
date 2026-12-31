import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Ident, runAsSystem, UnknownStoredTypeError, useCore, useService } from "@webda/core";
import { vi } from "vitest";
import { EmailPasswordParameters } from "./emailpassword.service.js";
import { signEmailToken } from "./tokens.js";
import { EmailTest } from "../test/emailtest.js";

const rejectsWith = (fn: () => Promise<unknown>, code: string) => assert.rejects(fn, (err: any) => err.code === code);

@suite
class RecoveryTest extends EmailTest {
  @test
  defaultsForPartialConfiguration() {
    const params = new EmailPasswordParameters().load({
      password: { policy: null },
      throttle: { resendDelay: 0, lockout: null }
    });
    assert.strictEqual(params.password.policy, ".{8,}");
    assert.deepStrictEqual(params.throttle, { resendDelay: 0, failedBeforeDelay: 3, lockout: 900000 });
  }

  @test
  async recoveryRequiresSubject() {
    const token = await this.inContext(await this.ctx(), () => signEmailToken("recover", { email: "missing@x.com" }));
    await rejectsWith(() => this.op("Auth.Password.Recover", { token, password: "newpassword" }), "TOKEN_INVALID");
  }

  async beforeEach() {
    await super.beforeEach();
    this.email.getParameters().redirects = {
      verified: "https://app/ok",
      failure: "https://app/ko",
      register: "https://app/reg",
      confirm: "https://app/confirm",
      recover: "https://app/recover"
    };
  }

  /** Wait for the mails sent without being awaited */
  async flush() {
    await this.email.flushMails();
  }

  /** Call the GET route with a token and the session of ctx, return the redirect */
  async redirectOf(token: string, ctx?: any): Promise<string> {
    const c: any = Object.assign(ctx ?? (await this.ctx()), { parameter: () => token });
    await this.inContext(c, () => this.email.verifyRedirect(c));
    return c.getResponseHeaders().Location;
  }

  /**
   * Round trip a session through the cookie session manager, as the next request would see it
   * @param ctx - context holding the session
   * @returns the session loaded from the cookie
   */
  async reload(ctx: any): Promise<any> {
    const manager: any = useService("SessionManager" as any);
    const out = await this.newContext<any>();
    await manager.save(out, ctx.getSession());
    // SecureCookie.save is not awaited by save()
    await new Promise(resolve => setTimeout(resolve, 20));
    const next = await this.newContext<any>();
    const sent: any = out.getResponseCookies();
    next.getHttpContext().cookies = {};
    for (const name of Object.keys(sent)) next.getHttpContext().cookies[name] = sent[name].value;
    return manager.load(next);
  }

  /**
   * @param accessToken - access token
   * @returns the session loaded from the Bearer token
   */
  async bearer(accessToken: string): Promise<any> {
    const next = await this.newContext<any>();
    next.getHttpContext().headers["authorization"] = `Bearer ${accessToken}`;
    return (useService("SessionManager" as any) as any).load(next);
  }

  @test
  async recoveryEndsSessions() {
    const ctx = await this.ctx();
    const login: any = await this.op("Auth.Email.Register", { email: "se@x.com", password: "longenough" }, ctx);
    assert.ok((await this.reload(ctx)).isLogged());
    assert.ok((await this.bearer(login.accessToken)).isLogged());
    await this.op("Auth.Password.StartRecovery", { email: "se@x.com" });
    await this.flush();
    // changedAt must be strictly after authAt
    await new Promise(resolve => setTimeout(resolve, 5));
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "brandnewpass" });
    assert.ok(!(await this.reload(ctx)).isLogged());
    assert.ok(!(await this.bearer(login.accessToken)).isLogged());
  }

  @test
  async changePasswordEndsOtherSessions() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "cs@x.com", password: "longenough" }, ctx);
    const other = await this.ctx();
    await this.op("Auth.Email.Login", { email: "cs@x.com", password: "longenough" }, other);
    await new Promise(resolve => setTimeout(resolve, 5));
    await this.op("Auth.Password.Change", { current: "longenough", next: "brandnewpass" }, ctx);
    assert.ok(!(await this.reload(other)).isLogged());
    // The session that changed the password stays logged in
    assert.ok((await this.reload(ctx)).isLogged());
  }

  /** Call the GET recover route with a token, return the redirect */
  async recoverRedirectOf(token: string): Promise<string> {
    const c: any = Object.assign(await this.ctx(), { parameter: () => token });
    await this.inContext(c, () => (this.email as any).recoverRedirect(c));
    return c.getResponseHeaders().Location;
  }

  /**
   * An ident the application cannot read: nothing changes, and a logged out caller is not told that it exists
   */
  @test
  async identOfAnUnknownType() {
    await this.op("Auth.Email.Register", { email: "ut@x.com", password: "longenough" });
    await this.op("Auth.Password.StartRecovery", { email: "ut@x.com" });
    await this.flush();
    const token = this.tokenOf(this.lastMailUrl());
    this.mailer.sent = [];
    const email: any = this.email;
    const logs: any[][] = [];
    email.log = (...args: any[]) => logs.push(args);
    email.getIdent = async () => {
      throw new UnknownStoredTypeError("ut@x.com:email", "Gone/Ident");
    };
    try {
      await rejectsWith(
        () => this.op("Auth.Password.Recover", { token, password: "brandnewpass" }),
        "UNKNOWN_STORED_TYPE"
      );
      await this.op("Auth.Password.StartRecovery", { email: "ut@x.com" });
      await this.op("Auth.Email.StartVerification", { email: "ut@x.com" });
      assert.strictEqual(logs.length, 2);
      for (const [level, message] of logs) {
        assert.strictEqual(level, "ERROR");
        assert.match(message, /Gone\/Ident/);
        assert.ok(!message.includes("ut@x.com"));
      }
      email.getIdent = async () => {
        throw new Error("Unavailable");
      };
      await assert.rejects(() => this.op("Auth.Password.StartRecovery", { email: "ut@x.com" }), /Unavailable/);
    } finally {
      delete email.getIdent;
      delete email.log;
    }
    await this.flush();
    assert.strictEqual(this.mailer.sent.length, 0);
    // The password is the same one, and the link still works
    await this.op("Auth.Email.Login", { email: "ut@x.com", password: "longenough" }, await this.ctx());
    await this.op("Auth.Password.Recover", { token, password: "brandnewpass" });
  }

  @test
  async recoverLinkRedirects() {
    await this.op("Auth.Email.Register", { email: "rl@x.com", password: "longenough" });
    await this.op("Auth.Password.StartRecovery", { email: "rl@x.com" });
    await this.flush();
    const url = this.lastMailUrl();
    assert.ok(url.includes("/recover?token="));
    const token = this.tokenOf(url);
    // The address was never verified: the page is told that the account will be reset
    const page = `https://app/recover?token=${encodeURIComponent(token)}&reset=true`;
    assert.strictEqual(await this.recoverRedirectOf(token), page);
    // The link is not consumed
    assert.strictEqual(await this.recoverRedirectOf(token), page);
    await this.op("Auth.Password.Recover", { token, password: "brandnewpass" });
    // Invalid tokens go to the failure page, never throw
    assert.strictEqual(await this.recoverRedirectOf("bad"), "https://app/ko?reason=TOKEN_INVALID");
    assert.strictEqual(await this.recoverRedirectOf(undefined), "https://app/ko?reason=TOKEN_INVALID");
  }

  @test
  async redirectsAreRequired() {
    const { EmailPasswordProvider, EmailPasswordParameters } = await import("./emailpassword.service.js");
    const make = (params: any) =>
      new EmailPasswordProvider(
        "check",
        new EmailPasswordParameters().load({ mailer: "DefinedMailer", baseUrl: "https://api.test", ...params })
      );
    const all = { failure: "/ko", recover: "/rec", verified: "/ok", register: "/reg" };
    await make({ redirects: all }).init();
    await make({ verification: "none", redirects: { failure: "/ko", recover: "/rec" } }).init();
    for (const key of Object.keys(all)) {
      const redirects: any = { ...all };
      delete redirects[key];
      await assert.rejects(() => make({ redirects }).init(), new RegExp(`redirects\\.${key}`));
    }
    await assert.rejects(() => make({}).init(), /redirects\.failure/);
    await assert.rejects(() => make({ mailer: "MissingMailer", redirects: all }).init(), /requires a Mailer service/);
    this.email.getParameters().password.verifier = "DefinedMailer";
    try {
      this.email.resolve();
      const core: any = useCore();
      const mailer: any = core.getService("DefinedMailer");
      mailer.validate = async () => true;
      const u = new (this.auth.getUserModel())();
      await (u as any).password.set("custompass");
    } finally {
      delete this.email.getParameters().password.verifier;
      this.email.resolve();
    }
  }

  @test
  async verifyAfterRegistration() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "a@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    assert.strictEqual(((await this.op("Auth.Email.Verify", { token }, ctx)) as any).status, "verified");
    assert.ok((await Ident.ref(Ident.key("a@x.com", "email")).get()).isVerified());
    assert.strictEqual(((await this.op("Auth.Email.Verify", { token }, ctx)) as any).status, "verified");
  }

  @test
  async addEmailToAccount() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "main@x.com", password: "longenough" }, ctx);
    this.mailer.sent = [];
    await this.op("Auth.Email.StartVerification", { email: "second@x.com" }, ctx);
    // Unowned until the link is used by the same session
    let ident = await Ident.ref(Ident.key("second@x.com", "email")).get();
    assert.ok(!ident.getUser());
    assert.ok(!ident.isVerified());
    await rejectsWith(() => this.op("Auth.Email.StartVerification", { email: "second@x.com" }, ctx), "THROTTLED");
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    ident = await Ident.ref(Ident.key("second@x.com", "email")).get();
    assert.ok(ident.isVerified());
    assert.strictEqual(ident.getUser().toString(), ctx.getCurrentUserId());
    await rejectsWith(
      () => this.op("Auth.Email.StartVerification", { email: "second@x.com" }, ctx),
      "PRECONDITION_FAILED"
    );
  }

  @test
  async emailOwnedByOther() {
    await this.op("Auth.Email.Register", { email: "taken@x.com", password: "longenough" });
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "me@x.com", password: "longenough" }, ctx);
    // Held without proof: the link is sent, nothing changes before it is followed
    this.mailer.sent = [];
    await this.op("Auth.Email.StartVerification", { email: "taken@x.com" }, ctx);
    assert.strictEqual(this.mailer.sent.length, 1);
    const ident = Ident.ref(Ident.key("taken@x.com", "email"));
    assert.notStrictEqual((await ident.get()).getUser().toString(), ctx.getCurrentUserId());
    // Proven by its holder: refused
    await runAsSystem(() => ident.patch({ verifiedAt: new Date(), _lastSentAt: 0, _lastVerifySentAt: 0 } as any));
    await rejectsWith(
      () => this.op("Auth.Email.StartVerification", { email: "taken@x.com" }, ctx),
      "IDENT_LINKED_ELSEWHERE"
    );
  }

  @test
  async verifyOwnership() {
    const { signEmailToken } = await import("./tokens.js");
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "own@x.com", password: "longenough" }, ctx);
    const me = ctx.getCurrentUserId();
    // Different sub on an owned ident: refused, nothing verified
    const other = await signEmailToken("verify", { email: "own@x.com", sub: "someone-else" });
    await rejectsWith(() => this.op("Auth.Email.Verify", { token: other }, ctx), "IDENT_LINKED_ELSEWHERE");
    // No sub on an owned ident: refused
    const nosub = await signEmailToken("verify", { email: "own@x.com" });
    await rejectsWith(() => this.op("Auth.Email.Verify", { token: nosub }, ctx), "IDENT_LINKED_ELSEWHERE");
    assert.ok(!(await Ident.ref(Ident.key("own@x.com", "email")).get()).isVerified());
    // Unowned ident and a matching session: the sub becomes the owner
    const Model = this.auth.getIdentModel();
    const free = new Model({ ...Ident.key("free@x.com", "email"), email: "free@x.com" } as any);
    await runAsSystem(() => free.getRepository().create(free));
    const mine = await signEmailToken("verify", { email: "free@x.com", sub: me });
    await this.op("Auth.Email.Verify", { token: mine }, ctx);
    const ident = await Ident.ref(Ident.key("free@x.com", "email")).get();
    assert.ok(ident.isVerified());
    assert.strictEqual(ident.getUser().toString(), me);
    // The ident may be gone since the mail was sent: the proof adds the address
    const missingTok = await signEmailToken("verify", { email: "missing-ident@x.com", sub: me });
    await this.op("Auth.Email.Verify", { token: missingTok }, ctx);
    const added = await Ident.ref(Ident.key("missing-ident@x.com", "email")).get();
    assert.ok(added.isVerified());
    assert.strictEqual(added.getUser().toString(), me);
    // Ident proven by someone else: IdentLinkedElsewhere even with a matching token sub
    const ownedByOther = new Model({
      ...Ident.key("other-owned@x.com", "email"),
      email: "other-owned@x.com",
      _user: "other-u",
      verifiedAt: new Date()
    } as any);
    await runAsSystem(() => ownedByOther.getRepository().create(ownedByOther));
    const mismatchTok = await signEmailToken("verify", { email: "other-owned@x.com", sub: me });
    await rejectsWith(() => this.op("Auth.Email.Verify", { token: mismatchTok }, ctx), "IDENT_LINKED_ELSEWHERE");
    // Ident held without proof by a user that no longer exists: it goes to the user proving it
    const dangling = new Model({
      ...Ident.key("dangling@x.com", "email"),
      email: "dangling@x.com",
      _user: "deleted-u"
    } as any);
    await runAsSystem(() => dangling.getRepository().create(dangling));
    const danglingTok = await signEmailToken("verify", { email: "dangling@x.com", sub: me });
    await this.op("Auth.Email.Verify", { token: danglingTok }, ctx);
    assert.strictEqual((await Ident.ref(Ident.key("dangling@x.com", "email")).get()).getUser().toString(), me);
  }

  @test
  async squatterChain() {
    // A registers the victim's email (after mode) and the link reaches the victim
    const ctxA = await this.ctx();
    await this.op("Auth.Email.Register", { email: "victim@x.com", password: "longenough" }, ctxA);
    const token = this.tokenOf(this.lastMailUrl());
    const a = ctxA.getCurrentUserId();
    // Victim logged out
    await rejectsWith(() => this.op("Auth.Email.Verify", { token }), "UNAUTHORIZED");
    // Victim logged in as someone else
    const victim = await this.ctx();
    await this.op("Auth.Email.Register", { email: "real@x.com", password: "longenough" }, victim);
    await rejectsWith(() => this.op("Auth.Email.Verify", { token }, victim), "IDENT_LINKED_ELSEWHERE");
    assert.ok(!(await Ident.ref(Ident.key("victim@x.com", "email")).get()).isVerified());
    // The victim's later verified OAuth login must not land in A's account
    const ctxO = await this.ctx();
    const res: any = await this.inContext(ctxO, () =>
      this.auth.complete({
        provider: "google",
        providerUid: "victim-google",
        email: "victim@x.com",
        emailVerified: true,
        amr: ["oauth"]
      } as any)
    );
    const g = await Ident.ref(Ident.key("victim-google", "google")).get();
    assert.notStrictEqual(g.getUser().toString(), a);
    assert.notStrictEqual(res.user?.uuid, a);
  }

  @test
  async verifyRedirectNeedsSession() {
    const ctxA = await this.ctx();
    await this.op("Auth.Email.Register", { email: "rd@x.com", password: "longenough" }, ctxA);
    const token = this.tokenOf(this.lastMailUrl());
    // No session (mail scanner): nothing changes
    assert.strictEqual(
      await this.redirectOf(token),
      `https://app/confirm?reason=LOGIN_REQUIRED&token=${encodeURIComponent(token)}`
    );
    assert.ok(!(await Ident.ref(Ident.key("rd@x.com", "email")).get()).isVerified());
    // Another user: nothing changes either
    const other = await this.ctx();
    await this.op("Auth.Email.Register", { email: "other@x.com", password: "longenough" }, other);
    assert.ok((await this.redirectOf(token, other)).startsWith("https://app/confirm?reason=LOGIN_REQUIRED"));
    assert.ok(!(await Ident.ref(Ident.key("rd@x.com", "email")).get()).isVerified());
    // The owner's session verifies
    assert.strictEqual(
      await this.redirectOf(token, ctxA),
      "https://app/ok?validation=email&identities=1&secondFactors=0"
    );
    assert.ok((await Ident.ref(Ident.key("rd@x.com", "email")).get()).isVerified());
  }

  @test
  async verifyRedirectFailureAndRegister() {
    assert.strictEqual(await this.redirectOf("bad"), "https://app/ko?reason=TOKEN_INVALID");
    this.email.getParameters().verification = "before";
    await this.op("Auth.Email.Register", { email: "pre@x.com", password: "longenough" });
    await this.flush();
    const token = this.tokenOf(this.lastMailUrl());
    assert.strictEqual(
      await this.redirectOf(token),
      `https://app/reg?token=${encodeURIComponent(token)}&email=${encodeURIComponent("pre@x.com")}`
    );
  }

  @test
  async startVerificationLoggedOutIsUniform() {
    // verified + owned
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "v@x.com", password: "longenough" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    // owned, unverified
    await this.op("Auth.Email.Register", { email: "o@x.com", password: "longenough" });
    // unowned
    const Model = this.auth.getIdentModel();
    const free = new Model({ ...Ident.key("u@x.com", "email"), email: "u@x.com" } as any);
    await runAsSystem(() => free.getRepository().create(free));
    this.mailer.sent = [];
    for (const email of ["v@x.com", "o@x.com", "u@x.com", "unknown@x.com"]) {
      assert.strictEqual(await this.op("Auth.Email.StartVerification", { email }), undefined);
    }
    await this.flush();
    // Only the address someone proved gets nothing: an unproven holder does not keep the owner from registering
    assert.deepStrictEqual(this.mailer.sent.map((m: any) => m.to).sort(), ["o@x.com", "u@x.com", "unknown@x.com"]);
    // Resend is silently throttled
    await this.op("Auth.Email.StartVerification", { email: "unknown@x.com" });
    await this.flush();
    assert.strictEqual(this.mailer.sent.length, 3);
  }

  @test
  async recoveryFlow() {
    await this.op("Auth.Email.Register", { email: "r@x.com", password: "longenough" });
    const login = await this.op("Auth.Email.Login", { email: "r@x.com", password: "longenough" });
    this.mailer.sent = [];
    assert.strictEqual(await this.op("Auth.Password.StartRecovery", { email: "r@x.com" }), undefined);
    await this.flush();
    assert.strictEqual(this.mailer.sent[0].template, "EMAIL_RECOVERY");
    const token = this.tokenOf(this.lastMailUrl());
    const ctx = await this.ctx();
    await this.op("Auth.Password.Recover", { token, password: "brandnewpass" }, ctx);
    assert.ok(!ctx.getSession().isLogged());
    assert.ok((await Ident.ref(Ident.key("r@x.com", "email")).get()).isVerified());
    await rejectsWith(() => this.op("Auth.Password.Recover", { token, password: "anotherpass" }), "TOKEN_INVALID");
    await rejectsWith(() => this.op("Auth.Refresh", { refreshToken: login.refreshToken }), "TOKEN_INVALID");
    await rejectsWith(
      () => this.op("Auth.Email.Login", { email: "r@x.com", password: "longenough" }),
      "INVALID_CREDENTIALS"
    );
    assert.strictEqual(
      (await this.op("Auth.Email.Login", { email: "r@x.com", password: "brandnewpass" })).status,
      "ok"
    );
  }

  @test
  async recoveryResetsLoginAttempts() {
    await this.op("Auth.Email.Register", { email: "lk@x.com", password: "longenough" });
    for (let i = 0; i < 4; i++) {
      await assert.rejects(() => this.op("Auth.Email.Login", { email: "lk@x.com", password: "wrongwrong" }));
    }
    await rejectsWith(() => this.op("Auth.Email.Login", { email: "lk@x.com", password: "longenough" }), "THROTTLED");
    await this.op("Auth.Password.StartRecovery", { email: "lk@x.com" });
    await this.flush();
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "brandnewpass" });
    assert.strictEqual(await this.attemptsOn("lk@x.com"), 0);
    assert.strictEqual(
      (await this.op("Auth.Email.Login", { email: "lk@x.com", password: "brandnewpass" })).status,
      "ok"
    );
  }

  @test
  async recoverRequiresTokenService() {
    await this.op("Auth.Email.Register", { email: "ts@x.com", password: "longenough" });
    await this.op("Auth.Password.StartRecovery", { email: "ts@x.com" });
    await this.flush();
    const token = this.tokenOf(this.lastMailUrl());
    const core: any = useCore();
    const original = core.getService.bind(core);
    const spy = vi
      .spyOn(core, "getService")
      .mockImplementation((name: any) => (name === "TokenService" ? undefined : original(name)));
    try {
      await assert.rejects(() => this.op("Auth.Password.Recover", { token, password: "brandnewpass" }), /TokenService/);
    } finally {
      spy.mockRestore();
    }
    // Nothing changed: the old password still works, the link is still usable
    assert.strictEqual((await this.op("Auth.Email.Login", { email: "ts@x.com", password: "longenough" })).status, "ok");
    await this.op("Auth.Password.Recover", { token, password: "brandnewpass" });
  }

  @test
  async recoveryLinkNeverOutlivedByItsThrottle() {
    const email = "again@x.com";
    await this.op("Auth.Email.Register", { email, password: "longenough" });
    await this.flush();
    this.mailer.sent = [];
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    // Read before any of the concurrent requests writes
    const provider: any = this.email;
    const getIdent = provider.getIdent.bind(provider);
    provider.getIdent = async (address: string) => {
      const ident = await getIdent(address);
      await new Promise(resolve => setTimeout(resolve, 20));
      return ident;
    };
    const mailsAt = async (minutes: number) => {
      clock.mockReturnValue(start + minutes * 60000);
      const ask = () => this.op("Auth.Password.StartRecovery", { email });
      assert.deepStrictEqual(await Promise.all([ask(), ask(), ask()]), [undefined, undefined, undefined]);
      await this.flush();
      return this.mailer.sent.splice(0).length;
    };
    const { throttle } = this.email.getParameters();
    try {
      assert.strictEqual(await mailsAt(1), 1);
      // The link still works: no other mail
      assert.strictEqual(await mailsAt(60), 0);
      // It is dead, long before the 4 hours of the other mails
      assert.strictEqual(throttle.resendDelay, 14400000);
      assert.strictEqual(await mailsAt(62), 1);
      assert.strictEqual(await mailsAt(121), 0);
      // A shorter delay is kept
      throttle.resendDelay = 60000;
      assert.strictEqual(await mailsAt(124), 1);
      // A store that fails is not a concurrent request
      const ident = await getIdent(email);
      const ref = ident.ref();
      ident.ref = () => ref;
      ref.patch = async () => assert.fail("store unavailable");
      provider.getIdent = async () => ident;
      clock.mockReturnValue(start + 200 * 60000);
      await assert.rejects(() => this.op("Auth.Password.StartRecovery", { email }), /store unavailable/);
    } finally {
      throttle.resendDelay = 14400000;
      delete provider.getIdent;
      clock.mockRestore();
    }
  }

  @test
  async simultaneousRequestsSendOneMail() {
    const provider: any = this.email;
    provider.getParameters().verification = "after";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "asker@x.com", password: "longenough" }, ctx);
    await this.op("Auth.Email.Register", { email: "held@x.com", password: "longenough" });
    await this.flush();
    this.mailer.sent = [];
    // Every request reads the ident before any of them writes it
    const getIdent = provider.getIdent.bind(provider);
    provider.getIdent = async (address: string) => {
      const ident = await getIdent(address);
      await new Promise(resolve => setTimeout(resolve, 20));
      return ident;
    };
    const send = this.mailer.send;
    let answered = 0;
    const burst = async (operation: string, email: string, caller?: any) => {
      answered = 0;
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () => this.op(operation, { email }, caller).finally(() => answered++))
      );
      await this.flush();
      return {
        mails: this.mailer.sent.splice(0).length,
        refused: results.filter(r => r.status === "rejected").map((r: any) => r.reason.code)
      };
    };
    const throttled = (length: number) => Array.from({ length }, () => "THROTTLED");
    try {
      for (const [operation, email, caller] of [
        // An address nobody has, then the one of an account, for a stranger and for a logged user
        ["Auth.Email.StartVerification", "new@x.com"],
        ["Auth.Email.StartVerification", "held@x.com"],
        ["Auth.Email.StartVerification", "added@x.com", ctx],
        ["Auth.Email.StartVerification", "asker@x.com", ctx],
        ["Auth.Password.StartRecovery", "held@x.com"]
      ] as [string, string, any?][]) {
        const label = `${operation} ${email}`;
        // The mail does not leave: the next request sends it
        let failures = 0;
        this.mailer.send = async () => {
          failures++;
          // It fails once the requests that send nothing are answered: one that is still deciding after the failure
          // is a next request, and may send the mail again
          while (answered < 12 - failures) await new Promise(resolve => setTimeout(resolve, 5));
          throw new Error("smtp down");
        };
        const failed = await burst(operation, email, caller);
        assert.strictEqual(failures, 1, label);
        assert.strictEqual(failed.refused.length, caller ? 12 : 0, label);
        this.mailer.send = send;
        assert.deepStrictEqual(
          await burst(operation, email, caller),
          { mails: 1, refused: caller ? throttled(11) : [] },
          label
        );
        assert.deepStrictEqual(
          await burst(operation, email, caller),
          { mails: 0, refused: caller ? throttled(12) : [] },
          label
        );
      }
    } finally {
      this.mailer.send = send;
      delete provider.getIdent;
    }
  }

  @test
  async closedRegistrationMailsNoRegisterLink() {
    const parameters = this.auth.getParameters();
    const start = () => this.op("Auth.Email.StartVerification", { email: "closed@x.com" });
    parameters.registration = false;
    const read = vi.spyOn(this.email as any, "getIdent");
    try {
      assert.strictEqual(await start(), undefined);
      await this.flush();
      assert.deepStrictEqual(this.mailer.sent, []);
      // Same answer for every address, known or not: none is looked up
      assert.strictEqual(read.mock.calls.length, 0);
      // A logged user still verifies an address
      const ctx = await this.ctx();
      parameters.registration = true;
      await this.op("Auth.Email.Register", { email: "open@x.com", password: "longenough" }, ctx);
      parameters.registration = false;
      await this.flush();
      this.mailer.sent = [];
      await this.op("Auth.Email.StartVerification", { email: "more@x.com" }, ctx);
      assert.strictEqual(this.mailer.sent.length, 1);
    } finally {
      parameters.registration = true;
      read.mockRestore();
    }
    // It did not count either
    this.mailer.sent = [];
    await start();
    await this.flush();
    assert.strictEqual(this.mailer.sent.length, 1);
  }

  @test
  async recoveryDoesNotLeak() {
    assert.strictEqual(await this.op("Auth.Password.StartRecovery", { email: "ghost@x.com" }), undefined);
    await this.flush();
    assert.strictEqual(this.mailer.sent.length, 0);
    await this.op("Auth.Email.Register", { email: "t@x.com", password: "longenough" });
    this.mailer.sent = [];
    await this.op("Auth.Password.StartRecovery", { email: "t@x.com" });
    await this.op("Auth.Password.StartRecovery", { email: "t@x.com" });
    await this.flush();
    assert.strictEqual(this.mailer.sent.length, 1);
  }

  @test
  async changePassword() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "c@x.com", password: "longenough" }, ctx);
    await rejectsWith(
      () => this.op("Auth.Password.Change", { current: "wrongwrong", next: "brandnewpass" }, ctx),
      "FORBIDDEN"
    );
    await this.op("Auth.Password.Change", { current: "longenough", next: "brandnewpass" }, ctx);
    assert.strictEqual(
      (await this.op("Auth.Email.Login", { email: "c@x.com", password: "brandnewpass" })).status,
      "ok"
    );
    await rejectsWith(
      () => this.op("Auth.Password.Change", { current: "brandnewpass", next: "yetanotherpass" }),
      "UNAUTHORIZED"
    );

    // The configured baseUrl is the origin of the links
    const baseUrl = this.email.getParameters().baseUrl;
    this.email.getParameters().baseUrl = "https://canonical.example.com";
    try {
      const link = this.email.buildLink("/recover", "tok123");
      assert.strictEqual(link, "https://canonical.example.com/auth/email/recover?token=tok123");
    } finally {
      this.email.getParameters().baseUrl = baseUrl;
    }

    // Repeated wrong current-password guesses in changePassword trigger throttling
    for (let i = 0; i < 3; i++) {
      await rejectsWith(
        () => this.op("Auth.Password.Change", { current: "wrongwrong", next: "yetanotherpass" }, ctx),
        "FORBIDDEN"
      );
    }
    await rejectsWith(
      () => this.op("Auth.Password.Change", { current: "brandnewpass", next: "yetanotherpass" }, ctx),
      "THROTTLED"
    );

    // prepareLink concurrent create error handling (lines 516-517), sendMailDetached error (line 534), flushMails (line 547), and missing user ref (lines 641, 674)
    const repo = Ident.getRepository();
    const origCreate = repo.create.bind(repo);
    repo.create = async () => {
      throw new Error("concurrent create");
    };
    try {
      await assert.rejects(
        () => this.op("Auth.Email.StartVerification", { email: "race-in@x.com" }, ctx),
        /concurrent create/
      );
      assert.strictEqual(await this.op("Auth.Email.StartVerification", { email: "race-out@x.com" }), undefined);
    } finally {
      repo.create = origCreate;
    }

    const origSend = this.mailer.send.bind(this.mailer);
    let resolveMail!: () => void;
    this.mailer.send = () =>
      new Promise<void>((_, reject) => {
        resolveMail = () => reject(Object.assign(new Error("mail boom"), { code: "SMTP_ERR" }));
      });
    try {
      (this.email as any).detachMail(
        "EMAIL_REGISTER",
        (this.email as any).sendMail("EMAIL_REGISTER", "err@x.com", "https://app/verify", "tok")
      );
      const flushPromise = this.email.flushMails();
      resolveMail();
      await flushPromise;
    } finally {
      this.mailer.send = origSend;
    }

    const UserModel = this.auth.getUserModel();
    const origRef = UserModel.ref.bind(UserModel);
    (UserModel as any).ref = () => ({
      get: () => Promise.reject(new Error("user read failed")),
      getForUpdate: () => Promise.reject(new Error("user read failed"))
    });
    try {
      assert.strictEqual(await this.op("Auth.Password.StartRecovery", { email: "c@x.com" }), undefined);
      const recoverTok = await signEmailToken("recover", { email: "c@x.com", sub: ctx.getCurrentUserId() });
      await rejectsWith(
        () => this.op("Auth.Password.Recover", { token: recoverTok, password: "validpassword" }),
        "TOKEN_INVALID"
      );
    } finally {
      (UserModel as any).ref = origRef;
    }
  }

  @test
  async mailFailureWithoutCodeIsLoggedByName() {
    const send = this.mailer.send.bind(this.mailer);
    this.mailer.send = async () => {
      throw new TypeError("smtp://user:secret@host refused");
    };
    const log = vi.spyOn(this.email as any, "log");
    try {
      // The answer does not depend on the mail
      assert.strictEqual(await this.op("Auth.Email.StartVerification", { email: "mf@x.com" }), undefined);
      await this.flush();
      assert.ok(
        log.mock.calls.some(
          c => c[0] === "ERROR" && c[1] === "Cannot send EMAIL_REGISTER mail" && c[2] === "TypeError"
        ),
        JSON.stringify(log.mock.calls)
      );
      assert.ok(!JSON.stringify(log.mock.calls).includes("secret"));
    } finally {
      log.mockRestore();
      this.mailer.send = send;
    }
  }

  @test
  async recoveryKeepsTheVerificationDateAndToleratesAMissingIdent() {
    const key = (email: string) => Ident.ref(Ident.key(email, "email"));
    // Already verified: the date is kept
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "kv@x.com", password: "longenough" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    const verifiedAt = new Date("2020-01-01T00:00:00.000Z");
    await runAsSystem(() => key("kv@x.com").patch({ verifiedAt } as any));
    await this.op("Auth.Password.StartRecovery", { email: "kv@x.com" });
    await this.flush();
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "brandnewpass" });
    assert.strictEqual(new Date((await key("kv@x.com").get()).verifiedAt).toISOString(), verifiedAt.toISOString());
    // The email was removed from the account since the mail was sent: the link recovers nothing
    await this.op("Auth.Email.Register", { email: "gone@x.com", password: "longenough" });
    await this.op("Auth.Password.StartRecovery", { email: "gone@x.com" });
    await this.flush();
    const token = this.tokenOf(this.lastMailUrl());
    const userId = (await key("gone@x.com").get()).getUser().toString();
    await runAsSystem(() => key("gone@x.com").delete());
    await rejectsWith(() => this.op("Auth.Password.Recover", { token, password: "brandnewpass" }), "TOKEN_INVALID");
    assert.ok(!(await key("gone@x.com").exists()));
    const user: any = await runAsSystem(() => this.auth.getUserModel().ref(userId).get());
    assert.ok(await user.password.verify("longenough"));
  }

  @test
  async verifyRedirectWithoutConfirmPageOrOnAnUnexpectedFailure() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "nc@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    const redirects = this.email.getParameters().redirects;
    const confirm = redirects.confirm;
    redirects.confirm = undefined;
    try {
      // Without a confirmation page the failure page asks to log in
      assert.strictEqual(
        await this.redirectOf(token),
        `https://app/ko?reason=LOGIN_REQUIRED&token=${encodeURIComponent(token)}`
      );
    } finally {
      redirects.confirm = confirm;
    }
    // A failure without code is reported as an invalid token
    const complete = vi.spyOn(this.email as any, "completeVerify").mockRejectedValue(new Error("store down"));
    try {
      assert.strictEqual(await this.redirectOf(token, ctx), "https://app/ko?reason=TOKEN_INVALID");
    } finally {
      complete.mockRestore();
    }
    assert.strictEqual(
      await this.redirectOf(token, ctx),
      "https://app/ok?validation=email&identities=1&secondFactors=0"
    );
  }
}
