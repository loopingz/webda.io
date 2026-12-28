import {
  callOperation,
  emitCoreEvent,
  canCallOperation,
  HttpContext,
  OperationContext,
  registerOperation,
  registerSchema,
  Service,
  Session,
  unregisterOperationAuthorizer,
  useApplication,
  useCore,
  useSystem,
  WebContext,
  WebdaError
} from "@webda/core";
import { Repositories } from "@webda/models";
import * as sinon from "sinon";
import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { IAMTest } from "../test/fixture.js";
import { IAM_ALLOWED_OPERATION, isIAMActive } from "./active.js";
import { PolicyCompileError } from "./conditions.js";
import { IAMPolicy } from "./iampolicy.model.js";
import { IAMPolicyAttachment } from "./iampolicyattachment.model.js";
import { IAMService, IAMServiceParameters } from "./iam.service.js";

/**
 * Operation context with a stubbed user and a JSON body
 */
class IAMContext extends OperationContext {
  constructor(
    protected user?: { uuid: string; groups?: string[]; broken?: boolean; missing?: boolean; loads?: number },
    protected body?: any
  ) {
    super();
  }
  getCurrentUserId(): any {
    return this.user?.uuid;
  }
  async getCurrentUser(): Promise<any> {
    if (this.user) {
      this.user.loads = (this.user.loads ?? 0) + 1;
    }
    await new Promise(resolve => setTimeout(resolve, 1));
    if (this.user?.broken) {
      throw new Error("user store down");
    }
    if (this.user?.missing) {
      return undefined;
    }
    return this.user ? { getGroups: () => this.user.groups ?? [], getRoles: () => [] } : undefined;
  }
  async getRawInputAsString(): Promise<string> {
    return this.body === undefined ? "" : JSON.stringify(this.body);
  }
  async getRawInput(): Promise<Buffer> {
    return Buffer.from(await this.getRawInputAsString());
  }
}

/**
 * Service implementing the test operations
 */
class TaskOps extends Service {
  async run(): Promise<string> {
    return "ok";
  }
}

const POLICIES = [
  {
    name: "TaskEditor",
    statements: [
      { effect: "allow", operations: ["Tasks.*"], condition: "r.ctx.input.status != 'archived'" },
      { effect: "deny", operations: ["Tasks.Delete"] }
    ]
  },
  {
    name: "IAMAdmin",
    statements: [
      {
        effect: "allow",
        operations: ["IAMPolicy.*", "IAMPolicies.*", "IAMPolicyAttachment.*", "IAMPolicyAttachments.*"]
      }
    ]
  },
  {
    name: "OwnNotes",
    statements: [
      { effect: "allow", operations: ["Tasks.Note"], condition: "r.ctx.input.meta.owner == r.ctx.user.uuid" }
    ]
  },
  { name: "Public", statements: [{ effect: "allow", operations: ["Tasks.Public"] }] }
];

const INPUT_SCHEMA = {
  type: "object",
  properties: { status: { type: "string" }, meta: { type: "object" } }
};
let schemaRegistered = false;

@suite
class IAMServiceTest extends IAMTest {
  service: IAMService;

  async beforeEach() {
    await super.beforeEach();
    useCore().getServices()["TaskOps"] ??= new TaskOps("TaskOps", {} as any);
    // registerOperation only keeps an input known by the application; the Ajv registry is process-wide
    useApplication<any>().getSchemas()["iamtest.input"] = INPUT_SCHEMA;
    if (!schemaRegistered) {
      registerSchema("iamtest.input", INPUT_SCHEMA);
      schemaRegistered = true;
    }
    for (const id of ["Tasks.Update", "Tasks.Delete", "Tasks.Note", "Tasks.Public", "Other.Op"]) {
      registerOperation(id, { service: "TaskOps", method: "run", input: "iamtest.input", output: "void" } as any);
    }
    this.service = await this.addService(
      IAMService,
      {
        type: "Webda/IAMService",
        reloadDelay: 0,
        reloadInterval: 0,
        scope: ["Tasks.*"],
        policies: POLICIES as any,
        attachments: {
          "group:editors": ["TaskEditor"],
          "group:admins": ["IAMAdmin"],
          authenticated: ["OwnNotes"]
        }
      },
      "IAM"
    );
  }

