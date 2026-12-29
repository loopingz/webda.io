import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import {
  forUpdate,
  Ident,
  RevokedAccess,
  runAsSystem,
  useModelMetadata,
  useRouter,
  useService,
  User,
  RefreshToken
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { AuthTest } from "./test/authtest.js";
import { EmailTest } from "./test/emailtest.js";
import { addStubProviders } from "./test/stubprovider.js";
import { signEmailToken } from "./email/tokens.js";

const rejectsWith = (fn: () => Promise<unknown>, code: string) => assert.rejects(fn, (err: any) => err.code === code);

/** The client asks to add the identity to the logged user */
const LINK = { link: true };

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
      const user: any = await User.ref(reg.user.uuid).getForUpdate();
      user.mfa.getFactor("totp").enabledAt = Date.now();
      user.mfa.__recoveryCodes = ["hash"];
      user.keys.publicKeys = [{ kid: "k", alg: "ECDH-ES+A256GCM", jwk: {}, createdAt: 1 }];
      user.keys.__keyring = { v: 1 };
      user.keys.__escrows = { password: { v: 1 } };
      user.keys.devices = [{ id: "d", name: "d", createdAt: 1 }];
      await user.save();
    });
    ctx.getSession().markMfaVerified(["totp"]);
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
      const user: any = await User.ref(uuid).getForUpdate();
      user.mfa.getFactor("totp").enabledAt = Date.now();
      user.keys.publicKeys = [{ kid: "k", alg: "ECDH-ES+A256GCM", jwk: {}, createdAt: 1 }];
      await user.save();
    });
    ctx.getSession().markMfaVerified(["totp"]);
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
   * Ask for a recovery
   * @param email - address
   * @returns the mail, undefined when none was sent
   */
  async recoveryMail(email: string): Promise<any> {
    await this.tick();
    this.mailer.sent = [];
    await this.op("Auth.Password.StartRecovery", { email });
    await this.email.flushMails();
    return this.mailer.sent[0];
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
    await this.inContext(ctx, () => this.auth.complete(google("kept-sub", "kept@gmail.com"), LINK));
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
  async recoveryOfAnUnprovenAddressStoredBeforeTheRule() {
    // The account has a proven identity: the mail for its unproven address has a register link
    for (const [email, recipients] of [
      ["former@x.com", ["former@x.com"]],
      ["eve@y.io, m@x.com", []]
    ] as [string, string[]][]) {
      const uuid = await runAsSystem(async () => {
        const user: any = await User.create({ email } as any, false);
        await user.password.set("longenough");
        await user.save();
        for (const ident of [
          new Ident({ ...Ident.key(email, "email"), email } as any),
          new Ident({ ...Ident.key(`sub-${email}`, "google"), verifiedAt: new Date() } as any)
        ]) {
          ident.setUser(user.getUUID());
          await ident.getRepository().create(ident);
        }
        return user.getUUID();
      });
      assert.strictEqual(await runAsSystem(async () => this.auth.isStale((await this.ident(email))!)), true);
      this.mailer.sent = [];
      await this.op("Auth.Password.StartRecovery", { email });
      await this.email.flushMails();
      assert.deepStrictEqual(
        this.mailer.sent.map((mail: any) => mail.to),
        recipients
      );
      assert.ok(await (await this.user(uuid)).password.verify("longenough"));
    }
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
    assert.match(c.getResponseHeaders().Location, /^https:\/\/app\/reg\?token=.*&accountExists=true&reset=true$/);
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
    const linked: any = await this.inContext(ctx, () => this.auth.complete(google("vouched-sub", email), LINK));
    assert.strictEqual(linked.accountReset, undefined);
    assert.ok((await this.ident(email)).isVerified());
    // Without second factor, for the logins below
    await runAsSystem(async () => {
      const user: any = forUpdate(await this.user(holder.uuid));
      user.mfa.reset();
      await user.save();
    });
    this.events = [];
    const unprove = () =>
      runAsSystem(async () => {
        // As an earlier version left it
        const ident = await Ident.ref(Ident.key(email, "email")).getForUpdate();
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
  async verificationShowsWhatTheAccountHas() {
    this.email.getParameters().verification = "after";
    const email = "known@x.com";
    // Somebody opened the account with the usual password of the owner, and added an identity
    const holder = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: "holder-password" }, holder);
    await this.inContext(holder, () =>
      this.auth.complete(google("known-holder", "known-holder@gmail.com", false), LINK)
    );
    const owner = await this.ctx();
    await this.op("Auth.Email.Login", { email, password: "holder-password" }, owner);
    await this.op("Auth.Email.StartVerification", { email }, owner);
    const token = this.tokenOf(this.lastMailUrl());
    const { userId, authAt } = owner.getSession();
    // An older session logs in again first: nothing changes, and the link still works
    owner.getSession().authAt = Date.now() - 3600_000;
    await rejectsWith(() => this.op("Auth.Email.Verify", { token }, owner), "REAUTHENTICATION_REQUIRED");
    const page: any = Object.assign(owner, { parameter: () => token });
    await this.inContext(page, () => (this.email as any).verifyRedirect(page));
    assert.strictEqual(
      page.getResponseHeaders().Location,
      `https://app/confirm?reason=REAUTHENTICATION_REQUIRED&token=${encodeURIComponent(token)}`
    );
    assert.ok(!(await this.ident(email)).isVerified());
    assert.ok(owner.getSession().isLogged());
    await this.op("Auth.Email.Login", { email, password: "holder-password" }, owner);
    assert.ok(owner.getSession().authAt >= authAt);
    const res: any = await this.op("Auth.Email.Verify", { token }, owner);
    // The owner sees the one they did not add, and removes it
    const seen = res.identities.map((i: any) => [i.provider, i.providerUid, !!i.verifiedAt]);
    assert.deepStrictEqual(seen.sort(), [
      ["email", email, true],
      ["google", "known-holder", false]
    ]);
    assert.ok(res.identities.some((i: any) => i.email === "known-holder@gmail.com"));
    assert.deepStrictEqual(res.secondFactors, []);
    assert.deepStrictEqual(this.events, []);
    await this.op("Auth.Unlink", { provider: "google", providerUid: "known-holder" }, owner);
    // The link followed again, later, changes nothing and asks nothing
    owner.getSession().authAt = Date.now() - 3600_000;
    const again: any = await this.op("Auth.Email.Verify", { token }, owner);
    assert.strictEqual(again.identities.length, 1);
    assert.strictEqual(owner.getSession().userId, userId);
  }

  @test
  async refreshingIsNotALogin() {
    const ctx = await this.ctx();
    const login: any = await this.op("Auth.Email.Register", { email: "mobile@x.com", password: "longenough" }, ctx);
    let n = 0;
    const adds = async (accessToken: string) => {
      const caller = await this.ctx();
      caller.setSession(await this.bearer(accessToken));
      assert.ok(caller.getSession().isLogged());
      return this.op("Auth.Email.StartVerification", { email: `another${n++}@x.com` }, caller);
    };
    let { refreshToken } = login;
    const refresh = async () => {
      const tokens: any = await this.op("Auth.Refresh", { refreshToken });
      ({ refreshToken } = tokens);
      return tokens.accessToken;
    };
    await adds(await refresh());
    const { userId, authAt } = ctx.getSession();
    const now = vi.spyOn(Date, "now").mockReturnValue(authAt + 600_000);
    try {
      for (let i = 0; i < 2; i++) {
        const accessToken = await refresh();
        assert.strictEqual((await this.bearer(accessToken)).authAt, authAt);
        await rejectsWith(() => adds(accessToken), "REAUTHENTICATION_REQUIRED");
      }
      // Issued by an earlier version, that did not keep the time of the login
      await runAsSystem(async () => {
        for await (const token of RefreshToken.iterate("userId = ?", [userId])) {
          await token.ref().removeAttribute("authAt" as any);
        }
      });
      const accessToken = await refresh();
      assert.strictEqual((await this.bearer(accessToken)).authAt, undefined);
      await rejectsWith(() => adds(accessToken), "REAUTHENTICATION_REQUIRED");
      const again: any = await this.op("Auth.Email.Login", { email: "mobile@x.com", password: "longenough" });
      await adds(again.accessToken);
    } finally {
      now.mockRestore();
    }
  }

  @test
  async addressProvedWhileItIsTakenStays() {
    const held = await this.stale("race", ["google"]);
    const stored = (await this.ident(held.first)) as Ident;
    await runAsSystem(async () => {
      await stored.ref().patch({ verifiedAt: new Date() } as any);
      // Read before the owner proved it
      stored.verifiedAt = undefined;
      const holderOf = vi.spyOn(this.auth, "holderOf").mockResolvedValue(undefined);
      try {
        assert.strictEqual(await this.auth.claimEmail(held.first, "somebody", stored), "owned");
      } finally {
        holderOf.mockRestore();
      }
    });
    assert.strictEqual((await this.ident(held.first))!.getUser().toString(), held.uuid);
    // Same thing when the register link is used
    const token = await this.inContext(held.ctx, () => signEmailToken("register", { email: held.first }));
    await runAsSystem(() => stored.ref().patch({ verifiedAt: null } as any));
    const releaseAddress = this.auth.releaseAddress.bind(this.auth);
    const release = vi.spyOn(this.auth, "releaseAddress").mockImplementation(async ident => {
      await stored.ref().patch({ verifiedAt: new Date() } as any);
      return releaseAddress(ident);
    });
    try {
      await rejectsWith(
        () => this.op("Auth.Email.Register", { email: held.first, password: "longenough", token }),
        "ACCOUNT_EXISTS"
      );
      assert.strictEqual(release.mock.calls.length, 1);
    } finally {
      release.mockRestore();
    }
    assert.strictEqual((await this.ident(held.first))!.getUser().toString(), held.uuid);
  }

  @test
  async lostAddressIsOnlyToldToWhoUsedIt() {
    const lost = async (name: string, provenAt?: Date) => {
      const idents = [
        new Ident({ ...Ident.key(`${name}@x.com`, "email"), email: `${name}@x.com` } as any),
        new Ident({ ...Ident.key(name, "google"), email: `${name}@y.com`, verifiedAt: provenAt } as any)
      ];
      await runAsSystem(async () => {
        const user: any = await User.create({} as any);
        for (const ident of idents) {
          ident.setUser(user.getUUID());
          await ident.getRepository().create(ident);
        }
        assert.strictEqual(await this.auth.releaseAddress(idents[0]), true);
      });
      await this.email.flushMails();
    };
    const log = vi.spyOn(this.auth, "log" as any);
    this.mailer.sent = [];
    try {
      // Without password, the address was no way to log in
      await lost("no-password", new Date());
      assert.ok(!log.mock.calls.some(c => /lost an address/.test(`${c[1]}`)));
      // No proven address to write to: only the log keeps it, without the address
      await lost("no-proof");
      const line = log.mock.calls.find(c => /lost an address/.test(`${c[1]}`))!;
      assert.strictEqual(line[0], "INFO");
      assert.ok(!`${line[1]}`.includes("@"));
      assert.deepStrictEqual(this.mailer.sent, []);
    } finally {
      log.mockRestore();
    }
  }

  @test
  async unprovenAddressOfAProvenAccount() {
    this.email.getParameters().verification = "after";
    let n = 0;
    for (const others of [["email"], ["google"], ["email", "google"]] as ("email" | "google")[][]) {
      const kept = others.map(o => `${o}+`);
      const whole = { idents: ["email-", ...kept].sort(), mfa: true, keys: true };
      const left = { idents: kept.sort(), mfa: true, keys: true };
      const verified = { ...whole, idents: ["email+", ...kept].sort() };
      const make = () => this.stale(`stale${n++}`, others);
      const follow = async (route: "recoverRedirect" | "verifyRedirect", token: string) => {
        const page: any = Object.assign(await this.ctx(), { parameter: () => token });
        await this.inContext(page, () => (this.email as any)[route](page));
        return page.getResponseHeaders().Location;
      };
      // The account keeps the rest, and its owner is told by the address he proved
      const taken = async (a: any, by: string) => {
        assert.notStrictEqual(by, a.uuid);
        assert.strictEqual((await this.ident(a.first)).getUser().toString(), by);
        assert.deepStrictEqual(await this.stateOf(a.uuid), left);
        assert.strictEqual((await this.user(a.uuid)).email, others.includes("email") ? a.proven : undefined);
        await this.email.flushMails();
        const told: any = this.mailer.sent.find((m: any) => m.template === "EMAIL_ADDRESS_REMOVED");
        assert.deepStrictEqual([told.to, told.replacements], [a.proven, { to: a.proven, email: a.first }]);
        this.mailer.sent = [];
      };

      // Owner: the password still logs in
      let a = await make();
      const session = a.ctx.getSession();
      const again = await this.ctx();
      const login: any = await this.op("Auth.Email.Login", { email: a.first, password: "owner-password" }, again);
      assert.strictEqual(login.status, "mfa_required");
      assert.strictEqual(again.getSession().userId, a.uuid);
      // verification: only with a session of the account, one more proven address, nothing removed
      await this.op("Auth.Email.StartVerification", { email: a.first }, a.ctx);
      const verify = this.tokenOf(this.lastMailUrl());
      await assert.rejects(
        async () => this.op("Auth.Email.Verify", { token: verify }, await this.ctx()),
        /Login required/
      );
      assert.match(await follow("verifyRedirect", verify), /^https:\/\/app\/confirm\?reason=LOGIN_REQUIRED&/);
      assert.deepStrictEqual(await this.stateOf(a.uuid), whole);
      const shown: any = await this.op("Auth.Email.Verify", { token: verify }, a.ctx);
      assert.strictEqual(shown.status, "verified");
      assert.strictEqual(shown.identities.length, others.length + 1);
      assert.deepStrictEqual(shown.secondFactors, ["totp"]);
      assert.strictEqual(a.ctx.getSession(), session);
      assert.deepStrictEqual(await this.stateOf(a.uuid), verified);

      // Whoever receives the mails: a recovery link signed before does nothing
      a = await make();
      const { changedAt: pwdAt } = (await this.user(a.uuid)).password;
      const claims = { email: a.first, sub: a.uuid, pwdAt };
      const link = await this.inContext(a.ctx, () => signEmailToken("recover", claims));
      await rejectsWith(
        () => this.op("Auth.Password.Recover", { token: link, password: "new-password" }),
        "TOKEN_INVALID"
      );
      assert.strictEqual(await follow("recoverRedirect", link), "https://app/ko?reason=TOKEN_INVALID");
      // a recovery sends the register link, which leads to an account of their own
      this.auth.getParameters().registration = false;
      assert.strictEqual(await this.recoveryMail(a.first), undefined);
      this.auth.getParameters().registration = true;
      const mail = await this.recoveryMail(a.first);
      assert.strictEqual(mail.template, "EMAIL_REGISTER");
      assert.strictEqual(mail.replacements.otherAccount, true);
      assert.strictEqual(mail.replacements.accountExists, false);
      const token = this.tokenOf(mail.replacements.url);
      assert.match(await follow("verifyRedirect", token), /^https:\/\/app\/reg\?token=.*&otherAccount=true$/);
      await rejectsWith(
        () => this.op("Auth.Email.Register", { email: a.first, password: "short", token }),
        "PASSWORD_POLICY"
      );
      assert.deepStrictEqual(await this.stateOf(a.uuid), whole);
      // even with the password of the account
      const mine: any = await this.op("Auth.Email.Register", { email: a.first, password: "owner-password", token });
      await taken(a, mine.user.uuid);

      // So do a provider that vouches for the address
      a = await make();
      const sso: any = await this.inContext(await this.ctx(), () => this.auth.complete(google(`own${n}`, a.first)));
      assert.strictEqual(sso.unverifiedAccount, undefined);
      assert.strictEqual(sso.user.email, a.first);
      await taken(a, sso.user.uuid);

      // and a verification from another account
      a = await make();
      const other = await this.ctx();
      await this.inContext(other, () => this.auth.complete(google(`other${n}`, `other${n}@gmail.com`)));
      await this.op("Auth.Email.StartVerification", { email: a.first }, other);
      await this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, other);
      await taken(a, other.getSession().userId);

      // Owner, provider: linking an identity that vouches for the address proves it
      a = await make();
      await this.inContext(a.ctx, () => this.auth.complete(google(`self${n}`, a.first), LINK));
      assert.deepStrictEqual(await this.stateOf(a.uuid), {
        ...verified,
        idents: ["google+", ...verified.idents].sort()
      });

      // Owner, recovery: with the proven address
      if (!others.includes("email")) continue;
      a = await make();
      const recovery = this.tokenOf((await this.recoveryMail(a.proven)).replacements.url);
      await this.op("Auth.Password.Recover", { token: recovery, password: "new-password" });
      assert.deepStrictEqual(await this.stateOf(a.uuid), whole);
    }
    assert.deepStrictEqual(this.emitted("Authentication.AccountReset"), []);
  }

  @test
  async ownerWhoCannotBeToldLosesOnlyTheAddress() {
    this.email.getParameters().verification = "after";
    const take = async (name: string) => {
      const a = await this.stale(name, ["google"]);
      this.mailer.sent = [];
      return async () => {
        await this.inContext(await this.ctx(), () => this.auth.complete(google(`${name}-new`, a.first)));
        await this.email.flushMails();
        assert.deepStrictEqual(this.mailer.sent, []);
        assert.deepStrictEqual(await this.stateOf(a.uuid), { idents: ["google+"], mfa: true, keys: true });
      };
    };
    // Without mailer
    let release = await take("nomailer");
    const { mailer } = this.email.getParameters();
    this.email.getParameters().mailer = "NoMailer";
    try {
      await release();
    } finally {
      this.email.getParameters().mailer = mailer;
    }
    // Without address proven
    release = await take("noaddress");
    await runAsSystem(() => Ident.ref(Ident.key("noaddress-sub", "google")).patch({ email: null } as any));
    await release();
    // An account deleted since: nothing to say to who receives the mails
    const reg: any = await this.op("Auth.Email.Register", { email: "ghost@x.com", password: "longenough" });
    const left = await this.ident("ghost@x.com");
    await runAsSystem(async () => {
      await User.ref(reg.user.uuid).delete();
      // The deletion takes the idents away: an earlier version left them
      assert.strictEqual(await this.ident("ghost@x.com"), undefined);
      await left.getRepository().create(left);
    });
    const { replacements } = await this.registerMail("ghost@x.com");
    assert.deepStrictEqual([replacements.accountExists, replacements.otherAccount], [false, false]);
  }

  @test
  async linkingFromTheSessionRemovesNothing() {
    this.email.getParameters().verification = "none";
    const whole = { mfa: true, keys: true };
    let n = 0;
    const link = async (add: (holder: any, email: string) => Promise<any>, idents: string[]) => {
      const email = `whole${n++}@x.com`;
      const holder = await this.holder(email, `whole${n}`);
      const session = holder.ctx.getSession();
      const res = await add(holder, email);
      assert.strictEqual(res?.accountReset, undefined);
      // The second address of holder() is there too
      assert.deepStrictEqual(await this.stateOf(holder.uuid), { ...whole, idents: ["email-", ...idents].sort() });
      assert.strictEqual((await this.user(holder.uuid)).email, email);
      assert.strictEqual(holder.ctx.getSession().userId, session.userId);
      const again = await this.ctx();
      await this.op("Auth.Email.Login", { email, password: "holder-password" }, again);
      assert.strictEqual(again.getSession().userId, holder.uuid);
      return { email, holder };
    };
    const complete = (identity: any) => (h: any) => this.inContext(h.ctx, () => this.auth.complete(identity, LINK));
    // Another address of the provider, vouched for or not
    await link(complete(google("whole-a", "whole-a@gmail.com")), ["email-", "email+", "google+"]);
    await link(complete(google("whole-b", "whole-b@gmail.com", false)), ["email-", "google-"]);
    // The same address
    await link(
      (h, email) => this.inContext(h.ctx, () => this.auth.complete(google("whole-c", email), LINK)),
      ["email+", "google+"]
    );
    await link(
      (h, email) => this.inContext(h.ctx, () => this.auth.linkIdentity(google("whole-d", email))),
      ["email+", "google+"]
    );
    await link(
      h => this.inContext(h.ctx, () => this.auth.linkIdentity(google("whole-e", "whole-e@gmail.com"))),
      ["email-", "google+"]
    );
    // Another address, even when nothing keeps it meanwhile
    await link(
      async h => {
        await this.op("Auth.Email.StartVerification", { email: "whole-f@x.com" }, h.ctx);
        await runAsSystem(async () => (await this.ident("whole-f@x.com")).ref().delete());
        return this.op("Auth.Email.Verify", { token: this.tokenOf(this.lastMailUrl()) }, h.ctx);
      },
      ["email-", "email+"]
    );
    assert.deepStrictEqual(this.events, []);
  }

  @test
  async addingAnIdentityNeedsARecentLogin() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "recent@x.com", password: "longenough" }, ctx);
    const complete = (sub: string, startedAt?: number) =>
      this.inContext(ctx, () => this.auth.complete(google(sub, `${sub}@gmail.com`), { startedAt, link: true }));
    await complete("recent-a");
    // A link ends in the session that asked for it: the cookie keeps its login time
    const first = await this.reload(ctx);
    assert.strictEqual(typeof first.authAt, "number");
    const carrier: any = Object.assign(await this.ctx(), {});
    carrier.setSession(first);
    assert.strictEqual((await this.reload(carrier)).authAt, first.authAt);
    const session = ctx.getSession();
    session.authAt = Date.now() - 3600_000;
    const code = "REAUTHENTICATION_REQUIRED";
    await rejectsWith(() => complete("recent-b"), code);
    await rejectsWith(
      () => this.inContext(ctx, () => this.auth.linkIdentity(google("recent-b", "recent-b@gmail.com"))),
      code
    );
    await rejectsWith(() => this.op("Auth.Email.StartVerification", { email: "more@x.com" }, ctx), code);
    assert.strictEqual(await this.ident("more@x.com"), undefined);
    // The address of the account can always be verified
    await this.op("Auth.Email.StartVerification", { email: "recent@x.com" }, ctx);
    // Asked right after the login
    await complete("recent-b", session.authAt + 1000);
    ctx.getSession().authAt = Date.now() - 3600_000;
    // An identity of the account logs in again
    await complete("recent-a");
    await complete("recent-c");
    // An application may accept any session
    ctx.getSession().authAt = undefined;
    await rejectsWith(() => complete("recent-d"), code);
    this.auth.getParameters().reauthMaxAge = 0;
    try {
      await complete("recent-d");
    } finally {
      this.auth.getParameters().reauthMaxAge = 300;
    }
  }

  @test
  async distrustedProviderDoesNotProveAnAddress() {
    this.email.getParameters().verification = "after";
    const email = "distrust@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: "holder-password" }, ctx);
    await this.inContext(ctx, () => this.auth.complete(google("distrust-sub", email), LINK));
    await runAsSystem(async () => (await this.ident(email)).ref().patch({ verifiedAt: null } as any));
    assert.ok(await runAsSystem(async () => this.auth.isProven(await this.ident(email))));
    const provider: any = (this.auth as any).getProvider("google");
    provider.getEmailPolicy = () => ({ trustEmailVerification: false });
    try {
      assert.ok(!(await runAsSystem(async () => this.auth.isProven(await this.ident(email)))));
      assert.strictEqual((await this.recoveryMail(email)).template, "EMAIL_REGISTER");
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
        const user: any = await User.ref(session.userId).getForUpdate();
        user.mfa.getFactor("totp").enabledAt = enabledAt;
        await user.save();
      });
    await arm(Date.now());
    await assert.rejects(abandon, /Verified login required/);
    await arm();
    // Nobody could log in to the other account: it does not exist anymore, or has no login method
    const holder = await this.user(kept.user.uuid);
    const give = async (uuid: string) => {
      const ident = forUpdate(await this.ident(email));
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
  async addressVerifiedAfterAnIdentityIsLinked() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "usual@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    await this.inContext(ctx, () => this.auth.complete(google("usual-sub", "usual@gmail.com"), LINK));
    // The link received at the registration proves the address, without any other change
    const follow = async (session: any, token: string) => {
      const c: any = Object.assign(session, { parameter: () => token });
      await this.inContext(c, () => (this.email as any).verifyRedirect(c));
      return c.getResponseHeaders().Location;
    };
    assert.strictEqual(await follow(ctx, token), "https://app/ok?validation=email&identities=3&secondFactors=0");
    assert.strictEqual((await this.op<any[]>("Auth.Idents", {}, ctx)).length, 3);
    // Without other identity either; the page can show what gives access to the account
    const holder = await this.holder("mistyped@x.com", "mistyped");
    await this.op("Auth.Email.StartVerification", { email: "mistyped@x.com" }, holder.ctx);
    await this.tick();
    assert.strictEqual(
      await follow(holder.ctx, this.tokenOf(this.lastMailUrl())),
      "https://app/ok?validation=email&identities=2&secondFactors=1"
    );
    assert.deepStrictEqual(await this.stateOf(holder.uuid), { idents: ["email+", "email-"], mfa: true, keys: true });
    assert.ok((await this.reload(holder.ctx)).isLogged());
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
    const token = await this.inContext(ctx, () => signEmailToken("register", { email }));
    await dated(() => this.op("Auth.Email.Register", { email, password: "longenough", token }));
    // Recovery of a proven address, then of one held unproven
    for (const verifiedAt of [new Date(), null]) {
      await runAsSystem(async () => (await this.ident(email)).ref().patch({ verifiedAt } as any));
      const { changedAt: pwdAt } = (await this.user(userId)).password;
      const link = await this.inContext(ctx, () => signEmailToken("recover", { email, sub: userId, pwdAt }));
      await dated(() => this.op("Auth.Password.Recover", { token: link, password: "brandnewpass" }));
    }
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
  async bearerCallerVerifies() {
    this.email.getParameters().verification = "after";
    const ctx = await this.ctx();
    const reg: any = await this.op("Auth.Email.Register", { email: "bearer@x.com", password: "longenough" }, ctx);
    const token = this.tokenOf(this.lastMailUrl());
    const caller = await this.ctx();
    caller.setSession(await this.bearer(reg.accessToken));
    const res: any = await this.op("Auth.Email.Verify", { token }, caller);
    assert.strictEqual(res.status, "verified");
    assert.ok((await this.bearer(reg.accessToken)).isLogged());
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
    const linked: any = await this.inContext(kept, () => this.auth.complete(google("moved-sub", email), LINK));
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

    // The address never proven is still there; the primary one falls back on another proven one
    assert.ok(!(await this.ident("first@x.com")).isVerified());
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
          baseUrl: "https://api.test",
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
