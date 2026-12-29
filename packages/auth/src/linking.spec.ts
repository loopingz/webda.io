import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Ident, runAsSystem, User } from "@webda/core";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { EmailTest } from "./test/emailtest.js";

const rejectsWith = (fn: () => Promise<unknown>, code: string) => assert.rejects(fn, (err: any) => err.code === code);

const google = (uid: string, email?: string, emailVerified = true) => ({
  provider: "google",
  providerUid: uid,
  email,
  emailVerified,
  amr: ["oauth"]
});

/** The client asks to add the identity to the logged user */
const LINK = { link: true };

/**
 * An identity is added to an account by its owner, who is told
 */
@suite
class LinkingTest extends EmailTest {
  linked: any[] = [];

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    this.auth.getParameters().linking = "verified";
    this.email.getParameters().verification = "none";
    this.mailer.sent = [];
    this.linked = [];
    this.auth.removeAllListeners("Authentication.Linked" as any);
    this.auth.on("Authentication.Linked" as any, (evt: any) => {
      this.linked.push(`${evt.user.getUUID()} ${evt.ident.providerUid}`);
    });
  }

  /**
   * Register a user whose address is proven or not
   * @param email - address
   * @param proven - proven address
   * @param mfa - with a second factor
   * @returns logged context, and user id
   */
  async owner(email: string, proven = true, mfa = false) {
    const ctx = await this.ctx();
    const { user }: any = await this.op("Auth.Email.Register", { email, password: "longenough" }, ctx);
    await runAsSystem(async () => {
      if (proven) await Ident.ref(Ident.key(email, "email")).patch({ verifiedAt: new Date() } as any);
      if (mfa) {
        const stored: any = await User.ref(user.uuid).getForUpdate();
        stored.mfa.getFactor("totp").enabledAt = Date.now();
        await stored.save();
      }
    });
    this.mailer.sent = [];
    return { ctx, uuid: user.uuid as string };
  }

  /**
   * @param uid - Google user
   * @returns the owner of the ident, undefined without ident or owner
   */
  async ownerOf(uid: string): Promise<string | undefined> {
    const ident = await runAsSystem(() => Ident.ref(Ident.key(uid, "google")).getOrNull());
    return ident?.getUser()?.toString();
  }

  /**
   * @returns recipient, provider and address of the mails about a linked identity since the last call
   */
  async mails(): Promise<string[]> {
    await this.email.flushMails();
    return this.mailer.sent
      .splice(0)
      .filter((m: any) => m.template === "EMAIL_IDENTITY_LINKED")
      .map((m: any) => `${m.to} ${m.replacements.provider} ${m.replacements.email}`);
  }

  @test
  async ownerIsToldOfEachLink() {
    // By the address the provider vouches for
    const a = await this.owner("told@x.com");
    await this.inContext(await this.ctx(), () => this.auth.complete(google("told-1", "told@x.com")));
    assert.deepStrictEqual(await this.mails(), ["told@x.com google told@x.com"]);
    // From the session, both ways
    await this.inContext(a.ctx, () => this.auth.complete(google("told-2", "told-2@x.com"), LINK));
    assert.deepStrictEqual(await this.mails(), ["told@x.com google told-2@x.com"]);
    await this.inContext(a.ctx, () => this.auth.linkIdentity(google("told-3", undefined)));
    assert.deepStrictEqual(await this.mails(), ["told@x.com google undefined"]);
    // A known identity logs in, a new user gets its first one
    await this.inContext(await this.ctx(), () => this.auth.complete(google("told-1", "told@x.com")));
    const fresh = await this.ctx();
    await this.inContext(fresh, () => this.auth.complete(google("fresh")));
    assert.deepStrictEqual(await this.mails(), []);
    // No address at all
    const logger = new MemoryLogger(useWorkerOutput(), "INFO");
    try {
      await this.inContext(fresh, () => this.auth.complete(google("fresh-2"), LINK));
    } finally {
      logger.close();
    }
    assert.ok(JSON.stringify(logger.getLogs()).includes("has no address to be told"));
    assert.deepStrictEqual(await this.mails(), []);
    assert.deepStrictEqual(this.linked.slice(0, 3), [`${a.uuid} told-1`, `${a.uuid} told-2`, `${a.uuid} told-3`]);
  }

  @test
  async mailGoesToTheAddressOfTheOwner() {
    // The identity vouches for the address the owner never proved: another proven one is told
    const a = await this.owner("unproven@x.com", false);
    await runAsSystem(async () => {
      const ident = new Ident({ ...Ident.key("proven@x.com", "email"), email: "proven@x.com" } as any);
      ident.setUser(a.uuid);
      ident.verifiedAt = new Date();
      await Ident.getRepository().create(ident);
    });
    await this.inContext(a.ctx, () => this.auth.complete(google("addr-1", "unproven@x.com"), LINK));
    assert.deepStrictEqual(await this.mails(), ["proven@x.com google unproven@x.com"]);
    // Nothing proven: the only address known
    const b = await this.owner("only@x.com", false);
    await this.inContext(b.ctx, () => this.auth.complete(google("addr-2", "addr-2@x.com"), LINK));
    assert.deepStrictEqual(await this.mails(), ["only@x.com google addr-2@x.com"]);
    // Without mailer the link is made all the same
    const { mailer } = this.email.getParameters();
    this.email.getParameters().mailer = "NoMailer";
    try {
      await this.inContext(b.ctx, () => this.auth.complete(google("addr-3"), LINK));
    } finally {
      this.email.getParameters().mailer = mailer;
    }
    assert.strictEqual(await this.ownerOf("addr-3"), b.uuid);
    assert.deepStrictEqual(await this.mails(), []);
  }

  @test
  async linkWaitsForTheSecondFactor() {
    const a = await this.owner("second@x.com", true, true);
    const login = async () => {
      const ctx = await this.ctx();
      const res = await this.inContext(ctx, () => this.auth.complete(google("second-1", "second@x.com")));
      assert.strictEqual(res.status, "mfa_required");
      return ctx;
    };
    const abandoned = await login();
    // Nothing is linked before it, and nobody is told
    assert.strictEqual(await this.ownerOf("second-1"), undefined);
    assert.deepStrictEqual([this.linked, await this.mails()], [[], []]);
    // A later login starts again
    const ctx = await login();
    const done = await this.inContext(ctx, () => this.auth.completeSecondFactor(["totp"]));
    assert.strictEqual(done.status, "ok");
    assert.strictEqual(ctx.getSession().hadUser, true);
    assert.strictEqual(await this.ownerOf("second-1"), a.uuid);
    assert.deepStrictEqual(this.linked, [`${a.uuid} second-1`]);
    assert.deepStrictEqual(await this.mails(), ["second@x.com google second@x.com"]);
    // Linked meanwhile: nothing more to say
    await this.inContext(abandoned, () => this.auth.completeSecondFactor(["totp"]));
    assert.strictEqual(this.linked.length, 1);
    // By somebody else: refused, and still pending
    await runAsSystem(() => Ident.ref(Ident.key("second-1", "google")).delete());
    const late = await login();
    const other = await this.owner("second-other@x.com");
    await this.inContext(other.ctx, () => this.auth.complete(google("second-1"), LINK));
    await rejectsWith(
      () => this.inContext(late, () => this.auth.completeSecondFactor(["totp"])),
      "IDENT_LINKED_ELSEWHERE"
    );
    assert.ok(late.getSession().isPending());
    assert.strictEqual(await this.ownerOf("second-1"), other.uuid);
  }

  @test
  async linkFromASessionWithASecondFactor() {
    const a = await this.owner("factor@x.com", true, true);
    // This session never verified it: asked first
    await rejectsWith(
      () => this.inContext(a.ctx, () => this.auth.linkIdentity(google("factor-0"))),
      "REAUTHENTICATION_REQUIRED"
    );
    const res = await this.inContext(a.ctx, () => this.auth.complete(google("factor-1", "factor-1@x.com"), LINK));
    assert.strictEqual(res.status, "mfa_required");
    assert.strictEqual(await this.ownerOf("factor-1"), undefined);
    // An address of the identity comes with the link
    const held = await this.owner("factor-held@x.com", false);
    assert.ok(held.uuid);
    await this.inContext(a.ctx, () => this.auth.completeSecondFactor(["totp"]));
    assert.strictEqual(await this.ownerOf("factor-1"), a.uuid);
    const email = await runAsSystem(() => Ident.ref(Ident.key("factor-1@x.com", "email")).get());
    assert.strictEqual(email.getUser().toString(), a.uuid);
    // A login that waits for its second factor links nothing
    await rejectsWith(async () => {
      const again = await this.ctx();
      await this.op("Auth.Email.Login", { email: "factor@x.com", password: "longenough" }, again);
      await this.inContext(again, () => this.auth.complete(google("factor-5", "factor-5@x.com"), LINK));
    }, "UNAUTHORIZED");
    // An address nobody vouches for does not come with it
    a.ctx.getSession().mfa = "none";
    await this.inContext(a.ctx, () => this.auth.complete(google("factor-6", "factor-6@x.com", false), LINK));
    await this.inContext(a.ctx, () => this.auth.completeSecondFactor(["totp"]));
    assert.strictEqual(await this.ownerOf("factor-6"), a.uuid);
    assert.ok(!(await runAsSystem(() => Ident.ref(Ident.key("factor-6@x.com", "email")).exists())));
    // Verified in this session: kept, with its date
    const session = a.ctx.getSession();
    session.mfaAt = Date.now() - 60000;
    const { mfaAt } = session;
    const next = await this.inContext(a.ctx, () => this.auth.complete(google("factor-2"), LINK));
    assert.strictEqual(next.status, "ok");
    assert.strictEqual(a.ctx.getSession().mfa, "verified");
    assert.strictEqual(a.ctx.getSession().mfaAt, mfaAt);
    assert.deepStrictEqual([...a.ctx.getSession().amr].sort(), ["oauth", "totp"]);
    assert.strictEqual(await this.ownerOf("factor-2"), a.uuid);
    const { amr: _amr, ...bare } = google("factor-7");
    await this.inContext(a.ctx, () => this.auth.complete(bare as any, LINK));
    assert.strictEqual(a.ctx.getSession().amr.length, 2);
    await this.inContext(a.ctx, () => this.auth.linkIdentity(google("factor-3")));
    assert.strictEqual(await this.ownerOf("factor-3"), a.uuid);
    // The address another account holds, unproven, is told
    const c = await this.owner("factor-c@x.com", true, true);
    this.auth.getParameters().linking = "always";
    await this.inContext(c.ctx, () => this.auth.complete(google("factor-4", "factor-held@x.com"), LINK));
    const told: any = await this.inContext(c.ctx, () => this.auth.completeSecondFactor(["totp"]));
    assert.strictEqual(told.unverifiedAccount, true);
  }

  @test
  async loginReplacesTheSessionOfAnotherUser() {
    const a = await this.owner("replace@x.com");
    const before = a.ctx.getSession();
    before.roles = ["admin"];
    before.stateless = true;
    await this.inContext(a.ctx, () => this.auth.complete(google("replace-1")));
    const after = a.ctx.getSession();
    assert.notStrictEqual(after.userId, a.uuid);
    assert.strictEqual(after.roles, undefined);
    assert.strictEqual(after.stateless, true);
    assert.strictEqual(await this.ownerOf("replace-1"), after.userId);
    assert.deepStrictEqual(this.linked, []);
    // A refused login leaves it
    this.auth.getParameters().registration = false;
    try {
      await rejectsWith(
        () => this.inContext(a.ctx, () => this.auth.complete(google("replace-2"))),
        "REGISTRATION_DISABLED"
      );
    } finally {
      this.auth.getParameters().registration = true;
    }
    assert.strictEqual(a.ctx.getSession(), after);
    await rejectsWith(
      async () => this.inContext(await this.ctx(), () => this.auth.complete(google("replace-3"), LINK)),
      "UNAUTHORIZED"
    );
  }

  @test
  async aMailerThatThrowsDoesNotFailTheLink() {
    const a = await this.owner("nomail@x.com");
    const { send } = this.mailer;
    try {
      this.mailer.send = () => {
        throw new Error("Not configured");
      };
      await this.inContext(a.ctx, () => this.auth.complete(google("nomail-1", "nomail-1@x.com"), LINK));
      this.email.addressReleased("nomail@x.com", "nomail@x.com");
      this.mailer.send = () => undefined as any;
      await this.inContext(a.ctx, () => this.auth.complete(google("nomail-2", "nomail-2@x.com"), LINK));
      this.email.addressReleased("nomail@x.com", "nomail@x.com");
      await this.email.flushMails();
    } finally {
      this.mailer.send = send;
    }
    assert.strictEqual(await this.ownerOf("nomail-1"), a.uuid);
    assert.strictEqual(await this.ownerOf("nomail-2"), a.uuid);
  }
}
