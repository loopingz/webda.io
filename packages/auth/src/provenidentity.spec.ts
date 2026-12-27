import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Ident, runAsSystem, useModelMetadata, useRouter, useService, User } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { AuthTest } from "./test/authtest.js";
import { EmailTest } from "./test/emailtest.js";
import { addStubProviders } from "./test/stubprovider.js";
import { signEmailToken } from "./email/tokens.js";

const rejectsWith = (fn: () => Promise<unknown>, code: string) => assert.rejects(fn, (err: any) => err.code === code);

const google = (uid: string, email: string, emailVerified = true) => ({
  provider: "google",
  providerUid: uid,
  email,
  emailVerified,
  amr: ["oauth"]
});

const REDIRECTS = {
  verified: "https://app/ok",
  failure: "https://app/ko",
  register: "https://app/reg",
  confirm: "https://app/confirm",
  recover: "https://app/recover"
};

/**
 * An address is an identity only once proven: what an unproven holder of an address did never reaches its owner
 */
@suite
class ProvenIdentityTest extends EmailTest {
  events: { name: string; evt: any }[] = [];
  listeners: (() => void)[] = [];

  async beforeEach() {
    await super.beforeEach();
    this.email.getParameters().redirects = { ...REDIRECTS };
    this.auth.getParameters().linking = "verified";
    this.events = [];
    for (const name of ["Authentication.Unlinked", "Authentication.SessionsRevoked"]) {
      const listener = (evt: any) => {
        this.events.push({ name, evt });
      };
      this.auth.on(name as any, listener);
      this.listeners.push(() => this.auth.off(name as any, listener));
    }
  }

  async afterEach() {
    this.listeners.splice(0).forEach(off => off());
    await super.afterEach();
  }

