import { suite, test } from "@webda/test";
import * as assert from "assert";
import { AttemptLedger, Ident, runAsSystem, User } from "@webda/core";
import { EmailTest } from "../test/emailtest.js";
import { LoginAttempts } from "./loginattempts.model.js";
import { AccountExists, InvalidCredentials, PasswordPolicyError, Throttled } from "../errors.js";

const code = (cls: { name: string }) =>
  cls.name === "PasswordPolicyError" ? "PASSWORD_POLICY" : cls.name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
const rejectsWith = (fn: () => Promise<unknown>, cls: { name: string }) =>
  assert.rejects(fn, (err: any) => err.code === code(cls));

@suite
class EmailLoginTest extends EmailTest {
  /** @override */
  async beforeEach() {
    await super.beforeEach();
    // The service outlives a test, and every test has the same client address
    for (const ledger of ["sources", "registrations"]) {
      (this.email as any)[ledger] = new AttemptLedger();
    }
    await runAsSystem(async () => {
      for await (const record of LoginAttempts.iterate("")) await record.delete();
    });
  }

  @test
  async registerAfterThenLogin() {
    const ctx = await this.ctx();
    const res: any = await this.op(
      "Auth.Email.Register",
      { email: " New_User@X.com ", password: "longenough", profile: { displayName: "N" } },
      ctx
    );
    assert.strictEqual(res.status, "ok");
    assert.ok(ctx.getSession().isLogged());
    assert.strictEqual(this.mailer.sent.length, 1);
    assert.strictEqual(this.mailer.sent[0].template, "EMAIL_REGISTER");
    assert.strictEqual(this.mailer.sent[0].to, "new_user@x.com");
    const ident = await Ident.ref(Ident.key("new_user@x.com", "email")).get();
    assert.ok(!ident.isVerified());
    assert.strictEqual(res.user.displayName, "N");
    assert.strictEqual(JSON.stringify(res).includes("__hash"), false);
    assert.strictEqual(JSON.stringify(res).includes("password"), false);
    const again: any = await this.op("Auth.Email.Login", { email: "NEW_USER@x.com", password: "longenough" });
    assert.strictEqual(again.status, "ok");
    assert.strictEqual(JSON.stringify(again).includes("__hash"), false);
    assert.strictEqual(JSON.stringify(again).includes("password"), false);
    // The refresh family is server-side bookkeeping: only the tokens are answered
    const answered = ["accessToken", "expiresIn", "refreshToken", "status", "user"];
    assert.deepStrictEqual(Object.keys(res).sort(), answered);
    assert.deepStrictEqual(Object.keys(again).sort(), answered);
    const refreshed: any = await this.op("Auth.Refresh", { refreshToken: again.refreshToken });
    assert.deepStrictEqual(Object.keys(refreshed).sort(), ["accessToken", "expiresIn", "refreshToken"]);
  }

  @test
  async registerBeforeRequiresToken() {
    this.email.getParameters().verification = "before";
    const first: any = await this.op("Auth.Email.Register", { email: "b@x.com", password: "longenough" });
    assert.deepStrictEqual(first, { status: "verification_sent" });
    // Only the send throttle is tracked until the link is used
    assert.ok(!(await Ident.ref(Ident.key("b@x.com", "email")).get()).getUser());
    await this.email.flushMails();
    const token = this.tokenOf(this.lastMailUrl());
    const res: any = await this.op("Auth.Email.Register", { email: "b@x.com", password: "longenough", token });
    assert.strictEqual(res.status, "ok");
    assert.ok((await Ident.ref(Ident.key("b@x.com", "email")).get()).isVerified());
  }