  async afterEach() {
    await this.service.stop();
    // A stopped IAMService keeps refusing: remove it before the next test registers a new one
    unregisterOperationAuthorizer((this.service as any).authorizer);
    delete useCore().getServices()["IAM"];
    for (const attachment of (await IAMPolicyAttachment.query("")).results ?? []) {
      await attachment.delete();
    }
    for (const policy of (await IAMPolicy.query("")).results ?? []) {
      await policy.delete();
    }
  }

  async call(ctx: IAMContext, operationId: string) {
    await ctx.init();
    return callOperation(ctx, operationId);
  }

  @test
  async dryRunCompletionPreservesTheAmbientAuthorizationDecision() {
    const context = new OperationContext();
    for (const event of ["Webda.OperationSuccess", "Webda.OperationFailure"] as const) {
      context.setExtension(IAM_ALLOWED_OPERATION, "Tasks.Update");
      await emitCoreEvent(event, { context, operationId: "Tasks.Update", dryRun: true } as any);
      assert.strictEqual(context.getExtension(IAM_ALLOWED_OPERATION), "Tasks.Update");
      await emitCoreEvent(event, { context, operationId: "Tasks.Update" } as any);
      assert.strictEqual(context.getExtension(IAM_ALLOWED_OPERATION), undefined);
    }
  }

  @test
  async allowsAttachedGroupAndRefusesOthers() {
    const editor = { uuid: "u1", groups: ["editors"] };
    await this.call(new IAMContext(editor, { status: "draft" }), "Tasks.Update");
    await assert.rejects(
      () => this.call(new IAMContext(editor, { status: "archived" }), "Tasks.Update"),
      WebdaError.Forbidden
    );
    await assert.rejects(
      () => this.call(new IAMContext(editor, { status: "draft" }), "Tasks.Delete"),
      WebdaError.Forbidden
    );
    await assert.rejects(
      () => this.call(new IAMContext({ uuid: "u2" }, { status: "draft" }), "Tasks.Update"),
      WebdaError.Forbidden
    );
  }

  /**
   * Context of an application session
   * @param principal - the application principal
   * @param claims - the token claims
   * @returns the context
   */
  appContext(principal: string, claims: Record<string, unknown> = {}): IAMContext {
    const ctx = new IAMContext(undefined, { status: "draft" });
    const session = new Session();
    session.loginApplication({
      principal,
      issuer: "https://orders.example.com",
      subject: `app:${principal}`,
      groups: ["internal"],
      claims
    });
    ctx.setSession(session);
    return ctx;
  }

  @test
  async pendingSessionIsEmpty() {
    const ctx = new IAMContext(undefined, { status: "draft" });
    const session = new Session();
    session.login("u1", "u1", { provider: "email", amr: ["pwd"], mfa: "pending" });
    ctx.setSession(session);
    const build = () => (this.service as any).buildRequest(ctx, "Tasks.Update", { probe: true });
    assert.deepStrictEqual((await build()).ctx.session, {});
    session.markMfaVerified(["totp"]);
    assert.deepStrictEqual((await build()).ctx.session.amr, ["pwd", "totp"]);
  }

  @test
  async applicationPrincipals() {
    const request = await (this.service as any).buildRequest(
      this.appContext("orders", { env: "prod" }),
      "Tasks.Update",
      {
        probe: true
      }
    );
    assert.deepStrictEqual(request.principals, [
      "app:orders",
      "app-issuer:https://orders.example.com",
      "app-group:internal",
      "authenticated-app"
    ]);
    assert.strictEqual(request.ctx.user, undefined);
    assert.strictEqual(request.ctx.application.principal, "orders");
    assert.strictEqual(request.ctx.application.claims.env, "prod");
    assert.ok(Object.isFrozen(request.ctx.application.claims));
    // An application is not "authenticated" (users) nor "anonymous"
    await assert.rejects(() => this.call(this.appContext("orders"), "Tasks.Update"), WebdaError.Forbidden);
    await IAMPolicyAttachment.create({ principal: "app:orders", policy: "TaskEditor" } as any);
    await this.service.reload();
    await this.call(this.appContext("orders"), "Tasks.Update");
    await assert.rejects(() => this.call(this.appContext("billing"), "Tasks.Update"), WebdaError.Forbidden);
  }

  /**
   * Context of an application whose principal starts with the namespace of its issuer
   * @param principal - `<namespace>/<name>`
   * @param subject - the subject of its token
   * @returns the context
   */
  namespacedContext(principal: string, subject: string): IAMContext {
    const ctx = this.appContext(principal);
    ctx.getSession().application.subject = subject;
    return ctx;
  }