  /**
   * @param name - event name
   * @returns the events of that name
   */
  emitted(name: string): any[] {
    return this.events.filter(e => e.name === name).map(e => e.evt);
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

  /**
   * @param email - address
   * @returns the stored email ident
   */
  ident(email: string): Promise<Ident | undefined> {
    return runAsSystem(async () => (await Ident.ref(Ident.key(email, "email")).getOrNull()) ?? undefined);
  }

  /**
   * @param uuid - user id
   * @returns the stored user
   */
  user(uuid: string): Promise<any> {
    return runAsSystem(() => User.ref(uuid).get());
  }

  /**
   * Someone registers an address without proving it, and adds what he can to that account
   * @param email - address
   * @param sub - google subject he links
   * @returns his context, user id and access token
   */
  async holder(email: string, sub: string): Promise<{ ctx: any; uuid: string; accessToken: string }> {
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email, password: "holder-password" }, ctx);
    assert.strictEqual(reg.status, "ok");
    const linked: any = await this.inContext(ctx, () => this.auth.complete(google(sub, `${sub}@gmail.com`)));
    assert.strictEqual(linked.status, "ok");
    await runAsSystem(async () => {
      const user: any = await User.ref(reg.user.uuid).get();
      user.mfa.getFactor("totp").enabledAt = Date.now();
      user.mfa.__recoveryCodes = ["hash"];
      user.keys.publicKeys = [{ kid: "k", alg: "ECDH-ES+A256GCM", jwk: {}, createdAt: 1 }];
      user.keys.__keyring = { v: 1 };
      user.keys.__escrows = { password: { v: 1 } };
      user.keys.devices = [{ id: "d", name: "d", createdAt: 1 }];
      await user.save();
    });
    return { ctx, uuid: reg.user.uuid, accessToken: reg.accessToken };
  }

  /** Move the clock past the instant a session was authenticated at */
  async tick() {
    this.elapse(1000);
  }

  @test
  async recoveryRemovesWhatAnUnprovenHolderAdded() {
    for (const mode of ["after", "none"] as const) {
      this.email.getParameters().verification = mode;
      this.events = [];
      const email = `owner-${mode}@x.com`;
      const holder = await this.holder(email, `sub-${mode}`);
      await this.tick();

      await this.op("Auth.Password.StartRecovery", { email });
      await this.email.flushMails();
      await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "owner-password" });
      const owner = await this.ctx();
      const login: any = await this.op("Auth.Email.Login", { email, password: "owner-password" }, owner);
      // No second factor of the previous holder stands in the way
      assert.strictEqual(login.status, "ok", mode);
      assert.strictEqual(login.user.uuid, holder.uuid);

      const idents: any[] = await this.op("Auth.Idents", {}, owner);
      assert.deepStrictEqual(
        idents.map(i => `${i.providerUid}:${i.provider}`),
        [`${email}:email`],
        mode
      );
      assert.ok(idents[0].verifiedAt);
      const stored = await this.user(holder.uuid);
      assert.deepStrictEqual(stored.mfa.methods(), []);
      assert.strictEqual(stored.mfa.hasRecoveryCodes(), false);
      assert.strictEqual(stored.keys.isSetup(), false);
      assert.strictEqual(stored.keys.__keyring, undefined);
      assert.strictEqual(stored.keys.__escrows, undefined);
      assert.deepStrictEqual(stored.keys.devices, []);

      // The identity linked before the proof is a stranger again
      const back = await this.ctx();
      const res: any = await this.inContext(back, () =>
        this.auth.complete(google(`sub-${mode}`, `sub-${mode}@gmail.com`))
      );
      assert.notStrictEqual(res.user.uuid, holder.uuid, mode);
      assert.ok(!(await this.reload(holder.ctx)).isLogged());
      assert.ok(!(await this.bearer(holder.accessToken)).isLogged());

      assert.deepStrictEqual(
        this.emitted("Authentication.Unlinked")
          .map(e => `${e.ident.providerUid}:${e.ident.provider}`)
          .sort(),
        [`sub-${mode}:google`, `sub-${mode}@gmail.com:email`]
      );
      const revoked = this.emitted("Authentication.SessionsRevoked");
      assert.strictEqual(revoked.length, 1);
      assert.strictEqual(revoked[0].userId, holder.uuid);
      assert.strictEqual(revoked[0].reason, "recovery");
    }
  }

  @test
  async recoveryOfAProvenAccountKeepsItsIdentities() {
    this.email.getParameters().verification = "before";
    await this.op("Auth.Email.Register", { email: "kept@x.com", password: "longenough" });
    await this.email.flushMails();
    const ctx = await this.ctx();
    await this.op(
      "Auth.Email.Register",
      { email: "kept@x.com", password: "longenough", token: this.tokenOf(this.lastMailUrl()) },
      ctx
    );
    await this.inContext(ctx, () => this.auth.complete(google("kept-sub", "kept@gmail.com")));
    this.events = [];
    this.email.getParameters().throttle.resendDelay = -1;
    await this.tick();
    await this.op("Auth.Password.StartRecovery", { email: "kept@x.com" });
    await this.email.flushMails();
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "brandnewpass" });
    const idents: any[] = await this.op("Auth.Idents", {}, ctx);
    assert.strictEqual(idents.length, 3);
    assert.deepStrictEqual(this.emitted("Authentication.Unlinked"), []);
    assert.strictEqual(this.emitted("Authentication.SessionsRevoked")[0].reason, "recovery");
  }

  @test
  async recoveryTokenOfAnAddressTheAccountLost() {
    this.email.getParameters().verification = "none";
    const a: any = await this.op("Auth.Email.Register", { email: "lost-a@x.com", password: "longenough" });
    await this.op("Auth.Email.Register", { email: "lost-b@x.com", password: "longenough" });
    const pwdAt = (await this.user(a.user.uuid)).password.changedAt;
    for (const email of ["lost-b@x.com", "lost-none@x.com"]) {
      const token = await this.inContext(await this.ctx(), () =>
        signEmailToken("recover", { email, sub: a.user.uuid, pwdAt })
      );
      await rejectsWith(() => this.op("Auth.Password.Recover", { token, password: "brandnewpass" }), "TOKEN_INVALID");
    }
    assert.strictEqual((await this.user(a.user.uuid)).password.changedAt, pwdAt);
  }

  @test
  async provenRegistrationReplacesAnUnprovenHolder() {
    this.email.getParameters().verification = "after";
    const email = "claimed@x.com";
    const holder = await this.holder(email, "claimed-sub");
    await this.tick();
    this.mailer.sent = [];

    // The owner is not told the address is taken: he is sent the proof link
    const owner = await this.ctx();
    assert.deepStrictEqual(await this.op("Auth.Email.Register", { email, password: "owner-password" }, owner), {
      status: "verification_sent"
    });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);
    assert.ok(!owner.getSession().isLogged());
    const token = this.tokenOf(this.lastMailUrl());
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "other@x.com", password: "owner-password", token }),
      "TOKEN_INVALID"
    );
    const reg: any = await this.op("Auth.Email.Register", { email, password: "owner-password", token }, owner);
    assert.strictEqual(reg.status, "ok");
    assert.notStrictEqual(reg.user.uuid, holder.uuid);
    const ident = await this.ident(email);
    assert.strictEqual(ident.getUser().toString(), reg.user.uuid);
    assert.ok(ident.isVerified());

    // The previous holder keeps his own account and the address he proved, without this one or his sessions
    await rejectsWith(() => this.op("Auth.Email.Login", { email, password: "holder-password" }), "INVALID_CREDENTIALS");
    assert.ok(!(await this.reload(holder.ctx)).isLogged());
    assert.ok(!(await this.bearer(holder.accessToken)).isLogged());
    const previous = await this.user(holder.uuid);
    assert.strictEqual(previous.email, "claimed-sub@gmail.com");
    const back = await this.ctx();
    const again: any = await this.inContext(back, () =>
      this.auth.complete(google("claimed-sub", "claimed-sub@gmail.com"))
    );
    // His own second factor still guards his own account
    assert.strictEqual(again.status, "mfa_required");
    assert.strictEqual(back.getSession().userId, holder.uuid);
    const revoked = this.emitted("Authentication.SessionsRevoked");
    assert.deepStrictEqual(
      revoked.map(e => [e.userId, e.reason]),
      [[holder.uuid, "email-claimed"]]
    );
    assert.deepStrictEqual(
      this.emitted("Authentication.Unlinked").map(e => [e.ident.providerUid, e.ident.userId]),
      [[email, holder.uuid]]
    );

    // The proof is used: the address now has a proven owner
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email, password: "third-password", token }),
      "ACCOUNT_EXISTS"
    );
    await rejectsWith(() => this.op("Auth.Email.Register", { email, password: "third-password" }), "ACCOUNT_EXISTS");
  }

  @test
  async holderWithAnotherAddressKeepsHisPassword() {
    this.email.getParameters().verification = "after";
    const holder = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: "two@x.com", password: "holder-password" }, holder);
    // A second address he proved, and made his main one
    await this.op("Auth.Email.StartVerification", { email: "mine@x.com" }, holder);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, holder);
    await this.op("Auth.Email.Primary", { email: "mine@x.com" }, holder);
    await this.tick();
    await this.op("Auth.Email.Register", { email: "two@x.com", password: "owner-password" });
    await this.email.flushMails();
    await this.op("Auth.Email.Register", {
      email: "two@x.com",
      password: "owner-password",
      token: this.tokenOf(this.lastMailUrl())
    });
    assert.ok(!(await this.reload(holder)).isLogged());
    const login: any = await this.op("Auth.Email.Login", { email: "mine@x.com", password: "holder-password" });
    assert.strictEqual(login.user.uuid, reg.user.uuid);
    assert.strictEqual(login.user.email, "mine@x.com");
  }

  @test
  async unprovenHolderInOtherModes() {
    const params = this.email.getParameters();
    // Created while the application did not ask for a proof
    params.verification = "none";
    await this.op("Auth.Email.Register", { email: "mode@x.com", password: "holder-password" });
    this.mailer.sent = [];

    // "none" without a registration page: recovery is the only proof
    params.redirects = { ...REDIRECTS, register: undefined };
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "mode@x.com", password: "x".repeat(9) }),
      "ACCOUNT_EXISTS"
    );
    params.redirects = { ...REDIRECTS };
    params.mailer = "Missing";
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "mode@x.com", password: "x".repeat(9) }),
      "ACCOUNT_EXISTS"
    );
    params.mailer = "DefinedMailer";
    assert.strictEqual(this.mailer.sent.length, 0);

    params.verification = "before";
    assert.deepStrictEqual(await this.op("Auth.Email.Register", { email: "mode@x.com", password: "x".repeat(9) }), {
      status: "verification_sent"
    });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);
    // A logged-out verification request is throttled like the registration it stands for, and stays silent
    await this.op("Auth.Email.StartVerification", { email: "mode@x.com" });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);

    // The proof is honoured whatever the mode
    params.verification = "none";
    const reg: any = await this.op("Auth.Email.Register", {
      email: "mode@x.com",
      password: "owner-password",
      token: this.tokenOf(this.lastMailUrl())
    });
    assert.strictEqual(reg.status, "ok");
    assert.ok((await this.ident("mode@x.com")).isVerified());
  }

  @test
  async holderCannotSilenceTheProofLink() {
    this.email.getParameters().verification = "after";
    const holder = await this.ctx();
    await this.op("Auth.Email.Register", { email: "quiet@x.com", password: "holder-password" }, holder);
    await this.op("Auth.Email.StartVerification", { email: "quiet@x.com" }, holder);
    await rejectsWith(() => this.op("Auth.Email.StartVerification", { email: "quiet@x.com" }, holder), "THROTTLED");
    this.mailer.sent = [];
    await this.op("Auth.Email.Register", { email: "quiet@x.com", password: "owner-password" });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);
  }

  @test
  async providerProofReplacesAnUnprovenHolder() {
    this.email.getParameters().verification = "after";
    for (const linking of ["verified", "always"] as const) {
      this.auth.getParameters().linking = linking;
      const email = `sso-${linking}@x.com`;
      const holder = await this.ctx();
      const reg: any = await this.op("Auth.Email.Register", { email, password: "holder-password" }, holder);
      await this.tick();

      // An unproven address gives nothing, even to a provider that does not verify
      const lax: any = await this.inContext(await this.ctx(), () =>
        this.auth.complete(google(`lax-${linking}`, email, false))
      );
      assert.notStrictEqual(lax.user.uuid, reg.user.uuid, linking);
      assert.strictEqual(lax.user.email, undefined);
      assert.strictEqual((await this.ident(email)).getUser().toString(), reg.user.uuid);

      const owner: any = await this.inContext(await this.ctx(), () =>
        this.auth.complete(google(`owner-${linking}`, email))
      );
      assert.notStrictEqual(owner.user.uuid, reg.user.uuid, linking);
      assert.strictEqual(owner.user.email, email);
      const ident = await this.ident(email);
      assert.strictEqual(ident.getUser().toString(), owner.user.uuid);
      assert.ok(ident.isVerified());
      await rejectsWith(
        () => this.op("Auth.Email.Login", { email, password: "holder-password" }),
        "INVALID_CREDENTIALS"
      );
      assert.ok(!(await this.reload(holder)).isLogged());
    }
  }

  @test
  async providerProofVerifiesTheAddressOfItsOwnAccount() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: "self@x.com", password: "longenough" }, ctx);
    await this.inContext(ctx, () => this.auth.complete(google("self-sub", "self@x.com")));
    const ident = await this.ident("self@x.com");
    assert.ok(ident.isVerified());
    assert.strictEqual(ident.getUser().toString(), reg.user.uuid);
    assert.deepStrictEqual(this.emitted("Authentication.SessionsRevoked"), []);
    assert.ok((await this.reload(ctx)).isLogged());
  }

  @test
  async loggedUserProvesAnAddressHeldUnproven() {
    this.email.getParameters().verification = "after";
    const holder: any = await this.op("Auth.Email.Register", { email: "add@x.com", password: "holder-password" });
    const proven = await this.ctx();
    await this.inContext(proven, () => this.auth.complete(google("proven-sub", "proven@gmail.com")));
    const me = proven.getCurrentUserId();
    await this.op("Auth.Email.StartVerification", { email: "add@x.com" }, proven);
    const token = this.tokenOf(this.lastMailUrl());
    // Nothing moved before the proof
    assert.strictEqual((await this.ident("add@x.com")).getUser().toString(), holder.user.uuid);
    assert.deepStrictEqual(await this.op("Auth.Email.Verify", { token }, proven), { status: "verified" });
    const ident = await this.ident("add@x.com");
    assert.strictEqual(ident.getUser().toString(), me);
    assert.ok(ident.isVerified());
    // The holder had no other address: neither a main email nor a password are left
    const previous = await this.user(holder.user.uuid);
    assert.strictEqual(previous.email, undefined);
    assert.strictEqual(previous.password.hasPassword(), false);
    // A proven address is never released
    await runAsSystem(() => this.auth.releaseEmail(ident, proven));
    assert.strictEqual((await this.ident("add@x.com")).getUser().toString(), me);

    // An address someone proved cannot be taken
    const other = await this.ctx();
    await this.inContext(other, () => this.auth.complete(google("other-sub", "other@gmail.com")));
    await rejectsWith(
      () => this.op("Auth.Email.StartVerification", { email: "add@x.com" }, other),
      "IDENT_LINKED_ELSEWHERE"
    );
    const forged = await this.inContext(other, () =>
      signEmailToken("verify", { email: "add@x.com", sub: other.getCurrentUserId() })
    );
    await rejectsWith(() => this.op("Auth.Email.Verify", { token: forged }, other), "IDENT_LINKED_ELSEWHERE");
    assert.strictEqual((await this.ident("add@x.com")).getUser().toString(), me);
  }

  @test
  async primaryEmailIsAProvenAddressOfTheUser() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: "first@x.com", password: "longenough" }, ctx);
    await this.op("Auth.Email.Register", { email: "taken@x.com", password: "longenough" });
    await rejectsWith(() => this.op("Auth.Email.Primary", { email: "second@x.com" }), "UNAUTHORIZED");
    // Unknown, unowned, owned by another user, own but unproven: the same refusal
    await this.op("Auth.Email.StartVerification", { email: "second@x.com" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    for (const email of ["nobody@x.com", "second@x.com", "taken@x.com", "first@x.com"]) {
      await rejectsWith(() => this.op("Auth.Email.Primary", { email }, ctx), "PRECONDITION_FAILED");
    }
    assert.strictEqual((await this.user(reg.user.uuid)).email, "first@x.com");
    await this.op("Auth.Email.Verify", { token }, ctx);
    await this.op("Auth.Email.Primary", { email: " Second@X.com " }, ctx);
    assert.strictEqual((await this.user(reg.user.uuid)).email, "second@x.com");
    assert.strictEqual((await this.op<any>("Auth.Me", {}, ctx)).email, "second@x.com");

    // Removing the primary address falls back on another proven one, or on none
    await this.op("Auth.Email.Primary", { email: "second@x.com" }, ctx);
    await this.op("Auth.Unlink", { provider: "email", providerUid: "second@x.com" }, ctx);
    assert.strictEqual((await this.user(reg.user.uuid)).email, undefined);
    await this.op("Auth.Email.StartVerification", { email: "third@x.com" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    await this.op("Auth.Email.StartVerification", { email: "fourth@x.com" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    await this.op("Auth.Email.Primary", { email: "third@x.com" }, ctx);
    await this.op("Auth.Unlink", { provider: "email", providerUid: "third@x.com" }, ctx);
    assert.strictEqual((await this.user(reg.user.uuid)).email, "fourth@x.com");
    // Removing another address leaves the primary one
    await this.op("Auth.Unlink", { provider: "email", providerUid: "first@x.com" }, ctx);
    assert.strictEqual((await this.user(reg.user.uuid)).email, "fourth@x.com");
  }

  @test
  async closedRegistrationIsClosedForEmailToo() {
    this.auth.getParameters().registration = false;
    try {
      for (const verification of ["before", "after", "none"] as const) {
        this.email.getParameters().verification = verification;
        await rejectsWith(
          () => this.op("Auth.Email.Register", { email: "closed@x.com", password: "longenough" }),
          "REGISTRATION_DISABLED"
        );
      }
      await this.email.flushMails();
      assert.strictEqual(this.mailer.sent.length, 0);
      assert.strictEqual(await this.ident("closed@x.com"), undefined);
    } finally {
      this.auth.getParameters().registration = true;
    }
  }

  @test
  emailIsNotClientInput() {
    const input: any = useModelMetadata(User as any).Schemas?.Input;
    assert.ok(input?.properties?.displayName);
    assert.strictEqual(input.properties.email, undefined);
  }
}

/**
 * The user model exposed over HTTP
 */
@suite
class ProvenIdentityHttpTest extends AuthTest {
  static port = 21750;
  base: string;

  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess"]
        },
        DefinedMailer: { type: "WebdaTest/Mailer" },
        Authentication: { type: "Webda/Authentication" },
        emailAuth: {
          type: "Webda/EmailPasswordProvider",
          mailer: "DefinedMailer",
          verification: "none",
          redirects: REDIRECTS
        },
        HttpServer: { type: "Webda/HttpServer", port: ProvenIdentityHttpTest.port },
        Operations: { type: "Webda/OperationsTransport" },
        DomainService: { type: "Webda/DomainService", models: ["Webda/User"] },
        Rest: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  async tweakApp(app: any) {
    await super.tweakApp(app);
    addStubProviders(app, "google");
    app.getNamespace = () => "Webda";
    app.addModda("Webda/HttpServer", HttpServer);
  }

  async beforeEach() {
    await super.beforeEach();
    useRouter().remapRoutes();
    const http: any = useService("HttpServer" as any);
    await http.start("127.0.0.1", ProvenIdentityHttpTest.port);
    for (let i = 0; i < 250 && !http.server?.listening; i++) await new Promise(r => setTimeout(r, 20));
    this.base = `http://127.0.0.1:${http.server.address().port}`;
  }

  async afterEach() {
    await (useService("HttpServer" as any) as any).stop?.();
    await super.afterEach();
  }

  /**
   * @param path - url path
   * @param method - http method
   * @param body - json body
   * @param cookie - session cookie
   * @returns status, parsed body and cookie
   */
  async call(path: string, method: string, body: any, cookie?: string) {
    const res = await fetch(this.base + path, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text ? JSON.parse(text) : undefined,
      cookie: res.headers
        .getSetCookie()
        .map(c => c.split(";")[0])
        .join("; ")
    };
  }

  @test
  async userCannotWriteHisEmail() {
    const reg = await this.call("/auth/email/register", "POST", { email: "me@x.com", password: "longenough" });
    assert.strictEqual(reg.status, 200);
    const uuid = reg.body.user.uuid;
    const patch = await this.call(`/users/${uuid}`, "PATCH", { email: "someone-else@x.com" }, reg.cookie);
    const put = await this.call(
      `/users/${uuid}`,
      "PUT",
      { displayName: "Me", email: "someone-else@x.com" },
      reg.cookie
    );
    const stored: any = await runAsSystem(() => User.ref(uuid).get());
    assert.strictEqual(stored.email, "me@x.com", `PATCH ${patch.status} PUT ${put.status}`);
    const ok = await this.call(`/users/${uuid}`, "PATCH", { displayName: "Renamed" }, reg.cookie);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await runAsSystem(() => User.ref(uuid).get())).displayName, "Renamed");
  }
}