  @test
  async registerBeforeIsThrottled() {
    this.email.getParameters().verification = "before";
    for (let i = 0; i < 3; i++) {
      assert.deepStrictEqual(await this.op("Auth.Email.Register", { email: "bomb@x.com", password: "longenough" }), {
        status: "verification_sent"
      });
    }
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 1);
    // Only the send throttle is tracked: the ident has no owner
    assert.ok(!(await Ident.ref(Ident.key("bomb@x.com", "email")).get()).getUser());
  }

  @test
  async registerBeforeTokenForOtherEmail() {
    this.email.getParameters().verification = "before";
    await this.op("Auth.Email.Register", { email: "a@x.com", password: "longenough" });
    await this.email.flushMails();
    const token = this.tokenOf(this.lastMailUrl());
    await assert.rejects(
      () => this.op("Auth.Email.Register", { email: "other@x.com", password: "longenough", token }),
      (err: any) => err.code === "TOKEN_INVALID"
    );
  }

  @test
  async registerNone() {
    this.email.getParameters().verification = "none";
    await this.op("Auth.Email.Register", { email: "n@x.com", password: "longenough" });
    assert.strictEqual(this.mailer.sent.length, 0);
    assert.ok(!(await Ident.ref(Ident.key("n@x.com", "email")).get()).isVerified());
  }

  @test
  async registerConflictsAndPolicy() {
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "p@x.com", password: "short" }),
      PasswordPolicyError
    );
    assert.ok(!(await Ident.ref(Ident.key("p@x.com", "email")).exists()));
    this.email.getParameters().verification = "before";
    await this.op("Auth.Email.Register", { email: "v@x.com", password: "longenough" });
    await this.email.flushMails();
    const t = this.tokenOf(this.lastMailUrl());
    await this.op("Auth.Email.Register", { email: "v@x.com", password: "longenough", token: t });
    await rejectsWith(
      () => this.op("Auth.Email.Register", { email: "v@x.com", password: "longenough" }),
      AccountExists
    );
  }

  @test
  async emailIsRequired() {
    for (const input of [{}, { email: null }, { email: ["m@x.com"] }, { email: { a: "m@x.com" } }]) {
      for (const [operation, args] of [
        ["Auth.Email.Login", { ...input, password: "longenough" }],
        ["Auth.Password.StartRecovery", input]
      ] as const) {
        await assert.rejects(() => this.op(operation, args), /InvalidInput: \/email must /, JSON.stringify(input));
      }
    }
    // An empty email is no account
    await rejectsWith(() => this.op("Auth.Email.Login", { email: " ", password: "longenough" }), InvalidCredentials);
    await this.op("Auth.Password.StartRecovery", { email: " " });
    await this.email.flushMails();
    assert.strictEqual(this.mailer.sent.length, 0);
  }

  @test
  async emailMustBeExactlyOneAddress() {
    (this.email.getParameters() as any).allowedEmailDomains = ["x.com"];
    const idents = (await Ident.query("")).results.length;
    try {
      const invalid = (fn: () => Promise<unknown>) => assert.rejects(fn, (err: any) => err.code === "INVALID_EMAIL");
      for (const verification of ["before", "after", "none"] as const) {
        this.email.getParameters().verification = verification;
        for (const email of [
          "eve@y.io, m@x.com",
          "eve@y.io,m@x.com",
          "eve@y.io m@x.com",
          "Eve <m@x.com>",
          "m@x.com\nBcc: eve@y.io"
        ]) {
          await invalid(() => this.op("Auth.Email.Register", { email, password: "longenough" }));
          await invalid(() => this.op("Auth.Email.StartVerification", { email }));
          // Login and recovery look for an existing ident: nothing is stored under this value
          await assert.rejects(
            () => this.op("Auth.Email.Login", { email, password: "longenough" }),
            (err: any) => err.code === "INVALID_CREDENTIALS"
          );
          await this.op("Auth.Password.StartRecovery", { email });
        }
      }
      await this.email.flushMails();
      assert.strictEqual(this.mailer.sent.length, 0);
      assert.strictEqual((await Ident.query("")).results.length, idents);
    } finally {
      delete (this.email.getParameters() as any).allowedEmailDomains;
    }
  }

  @test
  async identsStoredBeforeTheRuleStillLogIn() {
    /**
     * Store an account as it was before the emails were validated
     * @param email - key of its ident
     * @returns the user id
     */
    const seed = async (email: string): Promise<string> => {
      const user: any = await User.create({ email } as any, false);
      await user.password.set("longenough");
      await user.save();
      const ident = new Ident({ ...Ident.key(email, "email"), email, verifiedAt: new Date() } as any);
      ident.setUser(user.getUUID());
      await ident.getRepository().create(ident);
      return user.getUUID();
    };
    // [stored, typed, recipient of a recovery]
    for (const [stored, typed, recipient] of [
      ["jösé@x.com", "JÖSÉ@x.com", "jösé@x.com"],
      ["bob@bücher.example", "Bob@BÜCHER.example", "bob@xn--bcher-kva.example"],
      ["ann@bücher.example", "ann@xn--bcher-kva.example", "ann@xn--bcher-kva.example"],
      ["a..b@docomo.example", "A..b@docomo.example ", undefined],
      ["eve@y.io, m@x.com", "eve@y.io, m@x.com", undefined]
    ] as [string, string, string | undefined][]) {
      const userId = await seed(stored);
      const ctx = await this.ctx();
      const res: any = await this.op("Auth.Email.Login", { email: typed, password: "longenough" }, ctx);
      assert.strictEqual(res.status, "ok", stored);
      assert.strictEqual(ctx.getCurrentUserId(), userId, stored);
      this.mailer.sent.length = 0;
      await this.op("Auth.Password.StartRecovery", { email: typed });
      await this.email.flushMails();
      assert.deepStrictEqual(
        this.mailer.sent.map((mail: any) => mail.to),
        recipient ? [recipient] : [],
        stored
      );
      if (recipient) {
        const { token } = this.mailer.sent[0].replacements;
        await this.op("Auth.Password.Recover", { token, password: "another-one" });
        await this.op("Auth.Email.Login", { email: typed, password: "another-one" });
      }
    }
    // The same mailbox cannot be registered a second time under its other spelling
    this.email.getParameters().verification = "none";
    await assert.rejects(
      () => this.op("Auth.Email.Register", { email: "bob@bücher.example", password: "longenough" }),
      (err: any) => err.code === "ACCOUNT_EXISTS"
    );
    for (const email of ["", "a:b@x.com"]) {
      await assert.rejects(
        () => this.op("Auth.Email.Login", { email, password: "longenough" }),
        (err: any) => err.code === "INVALID_CREDENTIALS"
      );
    }
  }

  @test
  async unverifiedOwnedEmailCannotBeTakenOver() {
    await this.op("Auth.Email.Register", { email: "u@x.com", password: "longenough" });
    // Same email, other password: must not log into the first account, and changes nothing without the proof
    const ctx = await this.ctx();
    assert.deepStrictEqual(await this.op("Auth.Email.Register", { email: "u@x.com", password: "otherpassword" }, ctx), {
      status: "verification_sent"
    });
    assert.ok(!ctx.getSession().isLogged());
    await rejectsWith(
      () => this.op("Auth.Email.Login", { email: "u@x.com", password: "otherpassword" }),
      InvalidCredentials
    );
    const login: any = await this.op("Auth.Email.Login", { email: "u@x.com", password: "longenough" });
    assert.strictEqual(login.status, "ok");
  }

  @test
  async adoptsUnownedIdent() {
    const orphan = new Ident({ ...Ident.key("o@x.com", "email"), email: "o@x.com" } as any);
    await Ident.getRepository().create(orphan);
    const res: any = await this.op("Auth.Email.Register", { email: "o@x.com", password: "longenough" });
    assert.strictEqual(res.status, "ok");
    const ident = await Ident.ref(Ident.key("o@x.com", "email")).get();
    assert.strictEqual(ident.getUser().toString(), res.user.uuid);
  }

  @test
  async profileIsSanitized() {
    const res: any = await this.op("Auth.Email.Register", {
      email: "s@x.com",
      password: "longenough",
      profile: {
        displayName: "S",
        uuid: "forced",
        email: "evil@x.com",
        password: { __hash: "x" },
        __hash: "y",
        _foo: 1
      }
    });
    assert.strictEqual(res.status, "ok");
    assert.notStrictEqual(res.user.uuid, "forced");
    assert.strictEqual(res.user.displayName, "S");
    const user: any = await this.auth.getUserModel().ref(res.user.uuid).get();
    assert.strictEqual(user.email, "s@x.com");
    assert.ok(await user.password.verify("longenough"));
    assert.strictEqual(user._foo, undefined);
  }

  @test
  async registerEventsNotLinked() {
    const events: string[] = [];
    this.auth.on("Authentication.Register", () => events.push("Register"));
    this.auth.on("Authentication.Linked", () => events.push("Linked"));
    this.auth.on("Authentication.Login", () => events.push("Login"));
    await this.op("Auth.Email.Register", { email: "e@x.com", password: "longenough" });
    assert.deepStrictEqual(events, ["Register", "Login"]);
  }

  @test
  async sameErrorForUnknownAndWrong() {
    await this.op("Auth.Email.Register", { email: "w@x.com", password: "longenough" });
    const unknown = await this.op("Auth.Email.Login", { email: "nobody@x.com", password: "longenough" }).catch(e => e);
    const wrong = await this.op("Auth.Email.Login", { email: "w@x.com", password: "badbadbad" }).catch(e => e);
    assert.strictEqual(unknown.code, code(InvalidCredentials));
    assert.strictEqual(wrong.code, code(InvalidCredentials));
    assert.strictEqual(unknown.message, wrong.message);
  }

  @test
  async lockout() {
    await this.op("Auth.Email.Register", { email: "l@x.com", password: "longenough" });
    for (let i = 0; i < 3; i++) {
      await rejectsWith(
        () => this.op("Auth.Email.Login", { email: "l@x.com", password: "badbadbad" }),
        InvalidCredentials
      );
    }
    // correct password while locked is still refused
    await rejectsWith(() => this.op("Auth.Email.Login", { email: "l@x.com", password: "longenough" }), Throttled);
    // A refused attempt is not counted; the delay passes
    assert.strictEqual(await this.attemptsOn("l@x.com"), 3);
    this.elapse(900001);
    const ok: any = await this.op("Auth.Email.Login", { email: "l@x.com", password: "longenough" });
    assert.strictEqual(ok.status, "ok");
    assert.strictEqual(await this.attemptsOn("l@x.com"), 0);
  }

  @test
  async successResetsFailures() {
    await this.op("Auth.Email.Register", { email: "r@x.com", password: "longenough" });
    await rejectsWith(
      () => this.op("Auth.Email.Login", { email: "r@x.com", password: "badbadbad" }),
      InvalidCredentials
    );
    assert.strictEqual(await this.attemptsOn("r@x.com"), 1);
    await this.op("Auth.Email.Login", { email: "r@x.com", password: "longenough" });
    assert.strictEqual(await this.attemptsOn("r@x.com"), 0);
  }

  @test
  async customPolicyFromConfig() {
    const originalPolicy = this.email.getParameters().password.policy;
    try {
      this.email.getParameters().password.policy = "^magic$";
      this.email.resolve();
      await this.op("Auth.Email.Register", { email: "m@x.com", password: "magic" });
      const { usePasswordPolicy } = await import("@webda/core");
      assert.strictEqual(await usePasswordPolicy().validate("a".repeat(5000)), false);
      assert.strictEqual(await usePasswordPolicy().validate(123 as any), false);
      this.email.getParameters().password.policy = "^(a+)+$";
      this.email.resolve();
      await assert.rejects(
        () => usePasswordPolicy().validate("a".repeat(32) + "!"),
        /Password policy evaluation timed out/
      );
    } finally {
      this.email.getParameters().password.policy = originalPolicy;
      this.email.resolve();
    }
  }

  @test
  async allowListRefusesAndCreatesNothing() {
    this.email.getParameters().allowedEmailDomains = ["company.com"];
    try {
      const before = (await this.auth.getUserModel().query("")).results.length;
      // after: unverified, so refused even for an allowed domain
      await rejectsWith(() => this.op("Auth.Email.Register", { email: "x@other.com", password: "longenough" }), {
        name: "EmailDomainNotAllowed"
      });
      await rejectsWith(() => this.op("Auth.Email.Register", { email: "x@company.com", password: "longenough" }), {
        name: "EmailDomainNotAllowed"
      });
      assert.ok(!(await Ident.ref(Ident.key("x@other.com", "email")).exists()));
      assert.strictEqual((await this.auth.getUserModel().query("")).results.length, before);
      assert.strictEqual(this.mailer.sent.length, 0);
      // before: a verified allowed domain works
      this.email.getParameters().verification = "before";
      await rejectsWith(() => this.op("Auth.Email.Register", { email: "x@other.com", password: "longenough" }), {
        name: "EmailDomainNotAllowed"
      });
      assert.strictEqual(this.mailer.sent.length, 0);
      await this.op("Auth.Email.Register", { email: "y@company.com", password: "longenough" });
      await this.email.flushMails();
      const token = this.tokenOf(this.lastMailUrl());
      const res: any = await this.op("Auth.Email.Register", { email: "y@company.com", password: "longenough", token });
      assert.strictEqual(res.status, "ok");
    } finally {
      this.email.getParameters().allowedEmailDomains = undefined;
    }
  }

  @test
  async completeRefusesNewUserOnOwnedIdent() {
    const a = await this.auth.getUserModel().create({ email: "own@x.com", displayName: "A" } as any);
    const ident = new Ident({ ...Ident.key("own@x.com", "email"), email: "own@x.com" } as any);
    ident.setUser(a.getUUID());
    await Ident.getRepository().create(ident);
    const b = await this.auth.getUserModel().create({ email: "own@x.com", displayName: "B" } as any);
    const ctx = await this.ctx();
    await assert.rejects(
      () =>
        this.inContext(ctx, () =>
          this.auth.complete(
            {
              provider: "email",
              providerUid: "own@x.com",
              email: "own@x.com",
              emailVerified: false,
              amr: ["pwd"],
              user: b
            },
            { newUser: true }
          )
        ),
      (err: any) => err.code === "ACCOUNT_EXISTS"
    );
    assert.ok(!ctx.getSession().isLogged());
  }

  @test
  async concurrentRegistrationOneWinner() {
    const c1 = await this.ctx();
    const c2 = await this.ctx();
    const before = (await this.auth.getUserModel().query("")).results.length;
    const results = await Promise.allSettled([
      this.op("Auth.Email.Register", { email: "race@x.com", password: "longenough" }, c1),
      this.op("Auth.Email.Register", { email: "race@x.com", password: "otherpassword" }, c2)
    ]);
    const ok = results.filter(r => r.status === "fulfilled");
    const ko: any[] = results.filter(r => r.status === "rejected");
    assert.strictEqual(ok.length, 1);
    assert.strictEqual(ko[0].reason.code, "ACCOUNT_EXISTS");
    assert.strictEqual((await this.auth.getUserModel().query("")).results.length, before + 1);
    const loser = results[0].status === "rejected" ? c1 : c2;
    assert.ok(!loser.getSession().isLogged());
  }

  @test
  async parallelFailuresAreCountedAndLockEngages() {
    await this.op("Auth.Email.Register", { email: "par@x.com", password: "longenough" });
    const res = await Promise.allSettled(
      Array.from({ length: 5 }, () => this.op("Auth.Email.Login", { email: "par@x.com", password: "badbadbad" }))
    );
    const codes = res.map((r: any) => r.reason?.code);
    assert.ok(codes.filter(c => c === "INVALID_CREDENTIALS").length <= 3, codes.join());
    assert.strictEqual(
      codes.filter(c => c === "THROTTLED").length,
      5 - codes.filter(c => c === "INVALID_CREDENTIALS").length
    );
    // Only the attempts that were checked are counted
    assert.strictEqual(await this.attemptsOn("par@x.com"), 3);
    await rejectsWith(() => this.op("Auth.Email.Login", { email: "par@x.com", password: "longenough" }), Throttled);
  }

  @test
  async correctPasswordInsideBurstIsThrottled() {
    await this.op("Auth.Email.Register", { email: "bu@x.com", password: "longenough" });
    for (let i = 0; i < 3; i++) {
      await rejectsWith(
        () => this.op("Auth.Email.Login", { email: "bu@x.com", password: "badbadbad" }),
        InvalidCredentials
      );
    }
    const res = await Promise.allSettled([
      ...Array.from({ length: 4 }, () => this.op("Auth.Email.Login", { email: "bu@x.com", password: "badbadbad" })),
      this.op("Auth.Email.Login", { email: "bu@x.com", password: "longenough" })
    ]);
    assert.ok(res.every(r => r.status === "rejected"));
    assert.ok(res.every((r: any) => r.reason.code === "THROTTLED"));
  }

  @test
  async countingWorksWhenIncrementReturnsVoid() {
    await this.op("Auth.Email.Register", { email: "vd@x.com", password: "longenough" });
    const repo: any = Ident.getRepository();
    const original = repo.incrementAttributes;
    repo.incrementAttributes = async (...args: any[]) => {
      await original.apply(repo, args);
    };
    try {
      for (let i = 0; i < 3; i++) {
        await rejectsWith(
          () => this.op("Auth.Email.Login", { email: "vd@x.com", password: "badbadbad" }),
          InvalidCredentials
        );
      }
      await rejectsWith(() => this.op("Auth.Email.Login", { email: "vd@x.com", password: "longenough" }), Throttled);
    } finally {
      repo.incrementAttributes = original;
    }
  }

  @test
  async adoptionDoesNotKeepUnprovenVerification() {
    const orphan = new Ident({
      ...Ident.key("ad@x.com", "email"),
      email: "ad@x.com",
      verifiedAt: new Date()
    } as any);
    await Ident.getRepository().create(orphan);
    await this.op("Auth.Email.Register", { email: "ad@x.com", password: "longenough" });
    assert.ok(!(await Ident.ref(Ident.key("ad@x.com", "email")).get()).isVerified());
  }

  @test
  async profileOnlyAllowsModelAttributes() {
    const UserModel: any = this.auth.getUserModel();
    const meta = UserModel.Metadata;
    Object.defineProperty(UserModel, "Metadata", {
      value: {
        ...meta,
        Relations: {
          ...meta.Relations,
          links: [{ attribute: "lnk" }],
          queries: [{ attribute: "qry" }],
          maps: [{ attribute: "mp" }],
          binaries: [{ attribute: "bin" }],
          parent: { attribute: "prt" }
        }
      },
      configurable: true
    });
    let res: any;
    try {
      res = await this.op("Auth.Email.Register", {
        email: "pf@x.com",
        password: "longenough",
        profile: { displayName: "P", locale: "fr", notAnAttribute: "x", password: "x", _avatar: "y", prt: "z" }
      });
    } finally {
      Object.defineProperty(UserModel, "Metadata", { value: meta, configurable: true });
    }
    const user: any = await this.auth.getUserModel().ref(res.user.uuid).get();
    assert.strictEqual(user.displayName, "P");
    assert.strictEqual(user.locale, "fr");
    // The parent relation is never set from the profile
    assert.strictEqual(user.prt, undefined);
    assert.strictEqual(user.notAnAttribute, undefined);
    assert.notStrictEqual(user._avatar, "y");
    assert.ok(await user.password.verify("longenough"));

    // A model without relations nor input schema (no behavior either) accepts no profile attribute
    Object.defineProperty(UserModel, "Metadata", {
      value: { ...meta, Relations: undefined, Schemas: undefined },
      configurable: true
    });
    (this.auth as any).mfaMethods = () => [];
    try {
      res = await this.op("Auth.Email.Register", {
        email: "pf3@x.com",
        password: "longenough",
        profile: { displayName: "P" }
      });
    } finally {
      delete (this.auth as any).mfaMethods;
      Object.defineProperty(UserModel, "Metadata", { value: meta, configurable: true });
    }
    assert.notStrictEqual(((await this.auth.getUserModel().ref(res.user.uuid).get()) as any).displayName, "P");

    // Registering when already logged in throws Gone (line 370)
    const loggedCtx = await this.ctx();
    loggedCtx.getSession().login(user.getUUID(), "pf@x.com:email");
    await assert.rejects(
      () => this.op("Auth.Email.Register", { email: "pf2@x.com", password: "longenough" }, loggedCtx),
      { code: "GONE" }
    );
  }

  @test
  async listedAsProvider() {
    // test/config.json also declares a stub "google" provider
    assert.deepStrictEqual(
      (await this.op<any[]>("Auth.Providers")).filter(p => p.name !== "google"),
      [{ name: "email", type: "password" }]
    );
  }

  @test
  async aChangeOfThePolicyApplies() {
    const provider: any = this.email;
    const { password } = provider.getParameters();
    const change = (value: any) => provider.getParameters().update({ password: value }, { password: true });
    const register = (email: string) => this.op("Auth.Email.Register", { email, password: "longenough" });
    try {
      change({ ...password, policy: "^.{20,}$" });
      await assert.rejects(() => register("policy1@x.com"));
      assert.throws(() => change({ ...password, policy: "(" }), SyntaxError);
      await assert.rejects(() => register("policy2@x.com"));
    } finally {
      change(password);
    }
    await register("policy3@x.com");
  }

  @test
  async aChangeOfTheThrottleAppliesToThePasswordChange() {
    const provider: any = this.email;
    const { throttle } = provider.getParameters();
    const set = (value: any) => provider.getParameters().update({ throttle: value }, { throttle: true });
    const user = (await this.op<any>("Auth.Email.Register", { email: "limit@x.com", password: "longenough" })).user;
    const load = () => this.auth.getUserModel().ref(user.uuid).get() as Promise<any>;
    const change = async () => (await load()).password.change("not this one", "another-pass");
    try {
      set({ ...throttle, failedBeforeDelay: 1 });
      await assert.rejects(change, { code: "FORBIDDEN" });
      await assert.rejects(change, (err: any) => err.getResponseCode() === 429);
    } finally {
      set(throttle);
    }
  }
}
