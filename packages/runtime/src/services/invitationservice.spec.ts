import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import {
  Ident,
  installConfigurationFactories,
  registerUserResolver,
  Service,
  User,
  useRouter,
  useService,
  WebdaError
} from "@webda/core";
import { UuidModel } from "@webda/models";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { InvitationParameters, InvitationService } from "./invitationservice.service.js";

const RANKS = ["read", "write", "admin"];

/**
 * An object with members: a member gives at most the rights they have
 */
class Company extends UuidModel {
  declare name: string;
  declare members: Record<string, any>;
  declare membersPending: Record<string, any>;
  declare membersPendingRevision: number;
  declare open: boolean;

  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    Object.assign(this, data);
  }

  /** @override */
  async canAct(ctx: any, action: string): Promise<string | boolean> {
    if (this.open) return true;
    const role = this.members[ctx.getCurrentUserId()];
    if (action === "get") return !!role;
    return RANKS.indexOf(role) > 0 || "not allowed";
  }

  /**
   * @param inviter - the user who invites
   * @param metadata - what is given
   * @param current - what is replaced
   * @returns true when allowed
   */
  async canInvite(inviter: User, metadata: any, current?: any): Promise<string | boolean> {
    const rank = RANKS.indexOf(this.members[inviter.getUUID()]);
    return (rank > 0 && rank >= RANKS.indexOf(metadata) && rank >= RANKS.indexOf(current ?? "read")) || "too high";
  }
}

/** A company with its own list of protected attributes, a copy of the one of its parent */
class Branch extends Company {
  static WriteProtectedAttributes = [...Company.WriteProtectedAttributes, "_balance"];
}

/**
 * The part of the authentication that the invitations use
 */
class TestAuthentication extends Service {
  /** @returns the user model */
  getUserModel() {
    return User;
  }

  /** @returns the ident model */
  getIdentModel() {
    return Ident;
  }

  /** Addresses that another provider of the account vouched for */
  vouched: string[] = [];

  /**
   * @param ident - an email ident
   * @returns true when proven
   */
  async isProven(ident: Ident) {
    return ident.isVerified() || this.vouched.includes(ident.providerUid);
  }
}

/**
 * Keeps the notifications
 */
class TestNotifications extends Service {
  sent: { to: string; ident: boolean; template: string; replacements: any }[] = [];
  failing = false;

  /**
   * @param name - the template
   * @returns true when it exists
   */
  async hasNotification(name: string) {
    return name === "INVITE";
  }

  /**
   * @param to - the user or ident
   * @param template - the template
   * @param replacements - the values
   */
  async sendNotification(to: User | Ident, template: string, replacements: any) {
    if (this.failing) throw new Error("No mail today");
    this.sent.push({ to: to.getEmail()!, ident: to instanceof Ident, template, replacements });
  }
}

let counter = 0;

/** Common part of the suites */
abstract class InvitationTest extends WebdaApplicationTest {
  autoAccept = false;

  /** @returns the parameters of the invitation service */
  parameters(): any {
    return {
      model: "Test/Company",
      authenticationService: "Authentication",
      notificationService: "Notifications",
      invitationStore: "Others",
      attribute: "members",
      mapAttribute: "companies",
      mapFields: "name",
      url: "/companies",
      notification: "INVITE",
      notificationFields: ["message"],
      maxInvitations: 10,
      maxNotificationsPerAddress: 2,
      maxNotificationsPerInviter: 4,
      autoAccept: this.autoAccept
    };
  }

  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        Users: { type: "Webda/MemoryStore", models: ["Webda/User"] },
        Idents: { type: "Webda/MemoryStore", models: ["Webda/Ident"] },
        Others: { type: "Webda/MemoryStore" },
        Authentication: { type: "Test/Authentication" },
        Notifications: { type: "Test/Notifications" },
        Invitations: { type: "Webda/InvitationService", ...this.parameters() }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(InvitationService, InvitationParameters);
    app.addModda("Webda/InvitationService", InvitationService);
    app.addModda("Test/Authentication", TestAuthentication);
    app.addModda("Test/Notifications", TestNotifications);
    app.addModel("Test/Branch", Branch, {
      Identifier: "Test/Branch",
      Plural: "Branches",
      PrimaryKey: ["uuid"],
      Subclasses: [],
      Ancestors: []
    } as any);
    app.addModel("Test/Company", Company, {
      ...app.getModel("Webda/User").Metadata,
      Identifier: "Test/Company",
      Plural: "Companies",
      Ancestors: [],
      Subclasses: [Branch],
      Relations: {},
      Schemas: {
        ServerOnly: {
          type: "object",
          properties: { membersPending: { serverOnly: true }, membersPendingRevision: { serverOnly: true } }
        }
      },
      Actions: {}
    });
    Company.registerSerializer(true, "Test/Company");
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    useRouter().remapRoutes();
    registerUserResolver({ resolve: async (id: string) => User.ref(id).get() });
  }

  async afterAll(): Promise<void> {
    registerUserResolver(undefined);
    await super.afterAll();
  }

  get service(): any {
    return useService("Invitations" as any);
  }
  get authentication(): any {
    return useService("Authentication" as any);
  }
  get notifications(): TestNotifications {
    return useService("Notifications" as any) as any;
  }

  /** @returns an address nobody else uses */
  address(): string {
    return `user${counter++}@webda.io`;
  }

  /**
   * @param displayName - name
   * @returns a new user
   */
  async user(displayName: string = "User"): Promise<User> {
    return User.create({ displayName, email: `private${counter++}@webda.io` } as any);
  }

  /**
   * @param user - owner
   * @param providerUid - identifier
   * @param verified - whether it is verified
   * @param provider - provider
   * @returns the ident
   */
  async ident(user: User, providerUid: string, verified: boolean, provider: string = "email"): Promise<Ident> {
    const ident = new Ident({ providerUid, provider, verifiedAt: verified ? new Date() : undefined } as any);
    ident.setUser(user.getUUID());
    await Ident.getRepository().create(ident as any);
    return ident;
  }

  /**
   * @param members - the members
   * @returns a new company
   */
  async company(members: Record<string, string>): Promise<Company> {
    return (Company as any).create({ name: "Acme", members });
  }

  /**
   * @param company - to load again
   * @returns what is stored
   */
  async stored(company: Company): Promise<Company> {
    return (Company as any).ref(company.uuid).get();
  }

  /**
   * @param user - a user
   * @returns their list of invitations
   */
  async listed(user: User): Promise<any[]> {
    return ((await User.ref(user.getUUID()).get()) as any).companies ?? [];
  }

  /**
   * @param user - the caller, undefined when not logged
   * @param method - method
   * @param company - the company or its uuid
   * @param body - body
   * @returns the answer
   */
  async call(user: User | undefined, method: any, company: Company | string, body: any = {}): Promise<any> {
    const context: any = await this.newContext();
    await context.newSession();
    if (user) context.getSession().login(user.getUUID(), "ident");
    const uuid = typeof company === "string" ? company : company.uuid;
    return this.http({ method, url: `/companies/${uuid}/invitations`, body, context });
  }
}

