import { suite, test } from "@webda/test";
import * as assert from "assert";
import { hotp, Ident, runAsSystem, totpStep, User, useService } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { Authentication } from "./authentication.service.js";
import { EmailPasswordProvider } from "./email/emailpassword.service.js";
import { signEmailToken } from "./email/tokens.js";
import { TotpService } from "./mfa/totp.service.js";
import { AuthTest } from "./test/authtest.js";
import { addStubProviders, stubProvidersConfig } from "./test/stubprovider.js";

const PASSWORD = "password123";

/**
 * Requests reading and writing the same account at the same moment. Their order never depends on time: a write waits
 * for the other request, or the other request runs inside it
 */
@suite
class ConcurrentWritesTest extends AuthTest {
  auth: Authentication;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService", models: ["Webda/User"] },
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess"]
        },
        DefinedMailer: { type: "WebdaTest/Mailer" },
        Authentication: { type: "Webda/Authentication" },
        TokenService: { type: "Webda/TokenService" },
        emailAuth: {
          type: "Webda/EmailPasswordProvider",
          mailer: "DefinedMailer",
          baseUrl: "https://api.test",
          verification: "none",
          redirects: {
            verified: "https://app/verified",
            failure: "https://app/failure",
            register: "https://app/register",
            recover: "https://app/recover"
          }
        },
        totpService: { type: "Webda/TotpService" },
        ...stubProvidersConfig("google")
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.getNamespace = () => "Webda";
    app.addModda("Webda/Authentication", Authentication as any);
    app.addModda("Webda/EmailPasswordProvider", EmailPasswordProvider as any);
    app.addModda("Webda/TotpService", TotpService as any);
    addStubProviders(app, "google");
  }

  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
  }

  async afterEach() {
    for (const model of [User, Ident] as any[]) delete model.getRepository().patch;
    await super.afterEach();
  }

  /**
   * Run code between the read and the first write of an attribute
   * @param model - the model written
   * @param attribute - the attribute
   * @param other - what the other request does
   */
  beforeWrite(model: any, attribute: string, other: () => Promise<unknown>): void {
    const repo = model.getRepository();
    const patch = repo.patch.bind(repo);
    repo.patch = async (...args: any[]) => {
      if (!(attribute in args[1])) return patch(...args);
      delete repo.patch;
      await runAsSystem(other);
      return patch(...args);
    };
  }

  /**
   * Hold the first writes of an attribute of the user until several requests are about to do one
   * @param attribute - the attribute
   * @param requests - the number of requests
   */
  meetBeforeWriting(attribute: string, requests: number): void {
    const repo: any = User.getRepository();
    const patch = repo.patch.bind(repo);
    let release: () => void;
    const all = new Promise<void>(resolve => (release = resolve));
    let arrived = 0;
    repo.patch = async (...args: any[]) => {
      if (attribute in args[1] && ++arrived <= requests) {
        if (arrived === requests) release();
        await all;
      }
      return patch(...args);
    };
  }

  /**
   * @param uuid - user id
   * @returns the stored user
   */
  stored(uuid: string): Promise<any> {
    return runAsSystem(() => User.ref(uuid).get());
  }

  /**
   * Register an account with a TOTP factor
   * @param email - its address
   * @returns its id, its secret and its recovery codes
   */
  async secured(email: string) {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: PASSWORD }, ctx);
    const { userId } = ctx.getSession();
    const { secret }: any = await this.op("User.Mfa.Enroll", { method: "totp" }, ctx);
    const code = hotp(secret, totpStep());
    const { recoveryCodes }: any = await this.op("User.Mfa.Confirm", { method: "totp", code }, ctx);
    return { ctx, userId, secret, recoveryCodes };
  }

  /**
   * @param email - address of the account
   * @returns a session waiting for the second factor
   */
  async pending(email: string) {
    const ctx = await this.ctx();
    const login: any = await this.op("Auth.Email.Login", { email, password: PASSWORD }, ctx);
    assert.strictEqual(login.status, "mfa_required");
    return ctx;
  }

  @test
  async oneCodeOpensOneSession() {
    const email = "twice@x.com";
    const { secret, recoveryCodes, userId } = await this.secured(email);
    for (const [operation, input] of [
      ["User.Mfa.Verify", { method: "totp", code: hotp(secret, totpStep() + 1) }],
      ["User.Mfa.Recover", { code: recoveryCodes[0] }]
    ] as [string, any][]) {
      const sessions = [await this.pending(email), await this.pending(email)];
      this.meetBeforeWriting("mfa", 2);
      const results = await Promise.allSettled(sessions.map(ctx => this.op(operation, input, ctx)));
      delete (User.getRepository() as any).patch;
      const refused = results.filter(r => r.status === "rejected").map((r: any) => r.reason.code);
      assert.deepStrictEqual(refused, ["INVALID_MFA_CODE"], `${operation} should accept a code once`);
      assert.strictEqual(sessions.filter(ctx => ctx.getSession().isLogged()).length, 1);
    }
    assert.strictEqual((await this.stored(userId)).mfa.__recoveryCodes.length, 9);
  }

  @test
  async secondFactorChangesKeepTheAccount() {
    const email = "enroll@x.com";
    const { ctx, userId, secret } = await this.secured(email);
    const newPassword = async () => {
      const user = await this.stored(userId);
      await user.password.set("brand-new-password");
      await user.ref().patch({ password: user.password, _roles: ["none"] });
    };
    this.beforeWrite(User, "mfa", newPassword);
    await this.op("User.Mfa.Disable", { method: "totp", code: hotp(secret, totpStep() + 1) }, ctx);
    const user = await this.stored(userId);
    assert.ok(await user.password.verify("brand-new-password"));
    assert.deepStrictEqual([user._roles, user.mfa.methods()], [["none"], []]);
  }

  @test
  async recoveryLinkIsUsedOnce() {
    const email = "link@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: PASSWORD }, ctx);
    const { userId } = ctx.getSession();
    for (const verifiedAt of [new Date(), null]) {
      await runAsSystem(async () => Ident.ref(Ident.key(email, "email")).patch({ verifiedAt } as any));
      const { changedAt: pwdAt } = (await this.stored(userId)).password;
      const token = await this.inContext(ctx, () => signEmailToken("recover", { email, sub: userId, pwdAt }));
      this.beforeWrite(User, "password", async () => {
        const user = await this.stored(userId);
        await user.password.set("set-meanwhile");
        await user.save();
      });
      await assert.rejects(
        () => this.op("Auth.Password.Recover", { token, password: "from-the-link" }),
        (err: any) => err.code === "TOKEN_INVALID"
      );
      assert.ok(await (await this.stored(userId)).password.verify("set-meanwhile"));
    }
  }

  @test
  async passwordChangedTwice() {
    const email = "change@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: PASSWORD }, ctx);
    const { userId } = ctx.getSession();
    this.beforeWrite(User, "password", async () => {
      const user = await this.stored(userId);
      await user.password.set("set-meanwhile");
      await user.save();
    });
    await assert.rejects(
      () => this.op("Auth.Password.Change", { current: PASSWORD, next: "too-late-password" }, ctx),
      (err: any) => err.getResponseCode() === 409
    );
    assert.ok(await (await this.stored(userId)).password.verify("set-meanwhile"));
  }

  @test
  async factorsWrittenAllTheTime() {
    const { ctx, userId, secret } = await this.secured("busy@x.com");
    const repo: any = User.getRepository();
    const patch = repo.patch.bind(repo);
    let revision = 0;
    repo.patch = async (...args: any[]) => {
      if ("mfa" in args[1]) {
        const { mfa } = await this.stored(userId);
        mfa.__revision = `r${revision++}`;
        await patch(userId, { mfa });
      }
      return patch(...args);
    };
    const code = hotp(secret, totpStep() + 1);
    const verify = () => this.op("User.Mfa.Verify", { method: "totp", code }, ctx);
    await assert.rejects(verify, (err: any) => err.code === "INVALID_MFA_CODE");
    assert.strictEqual(revision, 6, "it should give up");
    repo.patch = async (...args: any[]) => {
      if ("mfa" in args[1]) throw new Error("Unavailable");
      return patch(...args);
    };
    await assert.rejects(verify, /Unavailable/);
    delete repo.patch;
    // Nothing was used
    await verify();
  }

  @test
  async failuresOfTheStoreAreRaised() {
    const email = "failing@x.com";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email, password: PASSWORD }, ctx);
    const { userId } = ctx.getSession();
    const { changedAt: pwdAt } = (await this.stored(userId)).password;
    const token = await this.inContext(ctx, () => signEmailToken("recover", { email, sub: userId, pwdAt }));
    const unavailable = async () => {
      throw new Error("Unavailable");
    };
    this.beforeWrite(User, "password", unavailable);
    await assert.rejects(
      () => this.op("Auth.Password.Change", { current: PASSWORD, next: "another-password" }, ctx),
      /Unavailable/
    );
    this.beforeWrite(User, "password", unavailable);
    await assert.rejects(() => this.op("Auth.Password.Recover", { token, password: "from-the-link" }), /Unavailable/);
    assert.ok(await (await this.stored(userId)).password.verify(PASSWORD));
  }

  @test
  async endingWhatIsOlderKeepsANewPassword() {
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: "stamp@x.com", password: PASSWORD }, ctx);
    const { userId } = ctx.getSession();
    const stamp = async () => {
      const user = await this.stored(userId);
      await runAsSystem(() => (this.auth as any).stampPassword(user));
    };
    this.beforeWrite(User, "password", async () => {
      const user = await this.stored(userId);
      await user.password.set("set-meanwhile");
      await user.save();
    });
    await stamp();
    assert.ok(await (await this.stored(userId)).password.verify("set-meanwhile"));
    // An account deleted meanwhile is not created again
    this.beforeWrite(User, "password", () => User.ref(userId).delete());
    await assert.rejects(stamp);
    assert.strictEqual(await runAsSystem(() => User.ref(userId).exists()), false);
  }

  @test
  async anIdentGoesToOneAccount() {
    const link = async (sub: string) => {
      const ctx = await this.ctx();
      await this.op("Auth.Email.Register", { email: `${sub}@x.com`, password: PASSWORD }, ctx);
      const key = Ident.key(sub, "google");
      await runAsSystem(() => Ident.getRepository().create(new Ident(key as any)));
      this.beforeWrite(Ident, "_user", () => Ident.ref(key).patch({ _user: "somebody" } as any));
      return { ctx, key };
    };
    const identity = (sub: string): any => ({ provider: "google", providerUid: sub, amr: ["google"] });
    const linked = await link("linked");
    await assert.rejects(
      () => this.inContext(linked.ctx, () => this.auth.linkIdentity(identity("linked"))),
      (err: any) => err.code === "IDENT_LINKED_ELSEWHERE"
    );
    const adopted = await link("adopted");
    await assert.rejects(
      () => this.inContext(adopted.ctx, () => this.auth.complete(identity("adopted"), { link: true })),
      (err: any) => err.code === "IDENT_LINKED_ELSEWHERE"
    );
    for (const { key } of [linked, adopted]) {
      assert.strictEqual((await runAsSystem(() => Ident.ref(key).get())).getUser().toString(), "somebody");
    }
    // An address too, and a login that registered a user for nothing opens the account that got the ident
    const address = await link("address");
    const winner = address.ctx.getSession().userId;
    const key = Ident.key("free@x.com", "email");
    const free = await runAsSystem(() => Ident.getRepository().create(new Ident(key as any)));
    delete (Ident.getRepository() as any).patch;
    this.beforeWrite(Ident, "_user", () => Ident.ref(key).patch({ _user: winner, verifiedAt: new Date() } as any));
    assert.strictEqual(await runAsSystem(() => this.auth.claimEmail("free@x.com", "u", free as any)), "owned");
    const google = Ident.key("first", "google");
    await runAsSystem(() => Ident.getRepository().create(new Ident({ ...google, verifiedAt: new Date() } as any)));
    this.beforeWrite(Ident, "_user", () => Ident.ref(google).patch({ _user: winner } as any));
    const users = async () => (await runAsSystem(() => User.query(""))).results.length;
    const before = await users();
    const anonymous = await this.ctx();
    await this.inContext(anonymous, () => this.auth.complete(identity("first")));
    assert.deepStrictEqual([anonymous.getSession().userId, await users()], [winner, before]);
    // Any other failure is raised
    const failing = await link("broken");
    this.beforeWrite(Ident, "_user", async () => {
      throw new Error("Unavailable");
    });
    await assert.rejects(
      () => this.inContext(failing.ctx, () => this.auth.linkIdentity(identity("broken"))),
      /Unavailable/
    );
  }
}
