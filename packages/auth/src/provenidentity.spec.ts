import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { Ident, RevokedAccess, runAsSystem, useModelMetadata, useRouter, useService, User } from "@webda/core";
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
    for (const name of ["Authentication.Unlinked", "Authentication.SessionsRevoked", "Authentication.AccountReset"]) {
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
   * Someone registers an address without proving it, and adds what he can to that account while it is unproven
   * @param email - address
   * @param sub - prefix of a second address, unproven too
   * @returns his context, user id and access token
   */
  async holder(email: string, sub: string): Promise<{ ctx: any; uuid: string; accessToken: string }> {
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email, password: "holder-password" }, ctx);
    assert.strictEqual(reg.status, "ok");
    await runAsSystem(async () => {
      const second = new Ident({ ...Ident.key(`${sub}@gmail.com`, "email"), email: `${sub}@gmail.com` } as any);
      second.setUser(reg.user.uuid);
      await second.getRepository().create(second);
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

  /**
   * An account as an earlier version could leave it: a first address never proven, next to proven identities
   * @param name - prefix of its addresses
   * @param others - its proven identities
   * @returns session of the owner, user id, first address and proven address
   */
  async stale(name: string, others: ("email" | "google")[]) {
    const [first, proven] = [`${name}-first@x.com`, `${name}-proven@x.com`];
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: first, password: "owner-password" }, ctx);
    const uuid: string = reg.user.uuid;
    await runAsSystem(async () => {
      for (const provider of others) {
        const uid = provider === "email" ? proven : `${name}-sub`;
        const ident = new Ident({ ...Ident.key(uid, provider), email: `${name}-proven@x.com` } as any);
        ident.setUser(uuid);
        ident.verifiedAt = new Date();
        await ident.getRepository().create(ident);
      }
      const user: any = await User.ref(uuid).get();
      user.mfa.getFactor("totp").enabledAt = Date.now();
      user.keys.publicKeys = [{ kid: "k", alg: "ECDH-ES+A256GCM", jwk: {}, createdAt: 1 }];
      await user.save();
    });
    return { ctx, uuid, first, proven };
  }

  /**
   * @param uuid - user id
   * @returns its identities, `+` when verified, and what a reset would remove
   */
  async stateOf(uuid: string): Promise<any> {
    const idents = await runAsSystem(async () => (await Ident.query("_user = ?", [uuid])).results);
    const user = await this.user(uuid);
    return {
      idents: idents.map(i => `${i.provider}${i.isVerified() ? "+" : "-"}`).sort(),
      mfa: user.mfa.methods().length > 0,
      keys: user.keys.isSetup()
    };
  }

  /**
   * Ask for a recovery and follow the link
   * @param email - address
   * @returns whether a link was sent
   */
  async recoverWith(email: string): Promise<boolean> {
    await this.tick();
    this.mailer.sent = [];
    await this.op("Auth.Password.StartRecovery", { email });
    await this.email.flushMails();
    if (!this.mailer.sent.length) return false;
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "new-password" });
    return true;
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
      // Out of reach, not lost
      assert.strictEqual(stored.keys.__archives.length, 1);
      assert.deepStrictEqual(
        this.emitted("Authentication.AccountReset").map(e => [e.userId, e.keysArchived]),
        [[holder.uuid, true]]
      );

      // Nothing that was there before the proof leads to the account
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
        [`sub-${mode}@gmail.com:email`]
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
    assert.deepStrictEqual(this.emitted("Authentication.AccountReset"), []);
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

  /**
   * Register link of an address, asked by a stranger
   * @param email - address
   * @returns the mail sent
   */
  async registerMail(email: string): Promise<any> {
    this.mailer.sent = [];
    assert.deepStrictEqual(await this.op("Auth.Email.Register", { email, password: "stranger-password" }), {
      status: "verification_sent"
    });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);
    return this.mailer.sent[0];
  }

  @test
  async registrationNeverReplacesAnAccount() {
    this.email.getParameters().verification = "after";
    const email = "claimed@x.com";
    const holder = await this.holder(email, "claimed-sub");
    // The mail says that an account exists
    const mail = await this.registerMail(email);
    assert.strictEqual(mail.replacements.accountExists, true);
    const token = this.tokenOf(mail.replacements.url);
    const c: any = Object.assign(await this.ctx(), { parameter: () => token });
    await this.inContext(c, () => this.email.verifyRedirect(c));
    assert.match(c.getResponseHeaders().Location, /^https:\/\/app\/reg\?token=.*&accountExists=true$/);
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "other@x.com", password: "owner-password", token }),
      "TOKEN_INVALID"
    );

    // Not the password of that account: nothing changes, the answer points to recovery
    const owner = await this.ctx();
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email, password: "owner-password", token }, owner),
      "ACCOUNT_UNVERIFIED"
    );
    assert.ok(!owner.getSession().isLogged());
    const before = await this.user(holder.uuid);
    assert.strictEqual(before.email, email);
    assert.ok(await before.password.verify("holder-password"));
    assert.ok(before.keys.isSetup());
    assert.ok(!(await this.ident(email)).isVerified());
    assert.ok((await this.reload(holder.ctx)).isLogged());

    // Its password: the account is proven, but somebody else may know the password and have opened it
    await this.tick();
    const reg: any = await this.op("Auth.Email.Register", { email, password: "holder-password", token }, owner);
    assert.strictEqual(reg.status, "ok");
    assert.deepStrictEqual(reg.accountReset, { unlinked: ["email"], mfaRemoved: true, keysArchived: true });
    assert.strictEqual(owner.getSession().userId, holder.uuid);
    assert.ok((await this.ident(email)).isVerified());
    assert.ok((await this.reload(owner)).isLogged());
    assert.ok(!(await this.reload(holder.ctx)).isLogged());
    assert.ok(!(await this.bearer(holder.accessToken)).isLogged());
    assert.strictEqual((await this.op<any[]>("Auth.Idents", {}, owner)).length, 1);
    assert.strictEqual(this.emitted("Authentication.SessionsRevoked")[0].reason, "verification");
    assert.strictEqual(this.emitted("Authentication.AccountReset").length, 1);

    // The proof is used: the address now has a proven owner
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email, password: "third-password", token }),
      "ACCOUNT_EXISTS"
    );
    await rejectsWith(() => this.op("Auth.Email.Register", { email, password: "third-password" }), "ACCOUNT_EXISTS");
  }

  @test
  async registrationOnAHeldAddressCountsThePasswordChecks() {
    this.email.getParameters().verification = "none";
    await this.op("Auth.Email.Register", { email: "count@x.com", password: "holder-password" });
    const token = this.tokenOf((await this.registerMail("count@x.com")).replacements.url);
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      await this.op("Auth.Email.Register", { email: "count@x.com", password: `wrong-pass-${i}`, token }).catch(err =>
        codes.push(err.code)
      );
    }
    assert.deepStrictEqual(codes, [
      "ACCOUNT_UNVERIFIED",
      "ACCOUNT_UNVERIFIED",
      "ACCOUNT_UNVERIFIED",
      "THROTTLED",
      "THROTTLED"
    ]);
  }

  @test
  async addressOfADeletedAccountIsFree() {
    this.email.getParameters().verification = "after";
    const old: any = await this.op("Auth.Email.Register", { email: "free@x.com", password: "holder-password" });
    const token = this.tokenOf((await this.registerMail("free@x.com")).replacements.url);
    await runAsSystem(() => User.ref(old.user.uuid).delete());
    const reg: any = await this.op("Auth.Email.Register", { email: "free@x.com", password: "owner-password", token });
    assert.strictEqual(reg.status, "ok");
    assert.notStrictEqual(reg.user.uuid, old.user.uuid);
    assert.ok((await this.ident("free@x.com")).isVerified());
  }

  @test
  async strangersDoNotHoldTheRecoveryMailBack() {
    this.email.getParameters().verification = "after";
    await this.op("Auth.Email.Register", { email: "slot@x.com", password: "holder-password" });
    await this.registerMail("slot@x.com");
    this.mailer.sent = [];
    await this.op("Auth.Password.StartRecovery", { email: "slot@x.com" });
    await this.op("Auth.Password.StartRecovery", { email: "slot@x.com" });
    await this.email.flushMails();
    assert.deepStrictEqual(
      this.mailer.sent.map((m: any) => m.template),
      ["EMAIL_RECOVERY"]
    );
  }

  @test
  async recoveryPageIsToldWhatItRemoves() {
    this.email.getParameters().verification = "after";
    await this.op("Auth.Email.Register", { email: "warn@x.com", password: "holder-password" });
    const landing = async () => {
      this.email.getParameters().throttle.resendDelay = -1;
      await this.op("Auth.Password.StartRecovery", { email: "warn@x.com" });
      await this.email.flushMails();
      const c: any = Object.assign(await this.ctx(), { parameter: () => this.tokenOf(this.lastMailUrl()) });
      await this.inContext(c, () => this.email.recoverRedirect(c));
      return new URL(c.getResponseHeaders().Location).searchParams.get("reset");
    };
    assert.strictEqual(await landing(), "true");
    await runAsSystem(() => Ident.ref(Ident.key("warn@x.com", "email")).patch({ verifiedAt: new Date() } as any));
    assert.strictEqual(await landing(), null);
  }

  @test
  async vouchingIdentityProvesTheAccount() {
    this.email.getParameters().verification = "after";
    const email = "vouched@x.com";
    const holder = await this.holder(email, "vouched-other");
    const ctx = holder.ctx;
    // The first proof: only this identity stays, in a new session
    await this.tick();
    const linked: any = await this.inContext(ctx, () => this.auth.complete(google("vouched-sub", email)));
    assert.deepStrictEqual(linked.accountReset, {
      unlinked: ["email"],
      mfaRemoved: true,
      keysArchived: true
    });
    assert.strictEqual((await this.op<any[]>("Auth.Idents", {}, ctx)).length, 2);
    assert.ok((await this.reload(ctx)).isLogged());
    await runAsSystem(async () => {
      const user: any = await this.user(holder.uuid);
      user.keys.restoreArchive();
      await user.save();
    });
    this.events = [];
    const unprove = () =>
      runAsSystem(async () => {
        // As an earlier version left it
        const ident = await Ident.ref(Ident.key(email, "email")).get();
        Reflect.set(ident, "verifiedAt", undefined);
        await ident.save();
      });
    await unprove();
    assert.ok(!(await this.ident(email)).isVerified());
    // The recovery keeps the account whole
    await this.tick();
    await this.op("Auth.Password.StartRecovery", { email });
    await this.email.flushMails();
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "owner-password" });
    assert.deepStrictEqual(this.emitted("Authentication.AccountReset"), []);
    assert.ok((await this.user(holder.uuid)).keys.isSetup());
    assert.ok((await this.ident(email)).isVerified());
    // So does a registration that brings the link and the password
    await unprove();
    const link = await this.inContext(await this.ctx(), () => signEmailToken("register", { email }));
    const reg: any = await this.op("Auth.Email.Register", { email, password: "owner-password", token: link });
    assert.strictEqual(reg.accountReset, undefined);
    assert.ok((await this.user(holder.uuid)).keys.isSetup());
    // and a login through the vouching identity
    await unprove();
    await this.inContext(await this.ctx(), () => this.auth.complete(google("vouched-sub", email)));
    assert.ok((await this.ident(email)).isVerified());
  }

  @test
  async identityLinkedDuringTheRecovery() {
    this.email.getParameters().verification = "after";
    const holder = await this.holder("race@x.com", "race-sub");
    let late = false;
    const listener = async () => {
      if (late) return;
      late = true;
      await runAsSystem(async () => {
        const ident = new Ident({ ...Ident.key("race-late", "google") } as any);
        ident.setUser(holder.uuid);
        await ident.getRepository().create(ident);
      });
    };
    this.auth.on("Authentication.SessionsRevoked" as any, listener);
    this.listeners.push(() => this.auth.off("Authentication.SessionsRevoked" as any, listener));
    await this.op("Auth.Password.StartRecovery", { email: "race@x.com" });
    await this.email.flushMails();
    await this.op("Auth.Password.Recover", { token: this.tokenOf(this.lastMailUrl()), password: "owner-password" });
    assert.ok(late);
    assert.ok(!(await runAsSystem(() => Ident.ref(Ident.key("race-late", "google")).exists())));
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
      password: "holder-password",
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
  async providerLoginLeavesTheAccountHoldingTheAddress() {
    this.email.getParameters().verification = "after";
    for (const linking of ["verified", "always", "never"] as const) {
      this.auth.getParameters().linking = linking;
      const email = `sso-${linking}@x.com`;
      const holder = await this.ctx();
      const reg: any = await this.op("Auth.Email.Register", { email, password: "holder-password" }, holder);
      await this.tick();

      // An unproven address gives nothing, and says nothing, to a provider that does not vouch for it
      const lax: any = await this.inContext(await this.ctx(), () =>
        this.auth.complete(google(`lax-${linking}`, email, false))
      );
      assert.notStrictEqual(lax.user.uuid, reg.user.uuid, linking);
      assert.strictEqual(lax.user.email, undefined);
      assert.ok(!("unverifiedAccount" in lax));

      // First login, then again through the ident it created
      for (let i = 0; i < 2; i++) {
        const sso: any = await this.inContext(await this.ctx(), () =>
          this.auth.complete(google(`owner-${linking}`, email))
        );
        assert.notStrictEqual(sso.user.uuid, reg.user.uuid, linking);
        assert.strictEqual(sso.user.email, undefined);
        assert.strictEqual(sso.unverifiedAccount, true);
      }
      const ident = await this.ident(email);
      assert.strictEqual(ident.getUser().toString(), reg.user.uuid);
      assert.ok(!ident.isVerified());
      const login: any = await this.op("Auth.Email.Login", { email, password: "holder-password" });
      assert.strictEqual(login.user.uuid, reg.user.uuid);
      assert.strictEqual(login.user.email, email);
      assert.ok((await this.reload(holder)).isLogged());
      assert.deepStrictEqual(this.events, []);
    }
  }

  @test
  async knowingThePasswordProvesNothing() {
    this.email.getParameters().verification = "after";
    const email = "known@x.com";
    // Somebody opens the account with the usual password of the owner, and adds what he can
    const holder = await this.holder(email, "known-holder");
    await runAsSystem(async () => {
      const added = new Ident({ ...Ident.key("holder@y.com", "email"), email: "holder@y.com" } as any);
      added.setUser(holder.uuid);
      await added.getRepository().create(added);
      await User.ref(holder.uuid).patch({ email: "holder@y.com" } as any);
    });
    // The owner logs in with that password, and opens the verification link
    const owner = await this.ctx();
    await runAsSystem(async () => {
      const user: any = await this.user(holder.uuid);
      user.mfa.reset();
      await user.save();
    });
    await this.op("Auth.Email.Login", { email, password: "holder-password" }, owner);
    await this.op("Auth.Email.StartVerification", { email }, owner);
    const before = owner.getSession();
    await this.tick();
    const token = this.tokenOf(this.lastMailUrl());
    const verified: any = await this.op("Auth.Email.Verify", { token }, owner);
    assert.strictEqual(verified.status, "verified");
    assert.deepStrictEqual(verified.accountReset.unlinked, ["email"]);
    assert.notStrictEqual(owner.getSession(), before);
    assert.ok((await this.reload(owner)).isLogged());
    assert.ok(!(await this.reload(holder.ctx)).isLogged());
    assert.strictEqual((await this.user(holder.uuid)).email, email);
    // An identity of his opens another account
    const back = await this.ctx();
    await this.inContext(back, () => this.auth.complete(google("known-holder", "known-holder@gmail.com")));
    assert.notStrictEqual(back.getSession().userId, holder.uuid);
    // The proof happens once: what the owner adds now stays
    await this.inContext(owner, () => this.auth.complete(google("known-owner", "owner@gmail.com")));
    const again: any = await this.op("Auth.Email.Verify", { token }, owner);
    assert.deepStrictEqual(again, { status: "verified" });
    assert.deepStrictEqual((await this.op<any[]>("Auth.Idents", {}, owner)).map(i => i.providerUid).sort(), [
      "known-owner",
      email,
      "owner@gmail.com"
    ]);
  }

  @test
  async unprovenAddressOfAProvenAccount() {
    this.email.getParameters().verification = "after";
    let n = 0;
    for (const others of [["email"], ["google"], ["email", "google"]] as ("email" | "google")[][]) {
      const kept = others.map(o => `${o}+`);
      const whole = { idents: ["email-", ...kept].sort(), mfa: true, keys: true };
      const left = { idents: kept.sort(), mfa: true, keys: true };
      const make = () => this.stale(`stale${n++}`, others);

      // Owner, verification: one more address, nothing removed
      let a = await make();
      let session = a.ctx.getSession();
      await this.op("Auth.Email.StartVerification", { email: a.first }, a.ctx);
      const verify = this.tokenOf(this.lastMailUrl());
      // needs a session of that account
      await assert.rejects(async () => this.op("Auth.Email.Verify", { token: verify }, await this.ctx()));
      assert.deepStrictEqual(await this.op("Auth.Email.Verify", { token: verify }, a.ctx), { status: "verified" });
      assert.strictEqual(a.ctx.getSession(), session);
      assert.deepStrictEqual(await this.stateOf(a.uuid), { ...whole, idents: ["email+", ...kept].sort() });

      // Whoever receives the mails: no recovery, not even with a link signed before
      a = await make();
      const { changedAt: pwdAt } = (await this.user(a.uuid)).password;
      const claims = { email: a.first, sub: a.uuid, pwdAt };
      const link = await this.inContext(a.ctx, () => signEmailToken("recover", claims));
      assert.strictEqual(await this.recoverWith(a.first), false);
      await rejectsWith(
        () => this.op("Auth.Password.Recover", { token: link, password: "new-password" }),
        "TOKEN_INVALID"
      );
      const page: any = Object.assign(await this.ctx(), { parameter: () => link });
      await this.inContext(page, () => (this.email as any).recoverRedirect(page));
      assert.strictEqual(page.getResponseHeaders().Location, "https://app/ko?reason=TOKEN_INVALID");
      // no login, with the right password
      await rejectsWith(
        () => this.op("Auth.Email.Login", { email: a.first, password: "owner-password" }),
        "ACCOUNT_UNVERIFIED"
      );
      assert.deepStrictEqual(await this.stateOf(a.uuid), whole);
      // The register link (the magic link of this provider) gives an account of their own
      this.mailer.sent = [];
      const register = { email: a.first, password: "owner-password" };
      assert.deepStrictEqual(await this.op("Auth.Email.Register", register), { status: "verification_sent" });
      await this.email.flushMails();
      assert.strictEqual(this.mailer.sent[0].replacements.accountExists, false);
      const token = this.tokenOf(this.lastMailUrl());
      const mine: any = await this.op("Auth.Email.Register", { ...register, token });
      assert.notStrictEqual(mine.user.uuid, a.uuid);
      assert.deepStrictEqual(await this.stateOf(a.uuid), left);
      assert.strictEqual((await this.user(a.uuid)).email, others.includes("email") ? a.proven : undefined);

      // So does a provider that vouches for the address
      a = await make();
      const login: any = await this.inContext(await this.ctx(), () => this.auth.complete(google(`own${n}`, a.first)));
      assert.notStrictEqual(login.user.uuid, a.uuid);
      assert.strictEqual(login.unverifiedAccount, undefined);
      assert.strictEqual(login.user.email, a.first);
      assert.strictEqual((await this.ident(a.first)).getUser().toString(), login.user.uuid);
      assert.deepStrictEqual(await this.stateOf(a.uuid), left);

      // and a verification from another account
      a = await make();
      const other = await this.ctx();
      await this.inContext(other, () => this.auth.complete(google(`other${n}`, `other${n}@gmail.com`)));
      await this.op("Auth.Email.StartVerification", { email: a.first }, other);
      await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, other);
      assert.strictEqual((await this.ident(a.first)).getUser().toString(), other.getSession().userId);
      assert.deepStrictEqual(await this.stateOf(a.uuid), left);

      // Owner, provider: linking an identity that vouches for the address proves it, without reset
      a = await make();
      session = a.ctx.getSession();
      const linked: any = await this.inContext(a.ctx, () => this.auth.complete(google(`self${n}`, a.first)));
      assert.strictEqual(linked.accountReset, undefined);
      assert.deepStrictEqual(await this.stateOf(a.uuid), { ...whole, idents: ["email+", "google+", ...kept].sort() });

      // Owner, recovery: with the proven address
      if (!others.includes("email")) continue;
      a = await make();
      assert.strictEqual(await this.recoverWith(a.proven), true);
      assert.deepStrictEqual(await this.stateOf(a.uuid), whole);
    }
    assert.deepStrictEqual(this.emitted("Authentication.AccountReset"), []);
  }

  @test
  async firstProofRemovesTheAddressesNeverProven() {
    this.email.getParameters().verification = "after";
    const open = async (email: string) => {
      const ctx = await this.ctx();
      const reg: any = await this.op("Auth.Email.Register", { email, password: "owner-password" }, ctx);
      const token = this.tokenOf(this.lastMailUrl());
      const somewhere = await this.ctx();
      await this.op("Auth.Email.Login", { email, password: "owner-password" }, somewhere);
      await this.tick();
      return { ctx, uuid: reg.user.uuid as string, token, somewhere };
    };
    // Another address
    let a = await open("typo1@x.com");
    await this.op("Auth.Email.StartVerification", { email: "real1@x.com" }, a.ctx);
    // Nothing keeps the address meanwhile
    await runAsSystem(async () => (await this.ident("real1@x.com")).ref().delete());
    const res: any = await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, a.ctx);
    assert.deepStrictEqual(res.accountReset.unlinked, ["email"]);
    assert.strictEqual(await this.ident("typo1@x.com"), undefined);
    assert.strictEqual((await this.user(a.uuid)).email, "real1@x.com");
    assert.ok((await this.reload(a.ctx)).isLogged());
    assert.ok(!(await this.reload(a.somewhere)).isLogged());
    assert.strictEqual(await this.recoverWith("typo1@x.com"), false);
    const login: any = await this.op("Auth.Email.Login", { email: "real1@x.com", password: "owner-password" });
    assert.strictEqual(login.user.uuid, a.uuid);
    // An identity, whether its provider vouches for its address or not
    for (const verified of [true, false]) {
      const [typo, own] = [`typo-${verified}@x.com`, `own-${verified}@gmail.com`];
      a = await open(typo);
      const identity = google(`first-${verified}`, own, verified);
      const linked: any = await this.inContext(a.ctx, () => this.auth.complete(identity));
      assert.deepStrictEqual(linked.accountReset.unlinked, ["email"]);
      assert.strictEqual(await this.ident(typo), undefined);
      assert.strictEqual((await this.user(a.uuid)).email, verified ? own : undefined);
      assert.ok((await this.reload(a.ctx)).isLogged());
      assert.ok(!(await this.reload(a.somewhere)).isLogged());
      // The mail sent before still proves the address to the session of the account, which adds it
      await this.tick();
      assert.deepStrictEqual(await this.op("Auth.Email.Verify", { token: a.token }, a.ctx), { status: "verified" });
      assert.ok((await this.ident(typo)).isVerified());
      const back: any = await this.op("Auth.Email.Login", { email: typo, password: "owner-password" });
      assert.strictEqual(back.user.uuid, a.uuid);
    }
    // An address another account has does not cost anything
    a = await open("typo2@x.com");
    await this.op("Auth.Email.Register", { email: "taken@x.com", password: "somebody-else" });
    await this.op("Auth.Email.StartVerification", { email: "taken@x.com" }, a.ctx);
    const refused = this.tokenOf(this.lastMailUrl());
    await rejectsWith(() => this.op("Auth.Email.Verify", { token: refused }, a.ctx), "ACCOUNT_UNVERIFIED");
    assert.ok(await this.ident("typo2@x.com"));
  }

  @test
  async distrustedProviderDoesNotProveAnAddress() {
    this.email.getParameters().verification = "after";
    const email = "distrust@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: "holder-password" }, ctx);
    await this.inContext(ctx, () => this.auth.complete(google("distrust-sub", email)));
    await runAsSystem(async () => (await this.ident(email)).ref().patch({ verifiedAt: null } as any));
    assert.ok(await runAsSystem(async () => this.auth.isProven(await this.ident(email))));
    const provider: any = (this.auth as any).getProvider("google");
    provider.getEmailPolicy = () => ({ trustEmailVerification: false });
    try {
      assert.ok(!(await runAsSystem(async () => this.auth.isProven(await this.ident(email)))));
      assert.strictEqual(await this.recoverWith(email), false);
    } finally {
      delete provider.getEmailPolicy;
    }
  }

  @test
  async abandonNeedsARecentLoginAndAnAccountToKeep() {
    this.email.getParameters().verification = "after";
    const email = "leave@x.com";
    const kept: any = await this.op("Auth.Email.Register", { email, password: "longenough" });
    const ctx = await this.ctx();
    await this.inContext(ctx, () => this.auth.complete(google("leave-sub", email)));
    const abandon = () => this.op("Auth.Unlink", { provider: "google", providerUid: "leave-sub", abandon: true }, ctx);
    const session = ctx.getSession();
    const { authAt } = session;
    session.authAt = Date.now() - 3600_000;
    await assert.rejects(abandon, /Reauthentication required/);
    session.authAt = authAt;
    const arm = (enabledAt?: number) =>
      runAsSystem(async () => {
        const user: any = await User.ref(session.userId).get();
        user.mfa.getFactor("totp").enabledAt = enabledAt;
        await user.save();
      });
    await arm(Date.now());
    await assert.rejects(abandon, /Verified login required/);
    await arm();
    // Nobody could log in to the other account: it does not exist anymore, or has no login method
    const holder = await this.user(kept.user.uuid);
    const give = async (uuid: string) => {
      const ident = await this.ident(email);
      ident.setUser(uuid);
      await runAsSystem(() => ident.save());
    };
    await give("deleted-u");
    await rejectsWith(abandon, "LAST_LOGIN_METHOD");
    await give(kept.user.uuid);
    const hasPassword = vi.spyOn(Object.getPrototypeOf(holder.password), "hasPassword").mockReturnValue(false);
    try {
      await rejectsWith(abandon, "LAST_LOGIN_METHOD");
    } finally {
      hasPassword.mockRestore();
    }
    await abandon();
    assert.ok(!ctx.getSession().isLogged());
  }

  @test
  async addressNotProvenBeforeAnIdentityIsLinked() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "usual@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    // The identity is the first proof: the address not proven yet is removed, and the user is told
    const linked: any = await this.inContext(ctx, () => this.auth.complete(google("usual-sub", "usual@gmail.com")));
    assert.deepStrictEqual(linked.accountReset.unlinked, ["email"]);
    // The link received at the registration adds it again, without any other change
    await this.tick();
    const follow = async (session: any, token: string) => {
      const c: any = Object.assign(session, { parameter: () => token });
      await this.inContext(c, () => (this.email as any).verifyRedirect(c));
      return c.getResponseHeaders().Location;
    };
    assert.strictEqual(await follow(ctx, token), "https://app/ok?validation=email");
    assert.strictEqual((await this.op<any[]>("Auth.Idents", {}, ctx)).length, 3);
    // Another address proven first: the page is told too
    const other = await this.ctx();
    await this.op("Auth.Email.Register", { email: "mistyped@x.com", password: "longenough" }, other);
    await this.op("Auth.Email.StartVerification", { email: "right@x.com" }, other);
    assert.strictEqual(
      await follow(other, this.tokenOf(this.lastMailUrl())),
      "https://app/ok?validation=email&accountReset=true&unlinked=email"
    );
    assert.ok((await this.reload(other)).isLogged());
  }

  @test
  async proofsAndRecoveriesDateTheRevocation() {
    this.email.getParameters().verification = "after";
    const email = "dated@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: "longenough" }, ctx);
    const { userId } = ctx.getSession();
    // What another service approved for the user before is refused on either of these times
    const dated = async (action: () => Promise<unknown>) => {
      await this.tick();
      const approvedAt = Date.now();
      await this.tick();
      await action();
      const entry = await runAsSystem(() => RevokedAccess.ref({ key: `user:${userId}` } as any).get());
      assert.ok(entry.notBefore! > approvedAt);
      assert.ok((await this.user(userId)).password.changedAt > approvedAt);
    };
    const token = this.tokenOf(this.lastMailUrl());
    await dated(() => this.op("Auth.Email.Verify", { token }, ctx));
    // Recovery of a proven address, then of one held unproven
    for (const verifiedAt of [new Date(), null]) {
      await runAsSystem(async () => (await this.ident(email)).ref().patch({ verifiedAt } as any));
      const { changedAt: pwdAt } = (await this.user(userId)).password;
      const link = await this.inContext(ctx, () => signEmailToken("recover", { email, sub: userId, pwdAt }));
      await dated(() => this.op("Auth.Password.Recover", { token: link, password: "brandnewpass" }));
    }
  }

  @test
  async identityLinkedToASessionProvesTheAccountToo() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "session@x.com", password: "longenough" }, ctx);
    const link = (sub: string, address: string) =>
      this.inContext(ctx, () => this.auth.linkIdentity(google(sub, address)));
    await this.tick();
    // Nothing to tell when nothing else was there
    assert.deepStrictEqual(await link("session-sub", "session@x.com"), { status: "linked" });
    assert.ok((await this.ident("session@x.com")).isVerified());
    assert.ok((await this.reload(ctx)).isLogged());
    assert.strictEqual((await this.op<any[]>("Auth.Idents", {}, ctx)).length, 2);
    ctx.newSession();
    await this.op("Auth.Email.Register", { email: "session2@x.com", password: "longenough" }, ctx);
    assert.deepStrictEqual(await link("session-other", "other@gmail.com"), {
      status: "linked",
      accountReset: { unlinked: ["email"], mfaRemoved: false, keysArchived: false }
    });
    assert.strictEqual(await this.ident("session2@x.com"), undefined);
    // Then an identity more changes nothing else
    assert.deepStrictEqual(await link("session-more", "more@gmail.com"), { status: "linked" });
  }

  @test
  async knownIdentityThatVouchesLaterProvesTheAddress() {
    this.email.getParameters().verification = "after";
    const { uuid, first } = await this.stale("later", ["google"]);
    const res: any = await this.inContext(await this.ctx(), () => this.auth.complete(google("later-sub", first)));
    assert.strictEqual(res.accountReset, undefined);
    assert.ok((await this.ident(first)).isVerified());
    assert.deepStrictEqual(await this.stateOf(uuid), { idents: ["email+", "google+"], mfa: true, keys: true });
  }

  @test
  async bearerCallerLogsInAgain() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: "bearer@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    const caller = await this.ctx();
    caller.setSession(await this.bearer(reg.accessToken));
    const session = caller.getSession();
    await this.tick();
    assert.deepStrictEqual(await this.op("Auth.Email.Verify", { token }, caller), { status: "verified" });
    assert.strictEqual(caller.getSession(), session);
    assert.ok(!(await this.bearer(reg.accessToken)).isLogged());
  }

  @test
  async providerMovesToTheAccountTheUserKeeps() {
    this.email.getParameters().verification = "after";
    const email = "moved@x.com";
    await this.op("Auth.Email.Register", { email, password: "longenough" });
    const second = await this.ctx();
    const login: any = await this.inContext(second, () => this.auth.complete(google("moved-sub", email)));
    assert.strictEqual(login.unverifiedAccount, true);
    const target = { provider: "google", providerUid: "moved-sub" };
    // Only on demand
    await rejectsWith(() => this.op("Auth.Unlink", target, second), "LAST_LOGIN_METHOD");
    const uuid = second.getSession().userId;
    await this.tick();
    await this.op("Auth.Unlink", { ...target, abandon: true }, second);
    assert.ok(!second.getSession().isLogged());
    assert.strictEqual(this.emitted("Authentication.SessionsRevoked")[0].reason, "abandon");
    assert.ok(await this.user(uuid));
    // Then it is linked to the other account
    const kept = await this.ctx();
    await this.op("Auth.Email.Login", { email, password: "longenough" }, kept);
    const linked: any = await this.inContext(kept, () => this.auth.complete(google("moved-sub", email)));
    assert.strictEqual(linked.status, "ok");
    assert.notStrictEqual(kept.getSession().userId, uuid);
    // The address of no other account: nobody would open this one again
    const only = await this.ctx();
    const last = async (sub: string, address: string, verified = true) => {
      await this.inContext(only, () => this.auth.complete(google(sub, address, verified)));
      await runAsSystem(async () => {
        const ident = await Ident.ref(Ident.key(address, "email")).getOrNull();
        if (ident?.getUser()?.toString() === only.getSession().userId) await ident.ref().delete();
      });
      await rejectsWith(
        () => this.op("Auth.Unlink", { provider: "google", providerUid: sub, abandon: true }, only),
        "LAST_LOGIN_METHOD"
      );
      only.newSession();
    };
    await last("only-sub", "only@x.com");
    await this.op("Auth.Email.Register", { email: "unvouched@x.com", password: "longenough" });
    await last("only-unverified", "unvouched@x.com", false);
  }

  @test
  async unlinkedAddressDoesNotComeBack() {
    const ctx = await this.ctx();
    await this.inContext(ctx, () => this.auth.complete(google("back-sub", "back@x.com")));
    await this.op("Auth.Unlink", { provider: "email", providerUid: "back@x.com" }, ctx);
    await this.inContext(await this.ctx(), () => this.auth.complete(google("back-sub", "back@x.com")));
    assert.strictEqual(await this.ident("back@x.com"), undefined);
  }

  @test
  async concurrentClaims() {
    const ctx = await this.ctx();
    await this.inContext(ctx, () => this.auth.complete(google("conc-sub", "conc@gmail.com")));
    const me = ctx.getCurrentUserId();
    // The ident appeared after the caller looked for it
    assert.strictEqual(await runAsSystem(() => this.auth.claimEmail("conc@gmail.com", me)), "claimed");
    assert.strictEqual(await runAsSystem(() => this.auth.claimEmail("conc@gmail.com", "someone")), "owned");
    const repo: any = Ident.getRepository();
    const create = repo.create;
    repo.create = async () => {
      throw new Error("store unreachable");
    };
    try {
      await assert.rejects(() => runAsSystem(() => this.auth.claimEmail("new@x.com", me)), /store unreachable/);
    } finally {
      repo.create = create;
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
    assert.deepStrictEqual(
      this.emitted("Authentication.SessionsRevoked").map(evt => evt.reason),
      ["verification"]
    );
    assert.ok((await this.reload(ctx)).isLogged());
  }

  @test
  async loggedUserDoesNotTakeAnAddressHeldUnproven() {
    this.email.getParameters().verification = "after";
    const holder: any = await this.op("Auth.Email.Register", { email: "add@x.com", password: "holder-password" });
    const other = await this.ctx();
    await this.inContext(other, () => this.auth.complete(google("other-sub", "other@gmail.com")));
    this.mailer.sent = [];
    await this.op("Auth.Email.StartVerification", { email: "add@x.com" }, other);
    assert.strictEqual(this.mailer.sent[0].replacements.accountExists, true);
    const token = this.tokenOf(this.lastMailUrl());
    await rejectsWith(() => this.op("Auth.Email.Verify", { token }, other), "ACCOUNT_UNVERIFIED");
    const ident = await this.ident("add@x.com");
    assert.strictEqual(ident.getUser().toString(), holder.user.uuid);
    assert.ok(!ident.isVerified());

    // An address someone proved cannot be taken either
    await runAsSystem(() => ident.ref().patch({ verifiedAt: new Date() } as any));
    await rejectsWith(
      () => this.op("Auth.Email.StartVerification", { email: "add@x.com" }, other),
      "IDENT_LINKED_ELSEWHERE"
    );
    await rejectsWith(() => this.op("Auth.Email.Verify", { token }, other), "IDENT_LINKED_ELSEWHERE");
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

    // The address never proven left with this first proof; the primary one falls back on another proven one
    assert.strictEqual(await this.ident("first@x.com"), undefined);
    await this.op("Auth.Email.StartVerification", { email: "third@x.com" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    await this.op("Auth.Email.StartVerification", { email: "fourth@x.com" }, ctx);
    await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, ctx);
    await this.op("Auth.Email.Primary", { email: "third@x.com" }, ctx);
    // Removing another address leaves the primary one
    await this.op("Auth.Unlink", { provider: "email", providerUid: "second@x.com" }, ctx);
    assert.strictEqual((await this.user(reg.user.uuid)).email, "third@x.com");
    await this.op("Auth.Unlink", { provider: "email", providerUid: "third@x.com" }, ctx);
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