@suite
class InvitationServiceTest extends InvitationTest {
  @test
  async anAddressBelongsToWhoProvesIt() {
    const [owner, squatter, invited] = [await this.user(), await this.user(), await this.user()];
    const address = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const ident = await this.ident(squatter, address, false);
    await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "write" });
    await assert.rejects(() => this.call(squatter, "PUT", company, { accept: true }), WebdaError.Gone);
    assert.deepStrictEqual((await this.stored(company)).members, { [owner.getUUID()]: "admin" });
    assert.deepStrictEqual(await this.listed(squatter), []);
    // Not told either when they log in
    await this.authentication.emit("Authentication.Login", { userId: squatter.getUUID(), ident });
    assert.deepStrictEqual(await this.listed(squatter), []);

    await ident.delete();
    const proven = await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Login", { userId: invited.getUUID(), ident: proven });
    const [entry] = await this.listed(invited);
    assert.deepStrictEqual(entry, {
      model: company.uuid,
      metadata: { name: "Acme" },
      inviter: { uuid: owner.getUUID(), displayName: "User", avatar: undefined },
      pending: true
    });
    await this.call(invited, "PUT", company, { accept: true });
    const stored = await this.stored(company);
    assert.strictEqual(stored.members[invited.getUUID()], "write");
    assert.deepStrictEqual(stored.membersPending, {});
    assert.deepStrictEqual(await this.listed(invited), [{ ...entry, pending: false }]);
    // Once only, and the member stays listed
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
    assert.strictEqual((await this.listed(invited)).length, 1);
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    // The model, its attributes and the services are resolved once, the routes are registered once
    assert.deepStrictEqual(getStartReads("Invitations"), [
      "attribute",
      "authenticationService",
      "invitationStore",
      "mapAttribute",
      "model",
      "notificationService",
      "openapi",
      "pendingAttribute",
      "revisionAttribute",
      "url"
    ]);
  }

  @test
  async anUnknownTemplateIsRefused() {
    try {
      assert.deepStrictEqual(await changeParameters({ Invitations: { notification: "UNKNOWN", maxInvitations: 1 } }), [
        "ERROR Invitations refuses its new parameters and keeps the former ones: Email template should exist"
      ]);
      const { notification, maxInvitations } = this.service.getParameters();
      assert.deepStrictEqual([notification, maxInvitations], ["INVITE", this.parameters().maxInvitations]);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async theLimitsFollowTheConfiguration() {
    const [owner, invited] = [await this.user(), await this.user()];
    const invite = async (addresses: string[]) => {
      const company = await this.company({ [owner.getUUID()]: "admin" });
      await this.call(owner, "POST", company, { idents: addresses.map(a => `${a}:email`), metadata: "read" });
      return this.stored(company);
    };
    const change = async (Invitations: any) => assert.deepStrictEqual(await changeParameters({ Invitations }), []);
    const sent = async (address: string, count: number) => {
      this.notifications.sent = [];
      for (let i = 0; i < count; i++) await invite([address]);
      return this.notifications.sent.length;
    };
    try {
      await invite([this.address(), this.address()]);
      await change({ maxInvitations: 1 });
      await assert.rejects(() => invite([this.address(), this.address()]), /No more than 1 invitations at once/);
      await change({ maxNotificationsPerInviter: 1000 });
      assert.strictEqual(await sent(this.address(), 3), 2);
      await change({ maxNotificationsPerInviter: 1000, maxNotificationsPerAddress: 1 });
      assert.strictEqual(await sent(this.address(), 3), 1);
      await change({ maxNotificationsPerInviter: 1 });
      assert.strictEqual(await sent(this.address(), 1), 0);
      const address = this.address();
      await this.ident(invited, address, true);
      assert.strictEqual((await invite([address])).members[invited.getUUID()], undefined);
      await change({ autoAccept: true });
      assert.strictEqual((await invite([address])).members[invited.getUUID()], "read");
    } finally {
      await changeParameters({});
    }
  }

  @test
  async anAddressIsProvenAtTheTimeOfTheAnswer() {
    const [owner, invited] = [await this.user(), await this.user()];
    const verified = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const ident = await this.ident(invited, verified, true);
    await this.call(owner, "POST", company, { idents: [`${verified}:email`], metadata: "read" });
    assert.strictEqual((await this.listed(invited)).length, 1);
    Reflect.set(ident, "verifiedAt", undefined);
    await ident.save();
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
  }

  @test
  async theAuthenticationTellsWhichAddressIsProven() {
    const [owner, invited] = [await this.user(), await this.user()];
    const address = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    await this.ident(invited, address, false);
    this.authentication.vouched = [address];
    try {
      await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "read" });
      assert.strictEqual((await this.listed(invited)).length, 1);
      this.authentication.vouched = [];
      await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
      this.authentication.vouched = [address];
      await this.call(invited, "PUT", company, { accept: true });
    } finally {
      this.authentication.vouched = [];
    }
    assert.strictEqual((await this.stored(company)).members[invited.getUUID()], "read");
  }

  @test
  async aStoredEmailThatIsNotOneAddressIsNotNotified() {
    const owner = await this.user();
    const several = await User.create({ displayName: "Two", email: "one@webda.io, two@webda.io" } as any);
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const before = this.notifications.sent.length;
    await this.call(owner, "POST", company, { users: [several.getUUID()], metadata: "read" });
    assert.strictEqual(this.notifications.sent.length, before);
    assert.strictEqual(Object.keys((await this.stored(company)).membersPending).length, 1);
  }

  @test
  async anotherProviderProvesItsIdent() {
    const [owner, invited] = [await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin" });
    await this.call(owner, "POST", company, { idents: ["1234:github", "a_b:c_d"], metadata: "read" });
    const address = this.address();
    await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "read" });
    const ident = await this.ident(invited, "1234", false, "github");
    ident.email = address.toUpperCase();
    // An ident without account has no address
    assert.ok(!this.notifications.sent.some(s => s.to === undefined));
    await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Linked", { user: invited, ident });
    assert.strictEqual((await this.listed(invited)).length, 1);
    await this.call(invited, "PUT", company, { accept: false });
    const stored = await this.stored(company);
    assert.deepStrictEqual(Object.keys(stored.membersPending), ["ident_a_b:c_d"]);
    assert.strictEqual(stored.members[invited.getUUID()], undefined);
    assert.deepStrictEqual(await this.listed(invited), []);
  }

  @test
  async onlyAllowedUsersInviteListAndRemove() {
    const [owner, reader, stranger] = [await this.user(), await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin", [reader.getUUID()]: "read" });
    const body = { users: [stranger.getUUID()], metadata: "read" };
    for (const method of ["GET", "POST", "DELETE"]) {
      await assert.rejects(() => this.call(reader, method, company, body), WebdaError.Forbidden, method);
      for (const [user, target] of [
        [stranger, company],
        [undefined, company],
        [owner, "missing"]
      ] as any[]) {
        await assert.rejects(() => this.call(user, method, target, body), WebdaError.NotFound, method);
      }
    }
    for (const user of [reader, stranger]) {
      await assert.rejects(() => this.call(user, "PUT", company, { accept: true }), /Invitation is gone/);
    }
    await assert.rejects(() => this.call(stranger, "PUT", "missing", { accept: true }), /Invitation is gone/);
    await assert.rejects(() => this.call(undefined, "PUT", company, { accept: true }), WebdaError.Unauthorized);
    await assert.rejects(() => this.call(reader, "PUT", company, { accept: "false" }), WebdaError.BadRequest);
    // Even when anybody can invite, somebody does
    const open = await (Company as any).create({ name: "Open", members: {}, open: true });
    assert.deepStrictEqual(await this.call(undefined, "GET", open), {});
    await assert.rejects(() => this.call(undefined, "POST", open, body), WebdaError.Unauthorized);
    // A user that does not exist any more
    const removed = await this.user();
    const other = await this.company({ [removed.getUUID()]: "admin" });
    await removed.delete();
    this.service.getUser = async () => undefined;
    try {
      await assert.rejects(() => this.call(owner, "POST", company, body), WebdaError.Unauthorized);
    } finally {
      delete this.service.getUser;
    }
    assert.deepStrictEqual((await this.stored(other)).members, { [removed.getUUID()]: "admin" });
    assert.strictEqual((await this.stored(company)).membersPending, undefined);
  }

  @test
  async anInviterGivesWhatTheyHaveUntilTheAnswer() {
    const [owner, writer, invited] = [await this.user(), await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin", [writer.getUUID()]: "write" });
    const users = [invited.getUUID()];
    await assert.rejects(() => this.call(writer, "POST", company, { users, metadata: "admin" }), WebdaError.Forbidden);
    await assert.rejects(() => this.call(writer, "POST", company, { users }), WebdaError.BadRequest);
    await this.call(writer, "POST", company, { users, metadata: "write" });
    assert.deepStrictEqual(await this.call(owner, "GET", company), { [`user_${invited.getUUID()}`]: "write" });

    // The inviter left before the answer: nothing is given, and the invitation is over
    await this.call(owner, "DELETE", company, { users: [writer.getUUID()] });
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
    const stored = await this.stored(company);
    assert.deepStrictEqual(stored.members, { [owner.getUUID()]: "admin" });
    assert.deepStrictEqual(stored.membersPending, {});
    assert.deepStrictEqual(await this.listed(invited), []);

    // A member who accepts keeps what they have
    const address = this.address();
    await this.ident(owner, address, true);
    await this.call(owner, "POST", company, {
      idents: [`${address}:email`],
      users: [owner.getUUID()],
      metadata: "read"
    });
    assert.deepStrictEqual(Object.keys((await this.stored(company)).membersPending), [`ident_${address}:email`]);
    await this.call(owner, "PUT", company, { accept: true });
    assert.deepStrictEqual((await this.stored(company)).members, { [owner.getUUID()]: "admin" });
  }

  @test
  async nothingIsLeftAfterARemoval() {
    const [owner, invited] = [await this.user(), await this.user()];
    const [proven, unknown] = [this.address(), this.address()];
    await this.ident(invited, proven, true);
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const events: any[] = [];
    this.service.on("Invitation.Removed", (evt: any) => events.push(evt));
    const all = { users: [invited.getUUID()], idents: [`${proven}:email`, `${unknown}:email`], metadata: "read" };
    await this.call(owner, "POST", company, all);
    // Removing the user removes the invitations of their addresses too
    await this.call(owner, "DELETE", company, { users: [invited.getUUID()] });
    assert.deepStrictEqual(Object.keys((await this.stored(company)).membersPending), [`ident_${unknown}:email`]);
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
    assert.deepStrictEqual(await this.listed(invited), []);

    await this.call(owner, "DELETE", company, { idents: [`${unknown}:email`], users: ["missing", "__proto__"] });
    assert.deepStrictEqual((await this.stored(company)).membersPending, {});
    assert.deepStrictEqual(events[1].idents, [`${unknown}:email`]);
    // The address is told nothing once it is proven
    const late = await this.user();
    const ident = await this.ident(late, unknown, true);
    await this.authentication.emit("Authentication.Login", { userId: late.getUUID(), ident });
    assert.deepStrictEqual(await this.listed(late), []);

    // A member is removed by their address
    await this.call(owner, "POST", company, all);
    await this.call(invited, "PUT", company, { accept: true });
    await this.call(owner, "DELETE", company, { idents: [`${proven}:email`] });
    assert.deepStrictEqual((await this.stored(company)).members, { [owner.getUUID()]: "admin" });
    assert.deepStrictEqual(await this.listed(invited), []);
  }

  @test
  async theObjectIsGone() {
    const [owner, invited] = [await this.user(), await this.user()];
    const address = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    await this.call(owner, "POST", company, {
      users: [invited.getUUID()],
      idents: [`${address}:email`],
      metadata: "read"
    });
    await company.delete();
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
    assert.deepStrictEqual(await this.listed(invited), []);
    const ident = await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Login", { userId: invited.getUUID(), ident });
    assert.deepStrictEqual(await this.listed(invited), []);
  }

  @test
  async theInviterIsGone() {
    const [owner, invited] = [await User.create({} as any), await this.user()];
    const address = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "read" });
    assert.strictEqual(
      this.notifications.sent.find(s => s.to === address)!.replacements.inviter.displayName,
      undefined
    );
    await owner.delete();
    const ident = await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Login", { userId: invited.getUUID(), ident });
    assert.deepStrictEqual(await this.listed(invited), []);
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
  }

  @test
  async invitationsOfAnEarlierVersion() {
    const [owner, invited] = [await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin" });
    // They do not tell who invited: listed and removed, never accepted
    const old = { "ident_old@webda.io_email": "admin", [`user_${invited.getUUID()}`]: "admin" };
    company.membersPending = old;
    await company.save();
    assert.deepStrictEqual(await this.call(owner, "GET", company), old);
    await assert.rejects(() => this.call(invited, "PUT", company, { accept: true }), WebdaError.Gone);
    await this.call(owner, "DELETE", company, { idents: ["old@webda.io_email"], users: [invited.getUUID()] });
    assert.deepStrictEqual(await this.call(owner, "GET", company), {});
  }

  @test
  async identsAreChecked() {
    const owner = await this.user();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const address = this.address();
    for (const ident of [
      "plop",
      "plop_email",
      ":email",
      "plop:",
      "a:b:email",
      "plop:email",
      "a@webda.io,b@webda.io:email",
      "a@webda.io b@webda.io:email",
      "B <a@webda.io>:email",
      "=?utf-8?q?a?=@webda.io:email",
      "a@webda.io\nbcc@webda.io:email",
      "a\u200B@webda.io:email",
      "a\u0000@webda.io:email",
      `${"a".repeat(320)}@webda.io:email`
    ]) {
      await assert.rejects(
        () => this.call(owner, "POST", company, { idents: [ident], metadata: "read" }),
        (err: any) => err.getResponseCode() === 400,
        ident
      );
    }
    for (const body of [{ idents: "a" }, { users: [{}] }, { users: [""] }, { users: Array(11).fill("a") }]) {
      await assert.rejects(
        () => this.call(owner, "POST", company, { ...body, metadata: "read" }),
        WebdaError.BadRequest
      );
    }
    await this.call(owner, "POST", company, {
      idents: [` ${address.toUpperCase()} :email`, `${address}:Email`, "__proto__:constructor"],
      users: ["__proto__", "missing"],
      metadata: "read"
    });
    assert.deepStrictEqual(await this.call(owner, "GET", company), {
      [`ident_${address}:email`]: "read",
      "ident___proto__:constructor": "read"
    });
  }

  @test
  async theAnswerDoesNotTellWhoHasAnAccount() {
    const [owner, user] = [await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const [known, unproven, unknown] = [this.address(), this.address(), this.address()];
    await this.ident(user, known, true);
    await this.ident(user, unproven, false);
    const answers = [];
    for (const address of [known, unproven, unknown]) {
      const answer = await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "read" });
      const list = await this.call(owner, "GET", company);
      answers.push({ answer, value: list[`ident_${address}:email`] });
    }
    assert.deepStrictEqual(answers, Array(3).fill({ answer: undefined, value: "read" }));
    assert.strictEqual(Object.keys(await this.call(owner, "GET", company)).length, 3);
  }

  @test
  async notificationsAreShortTexts() {
    const owner = await this.user("Bob\r\nBcc: all\u2028" + "x".repeat(300));
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const address = this.address();
    await this.call(owner, "POST", company, {
      idents: [`${address}:email`],
      metadata: "read",
      notification: { message: "Join\nus", link: "https://elsewhere", other: {} }
    });
    const { to, ident, template, replacements } = this.notifications.sent.find(s => s.to === address)!;
    assert.deepStrictEqual([to, ident, template], [address, true, "INVITE"]);
    assert.deepStrictEqual(replacements.notification, { message: "Join us" });
    assert.deepStrictEqual(replacements.metadata, { name: "Acme" });
    assert.deepStrictEqual(replacements.model, { uuid: company.uuid, name: "Acme" });
    assert.ok(replacements.inviter.displayName.startsWith("Bob Bcc: all xxx"));
    assert.strictEqual(replacements.inviter.displayName.length, 60);
    assert.deepStrictEqual(Object.keys(replacements.inviter).sort(), ["displayName", "uuid"]);
    assert.deepStrictEqual([replacements.pending, replacements.registered], [true, false]);
  }

  @test
  textsHoldNoLink() {
    for (const [text, expected] of [
      ["Your account: http://evil.example/reset", "Your account: http: /evil. example/reset"],
      ["go to evil.example/pay now", "go to evil. example/pay now"],
      ["www.evil.example", "www. evil. example"],
      ["evil\uFF0Eexample evil\u3002example", "evil\uFF0E example evil\u3002 example"],
      ["evil.\u200Bexample", "evil. example"],
      ["someone@evil.example", "someone@ evil. example"],
      ["mailto:x tel:1 \\\\host\\a", "mailto: x tel: 1 /host/a"],
      ["<a href=//evil>x</a>", "a href=/evil x /a"],
      ["evil&#46;example", "evil& #46;example"],
      ["Smith & Sons, 10:30, St. Paul", "Smith & Sons, 10:30, St. Paul"],
      ["\u{1F600}".repeat(61), "\u{1F600}".repeat(60)]
    ]) {
      assert.strictEqual(this.service.getText(text), expected);
    }
  }

  @test
  async anInvitationIsReplacedByWhoCouldHaveMadeIt() {
    const [owner, writer, invited] = [await this.user(), await this.user(), await this.user()];
    const members = { [owner.getUUID()]: "admin", [writer.getUUID()]: "write" };
    const company = await this.company(members);
    const address = this.address();
    await this.ident(invited, address, true);
    const idents = [`${address}:email`];
    await this.call(owner, "POST", company, { idents, metadata: "admin" });
    await assert.rejects(() => this.call(writer, "POST", company, { idents, metadata: "read" }), WebdaError.Forbidden);
    await assert.rejects(() => this.call(writer, "DELETE", company, { idents }), WebdaError.Forbidden);
    assert.deepStrictEqual(await this.call(owner, "GET", company), { [`ident_${idents[0]}`]: "admin" });
    // Sent another way: the one whose inviter could have made both is accepted
    await this.call(writer, "POST", company, { users: [invited.getUUID()], metadata: "read" });
    await this.call(invited, "PUT", company, { accept: true });
    assert.strictEqual((await this.stored(company)).members[invited.getUUID()], "admin");

    // Nobody could accept it any more
    const users = [(await this.user()).getUUID()];
    await this.call(owner, "POST", company, { users, metadata: "admin" });
    const stored = (await this.stored(company)).forUpdate();
    stored.members = { [writer.getUUID()]: "write" };
    await stored.save();
    await this.call(writer, "POST", company, { users, metadata: "read" });
    await this.call(writer, "DELETE", company, { users });
    assert.deepStrictEqual(await this.call(writer, "GET", company), {});

    // No inviter could have made all of them
    const model = { canInvite: (inviter: User, metadata: any) => inviter.getUUID() === metadata };
    const both = [owner, writer].map(u => ({ inviter: u.getUUID(), metadata: u.getUUID() }));
    assert.strictEqual(await this.service.chooseInvitation(model, both), both[0]);
  }

  @test
  async theNextHolderOfAnAddressIsTold() {
    const [owner, first, next] = [await this.user(), await this.user(), await this.user()];
    const address = this.address();
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const ident = await this.ident(first, address, true);
    await this.call(owner, "POST", company, { idents: [`${address}:email`], metadata: "read" });
    await this.authentication.emit("Authentication.Login", { user: first, ident });
    assert.strictEqual((await this.listed(first)).length, 1);
    await ident.delete();
    const moved = await this.ident(next, address, true);
    await this.authentication.emit("Authentication.Login", { user: next, ident: moved });
    assert.strictEqual((await this.listed(next)).length, 1);
    await assert.rejects(() => this.call(first, "PUT", company, { accept: true }), WebdaError.Gone);
    assert.deepStrictEqual(await this.listed(first), []);
    await this.call(next, "PUT", company, { accept: true });
  }

  @test
  async aLoginDoesNotWriteWithoutInvitation() {
    const user = await this.user();
    const ident = await this.ident(user, this.address(), true);
    await this.authentication.emit("Authentication.Login", { user, ident });
    assert.strictEqual((await this.service.getEntry("ident", `ident_${ident.getUUID()}`)).entry, undefined);
  }

  @test
  async notificationsAreLimited() {
    const owners = await Promise.all([this.user(), this.user(), this.user()]);
    const address = this.address();
    const sent = (to: string) => this.notifications.sent.filter(s => s.to === to).length;
    const invite = async (owner: User, idents: string[]) => {
      const company = await this.company({ [owner.getUUID()]: "admin" });
      await this.call(owner, "POST", company, { idents: idents.map(i => `${i}:email`), metadata: "read" });
      assert.strictEqual(Object.keys((await this.stored(company)).membersPending).length, idents.length);
    };
    // Whoever invites, one address gets two
    for (const owner of owners) await invite(owner, [address]);
    assert.strictEqual(sent(address), 2);
    // Whoever is invited, one inviter sends four
    const others = Array.from({ length: 5 }, () => this.address());
    await invite(owners[0], others);
    assert.strictEqual(others.filter(o => sent(o)).length, 3);

    // Then the window ends
    const { repository, uuid } = await this.service.getEntry("address", address);
    await repository.patch(uuid, { windowAt: 1 });
    await invite(owners[1], [address]);
    assert.strictEqual(sent(address), 3);
    // Two requests opening the window
    await repository.patch(uuid, { windowAt: 1 });
    await Promise.all([1, 2, 3].map(() => this.service.countNotification("address", address, 2)));
    const entry = await repository.get(uuid);
    assert.ok(entry.count >= 1 && entry.windowAt > 1);
  }

  @test
  async aNotificationThatFailsIsNotTold() {
    const [owner, silent] = [await this.user(), await User.create({ displayName: "No email" } as any)];
    const company = await this.company({ [owner.getUUID()]: "admin" });
    this.notifications.failing = true;
    await this.call(owner, "POST", company, { idents: [`${this.address()}:email`], metadata: "read" });
    this.notifications.failing = false;
    const notification = { message: 3 };
    await this.call(owner, "POST", company, { users: [silent.getUUID()], metadata: "read", notification });
    assert.deepStrictEqual(this.notifications.sent.at(-1)!.replacements.notification, { message: 3 });
    assert.strictEqual(Object.keys((await this.stored(company)).membersPending).length, 2);
    this.service.getParameters().notification = undefined;
    const before = this.notifications.sent.length;
    await this.call(owner, "POST", company, { idents: [`${this.address()}:email`], metadata: "read" });
    this.service.getParameters().notification = "INVITE";
    assert.strictEqual(this.notifications.sent.length, before);
  }

  @test
  async concurrentChangesAreAllKept() {
    const owner = await this.user();
    const users = await Promise.all(Array.from({ length: 8 }, () => this.user()));
    const company = await this.company({ [owner.getUUID()]: "admin" });
    const uuids = users.map(u => u.getUUID());
    await Promise.all(uuids.map(uuid => this.call(owner, "POST", company, { users: [uuid], metadata: "read" })));
    assert.strictEqual(Object.keys((await this.stored(company)).membersPending).length, 8);
    await Promise.all([
      ...users.slice(0, 6).map(u => this.call(u, "PUT", company, { accept: true })),
      this.call(owner, "DELETE", company, { users: uuids.slice(6) })
    ]);
    const stored = await this.stored(company);
    assert.deepStrictEqual(Object.keys(stored.members).sort(), [owner.getUUID(), ...uuids.slice(0, 6)].sort());
    assert.deepStrictEqual(stored.membersPending, {});

    // Two answers of the same user: only one counts
    const twice = await this.user();
    await this.call(owner, "POST", company, { users: [twice.getUUID()], metadata: "read" });
    const answers = await Promise.allSettled([true, false].map(accept => this.call(twice, "PUT", company, { accept })));
    assert.deepStrictEqual(answers.map(a => a.status).sort(), ["fulfilled", "rejected"]);
    assert.strictEqual(
      Object.keys((await this.stored(company)).members).includes(twice.getUUID()),
      answers[0].status === "fulfilled"
    );
  }

  @test
  async aSaveKeepsWhatTheInvitationsWrote() {
    assert.deepStrictEqual(Branch.WriteProtectedAttributes, [
      "_balance",
      "members",
      "membersPending",
      "membersPendingRevision"
    ]);
    const [owner, member, invited] = await Promise.all([this.user(), this.user(), this.user()]);
    const company = await this.company({ [owner.getUUID()]: "admin", [member.getUUID()]: "read" });
    const [stale, staleUser]: any[] = [
      (await this.stored(company)).forUpdate(),
      await User.ref(invited.getUUID()).getForUpdate()
    ];
    await this.call(owner, "DELETE", company, { users: [member.getUUID()] });
    await this.call(owner, "POST", company, { users: [invited.getUUID()], metadata: "read" });
    await this.call(invited, "PUT", company, { accept: true });
    // Read before all of it
    await Object.assign(stale, { name: "renamed" }).save();
    await Object.assign(staleUser, { displayName: "renamed" }).save();
    const stored = await this.stored(company);
    assert.strictEqual(stored.name, "renamed");
    assert.deepStrictEqual(stored.members, { [owner.getUUID()]: "admin", [invited.getUUID()]: "read" });
    assert.deepStrictEqual(stored.membersPending, {});
    const { displayName, companies }: any = await User.ref(invited.getUUID()).get();
    assert.strictEqual(displayName, "renamed");
    assert.deepStrictEqual(
      companies.map(({ model }: any) => model),
      [company.uuid]
    );
  }

  @test
  async aFailedWriteIsReported() {
    const company = await this.company({});
    company.membersPendingRevision = 1;
    await company.save();
    const load = async () => {
      const model: any = await this.stored(company);
      const repository = Object.create(model.getRepository());
      repository.patch = async () => {
        throw new Error("Disk full");
      };
      model.getRepository = () => repository;
      return model;
    };
    await assert.rejects(() => this.service.change(load, async () => true), /Disk full/);
    // Always changed by another one
    const busy = async () => {
      const model = await load();
      await (Company as any).ref(company.uuid).incrementAttribute("membersPendingRevision");
      return model;
    };
    await assert.rejects(() => this.service.change(busy, async () => true), WebdaError.Conflict);
    const list: any = { getRepository: () => ({}), getPrimaryKey: () => "a", membersPendingRevision: 1, members: [] };
    await assert.rejects(
      () =>
        this.service.change(
          async () => list,
          async () => true
        ),
      /must be a map/
    );
    // The store of the invitations
    const store = this.service.invitationStore;
    this.service.invitationStore = {
      getRepository: () => ({
        exists: async () => false,
        create: async () => {
          throw new Error("Disk full");
        }
      })
    };
    try {
      await assert.rejects(() => this.service.getEntry("ident", "a", {}), /Disk full/);
      // A login goes on
      this.service.invitationStore = {
        getRepository: () => {
          throw new Error("Unavailable");
        }
      };
      await this.service.identListener({ userId: "a", ident: new Ident({ providerUid: "a", provider: "b" } as any) });
      await this.service.identListener({});
    } finally {
      this.service.invitationStore = store;
    }
    const entries = await Promise.all([1, 2, 3].map(() => this.service.getEntry("ident", "concurrent", {})));
    assert.strictEqual(new Set(entries.map(e => e.uuid)).size, 1);
  }

  @test
  async theListOfAUserIsLimited() {
    const [owner, invited] = [await this.user(), await this.user()];
    const companies = Array.from({ length: 100 }, (_, i) => ({ model: `m${i}`, pending: true }));
    await User.ref(invited.getUUID()).patch({ companies } as any);
    const company = await this.company({ [owner.getUUID()]: "admin" });
    await this.call(owner, "POST", company, { users: [invited.getUUID()], metadata: "read" });
    assert.strictEqual((await this.listed(invited)).length, 100);
    await this.call(invited, "PUT", company, { accept: true });
    assert.strictEqual((await this.stored(company)).members[invited.getUUID()], "read");
    // Listed once accepted
    assert.strictEqual((await this.listed(invited)).find(i => i.model === company.uuid).pending, false);
    // A login adds nothing to a full list
    const address = this.address();
    const other = await this.company({ [owner.getUUID()]: "admin" });
    await this.call(owner, "POST", other, { idents: [`${address}:email`], metadata: "read" });
    const ident = await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Login", { user: invited, ident });
    assert.strictEqual((await this.listed(invited)).length, 101);
  }

  @test
  async configuration() {
    const params = new InvitationParameters().load({ mapFields: "a,b", attribute: "rights" });
    assert.deepStrictEqual(params.mapFields, ["a", "b"]);
    assert.strictEqual(params.authenticationService, "Authentication");
    assert.strictEqual(params.pendingAttribute, "rightsPending");
    assert.strictEqual(params.revisionAttribute, "rightsPendingRevision");
    assert.deepStrictEqual(
      [params.maxInvitations, params.maxNotificationsPerAddress, params.maxNotificationsPerInviter],
      [50, 5, 100]
    );
    assert.deepStrictEqual([params.notificationWindow, params.notificationFields], [86400, []]);
    assert.strictEqual(new InvitationParameters().load().multiple, true);
    assert.throws(() => new InvitationParameters().load({ multiple: false }), /multiple=false/);

    const { notificationService } = this.service;
    this.service.notificationService = { hasNotification: async () => false };
    await assert.rejects(() => InvitationService.prototype.init.call(this.service), /Email template should exist/);
    this.service.notificationService = notificationService;

    const { canInvite } = Company.prototype;
    delete (Company.prototype as any).canInvite;
    assert.throws(() => InvitationService.prototype.resolve.call(this.service), /must implement canInvite/);
    Company.prototype.canInvite = canInvite;
    for (const hidden of ["membersPending", "membersPendingRevision"]) {
      const { Metadata } = Company as any;
      (Company as any).Metadata = {
        ...Metadata,
        Schemas: { ServerOnly: { properties: { [hidden]: { serverOnly: true } } } }
      };
      try {
        assert.throws(
          () => InvitationService.prototype.resolve.call(this.service),
          /must be hidden from clients. Declare it in the model:\n\/\*\* @serverOnly \*\/\nmembersPending/
        );
      } finally {
        (Company as any).Metadata = Metadata;
      }
    }
    for (const attribute of ["members", "membersPending", "membersPendingRevision", "companies"]) {
      const model: any = attribute === "companies" ? User : Company;
      const { Metadata } = model;
      model.Metadata = { ...Metadata, Schemas: { ...Metadata.Schemas, Input: { properties: { [attribute]: {} } } } };
      try {
        assert.throws(
          () => InvitationService.prototype.resolve.call(this.service),
          new RegExp(`'${attribute}' .* can be set by a client`)
        );
      } finally {
        model.Metadata = Metadata;
      }
    }
  }
}