  @test
  async denyOfAFormerNameStillApplies() {
    useCore().getServices()["Verifier"] = { getApplicationNamespaces: () => ["internal", "gha"] } as any;
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      const allow = [{ effect: "allow", operations: ["Tasks.Public"] }];
      const deny = [{ effect: "deny", operations: ["Tasks.Public"] }];
      await IAMPolicy.create({ name: "PublicApps", statements: allow } as any);
      await IAMPolicy.create({
        name: "NoPublic",
        statements: [...deny, { ...allow[0], operations: ["Tasks.Note"] }]
      } as any);
      await IAMPolicyAttachment.create({ principal: "authenticated-app", policy: "PublicApps" } as any);
      for (const principal of ["app:orders", "app:gha:acme/web", "app:team_a", "app:internal/blocked"]) {
        await IAMPolicyAttachment.create({ principal, policy: "NoPublic" } as any);
      }
      await IAMPolicyAttachment.create({ principal: "app:billing", policy: "PublicApps" } as any);
      await this.service.reload();
      const refused = (principal: string, subject: string, operation: string = "Tasks.Public") =>
        assert.rejects(() => this.call(this.namespacedContext(principal, subject), operation), WebdaError.Forbidden);
      await refused("internal/orders", "app:orders");
      await refused("gha/acme/web", "repo:acme/web:ref:refs/heads/main");
      await refused("internal/team%20a", "team a");
      await refused("internal/blocked", "app:blocked");
      // Only the deny statements are kept: a former name gives nothing
      await refused("internal/orders", "app:orders", "Tasks.Note");
      await this.call(this.namespacedContext("internal/other", "app:other"), "Tasks.Public");
      await this.call(this.namespacedContext("internal/100%", "app:x"), "Tasks.Public");
      await this.call(this.appContext("custom"), "Tasks.Public");
      const logs = JSON.stringify(logger.getLogs());
      assert.match(
        logs,
        /attachment of app:orders to NoPublic has no known namespace: its deny.*principal.* template is NOT denied/
      );
      assert.match(logs, /attachment of app:billing to PublicApps has no known namespace: it gives nothing/);
      assert.doesNotMatch(logs, /attachment of app:internal\/blocked/);
    } finally {
      logger.close?.();
      delete useCore().getServices()["Verifier"];
    }
  }

  @test
  async configuredDenyOfAFormerNameStopsTheStart() {
    useCore().getServices()["Verifier"] = { getApplicationNamespaces: () => ["internal"] } as any;
    const start = async (attachments: Record<string, string[]>) => {
      const service = new IAMService(
        "Former",
        new IAMServiceParameters().load({
          reloadInterval: 0,
          scope: ["Tasks.*"],
          policies: POLICIES as any,
          attachments
        })
      );
      service.resolve();
      try {
        await service.init();
      } finally {
        await service.stop();
        unregisterOperationAuthorizer((service as any).authorizer);
      }
    };
    try {
      await assert.rejects(
        () => start({ "app:orders": ["TaskEditor"] }),
        (err: Error) => err instanceof WebdaError.FatalInitError && /app:orders to TaskEditor denies/.test(err.message)
      );
      await assert.rejects(() => start({ "app:acme/orders": ["TaskEditor"] }), /app:acme\/orders to TaskEditor/);
      await start({ "app:internal/orders": ["TaskEditor"], "app:orders": ["Public"] });
    } finally {
      delete useCore().getServices()["Verifier"];
    }
    // Without a service that names its applications, any name is accepted
    await start({ "app:orders": ["TaskEditor"] });
  }

  @test
  async applicationGroupsIssuerAndClaims() {
    await IAMPolicy.create({
      name: "ProdApps",
      statements: [
        { effect: "allow", operations: ["Tasks.Public"], condition: "r.ctx.application.claims.env == 'prod'" }
      ]
    } as any);
    await IAMPolicyAttachment.create({ principal: "authenticated-app", policy: "ProdApps" } as any);
    await this.service.reload();
    await this.call(this.appContext("any", { env: "prod" }), "Tasks.Public");
    await assert.rejects(() => this.call(this.appContext("any", { env: "dev" }), "Tasks.Public"), WebdaError.Forbidden);
    await assert.rejects(() => this.call(this.appContext("any"), "Tasks.Update"), WebdaError.Forbidden);
    await IAMPolicyAttachment.create({ principal: "app-group:internal", policy: "TaskEditor" } as any);
    await this.service.reload();
    await this.call(this.appContext("any"), "Tasks.Update");
    // Users never get the application principals
    await assert.rejects(
      () => this.call(new IAMContext({ uuid: "u9" }, { status: "draft" }), "Tasks.Update"),
      WebdaError.Forbidden
    );
  }

  @test
  async systemIsAllowed() {
    // The system has no user to load and no attachment: IAM lets it through, like the permission query
    await callOperation(useSystem({ status: "archived" }), "Tasks.Delete");
    assert.strictEqual(await canCallOperation(useSystem(), "Tasks.Delete"), true);
  }

  @test
  async anonymousNeedsAnAttachment() {
    await assert.rejects(() => this.call(new IAMContext(undefined, {}), "Tasks.Public"), WebdaError.Forbidden);
    await IAMPolicyAttachment.create({ principal: "anonymous", policy: "Public" } as any);
    await this.service.reload();
    await this.call(new IAMContext(undefined, {}), "Tasks.Public");
  }

  @test
  async outOfScopeOperationsPassThrough() {
    await this.call(new IAMContext(undefined, {}), "Other.Op");
    assert.strictEqual(this.service.isInScope("Other.Op"), false);
    for (const id of [
      "IAMPolicy.Create",
      "IAMPolicies.Query",
      "IAMPolicyAttachment.Delete",
      "IAMPolicyAttachments.Query"
    ]) {
      assert.strictEqual(this.service.isInScope(id), true, id);
    }
  }

  @test
  async probeModeForListings() {
    const editor = new IAMContext({ uuid: "u1", groups: ["editors"] });
    await editor.init();
    assert.strictEqual(await canCallOperation(editor, "Tasks.Update"), true);
    assert.strictEqual(await canCallOperation(editor, "Tasks.Delete"), false);
    assert.strictEqual(await canCallOperation(editor, "Tasks.Update", { input: { status: "archived" } }), false);
  }

  @test
  async missingNestedFieldIsForbidden() {
    await assert.rejects(() => this.call(new IAMContext({ uuid: "u3" }, {}), "Tasks.Note"), WebdaError.Forbidden);
    await this.call(new IAMContext({ uuid: "u3" }, { meta: { owner: "u3" } }), "Tasks.Note");
  }

  @test
  async userLoadFailureIsRefused() {
    // Without its groups a group deny could be skipped: a caller whose user cannot be loaded is refused
    await assert.rejects(
      () => this.call(new IAMContext({ uuid: "u4", broken: true }, { meta: { owner: "u4" } }), "Tasks.Note"),
      WebdaError.Forbidden
    );
    await assert.rejects(
      () => this.call(new IAMContext({ uuid: "u4", missing: true }, { meta: { owner: "u4" } }), "Tasks.Note"),
      WebdaError.Forbidden
    );
    // The control: the same call with a loadable user is allowed
    await this.call(new IAMContext({ uuid: "u4" }, { meta: { owner: "u4" } }), "Tasks.Note");
  }

  @test
  async storedPoliciesReloadOnChange() {
    const ops = { uuid: "u5", groups: ["ops"] };
    await assert.rejects(() => this.call(new IAMContext(ops, {}), "Tasks.Public"), WebdaError.Forbidden);
    await IAMPolicy.create({
      name: "OpsPublic",
      statements: [{ effect: "allow", operations: ["Tasks.Public"] }]
    } as any);
    const attachment = await IAMPolicyAttachment.create({ principal: "group:ops", policy: "OpsPublic" } as any);
    await this.sleep(20);
    await this.call(new IAMContext(ops, {}), "Tasks.Public");
    await attachment.delete();
    await this.sleep(20);
    await assert.rejects(() => this.call(new IAMContext(ops, {}), "Tasks.Public"), WebdaError.Forbidden);
  }

  @test
  async invalidStoredPolicyKeepsPreviousEngine() {
    const refused = () =>
      assert.rejects(
        () => this.call(new IAMContext({ uuid: "u5", groups: ["ops"] }, {}), "Tasks.Public"),
        WebdaError.Forbidden
      );
    await refused();
    const before = (this.service as any).engine;
    // Written through the model API, bypassing the authorizer validation
    await IAMPolicy.create({
      name: "Bad",
      statements: [{ effect: "allow", operations: ["*"], condition: "r.ctx.constructor" }]
    } as any);
    const attachment = await IAMPolicyAttachment.create({ principal: "group:ops", policy: "Bad" } as any);
    await this.service.reload();
    assert.ok((this.service as any).limit === before, "nothing more is allowed than before");
    await refused();
    await IAMPolicy.ref("Bad").delete();
    await IAMPolicy.create({ name: "TaskEditor", statements: [{ effect: "allow", operations: ["*"] }] } as any);
    await this.service.reload();
    assert.ok((this.service as any).limit === before, "a model may not shadow a configuration policy");
    assert.deepStrictEqual((this.service as any).storedPolicies, []);
    await IAMPolicy.ref("TaskEditor").delete();
    await attachment.delete();
    await this.service.reload();
    assert.strictEqual((this.service as any).limit, undefined);
  }

  @test
  async validatesPolicyInput() {
    const admin = new IAMContext({ uuid: "a1", groups: ["admins"] });
    await admin.init();
    const bad = { name: "X", statements: [{ effect: "allow", operations: ["*"], condition: "r.ctx.constructor" }] };
    await assert.rejects(
      () => this.service.authorize(admin, "IAMPolicy.Create", { input: bad, probe: false }),
      WebdaError.BadRequest
    );
    await assert.rejects(
      () =>
        this.service.authorize(admin, "IAMPolicy.Create", {
          input: { name: "TaskEditor", statements: [] },
          probe: false
        }),
      WebdaError.BadRequest
    );
    assert.strictEqual(
      await this.service.authorize(admin, "IAMPolicy.Create", { input: { name: "Ok", statements: [] }, probe: false }),
      true
    );
    const checkStub = sinon.stub(this.service as any, "checkPolicyInput");
    try {
      checkStub.restore();
      const fakeInput = Object.defineProperty({ name: "Ok" }, "statements", {
        get() {
          throw new Error("unexpected getter error");
        }
      });
      await assert.rejects(
        () => this.service.authorize(admin, "IAMPolicy.Update", { input: fakeInput, probe: false }),
        /unexpected getter error/
      );
    } finally {
      checkStub.restore();
    }
    const webCtx = new WebContext(new HttpContext("test.webda.io", "POST", "/tasks", "http", 80, {}));
    const builtWeb: any = await (this.service as any).buildRequest(webCtx, "Tasks.Public", { probe: false });
    assert.strictEqual(builtWeb.ctx.http.host, "test.webda.io");
    assert.strictEqual(builtWeb.ctx.http.method, "POST");
    const repoHas = sinon.stub(Repositories, "has").returns(false);
    const noRepoSvc = new IAMService(
      "NoRepo",
      new IAMServiceParameters().load({
        reloadDelay: 0,
        reloadInterval: 0.005,
        policies: [{ name: "P", statements: [{ effect: "allow", operations: ["*"] }] }] as any
      })
    );
    noRepoSvc.resolve();
    try {
      // An empty list of policies would forget the stored `deny`
      await assert.rejects(() => noRepoSvc.init(), WebdaError.FatalInitError);
      repoHas.restore();
      await noRepoSvc.reload();
      const engine = (noRepoSvc as any).engine;
      assert.ok(engine);
      sinon.stub(Repositories, "has").returns(false);
      await noRepoSvc.reload();
      assert.strictEqual((noRepoSvc as any).engine, engine);
      (Repositories.has as any).restore();
    } finally {
      repoHas.restore();
      await noRepoSvc.stop();
      unregisterOperationAuthorizer((noRepoSvc as any).authorizer);
    }
    const editor = new IAMContext({ uuid: "u1", groups: ["editors"] });
    await editor.init();
    assert.notStrictEqual(await this.service.authorize(editor, "IAMPolicy.Create", { input: bad, probe: false }), true);
  }

  @test
  async invalidConfigurationFailsResolve() {
    const service = new IAMService(
      "BadIAM",
      new IAMServiceParameters().load({
        policies: [{ name: "x", statements: [{ effect: "allow", operations: ["*"], condition: "process.exit()" }] }]
      })
    );
    assert.throws(() => service.resolve(), PolicyCompileError);
  }

  @test
  async notInitializedRefuses() {
    const service = new IAMService("Fresh", new IAMServiceParameters().load({}));
    const ctx = new IAMContext({ uuid: "u1" });
    assert.notStrictEqual(await service.authorize(ctx, "Tasks.Update", { input: {}, probe: false }), true);
  }

  @test
  async stoppedServiceKeepsRefusing() {
    const editor = { uuid: "u1", groups: ["editors"] };
    await this.call(new IAMContext(editor, { status: "draft" }), "Tasks.Update");
    assert.strictEqual(isIAMActive(), true);
    await this.service.stop();
    // In-scope operations are refused during and after a graceful shutdown; out-of-scope ones still pass
    await assert.rejects(
      () => this.call(new IAMContext(editor, { status: "draft" }), "Tasks.Update"),
      WebdaError.Forbidden
    );
    await this.call(new IAMContext(undefined, {}), "Other.Op");
    // The IAM models are closed again
    assert.strictEqual(isIAMActive(), false);
    assert.notStrictEqual(await IAMPolicy.canAct(undefined as any, "create"), true);
    // A rebuild after stop is discarded
    await this.service.reload();
    await assert.rejects(
      () => this.call(new IAMContext(editor, { status: "draft" }), "Tasks.Update"),
      WebdaError.Forbidden
    );
  }

  @test
  async invalidScopeFailsResolve() {
    const service = new IAMService("BadScope", new IAMServiceParameters().load({ scope: ["Tasks.{Get,Delete}"] }));
    assert.throws(() => service.resolve(), PolicyCompileError);
  }

  @test
  async createValidatesTheWholeDocument() {
    const admin = new IAMContext({ uuid: "a1", groups: ["admins"] });
    await admin.init();
    for (const input of [{ statements: [] }, { name: "", statements: [] }, { name: "NoStatements" }]) {
      await assert.rejects(
        () => this.service.authorize(admin, "IAMPolicy.Create", { input, probe: false }),
        WebdaError.BadRequest,
        JSON.stringify(input)
      );
    }
    await assert.rejects(
      () =>
        this.service.authorize(admin, "IAMPolicy.Create", {
          input: { name: "Brace", statements: [{ effect: "allow", operations: ["Tasks.{Get,Delete}"] }] },
          probe: false
        }),
      WebdaError.BadRequest
    );
  }

  @test
  async userIsLoadedOncePerListing() {
    const editor = { uuid: "u1", groups: ["editors"], loads: 0 };
    const ctx = new IAMContext(editor);
    await ctx.init();
    const ids = ["Tasks.Update", "Tasks.Delete", "Tasks.Note", "Tasks.Public"];
    await Promise.all(ids.map(id => canCallOperation(ctx, id)));
    await canCallOperation(ctx, "Tasks.Update");
    assert.strictEqual(editor.loads, 1);
    // A failed load is not cached
    const broken = { uuid: "u4", broken: true, loads: 0 };
    const brokenCtx = new IAMContext(broken);
    await brokenCtx.init();
    assert.strictEqual(await canCallOperation(brokenCtx, "Tasks.Update"), false);
    assert.strictEqual(await canCallOperation(brokenCtx, "Tasks.Update"), false);
    assert.strictEqual(broken.loads, 2);
  }

  @test
  async firstBuildFailureStillWatches() {
    // Written through the model API, bypassing the authorizer validation
    await IAMPolicy.create({
      name: "Broken",
      statements: [{ effect: "allow", operations: ["*"], condition: "r.ctx.constructor" }]
    } as any);
    const service = new IAMService(
      "Recovering",
      new IAMServiceParameters().load({
        reloadDelay: 0,
        reloadInterval: 300,
        scope: ["Tasks.*"],
        policies: POLICIES as any,
        attachments: { "group:editors": ["TaskEditor"] }
      })
    );
    service.resolve();
    try {
      await assert.rejects(() => service.init(), PolicyCompileError);
      assert.ok((service as any).intervalTimer, "the periodic rebuild is started");
      const editor = new IAMContext({ uuid: "u1", groups: ["editors"] });
      await editor.init();
      assert.notStrictEqual(await service.authorize(editor, "Tasks.Update", { input: {}, probe: false }), true);
      await IAMPolicy.ref("Broken").delete();
      await service.reload();
      assert.strictEqual(
        await service.authorize(editor, "Tasks.Update", { input: { status: "draft" }, probe: false }),
        true
      );
    } finally {
      await service.stop();
      unregisterOperationAuthorizer((service as any).authorizer);
    }
  }

  @test
  async aRenewalLoadsTheUserAgain() {
    const user = { uuid: "u8", groups: ["editors"], loads: 0 };
    const ctx = new IAMContext(user);
    await ctx.init();
    const ask = (options: any = {}) =>
      this.service.authorize(ctx, "Tasks.Update", { input: { status: "draft" }, probe: false, ...options });
    assert.strictEqual(await ask(), true);
    user.groups = [];
    assert.strictEqual(await ask(), true, "the user is cached during a call");
    assert.strictEqual(user.loads, 1);
    assert.notStrictEqual(await ask({ renewal: true }), true);
    assert.strictEqual(user.loads, 2);
  }

  @test
  async requestOfAMinimalCaller() {
    // An application session without groups nor claims
    const appCtx = new IAMContext(undefined, {});
    const session = new Session();
    session.loginApplication({ principal: "bare", issuer: "https://bare.example.com", subject: "app:bare" } as any);
    (appCtx as any).session = session;
    const appRequest = await (this.service as any).buildRequest(appCtx, "Tasks.Update", { probe: true });
    assert.deepStrictEqual(appRequest.principals, [
      "app:bare",
      "app-issuer:https://bare.example.com",
      "authenticated-app"
    ]);
    assert.deepStrictEqual(appRequest.ctx.application.groups, []);
    assert.deepStrictEqual(appRequest.ctx.application.claims, {});
    // A user model without groups nor roles
    const userCtx = new IAMContext({ uuid: "u7" });
    userCtx.getCurrentUser = async () => ({});
    const userRequest = await (this.service as any).buildRequest(userCtx, "Tasks.Update", { probe: true });
    assert.deepStrictEqual(userRequest.principals, ["user:u7", "authenticated"]);
    assert.deepStrictEqual(userRequest.ctx.user, { uuid: "u7", groups: [], roles: [] });
    // A web context that has no HTTP request yet
    const webCtx = new WebContext(new HttpContext("test.webda.io", "GET", "/tasks", "http", 80, {}));
    sinon.stub(webCtx, "getHttpContext").returns(undefined as any);
    const webRequest = await (this.service as any).buildRequest(webCtx, "Tasks.Update", { probe: true });
    assert.deepStrictEqual(webRequest.principals, ["anonymous"]);
    assert.strictEqual(webRequest.ctx.http, undefined);
  }

  @test
  async concurrentFailedUserLoadsAreAllRefused() {
    // Both calls share the in-flight load: the first one drops the cache entry, the second finds it gone
    const broken = { uuid: "u4", missing: true, loads: 0 };
    const ctx = new IAMContext(broken);
    await ctx.init();
    assert.deepStrictEqual(await Promise.all(["Tasks.Update", "Tasks.Note"].map(id => canCallOperation(ctx, id))), [
      false,
      false
    ]);
    assert.strictEqual(broken.loads, 1);
    assert.strictEqual(ctx.getExtension("iamUser"), undefined);
  }

  @test
  async initDoesNotOverrideAStopOrANewerRebuild() {
    const create = () => {
      const service = new IAMService(
        "Racing",
        new IAMServiceParameters().load({
          reloadDelay: 0,
          reloadInterval: 0,
          scope: ["Tasks.*"],
          policies: POLICIES as any
        })
      );
      service.resolve();
      let release: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const build = (service as any).build.bind(service);
      const stub = sinon.stub(service as any, "build");
      stub.onFirstCall().callsFake(async () => {
        await gate;
        return build();
      });
      stub.callThrough();
      return { service, stub, release: release! };
    };
    const started = async (stub: sinon.SinonStub) => {
      while (!stub.called) {
        await new Promise(resolve => setTimeout(resolve, 1));
      }
    };
    // Stopped while the first build runs: the engine is discarded
    const stopped = create();
    try {
      const init = stopped.service.init();
      await started(stopped.stub);
      await stopped.service.stop();
      stopped.release();
      await init;
      assert.strictEqual((stopped.service as any).engine, undefined);
    } finally {
      unregisterOperationAuthorizer((stopped.service as any).authorizer);
    }
    // A rebuild that finished while the first build runs wins
    const reloaded = create();
    try {
      const init = reloaded.service.init();
      await started(reloaded.stub);
      await reloaded.service.reload();
      const engine = (reloaded.service as any).engine;
      assert.ok(engine, "the rebuild installed its engine");
      reloaded.release();
      await init;
      assert.strictEqual((reloaded.service as any).engine, engine);
    } finally {
      await reloaded.service.stop();
      unregisterOperationAuthorizer((reloaded.service as any).authorizer);
    }
  }
}