@suite
class InvitationServiceAutoAcceptTest extends InvitationTest {
  autoAccept = true;

  @test
  async aProvenAddressIsAddedAtOnce() {
    const [owner, writer, invited] = [await this.user(), await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin", [writer.getUUID()]: "write" });
    const [proven, unproven] = [this.address(), this.address()];
    await this.ident(invited, proven, true);
    const squatter = await this.user();
    const ident = await this.ident(squatter, unproven, false);
    await this.call(writer, "POST", company, { idents: [`${proven}:email`, `${unproven}:email`], metadata: "write" });
    let stored = await this.stored(company);
    assert.strictEqual(stored.members[invited.getUUID()], "write");
    assert.deepStrictEqual(Object.keys(stored.membersPending), [`ident_${unproven}:email`]);
    assert.strictEqual((await this.listed(invited))[0].pending, false);
    await this.authentication.emit("Authentication.Login", { user: squatter, ident });
    assert.strictEqual((await this.stored(company)).members[squatter.getUUID()], undefined);

    // Replacing asks the model, with what is replaced
    const users = [owner.getUUID()];
    await assert.rejects(() => this.call(writer, "POST", company, { users, metadata: "read" }), WebdaError.Forbidden);
    await this.call(owner, "POST", company, { users: [invited.getUUID()], metadata: "read" });
    stored = await this.stored(company);
    assert.deepStrictEqual([stored.members[owner.getUUID()], stored.members[invited.getUUID()]], ["admin", "read"]);

    // The address is proven
    ident.verifiedAt = new Date();
    await ident.save();
    await this.authentication.emit("Authentication.Login", { user: squatter, ident });
    stored = await this.stored(company);
    assert.strictEqual(stored.members[squatter.getUUID()], "write");
    assert.deepStrictEqual(stored.membersPending, {});
    assert.strictEqual((await this.listed(squatter)).length, 1);
  }

  @test
  async theInviterIsCheckedAgain() {
    const [owner, writer, invited] = [await this.user(), await this.user(), await this.user()];
    const company = await this.company({ [owner.getUUID()]: "admin", [writer.getUUID()]: "write" });
    const address = this.address();
    await this.call(writer, "POST", company, { idents: [`${address}:email`], metadata: "write" });
    await this.call(owner, "DELETE", company, { users: [writer.getUUID()] });
    const ident = await this.ident(invited, address, true);
    await this.authentication.emit("Authentication.Login", { user: invited, ident });
    assert.deepStrictEqual((await this.stored(company)).members, { [owner.getUUID()]: "admin" });
    assert.deepStrictEqual(await this.listed(invited), []);

    // The object is gone when the address is proven
    const [late, gone] = [this.address(), await this.company({ [owner.getUUID()]: "admin" })];
    await this.call(owner, "POST", gone, { idents: [`${late}:email`], metadata: "read" });
    await gone.delete();
    await this.authentication.emit("Authentication.Login", {
      user: invited,
      ident: await this.ident(invited, late, true)
    });
    assert.deepStrictEqual(await this.listed(invited), []);

    // Already a member when the address is proven
    const [other, second] = [this.address(), await this.company({ [owner.getUUID()]: "admin" })];
    await this.call(owner, "POST", second, { idents: [`${other}:email`], metadata: "read" });
    await this.call(owner, "POST", second, { users: [invited.getUUID()], metadata: "write" });
    await this.authentication.emit("Authentication.Login", {
      user: invited,
      ident: await this.ident(invited, other, true)
    });
    assert.strictEqual((await this.stored(second)).members[invited.getUUID()], "write");
    assert.strictEqual((await this.listed(invited)).length, 1);
  }
}

export { InvitationServiceAutoAcceptTest, InvitationServiceTest };
