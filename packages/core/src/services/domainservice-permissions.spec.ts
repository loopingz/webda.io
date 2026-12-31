import { suite, test } from "@webda/test";
import * as assert from "assert";
import { runWithScanBudget } from "../contexts/scanbudget.js";
import {
  DEFAULT_SCAN_LIMITS,
  MemoryRepository,
  Model,
  registerRepository,
  scanBudget,
  ScanBudget,
  setScanLimits,
  UuidModel,
  WEBDA_PRIMARY_KEY
} from "@webda/models";
import { AggregationError, QueryValidator } from "@webda/ql";
import { WebdaApplicationTest } from "../test/index.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";
import { Router, RouterParameters } from "../rest/router.service.js";
import { useRouter } from "../rest/hooks.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext, HttpMethodType } from "../contexts/httpcontext.js";
import { runWithContext, useContext } from "../contexts/execution.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { callOperation, registerOperationAuthorizer, unregisterOperationAuthorizer } from "../core/operations.js";
import { Session } from "../session/session.js";
import { useApplication } from "../application/hooks.js";
import { useDynamicService } from "../core/hooks.js";
import type { Application } from "../application/application.js";
import { OwnerModel } from "../models/ownermodel.model.js";
import { Ace, ResourceAcl } from "../models/aclmodel.js";
import type { IOperationContext } from "../contexts/icontext.js";
import * as WebdaError from "../errors/errors.js";
import {
  checkModelPermission,
  checkStaticModelPermission,
  mergePermissionQuery,
  queryModelWithPermissions,
  countModelWithPermissions,
  MAX_QUERY_COUNT,
  sealContinuationToken,
  unsealContinuationToken,
  MAX_REFILL_PAGES,
  assertFilterOnly,
  assertVisibleFields,
  assertQueryStatement,
  assertSelectFields,
  MAX_SELECT_DEPTH,
  MAX_SELECT_FIELDS
} from "../models/permissions.js";
import { useCrypto } from "./cryptoservice.service.js";
import { DomainService, DomainServiceParameters } from "./domainservice.service.js";
import * as sinon from "sinon";
import { SimpleUser } from "../models/simpleuser.model.js";
import { sanitizeModelInput } from "./domainservice.service.js";

/**
 * OwnerModel subclass exposed through the DomainService
 */
class PermTask extends OwnerModel {
  title: string;
  published?: boolean;

  /**
   * Instance action
   * @returns the action result
   */
  async publish() {
    this.published = true;
    await this.save();
    return { published: true };
  }
}

/**
 * Model without any canAct: the framework denies every request on it
 */
class OpenNote extends UuidModel {
  text: string;
}

/**
 * The explicit opt-in: a model open to everyone
 */
class PublicNote extends UuidModel {
  text: string;
  /**
   * Server-managed (`@readOnly` in the schema)
   */
  stamp?: string;

  static canAct(): boolean {
    return true;
  }

  /**
   * Static action without an input schema: receives the body
   * @param body - the request body
   * @returns it, as received
   */
  static async echoAll(body: any) {
    return { keys: Object.keys(body ?? {}), proto: Object.getPrototypeOf(body) === Object.prototype };
  }
}

/**
 * Model controlled by the static form only: logged-in callers may act on objects, user "admin" may run the static
 * action; every call is recorded with the object it received
 */
class Report extends UuidModel {
  title: string;
  static calls: { action: string; object: any }[] = [];

  static canAct(context: IOperationContext, action: string, object?: Report): boolean | string {
    Report.calls.push({ action, object });
    if (object === undefined) {
      return context.getCurrentUserId() === "admin" ? true : "admin only";
    }
    return context.getCurrentUserId() ? true : "login required";
  }

  /**
   * Static action: `PUT /reports/rebuild`
   * @returns the action result
   */
  static async rebuild() {
    return { rebuilt: true };
  }

  /**
   * Static action with parameters, resolved from its input schema: `PUT /reports/echo {value}`
   * @param value - the value
   * @returns the value
   */
  static async echo(value: string) {
    return { value };
  }
}

/**
 * Model whose permissions come from a ResourceAcl attribute
 */
class AclDoc extends UuidModel {
  title: string;
  acl: Ace[];

  /**
   * Delegate to the ResourceAcl
   * @param context - the operation context
   * @param action - the action
   * @returns true or a refusal reason
   */
  async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
    return ResourceAcl.from(this.acl ?? []).canAct(context, action);
  }
}

/**
 * Child of PermTask (nested under /permTasks/{pid}/permSubTasks): any logged-in caller, the framework checks the
 * parent
 */
class PermSubTask extends UuidModel {
  task: string;
  label: string;

  static canAct(context: IOperationContext): boolean | string {
    return context.getCurrentUserId() ? true : "login required";
  }
}

/**
 * A user model exposed through the DomainService: self-only canAct, `_roles`/`_groups` attributes
 */
class PermUser extends SimpleUser {}

/**
 * Natural-key model (slug): the client chooses the key; only its owner can read it
 */
class Slugged extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  slug: string;
  owner: string;
  text: string;

  static getProtectedAttributes(): string[] {
    return ["owner"];
  }

  prepareCreate(context: IOperationContext): void {
    this.owner = context.getCurrentUserId();
  }

  async canAct(context: IOperationContext): Promise<string | boolean> {
    return !!context.getCurrentUserId() && context.getCurrentUserId() === this.owner;
  }
}

/**
 * Per-caller field write rule: `roles` is protected unless the caller session holds the "admin" role; the owner
 * (and an admin) may update the record
 */
class Account extends UuidModel {
  owner: string;
  name: string;
  roles?: string[];

  static getProtectedAttributes(context?: IOperationContext): string[] {
    // An unknown caller (no context) is not an admin
    return Account.isAdmin(context) ? ["owner"] : ["owner", "roles"];
  }

  static isAdmin(context?: IOperationContext): boolean {
    return context?.getSession()?.roles?.includes("admin") === true;
  }

  prepareCreate(context: IOperationContext): void {
    this.owner = context.getCurrentUserId();
  }

  async canAct(context: IOperationContext): Promise<string | boolean> {
    if (!context.getCurrentUserId()) return "login required";
    return context.getCurrentUserId() === this.owner || Account.isAdmin(context);
  }
}

/**
 * Model with an Output schema, a row-level `canAct` reading `team` and a per-caller `toDTO()`: `salary` is only
 * shown to the caller "hr"
 */
class Dossier extends UuidModel {
  title: string;
  team: string;
  salary?: number;
  profile?: { email: string; phone: string };
  tags?: { name: string; color: string }[];

  static canAct(context: IOperationContext, _action: string, object?: Dossier): boolean | string {
    // Reads a field clients rarely select: it must be there whatever the field list
    return object === undefined || object.team === "open" || context.getCurrentUserId() === "hr" ? true : "closed team";
  }

  /** Whether the public forms are built asynchronously: the class has a `toDTOAsync()` */
  static set slow(enabled: boolean) {
    if (enabled) {
      (this.prototype as any).toDTOAsync = async function slow(this: Dossier) {
        await new Promise(resolve => setImmediate(resolve));
        return this.toDTO();
      };
    } else {
      delete (this.prototype as any).toDTOAsync;
    }
  }

  toDTO(): any {
    const dto: any = super.toDTO();
    if (useContext().getCurrentUserId() !== "hr") {
      delete dto.salary;
    }
    return dto;
  }
}
Dossier.registerSerializer();

/**
 * Repository paging like Postgres or Firestore: the token is `offset + limit`, counted over the matching rows
 */
class OffsetRepository extends MemoryRepository<any> {
  /** @override */
  async query(q: string): Promise<any> {
    const validator = new QueryValidator(q);
    const all: any[] = [];
    for (const key of (this as any).storage.keys()) {
      const item = await this.get(key);
      if (validator.eval(item)) all.push(item);
    }
    all.sort((a, b) => (a.uuid < b.uuid ? -1 : 1));
    const offset = parseInt(validator.getOffset() || "0");
    const limit = validator.getLimit();
    const results = all.slice(offset, offset + limit);
    return { results, continuationToken: results.length >= limit ? `${offset + limit}` : undefined };
  }
}

/**
 * Model whose `toDTO()` hides the stored `margin`, and says whether there is a `note`
 */
class Quote extends UuidModel {
  declare static Metadata: any;
  title: string;
  margin?: string;
  note?: string;
  client?: string;

  static canAct(): boolean {
    return true;
  }

  toDTO(): any {
    const { margin: _margin, client: _client, note, ...dto } = super.toDTO() as any;
    return { ...dto, note: note !== undefined, pages: 3 };
  }
}
/** Subclass keeping the public form of its parent */
class QuoteDraft extends Quote {}
/** Subclass hiding one more attribute */
class QuoteSealed extends Quote {
  toDTO(): any {
    const { title: _title, ...dto } = super.toDTO();
    return dto;
  }
}
/** Subclass whose class was never compiled: the metadata of its parent does not describe its `toDTO()` */
class QuoteUnknown extends Quote {
  toDTO(): any {
    return {};
  }
}
Quote.registerSerializer();
QuoteDraft.registerSerializer();
QuoteSealed.registerSerializer();

/**
 * The schemas the compiler writes for the quotes
 * @param sent - the attributes their `toDTO()` declares
 * @returns the schemas
 */
function quoteSchemas(...sent: string[]): any {
  const str = { type: "string" };
  const types: any = { uuid: str, title: str, note: { type: "boolean" }, pages: { type: "number" } };
  return {
    Output: {
      $webda: "toDTO$return",
      type: "object",
      properties: Object.fromEntries(sent.map(name => [name, types[name]]))
    },
    Stored: { type: "object", properties: { uuid: str, title: str, margin: str, note: str, client: str } }
  };
}

Slugged.registerSerializer();
Account.registerSerializer();
PublicNote.registerSerializer();
Report.registerSerializer();
PermSubTask.registerSerializer();
PermUser.registerSerializer();
PermTask.registerSerializer();
OpenNote.registerSerializer();
AclDoc.registerSerializer();

/**
 * Open parent, closed child: rows of the child come back from the parent's repository (polymorphic store)
 */
class PubBase extends UuidModel {
  title: string;
  static asked = 0;
  static canAct(): boolean {
    PubBase.asked++;
    return true;
  }
}
class SecretChild extends PubBase {
  static canAct(): string {
    return "secret";
  }
}
class PubChild extends PubBase {
  static canAct(): boolean {
    return true;
  }
}
/**
 * Closed parent, open child
 */
class DenyBase extends UuidModel {
  title: string;
  static canAct(): string {
    return "closed";
  }
}
class OpenChild extends DenyBase {
  static canAct(): boolean {
    return true;
  }
}
/**
 * Instance form only, with a static action: that action is always refused
 */
class LegacyReport extends UuidModel {
  async canAct(): Promise<boolean> {
    return true;
  }
  static async rebuild() {
    return {};
  }
}
PubBase.registerSerializer();
SecretChild.registerSerializer();
PubChild.registerSerializer();
DenyBase.registerSerializer();
OpenChild.registerSerializer();
LegacyReport.registerSerializer();

/** What the clients see of the test models */
const VISIBLE: Record<string, any> = Object.fromEntries(
  ["uuid", "title", "text", "owner", "name", "label", "task", "slug", "_user"].map(name => [name, { type: "string" }])
);

/**
 * Minimal metadata for a model registered at runtime
 * @param id - the model identifier
 * @param actions - exposed actions
 * @returns the metadata
 */
function metadata(id: string, actions: Record<string, any> = {}): any {
  return {
    Identifier: id,
    Ancestors: [],
    Subclasses: [],
    Relations: {},
    PrimaryKey: ["uuid"],
    Events: [],
    Schemas: { Output: { type: "object", properties: VISIBLE } },
    Actions: actions,
    ActionsAccess: true,
    Import: "",
    Plural: id.split("/").pop() + "s",
    Reflection: {}
  };
}

/**
 * Schemas of a test model, marking what `@serverOnly` and `@readOnly` mark on a compiled model: the compiler writes
 * the first in `ServerOnly`, the second in the schemas of the model
 * @param properties - the marked properties
 * @param visible - more properties the clients see
 * @returns the schemas
 */
function storedSchema(properties: Record<string, any>, visible: Record<string, any> = {}): any {
  return {
    Output: { type: "object", properties: { ...VISIBLE, ...visible } },
    Stored: { type: "object", properties: { ...VISIBLE, ...visible, ...properties } },
    ServerOnly: { type: "object", properties }
  };
}

/** A `@serverOnly` attribute, and an object holding one */
const SECRETS = {
  __secret: { type: "string", serverOnly: true },
  inner: {
    type: "object",
    properties: { __h: { type: "string", serverOnly: true }, __hash: { type: "string", serverOnly: true } }
  }
};

const USER_A = "user-a";
const USER_B = "user-b";

/**
 * Model permissions (canAct, getPermissionQuery) enforced on every DomainService operation,
 * through the real REST path (Router -> RESTOperationsTransport -> callOperation -> DomainService)
 */
@suite
class DomainServicePermissionsTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    const app = useApplication<Application>();
    app.addModel("WebdaDemo/PermTask", PermTask, {
      ...metadata("WebdaDemo/PermTask", { publish: { method: "PUT" } }),
      Schemas: storedSchema(SECRETS, {
        select: { type: "number" },
        delete: { type: "number" },
        update: { type: "number" }
      })
    });
    app.addModel("WebdaDemo/OpenNote", OpenNote, {
      ...metadata("WebdaDemo/OpenNote"),
      Schemas: storedSchema(SECRETS)
    });
    app.addModel("WebdaDemo/PublicNote", PublicNote, {
      ...metadata("WebdaDemo/PublicNote", { echoAll: { global: true, method: "PUT" } }),
      Schemas: { Output: { properties: { ...VISIBLE, stamp: { type: "string", readOnly: true } } } }
    });
    app.addModel("WebdaDemo/SecretChild", SecretChild, metadata("WebdaDemo/SecretChild"));
    app.addModel("WebdaDemo/PubChild", PubChild, metadata("WebdaDemo/PubChild"));
    app.addModel("WebdaDemo/PubBase", PubBase, {
      ...metadata("WebdaDemo/PubBase"),
      Subclasses: [SecretChild, PubChild]
    });
    app.addModel("WebdaDemo/OpenChild", OpenChild, metadata("WebdaDemo/OpenChild"));
    app.addModel("WebdaDemo/DenyBase", DenyBase, { ...metadata("WebdaDemo/DenyBase"), Subclasses: [OpenChild] });
    app.addModel(
      "WebdaDemo/LegacyReport",
      LegacyReport,
      metadata("WebdaDemo/LegacyReport", { rebuild: { global: true, method: "PUT" } })
    );
    app.addModel(
      "WebdaDemo/Report",
      Report,
      metadata("WebdaDemo/Report", { rebuild: { global: true, method: "PUT" }, echo: { global: true, method: "PUT" } })
    );
    const { registerSchema } = await import("../schemas/hooks.js");
    const echoSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
    registerSchema("WebdaDemo/Report.echo.input", echoSchema);
    app.getSchemas()["WebdaDemo/Report.echo.input"] = echoSchema;
    app.addModel("WebdaDemo/AclDoc", AclDoc, { ...metadata("WebdaDemo/AclDoc"), Schemas: storedSchema(SECRETS) });
    app.addModel("WebdaDemo/PermSubTask", PermSubTask, {
      ...metadata("WebdaDemo/PermSubTask"),
      Relations: { parent: { attribute: "task", model: "WebdaDemo/PermTask" } }
    });
    app.addModel("WebdaDemo/PermUser", PermUser, {
      ...metadata("WebdaDemo/PermUser"),
      Schemas: storedSchema({ _roles: { type: "array", readOnly: true }, _groups: { type: "array", readOnly: true } })
    });
    app.addModel("WebdaDemo/Slugged", Slugged, {
      ...metadata("WebdaDemo/Slugged"),
      PrimaryKey: ["slug"],
      Plural: "Slugged"
    });
    app.addModel("WebdaDemo/Account", Account, metadata("WebdaDemo/Account"));
    app.addModel("WebdaDemo/Quote", Quote, {
      ...metadata("WebdaDemo/Quote"),
      Schemas: quoteSchemas("uuid", "title", "note", "pages"),
      // Nested under a task, by an attribute that is not sent
      Relations: { parent: { attribute: "client", model: "WebdaDemo/PermTask" } }
    });
    app.addModel("WebdaDemo/Dossier", Dossier, {
      ...metadata("WebdaDemo/Dossier"),
      Schemas: {
        Output: {
          type: "object",
          properties: {
            uuid: { type: "string" },
            title: { type: "string" },
            team: { type: "string" },
            salary: { type: "number" },
            profile: { type: "object", properties: { email: { type: "string" }, phone: { type: "string" } } },
            tags: { type: "array" }
          }
        }
      }
    });
    const router = new Router("Router", new RouterParameters().load({}));
    this.registerService(router);
    router.resolve();
    await router.init();
    return core;
  }

  async beforeAll(init: boolean = true) {
    await super.beforeAll(init);
    const transport = new RESTOperationsTransport(
      "PermTransport",
      new RESTOperationsTransportParameters().load({ url: "/perm/", exposeOpenAPI: false })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepository(PermTask, new MemoryRepository(PermTask, ["uuid"]));
    registerRepository(OpenNote, new MemoryRepository(OpenNote, ["uuid"]));
    registerRepository(PublicNote, new MemoryRepository(PublicNote, ["uuid"]));
    registerRepository(Report, new MemoryRepository(Report, ["uuid"]));
    Report.calls = [];
    // One storage per hierarchy, one repository per class (as a store does): subclass rows come back from the
    // parent's queries and reads, typed with their own class
    const pubStorage = new Map<string, string>();
    registerRepository(PubBase, new MemoryRepository(PubBase, ["uuid"], undefined, pubStorage));
    registerRepository(SecretChild, new MemoryRepository(SecretChild, ["uuid"], undefined, pubStorage));
    registerRepository(PubChild, new MemoryRepository(PubChild, ["uuid"], undefined, pubStorage));
    const denyStorage = new Map<string, string>();
    registerRepository(DenyBase, new MemoryRepository(DenyBase, ["uuid"], undefined, denyStorage));
    registerRepository(OpenChild, new MemoryRepository(OpenChild, ["uuid"], undefined, denyStorage));
    registerRepository(LegacyReport, new MemoryRepository(LegacyReport, ["uuid"]));
    registerRepository(AclDoc, new MemoryRepository(AclDoc, ["uuid"]));
    registerRepository(PermSubTask, new MemoryRepository(PermSubTask, ["uuid"]));
    registerRepository(Slugged as any, new MemoryRepository(Slugged as any, ["slug"]) as any);
    registerRepository(Account, new MemoryRepository(Account, ["uuid"]));
    registerRepository(Dossier, new MemoryRepository(Dossier, ["uuid"]));
    registerRepository(Quote, new MemoryRepository(Quote, ["uuid"]));
    registerRepository(PermUser as any, new MemoryRepository(PermUser as any, ["uuid"]) as any);
    await PermTask.create({ uuid: "task-a", title: "A private", _user: USER_A } as any);
    await PermTask.create({ uuid: "task-b", title: "B private", _user: USER_B } as any);
    await PermTask.create({ uuid: "task-public", title: "A public", _user: USER_A, public: true } as any);
  }

  /**
   * Run a request through the Router as `user` (undefined for anonymous)
   * @param user - current user id
   * @param method - HTTP method
   * @param url - URL
   * @param body - request body
   * @param roles - session roles of the caller
   * @returns the status code and the parsed body
   */
  async request(
    user: string | undefined,
    method: HttpMethodType,
    url: string,
    body?: any,
    roles?: string[]
  ): Promise<{ status: number; body: any }> {
    const httpContext = new HttpContext("test.webda.io", method, url, "http", 80, {});
    if (body !== undefined) {
      httpContext.setBody(body);
    }
    httpContext.setClientIp("127.0.0.1");
    const ctx = new WebContext(httpContext);
    ctx.newSession();
    if (user) {
      ctx.getSession().login(user, user);
    }
    if (roles) {
      // Asserted by the credential: no user object holds them
      ctx.getSession().stateless = true;
      ctx.getSession().roles = roles;
    }
    let status = 0;
    await runWithContext(ctx, async () => {
      try {
        await useRouter().execute(ctx);
        status = ctx.statusCode;
      } catch (err) {
        if (err instanceof WebdaError.HttpError) {
          status = err.getResponseCode();
        } else {
          throw err;
        }
      }
    });
    const raw = <string>ctx.getResponseBody();
    let parsed: any = raw;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      // keep raw
    }
    return { status, body: parsed };
  }

  /**
   * @param uuid - task uuid
   * @returns the stored task, as plain data
   */
  async stored(uuid: string): Promise<any> {
    try {
      return JSON.parse(JSON.stringify(await PermTask.ref(uuid).get()));
    } catch {
      return undefined;
    }
  }

  @test
  async getIsChecked() {
    assert.strictEqual((await this.request(USER_B, "GET", "/perm/permTasks/task-a")).status, 404);
    assert.strictEqual((await this.request(undefined, "GET", "/perm/permTasks/task-a")).status, 404);
    const own = await this.request(USER_A, "GET", "/perm/permTasks/task-a");
    assert.strictEqual(own.status, 200);
    assert.strictEqual(own.body.title, "A private");
    // Public objects are readable by anyone
    assert.strictEqual((await this.request(USER_B, "GET", "/perm/permTasks/task-public")).status, 200);
    assert.strictEqual((await this.request(undefined, "GET", "/perm/permTasks/task-public")).status, 200);
  }

  @test
  async refusalDoesNotLeakTheModelReason() {
    const res = await this.request(USER_B, "GET", "/perm/permTasks/task-a");
    assert.strictEqual(res.status, 404);
    assert.ok(!JSON.stringify(res.body ?? "").includes("logged"), "the canAct reason is not sent to the client");
  }

  @test
  async updateIsChecked() {
    const before = await this.stored("task-a");
    const put = await this.request(USER_B, "PUT", "/perm/permTasks/task-a", { uuid: "task-a", title: "hacked" });
    assert.strictEqual(put.status, 404);
    const patch = await this.request(USER_B, "PATCH", "/perm/permTasks/task-a", { title: "hacked" });
    assert.strictEqual(patch.status, 404);
    assert.strictEqual((await this.request(undefined, "PATCH", "/perm/permTasks/task-a", { title: "x" })).status, 404);
    assert.deepStrictEqual(await this.stored("task-a"), before, "the refused update/patch did not change the object");

    const ownPut = await this.request(USER_A, "PUT", "/perm/permTasks/task-a", { uuid: "task-a", title: "updated" });
    assert.strictEqual(ownPut.status, 200);
    assert.strictEqual((await this.stored("task-a")).title, "updated", "the owner's update is persisted");
    const ownPatch = await this.request(USER_A, "PATCH", "/perm/permTasks/task-a", { title: "patched" });
    assert.strictEqual(ownPatch.status, 200);
    assert.strictEqual((await this.stored("task-a")).title, "patched");
  }

  @test
  async ownerCannotBeChangedThroughUpdateOrPatch() {
    await this.request(USER_A, "PUT", "/perm/permTasks/task-a", { uuid: "task-a", title: "t1", _user: USER_B });
    assert.strictEqual((await this.stored("task-a"))._user, USER_A);
    await this.request(USER_A, "PATCH", "/perm/permTasks/task-a", { _user: USER_B });
    assert.strictEqual((await this.stored("task-a"))._user, USER_A);
    // B still cannot read it
    assert.strictEqual((await this.request(USER_B, "GET", "/perm/permTasks/task-a")).status, 404);
  }

  @test
  async deleteIsChecked() {
    assert.strictEqual((await this.request(USER_B, "DELETE", "/perm/permTasks/task-a")).status, 404);
    assert.strictEqual((await this.request(undefined, "DELETE", "/perm/permTasks/task-public")).status, 403);
    assert.ok(await this.stored("task-a"), "the object still exists");
    assert.ok(await this.stored("task-public"), "the public object still exists");
    const own = await this.request(USER_A, "DELETE", "/perm/permTasks/task-a");
    assert.ok(own.status < 300, `owner delete status ${own.status}`);
    assert.strictEqual(await this.stored("task-a"), undefined);
  }

  @test
  async actionIsChecked() {
    assert.strictEqual((await this.request(USER_B, "PUT", "/perm/permTasks/task-a/publish", {})).status, 404);
    assert.ok(!(await this.stored("task-a")).published, "the refused action did not run");
    const own = await this.request(USER_A, "PUT", "/perm/permTasks/task-a/publish", {});
    assert.strictEqual(own.status, 200);
    assert.strictEqual((await this.stored("task-a")).published, true);
  }

  @test
  async createSetsTheOwnerFromTheCaller() {
    const res = await this.request(USER_A, "POST", "/perm/permTasks", { title: "mine", _user: USER_B });
    assert.strictEqual(res.status, 200);
    const created = await this.stored(res.body.uuid);
    assert.strictEqual(created._user, USER_A, "the client supplied _user is ignored");
    assert.strictEqual((await this.request(USER_B, "GET", `/perm/permTasks/${res.body.uuid}`)).status, 404);
    assert.strictEqual((await this.request(USER_A, "GET", `/perm/permTasks/${res.body.uuid}`)).status, 200);
  }

  @test
  async anonymousCreateIsRefused() {
    const res = await this.request(undefined, "POST", "/perm/permTasks", { uuid: "anon-task", title: "anon" });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(await this.stored("anon-task"), undefined, "nothing was saved");
    const forged = await this.request(undefined, "POST", "/perm/permTasks", {
      uuid: "anon-forged",
      title: "anon",
      _user: USER_A
    });
    assert.strictEqual(forged.status, 403);
    assert.strictEqual(await this.stored("anon-forged"), undefined);
  }

  @test
  async queryOnlyReturnsReadableObjects() {
    const uuids = async (user: string | undefined, q: string = "") => {
      const res = await this.request(user, "PUT", "/perm/permTasks", { q });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.results.map((r: any) => r.uuid).sort();
    };
    assert.deepStrictEqual(await uuids(USER_B), ["task-b", "task-public"]);
    assert.deepStrictEqual(await uuids(USER_A), ["task-a", "task-public"]);
    assert.deepStrictEqual(await uuids(undefined), ["task-public"]);
    // The permission filter keeps its precedence against a user OR
    assert.deepStrictEqual(await uuids(USER_B, "uuid = 'task-a' OR uuid = 'task-b'"), ["task-b"]);
    assert.deepStrictEqual(await uuids(USER_B, "title = 'A private'"), []);
    // The store itself filters with the permission query (pages are not emptied by the post-filter)
    const merged = mergePermissionQuery(
      "uuid = 'task-a' OR uuid = 'task-b'",
      PermTask.getPermissionQuery({ getCurrentUserId: () => USER_B } as any)
    );
    assert.deepStrictEqual(
      (await PermTask.query(merged)).results.map(r => r.uuid),
      ["task-b"]
    );
  }

  @test
  async queryCannotBeInjectedThroughTheUserId() {
    // A user id carrying WebdaQL: it must stay a string value
    const evil = "x' OR _user != 'nobody";
    const res = await this.request(evil, "PUT", "/perm/permTasks", { q: "" });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(
      res.body.results.map((r: any) => r.uuid),
      ["task-public"]
    );
  }

  @test
  async permissionQueryEscapesTheUserId() {
    const ctx = { getCurrentUserId: () => "a' OR 1=1 OR b='" } as any;
    const perm = OwnerModel.getPermissionQuery(ctx);
    assert.ok(perm);
    assert.strictEqual(perm.partial, false);
    assert.ok(!perm.query.includes("a' OR"), perm.query);
    // The query parses and only compares _user with the literal value
    const { QueryValidator } = await import("@webda/ql");
    const validator = new QueryValidator(perm.query);
    assert.strictEqual(validator.eval({ _user: "a' OR 1=1 OR b='", public: false }), true);
    assert.strictEqual(validator.eval({ _user: "a", public: false }), false);
    assert.strictEqual(validator.eval({ _user: "z", public: true }), true);
    // Anonymous: only public objects
    const anon = OwnerModel.getPermissionQuery({ getCurrentUserId: () => undefined } as any);
    assert.strictEqual(new QueryValidator(anon.query).eval({ _user: undefined, public: false }), false);
    assert.strictEqual(new QueryValidator(anon.query).eval({ _user: undefined, public: true }), true);
  }

  @test
  async modelsDenyByDefault() {
    // OpenNote defines neither the static nor the instance canAct: refused everywhere
    await OpenNote.create({ uuid: "n1", text: "server side" } as any);
    assert.strictEqual((await this.request(USER_A, "POST", "/perm/openNotes", { text: "hello" })).status, 403);
    assert.strictEqual((await OpenNote.query("")).results.length, 1, "nothing created");
    for (const user of [USER_A, undefined]) {
      assert.strictEqual((await this.request(user, "GET", "/perm/openNotes/n1")).status, 404);
      assert.strictEqual((await this.request(user, "PATCH", "/perm/openNotes/n1", { text: "p" })).status, 404);
      assert.strictEqual((await this.request(user, "PUT", "/perm/openNotes/n1", { text: "u" })).status, 404);
      assert.strictEqual((await this.request(user, "DELETE", "/perm/openNotes/n1")).status, 404);
      const query = await this.request(user, "PUT", "/perm/openNotes", { q: "" });
      assert.strictEqual(query.status, 200);
      assert.deepStrictEqual(query.body.results, []);
    }
    assert.strictEqual((await OpenNote.ref("n1").get()).text, "server side", "nothing changed");
  }

  @test
  async explicitOptInAllowsEverything() {
    // `static canAct() { return true; }` is the opt-in
    const created = await this.request(undefined, "POST", "/perm/publicNotes", { text: "hello" });
    assert.strictEqual(created.status, 200);
    const n1 = created.body.uuid;
    assert.strictEqual((await this.request(USER_B, "GET", `/perm/publicNotes/${n1}`)).status, 200);
    assert.strictEqual((await this.request(USER_B, "PATCH", `/perm/publicNotes/${n1}`, { text: "p" })).status, 200);
    assert.strictEqual((await this.request(undefined, "PUT", `/perm/publicNotes/${n1}`, { text: "u" })).status, 200);
    const query = await this.request(USER_A, "PUT", "/perm/publicNotes", { q: "" });
    assert.deepStrictEqual(
      query.body.results.map((r: any) => r.uuid),
      [n1]
    );
    // The response carries the results and the token only: no store internals
    assert.deepStrictEqual(Object.keys(query.body), ["results"]);
    const del = await this.request(USER_A, "DELETE", `/perm/publicNotes/${n1}`);
    assert.ok(del.status < 300);
  }

  @test
  async staticCanActGatesStaticActions() {
    assert.strictEqual((await this.request(undefined, "PUT", "/perm/reports/rebuild", {})).status, 403);
    assert.strictEqual((await this.request(USER_A, "PUT", "/perm/reports/rebuild", {})).status, 403);
    const admin = await this.request("admin", "PUT", "/perm/reports/rebuild", {});
    assert.strictEqual(admin.status, 200);
    assert.deepStrictEqual(admin.body, { rebuilt: true });
    // The static action was asked without an object: before the input is read for each call, and by the action itself
    // for the allowed one
    const statics = Report.calls.filter(c => c.action === "rebuild");
    assert.strictEqual(statics.length, 4);
    assert.ok(statics.every(c => c.object === undefined));
    // A static action with an input schema receives its arguments
    const echo = await this.request("admin", "PUT", "/perm/reports/echo", { value: "hello" });
    assert.strictEqual(echo.status, 200);
    assert.deepStrictEqual(echo.body, { value: "hello" });
    assert.strictEqual((await this.request("admin", "PUT", "/perm/reports/echo", {})).status, 400);
  }

  @test
  async staticCanActReceivesTheObjectOfEachOperation() {
    // Create: the new, unsaved object
    const created = await this.request(USER_A, "POST", "/perm/reports", { title: "t1" });
    assert.strictEqual(created.status, 200);
    const create = Report.calls.find(c => c.action === "create");
    assert.ok(create.object instanceof Report);
    assert.strictEqual(create.object.title, "t1");
    assert.strictEqual((await this.request(undefined, "POST", "/perm/reports", { title: "anon" })).status, 403);
    // Get, update, patch, delete, query rows: the loaded object
    const uuid = created.body.uuid;
    Report.calls = [];
    assert.strictEqual((await this.request(USER_B, "GET", `/perm/reports/${uuid}`)).status, 200);
    assert.strictEqual((await this.request(USER_B, "PATCH", `/perm/reports/${uuid}`, { title: "t2" })).status, 200);
    assert.strictEqual((await this.request(USER_B, "PUT", `/perm/reports/${uuid}`, { uuid, title: "t3" })).status, 200);
    const query = await this.request(USER_B, "PUT", "/perm/reports", { q: "" });
    assert.deepStrictEqual(
      query.body.results.map((r: any) => r.uuid),
      [uuid]
    );
    assert.strictEqual((await this.request(USER_B, "DELETE", `/perm/reports/${uuid}`)).status, 204);
    for (const action of ["get", "update", "delete"]) {
      const calls = Report.calls.filter(c => c.action === action);
      assert.ok(calls.length >= 1, action);
      assert.ok(
        calls.every(c => c.object instanceof Report && c.object.uuid === uuid),
        `${action} received the loaded object`
      );
    }
    // Anonymous: the static form refuses the object, so it looks missing
    await Report.create({ uuid: "r2", title: "x" } as any);
    assert.strictEqual((await this.request(undefined, "GET", "/perm/reports/r2")).status, 404);
    assert.deepStrictEqual((await this.request(undefined, "PUT", "/perm/reports", { q: "" })).body.results, []);
  }

  @test
  async staticOverrideKeepsTheInstanceCheckThroughSuper() {
    /**
     * Static actions for the owner of the "admin" id, objects through the inherited OwnerModel instance check
     */
    class GatedTask extends PermTask {
      static canAct(context: IOperationContext, action: string, object?: GatedTask) {
        if (object === undefined) {
          return context.getCurrentUserId() === "admin";
        }
        return super.canAct(context, action, object);
      }
    }
    const ctxA: any = { getCurrentUserId: () => USER_A };
    const ctxAdmin: any = { getCurrentUserId: () => "admin" };
    const mine = new GatedTask();
    mine.setOwner(USER_A as any);
    await checkModelPermission(mine, ctxA, "get", GatedTask);
    await assert.rejects(() => checkModelPermission(mine, ctxAdmin, "get", GatedTask), WebdaError.NotFound);
    await assert.rejects(() => checkStaticModelPermission(GatedTask, ctxA, "stats"), WebdaError.Forbidden);
    await checkStaticModelPermission(GatedTask, ctxAdmin, "stats");
    // The parent class (instance form only) refuses every static action
    await assert.rejects(() => checkStaticModelPermission(PermTask, ctxAdmin, "stats"), WebdaError.Forbidden);
  }

  @test
  async startupWarnsForExposedModelsWithoutCanAct() {
    const service = new DomainService("PermWarnService", new DomainServiceParameters().load({}));
    const spy = sinon.spy(service, "log");
    const { useInstanceStorage } = await import("../core/instancestorage.js");
    const operations = useInstanceStorage().operations;
    const snapshot = { ...operations };
    const services = useInstanceStorage().core.getServices();
    services["PermWarnService"] = service;
    try {
      service.initOperations();
    } finally {
      spy.restore();
      delete services["PermWarnService"];
      for (const id of Object.keys(operations)) delete operations[id];
      Object.assign(operations, snapshot);
    }
    const logged = spy
      .getCalls()
      .filter(c => c.args[0] === "WARN")
      .map(c => c.args.slice(1).join(" "));
    // The models of this test are not compiled: their operations take anything
    assert.ok(
      logged.includes(
        "WebdaDemo/PermTask has no schema: its operations do not validate their input, build the application"
      )
    );
    const warnings = logged.filter(w => !w.includes("has no schema"));
    assert.ok(
      warnings.some(w => w.includes("WebdaDemo/OpenNote") && w.includes("static canAct")),
      JSON.stringify(warnings)
    );
    // Instance form only with a static action: that action is always refused
    assert.ok(
      warnings.some(w => w.includes("WebdaDemo/LegacyReport") && w.includes("rebuild")),
      JSON.stringify(warnings)
    );
    for (const covered of ["WebdaDemo/PermTask", "WebdaDemo/PublicNote", "WebdaDemo/Report", "WebdaDemo/AclDoc"]) {
      assert.ok(!warnings.some(w => w.includes(covered)), covered);
    }
  }

  @test
  async subclassRowsAreCheckedWithBothClasses() {
    // Rows are saved as instances of their class (the repository types them), as a store does for subclasses
    await PubBase.create({ uuid: "base1", title: "base" } as any);
    await Object.assign(new SecretChild(), { uuid: "child1", title: "secret child" }).save();
    await Object.assign(new PubChild(), { uuid: "child2", title: "open child" }).save();
    await DenyBase.create({ uuid: "deny1", title: "closed" } as any);
    await Object.assign(new OpenChild(), { uuid: "open1", title: "open" }).save();
    assert.strictEqual((await PubBase.ref("child1").get()).constructor, SecretChild, "the row keeps its class");
    // A row of an unrelated class reached through a model is refused (a misconfigured shared repository)
    const ctxA: any = { getCurrentUserId: () => USER_A };
    await assert.rejects(() => checkModelPermission(new DenyBase(), ctxA, "get", OpenChild), WebdaError.NotFound);
    const ids = async (url: string) =>
      (await this.request(USER_A, "PUT", url, { q: "" })).body.results.map((r: any) => r.uuid).sort();
    // Parent allows, child denies: denied through the parent route (and its own)
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/pubBases/child1")).status, 404);
    assert.strictEqual((await this.request(USER_A, "PATCH", "/perm/pubBases/child1", { title: "x" })).status, 404);
    assert.strictEqual(
      (await this.request(USER_A, "PUT", "/perm/pubBases/child1", { uuid: "child1", title: "x" })).status,
      404
    );
    assert.strictEqual((await this.request(USER_A, "DELETE", "/perm/pubBases/child1")).status, 404);
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/secretChilds/child1")).status, 404);
    assert.strictEqual((await SecretChild.ref("child1").get()).title, "secret child", "unchanged");
    assert.deepStrictEqual(await ids("/perm/pubBases"), ["base1", "child2"]);
    assert.deepStrictEqual(await ids("/perm/secretChilds"), []);
    // Parent denies, child allows: denied through the parent route, allowed through the child route
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/denyBases/open1")).status, 404);
    assert.deepStrictEqual(await ids("/perm/denyBases"), []);
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/openChilds/open1")).status, 200);
    assert.deepStrictEqual(await ids("/perm/openChilds"), ["open1"]);
    // Both allow: allowed, and the parent is asked once per check when the classes are the same
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/pubBases/child2")).status, 200);
    PubBase.asked = 0;
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/pubBases/base1")).status, 200);
    assert.strictEqual(PubBase.asked, 1);
    // The helper itself
    await assert.rejects(() => checkModelPermission(new SecretChild(), ctxA, "get", PubBase), WebdaError.NotFound);
    await assert.rejects(() => checkModelPermission(new OpenChild(), ctxA, "get", DenyBase), WebdaError.NotFound);
    await checkModelPermission(new OpenChild(), ctxA, "get", OpenChild);
    await checkModelPermission(new PubChild(), ctxA, "get", PubBase);
  }

  @test
  async readOnlyAttributesAreNeverTakenFromClients() {
    const created = await this.request(USER_A, "POST", "/perm/publicNotes", { text: "t", stamp: "client" });
    assert.strictEqual(created.status, 200);
    const uuid = created.body.uuid;
    assert.strictEqual((await PublicNote.ref(uuid).get()).stamp, undefined);
    await PublicNote.ref(uuid).patch({ stamp: "server" } as any);
    assert.strictEqual((await this.request(USER_A, "PATCH", `/perm/publicNotes/${uuid}`, { stamp: "x" })).status, 200);
    assert.strictEqual(
      (await this.request(USER_A, "PUT", `/perm/publicNotes/${uuid}`, { text: "u", stamp: "y" })).status,
      200
    );
    assert.strictEqual((await PublicNote.ref(uuid).get()).stamp, "server");
    assert.deepStrictEqual(sanitizeModelInput(PublicNote as any, { text: "a", stamp: "b" }), { text: "a" });
  }

  /**
   * Per-caller field write rules (#1007): `getProtectedAttributes(context)` drops `roles` from the input of every
   * caller without the admin role, on create, patch and update, through the real REST path
   */
  @test
  async generatedRoutesSendTheDTOOfAHeldModel() {
    await Dossier.create({ uuid: "held", title: "One", team: "open", salary: 10 } as any);
    const dossier = await Dossier.ref("held").get();
    await PublicNote.create({ uuid: "holder", text: "t", dossier } as any);
    assert.ok(((await PublicNote.ref("holder").get()) as any).dossier instanceof Dossier, "loaded as a model");
    // The dossier hides the same attribute in the note as on its own route, for the same callers
    for (const [user, salary] of [
      [USER_A, undefined],
      ["hr", 10]
    ] as const) {
      for (const res of [
        (await this.request(user, "GET", "/perm/publicNotes/holder")).body,
        (await this.request(user, "PUT", "/perm/publicNotes", { q: "uuid = 'holder'" })).body.results[0]
      ]) {
        assert.strictEqual(res.dossier.title, "One");
        assert.strictEqual(res.dossier.salary, salary);
      }
    }
    // Nothing is hidden in the store
    assert.strictEqual(((await PublicNote.ref("holder").get()) as any).dossier.salary, 10);
  }

  @test
  async perCallerFieldWriteRules() {
    const ADMIN = ["admin"];
    // The owner creates the account: `roles` (and `owner`) are not taken from the client
    const created = await this.request(USER_A, "POST", "/perm/accounts", {
      name: "A",
      roles: ["admin"],
      owner: USER_B
    });
    assert.strictEqual(created.status, 200, JSON.stringify(created.body));
    const uuid = created.body.uuid;
    let account = await Account.ref(uuid).get();
    assert.strictEqual(account.owner, USER_A);
    assert.strictEqual(account.roles, undefined);
    await Account.ref(uuid).patch({ roles: ["user"] });

    // The owner may update the record, not its roles: the request succeeds without them
    let res = await this.request(USER_A, "PATCH", `/perm/accounts/${uuid}`, { name: "A2", roles: ["admin"] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    account = await Account.ref(uuid).get();
    assert.strictEqual(account.name, "A2");
    assert.deepStrictEqual(account.roles, ["user"]);
    res = await this.request(USER_A, "PUT", `/perm/accounts/${uuid}`, { name: "A3", roles: ["admin"], owner: USER_A });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    account = await Account.ref(uuid).get();
    assert.strictEqual(account.name, "A3");
    assert.deepStrictEqual(account.roles, ["user"]);
    // The owner role claim is in the session, not in the body
    res = await this.request(USER_A, "PATCH", `/perm/accounts/${uuid}`, { roles: ["admin"], __proto__: { x: 1 } });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual((await Account.ref(uuid).get()).roles, ["user"]);

    // Another user cannot even see the account
    assert.strictEqual((await this.request(USER_B, "PATCH", `/perm/accounts/${uuid}`, { roles: ADMIN })).status, 404);

    // An admin may write the roles, on patch and on update
    res = await this.request(USER_B, "PATCH", `/perm/accounts/${uuid}`, { roles: ["user", "admin"] }, ADMIN);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual((await Account.ref(uuid).get()).roles, ["user", "admin"]);
    res = await this.request(USER_B, "PUT", `/perm/accounts/${uuid}`, { name: "A4", roles: ["admin"] }, ADMIN);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    account = await Account.ref(uuid).get();
    assert.strictEqual(account.name, "A4");
    assert.deepStrictEqual(account.roles, ["admin"]);
    // and set them on create
    const adminCreated = await this.request(USER_B, "POST", "/perm/accounts", { name: "B", roles: ADMIN }, ADMIN);
    assert.strictEqual(adminCreated.status, 200, JSON.stringify(adminCreated.body));
    assert.deepStrictEqual((await Account.ref(adminCreated.body.uuid).get()).roles, ADMIN);

    // The sanitizer itself: no context is an unknown caller, never a privileged one
    assert.deepStrictEqual(sanitizeModelInput(Account, { name: "x", roles: ADMIN, owner: "o" }), { name: "x" });
    // A model answering nothing protects nothing
    const loose: any = { Metadata: metadata("WebdaDemo/Loose"), getProtectedAttributes: () => undefined };
    assert.deepStrictEqual(sanitizeModelInput(loose, { name: "x", _b: 1 }), { name: "x", _b: 1 });
    const admin = new SimpleOperationContext();
    admin.newSession();
    admin.getSession().roles = ADMIN;
    assert.deepStrictEqual(sanitizeModelInput(Account, { name: "x", roles: ADMIN, owner: "o" }, admin), {
      name: "x",
      roles: ADMIN
    });
  }

  @test
  async staticActionsWithoutSchemaGetASanitizedBody() {
    const res = await this.request(USER_A, "PUT", "/perm/publicNotes/echoAll", {
      value: 1,
      _roles: ["admin"],
      __secret: "x",
      __proto__: { polluted: true },
      stamp: "s"
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    // `stamp` is `@readOnly`; the name of the other keys means nothing
    assert.deepStrictEqual(res.body, { keys: ["value", "_roles", "__secret"], proto: true });
    assert.strictEqual(({} as any).polluted, undefined);
  }

  @test
  async queryInputMustBeAString() {
    for (const q of [{ a: 1 }, 5, true, ["uuid = 'x'"]]) {
      const res = await this.request(USER_A, "PUT", "/perm/publicNotes", { q });
      assert.strictEqual(res.status, 400, JSON.stringify(q));
    }
    assert.strictEqual((await this.request(USER_A, "PUT", "/perm/publicNotes", {})).status, 200);
  }

  @test
  async aclThroughTheFrameworkPath() {
    await AclDoc.create({
      uuid: "doc1",
      title: "acl",
      acl: [
        { action: "get", type: "USER", principal: USER_A, allow: true },
        { action: "update", type: "USER", principal: USER_A, allow: true },
        { action: "get", type: "USER", principal: USER_B, allow: false }
      ]
    } as any);
    assert.strictEqual((await this.request(USER_A, "GET", "/perm/aclDocs/doc1")).status, 200);
    assert.strictEqual((await this.request(USER_B, "GET", "/perm/aclDocs/doc1")).status, 404);
    assert.strictEqual((await this.request("user-c", "GET", "/perm/aclDocs/doc1")).status, 404);
    assert.strictEqual((await this.request(undefined, "GET", "/perm/aclDocs/doc1")).status, 404);
    assert.strictEqual((await this.request(USER_A, "PATCH", "/perm/aclDocs/doc1", { title: "t" })).status, 200);
    assert.strictEqual((await this.request(USER_A, "DELETE", "/perm/aclDocs/doc1")).status, 403);
    // Query post-filters with canAct(get)
    const query = await this.request(USER_B, "PUT", "/perm/aclDocs", { q: "" });
    assert.deepStrictEqual(query.body.results, []);
  }

  @test
  async aclGroups() {
    const acl = ResourceAcl.from([
      { action: "get", type: "GROUP", principal: "readers", allow: true },
      { action: "get", type: "GROUP", principal: "banned", allow: false }
    ] as Ace[]);
    const ctx = (userId: string | undefined, groups: string[]) =>
      ({
        getCurrentUserId: () => userId,
        getCurrentUser: async () => (userId ? { getGroups: () => groups } : undefined)
      }) as any;
    assert.strictEqual(await acl.canAct(ctx("u1", ["readers"]), "get"), true);
    assert.notStrictEqual(await acl.canAct(ctx("u1", ["readers", "banned"]), "get"), true);
    assert.notStrictEqual(await acl.canAct(ctx("u1", []), "get"), true);
    assert.notStrictEqual(await acl.canAct(ctx("u1", ["readers"]), "delete"), true);
    assert.notStrictEqual(await acl.canAct(ctx(undefined, []), "get"), true);
    // An ACE without principal matches nobody
    const loose = ResourceAcl.from([{ action: "get", type: "USER", allow: true }] as Ace[]);
    assert.notStrictEqual(await loose.canAct(ctx("u1", []), "get"), true);
  }

  @test
  async checkModelPermissionHelper() {
    const ctx = { getCurrentUserId: () => "u" } as any;
    // No canAct at all: denied, and unreadable looks missing
    await assert.rejects(() => checkModelPermission({}, ctx, "get"), WebdaError.NotFound);
    await assert.rejects(() => checkModelPermission(new OpenNote(), ctx, "get", OpenNote), WebdaError.NotFound);
    await checkModelPermission({ canAct: async () => true }, ctx, "get");
    // The static form wins when the class defines it
    await checkModelPermission(new PublicNote(), ctx, "get", PublicNote);
    await checkModelPermission(new PublicNote(), ctx, "get");
    // Returning the instance itself is no longer an allowance
    const self: any = { canAct: async () => self };
    await assert.rejects(() => checkModelPermission(self, ctx, "get"), WebdaError.NotFound);
    for (const refusal of [false, "reason", undefined, null, 1, {}]) {
      // Not readable: looks missing, whatever the action
      for (const action of ["get", "update", "delete", "publish"]) {
        await assert.rejects(
          () => checkModelPermission({ canAct: async () => refusal }, ctx, action),
          (err: any) => err instanceof WebdaError.NotFound && err.message === "Object not found",
          `refusal ${JSON.stringify(refusal)} on ${action}`
        );
      }
      // Readable but refused: Forbidden, without the model reason
      await assert.rejects(
        () => checkModelPermission({ canAct: async (_c, a) => a === "get" || refusal }, ctx, "update"),
        (err: any) => err instanceof WebdaError.Forbidden && !String(err.message).includes("reason"),
        `refusal ${JSON.stringify(refusal)}`
      );
      // Create: the object does not exist yet
      await assert.rejects(
        () => checkModelPermission({ canAct: async () => refusal }, ctx, "create"),
        WebdaError.Forbidden
      );
    }
    // A 403 thrown by canAct (RoleModel without user) is a refusal too
    await assert.rejects(
      () =>
        checkModelPermission(
          {
            canAct: async () => {
              throw new WebdaError.Forbidden("No user");
            }
          },
          ctx,
          "update"
        ),
      WebdaError.NotFound
    );
    // Static actions: a refusal is a 403 (there is no object to hide)
    await assert.rejects(() => checkStaticModelPermission(OpenNote, ctx, "rebuild"), WebdaError.Forbidden);
    await checkStaticModelPermission(PublicNote, ctx, "rebuild");
  }

  @test
  async refusedReadsLookLikeMissingObjects() {
    // Every operation of B on A's private object answers exactly like a missing key
    const same = async (method: HttpMethodType, suffix: string, body?: any) => {
      const refused = await this.request(USER_B, method, `/perm/permTasks/task-a${suffix}`, body);
      const missing = await this.request(USER_B, method, `/perm/permTasks/no-such-task${suffix}`, body);
      assert.strictEqual(refused.status, 404, `${method} ${suffix}`);
      assert.deepStrictEqual(refused, missing, `${method} ${suffix}`);
    };
    await same("GET", "");
    await same("PUT", "", { title: "x" });
    await same("PATCH", "", { title: "x" });
    await same("DELETE", "");
    await same("PUT", "/publish", {});
    // Nested create under a parent the caller cannot read
    const refused = await this.request(USER_B, "POST", "/perm/permTasks/task-a/permSubTasks", { label: "x" });
    const missing = await this.request(USER_B, "POST", "/perm/permTasks/no-such-task/permSubTasks", { label: "x" });
    assert.strictEqual(refused.status, 404);
    assert.deepStrictEqual(refused, missing);
    // Both emit Store.WebNotFound
    const seen: string[] = [];
    const service: any = useDynamicService("DomainService");
    const listener = (evt: any) => seen.push(evt.uuid);
    service.on("Store.WebNotFound", listener);
    try {
      await this.request(USER_B, "GET", "/perm/permTasks/task-a");
      await this.request(USER_B, "GET", "/perm/permTasks/no-such-task");
    } finally {
      service.removeListener?.("Store.WebNotFound", listener);
    }
    assert.deepStrictEqual(seen, ["task-a", "no-such-task"]);
  }

  @test
  async readableButRefusedIsForbidden() {
    // B can read A's public task, not change it
    assert.strictEqual((await this.request(USER_B, "GET", "/perm/permTasks/task-public")).status, 200);
    assert.strictEqual(
      (await this.request(USER_B, "PATCH", "/perm/permTasks/task-public", { title: "x" })).status,
      403
    );
    assert.strictEqual(
      (await this.request(USER_B, "PUT", "/perm/permTasks/task-public", { uuid: "task-public", title: "x" })).status,
      403
    );
    assert.strictEqual((await this.request(USER_B, "DELETE", "/perm/permTasks/task-public")).status, 403);
    assert.strictEqual((await this.request(USER_B, "PUT", "/perm/permTasks/task-public/publish", {})).status, 403);
    assert.strictEqual((await this.stored("task-public")).title, "A public");
  }

  @test
  async otherTransportsGoThroughTheSameChecks() {
    // gRPC and MCP call callOperation with a non-HTTP OperationContext carrying the caller session
    const call = async (user: string, operation: string, input: any) => {
      const ctx = new SimpleOperationContext();
      await ctx.init();
      const session = new Session();
      session.login(user, user);
      ctx.setSession(session);
      ctx.setInput(Buffer.from(JSON.stringify(input)));
      ctx.setParameters(input);
      await callOperation(ctx, operation);
      return ctx.getOutput();
    };
    await assert.rejects(() => call(USER_B, "PermTask.Get", { uuid: "task-a" }), WebdaError.NotFound);
    await assert.rejects(() => call(USER_B, "PermTask.Delete", { uuid: "task-a" }), WebdaError.NotFound);
    const own = JSON.parse(<string>await call(USER_A, "PermTask.Get", { uuid: "task-a" }));
    assert.strictEqual(own.uuid, "task-a");
    const query = JSON.parse(<string>await call(USER_B, "PermTasks.Query", { query: "" }));
    assert.deepStrictEqual(query.results.map((r: any) => r.uuid).sort(), ["task-b", "task-public"]);
  }

  // ---- Round 2 ----

  @test
  async createOverAnExistingKeyIsAConflict() {
    // Natural keys are chosen by the client: an existing key is a 409, never an overwrite
    assert.strictEqual((await this.request(USER_A, "POST", "/perm/slugged", { slug: "a-1", text: "A" })).status, 200);
    assert.strictEqual((await this.request(USER_B, "POST", "/perm/slugged", { slug: "b-1", text: "B" })).status, 200);
    const before = JSON.stringify(await Slugged.ref("a-1").get());
    const takeover = await this.request(USER_B, "POST", "/perm/slugged", { slug: "a-1", text: "pwned" });
    assert.strictEqual(takeover.status, 409);
    assert.strictEqual(JSON.stringify(await Slugged.ref("a-1").get()), before, "the existing object is unchanged");
    // The conflict on an unreadable key looks exactly like the one on a readable key
    const readable = await this.request(USER_B, "POST", "/perm/slugged", { slug: "b-1", text: "again" });
    assert.deepStrictEqual(takeover, readable);
  }

  @test
  async uuidModelsIgnoreTheClientUuid() {
    // A client uuid is ignored on create: no overwrite, and no existence oracle through a 409
    const before = await this.stored("task-a");
    const res = await this.request(USER_B, "POST", "/perm/permTasks", { uuid: "task-a", title: "pwned" });
    assert.strictEqual(res.status, 200);
    assert.notStrictEqual(res.body.uuid, "task-a");
    assert.deepStrictEqual(await this.stored("task-a"), before);
    const fresh = await this.request(USER_B, "POST", "/perm/permTasks", { uuid: "no-such-task", title: "x" });
    assert.strictEqual(fresh.status, 200);
    assert.notStrictEqual(fresh.body.uuid, "no-such-task");
    assert.strictEqual(await this.stored("no-such-task"), undefined);
  }

  @test
  async privateFieldsCannotBeQueried() {
    await OpenNote.create({ uuid: "sn1", text: "t", __secret: "hunter2", inner: { __h: "abcdef" } } as any);
    for (const q of [
      "__secret = 'hunter2'",
      "__secret LIKE 'hun%'",
      "inner.__h LIKE 'abc%'",
      "text = 't' OR (uuid = 'x' AND inner.__h = 'abcdef')",
      "text = 't' ORDER BY __secret DESC"
    ]) {
      const res = await this.request(USER_B, "PUT", "/perm/openNotes", { q });
      assert.strictEqual(res.status, 400, q);
      // The post-filtered path too
      assert.strictEqual((await this.request(USER_B, "PUT", "/perm/aclDocs", { q })).status, 400, q);
    }
    // A read-only attribute stays queryable. An attribute the output schema does not have is not, whatever its name
    assert.strictEqual((await this.request(USER_A, "PUT", "/perm/permTasks", { q: "_user = 'user-a'" })).status, 200);
    assert.strictEqual((await this.request(USER_A, "PUT", "/perm/permTasks", { q: "__other = 'x'" })).status, 400);
  }

  @test
  async hiddenAttributesCannotBeCompared() {
    await Quote.create({ uuid: "q1", title: "one", margin: "secret", note: "n", client: "task-a" } as any);
    await Quote.create({ uuid: "q2", title: "two", margin: "other", client: "task-b" } as any);
    const spy = sinon.spy(Quote.getRepository(), "query");
    // The answer of REST and of the operation every other transport calls
    const ask = async (q: string) => {
      const rest = await this.request(USER_A, "PUT", "/perm/permTasks/task-a/quotes", { q });
      const ctx = new SimpleOperationContext();
      await ctx.init();
      ctx.setInput(Buffer.from(JSON.stringify({ query: q })));
      ctx.setParameters({ query: q });
      const error: any = await callOperation(ctx, "Quotes.Query").catch(err => err);
      const counted: any = await countModelWithPermissions(Quote, q, ctx).catch(err => err);
      assert.strictEqual(counted?.message, error?.message, q);
      return { status: rest.status, body: rest.body, message: error?.message };
    };
    // Whether a row matches or not, the answer is the same: the one of an attribute that does not exist
    for (const [field, ...values] of [
      ["margin", "secret", "nope"],
      ["client", "task-a", "nope"],
      ["missing", "a", "b"],
      // Sent as something else than what is stored, or not stored
      ["note", "n", "x"],
      ["pages", "3", "4"]
    ]) {
      const expected = `Unknown field "${field}"`;
      for (const value of values) {
        for (const q of [
          `${field} = '${value}'`,
          `${field} != '${value}'`,
          `${field} LIKE '${value.substring(0, 1)}%'`,
          `${field} IN ['${value}']`,
          `${field} CONTAINS '${value}'`,
          `${field} >= '${value}'`,
          `uuid = 'q1' AND (title = 'x' OR ${field} = '${value}')`
        ]) {
          const answer = await ask(q);
          assert.deepStrictEqual([answer.status, answer.message], [400, expected], q);
          assert.ok(!JSON.stringify(answer.body ?? "").includes(value + "'"), q);
        }
      }
      for (const q of [
        `ORDER BY ${field} ASC`,
        `ORDER BY title ASC, ${field} DESC LIMIT 1`,
        `${field} IS NULL`,
        `${field} IS NOT NULL`,
        `SELECT title WHERE ${field} = 'x'`
      ]) {
        const answer = await ask(q);
        assert.deepStrictEqual([answer.status, answer.message], [400, expected], q);
      }
    }
    assert.strictEqual(spy.callCount, 0, "the store was never asked");
    spy.restore();
    // What clients see is compared as before, a computed attribute can be selected
    const seen = await ask("title = 'one' ORDER BY title DESC");
    assert.deepStrictEqual(seen.body.results, [{ uuid: "q1", title: "one", note: true, pages: 3 }]);
    assert.deepStrictEqual((await ask("SELECT pages WHERE uuid = 'q1'")).body.results, [{ uuid: "q1", pages: 3 }]);
    // The code of the application is not limited
    assert.deepStrictEqual(
      (await Quote.query("margin = 'secret' ORDER BY margin ASC")).results.map((row: any) => row.uuid),
      ["q1"]
    );
    // Nor is a permission query
    let allowed: string;
    (Quote as any).getPermissionQuery = () => ({ query: allowed, partial: true });
    try {
      for (const [query, count] of [
        ["margin = 'secret'", 1],
        ["margin = 'other'", 0]
      ] as const) {
        allowed = query;
        assert.strictEqual((await ask("title = 'one'")).body.results.length, count);
      }
    } finally {
      delete (Quote as any).getPermissionQuery;
    }
  }

  @test
  async whatTheAnswerLeavesOutCannotBeCompared() {
    // The declared type names an attribute of the held object that is kept for the server
    const before = Quote.Metadata;
    const creds = { type: "object", properties: { label: { type: "string" }, hash: { type: "string" } } };
    const Schemas = quoteSchemas("uuid", "title");
    Schemas.Output.properties.creds = Schemas.Stored.properties.creds = creds;
    const ServerOnly = { properties: { creds: { properties: { hash: { serverOnly: true } } } } };
    class QuoteLeaf extends Quote {}
    const metadata = (value: any) => ({ value: { ...before, ...value }, configurable: true, writable: true });
    await Quote.create({ uuid: "q1", title: "one", client: "task-a", creds: { label: "l", hash: "secret" } } as any);
    const list = async (q: string) => {
      const { status, body } = await this.request(USER_A, "PUT", "/perm/permTasks/task-a/quotes", { q });
      return status === 200 ? body.results.length : status;
    };
    try {
      Object.defineProperty(Quote, "Metadata", metadata({ Schemas: { ...Schemas, ServerOnly } }));
      assert.strictEqual(await list("creds.label = 'l'"), 1);
      for (const value of ["secret", "nope"]) {
        assert.strictEqual(await list(`creds.hash = '${value}'`), 400);
        assert.strictEqual(await list(`creds.hash LIKE '${value.substring(0, 2)}%'`), 400);
      }
      assert.strictEqual(await list("ORDER BY creds.hash ASC"), 400);
      // A parent class says it, the module of the subclass does not
      Object.defineProperty(QuoteLeaf, "Metadata", metadata({ Schemas }));
      assertVisibleFields(new QueryValidator("creds.label = 'l'"), QuoteLeaf);
      assert.throws(
        () => assertVisibleFields(new QueryValidator("creds.hash = 'secret'"), QuoteLeaf),
        /Unknown field "creds.hash"/
      );
    } finally {
      Object.defineProperty(Quote, "Metadata", metadata({}));
    }
  }

  @test
  async theParentOfARouteMayBeHidden() {
    await Quote.create({ uuid: "q1", title: "one", margin: "secret", client: "task-a" } as any);
    await Quote.create({ uuid: "q2", title: "one", margin: "secret", client: "task-b" } as any);
    const url = "/perm/permTasks/task-a/quotes";
    const list = async (q: string) => {
      const { status, body } = await this.request(USER_A, "PUT", url, { q });
      return status === 200 ? body.results.map((row: any) => row.uuid) : status;
    };
    assert.deepStrictEqual(await list(""), ["q1"]);
    assert.deepStrictEqual(await list("title = 'one' OR uuid = 'q2'"), ["q1"]);
    // The client does not get to read it by itself
    assert.strictEqual(await list("client = 'task-a'"), 400);
    assert.strictEqual(await list("margin = 'secret'"), 400);
    // The parts are only used for the query they were made from
    const ctx = new SimpleOperationContext();
    await ctx.init();
    ctx.setExtension("conditionedQuery", { query: "title = 'a'", client: "", condition: "client = 'task-a'" });
    ctx.setParameters({ query: "client = 'task-a'" });
    ctx.setInput(Buffer.from("{}"));
    await assert.rejects(() => callOperation(ctx, "Quotes.Query"), /Unknown field "client"/);
    // Neither parts nor query: everything the caller can read
    const all = new SimpleOperationContext();
    await all.init();
    all.setParameters({});
    all.setInput(Buffer.from("{}"));
    const answer: any = await callOperation(all, "Quotes.Query");
    assert.deepStrictEqual((answer ?? JSON.parse(all.getOutput() as string)).results.length, 2);
  }

  @test
  async theQueryOfANestedRouteIsReadOnceAuthorized() {
    const transport = new RESTOperationsTransport(
      "NestedGetTransport",
      new RESTOperationsTransportParameters().load({ url: "/nestedget/", exposeOpenAPI: false, queryMethod: "GET" })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
    await Quote.create({ uuid: "q1", title: "one", client: "task-a" } as any);
    await Quote.create({ uuid: "q2", title: "one", client: "task-b" } as any);
    const get = (q: string) =>
      this.request(USER_A, "GET", `/nestedget/permTasks/task-a/quotes?q=${encodeURIComponent(q)}`);
    const put = (q: string) => this.request(USER_A, "PUT", "/perm/permTasks/task-a/quotes", { q });
    for (const list of [get, put]) {
      for (const q of ["", "title = 'one' OR uuid = 'q2'"]) {
        const { status, body } = await list(q);
        assert.strictEqual(status, 200, q);
        assert.deepStrictEqual(
          body.results.map((row: any) => row.uuid),
          ["q1"],
          q
        );
      }
    }
    const queries = ["client = 'task-a'", "title = ", "title = 'one'"];
    const statuses = async () => {
      const answers: number[] = [];
      for (const list of [get, put]) {
        for (const q of queries) {
          answers.push((await list(q)).status);
        }
      }
      return answers;
    };
    assert.deepStrictEqual(await statuses(), [400, 400, 200, 400, 400, 200]);
    // A caller who may not call the operation learns nothing about the query
    const authorizer = Object.assign(async () => "no" as const, { needsInput: false });
    registerOperationAuthorizer(authorizer);
    try {
      assert.deepStrictEqual(await statuses(), Array(6).fill(403));
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  subclassesAreCheckedToo() {
    const refused = (model: any, field: string) => {
      try {
        assertVisibleFields(new QueryValidator(`${field} = 'x'`), model);
        return false;
      } catch (err) {
        assert.strictEqual(err.message, `Unknown field "${field}"`);
        return true;
      }
    };
    const before = Quote.Metadata;
    const subclass = (clazz: any, ...sent: string[]) =>
      Object.defineProperty(clazz, "Metadata", {
        value: { ...metadata(`WebdaDemo/${clazz.name}`), Schemas: quoteSchemas(...sent) },
        configurable: true
      });
    // No metadata of its own: the ones of the parent describe it as long as it keeps its `toDTO()`
    assert.ok(!refused(QuoteDraft, "title"));
    assert.ok(refused(QuoteDraft, "margin"));
    assert.ok(refused(QuoteUnknown, "title"));
    subclass(QuoteDraft, "uuid", "title");
    subclass(QuoteSealed, "uuid");
    try {
      Object.defineProperty(Quote, "Metadata", { value: { ...before, Subclasses: [QuoteDraft] }, configurable: true });
      assert.ok(!refused(Quote, "title"));
      // The rows of a query on the parent are the ones of the subclass too: it hides `title`
      Object.defineProperty(Quote, "Metadata", {
        value: { ...before, Subclasses: [QuoteDraft, QuoteSealed] },
        configurable: true
      });
      assert.ok(refused(Quote, "title"));
      assert.ok(!refused(Quote, "uuid"));
      assert.ok(!refused(QuoteDraft, "title"));
      assert.ok(refused(QuoteSealed, "title"));
    } finally {
      Object.defineProperty(Quote, "Metadata", { value: before, configurable: true, writable: true });
      delete (QuoteDraft as any).Metadata;
      delete (QuoteSealed as any).Metadata;
    }
  }

  @test
  async queriesTakeAFilterOnly() {
    await OpenNote.create({ uuid: "sn1", text: "t" } as any);
    const statements = [
      "DELETE",
      "DELETE WHERE uuid = 'task-b'",
      "UPDATE SET title = 'pwned'",
      "UPDATE SET title = 'pwned' WHERE uuid = 'task-b' LIMIT 1",
      "SELECT title, COUNT(*) AS n GROUP BY title",
      "SELECT COUNT(*) AS n WHERE uuid = 'task-b'"
    ];
    const before = JSON.stringify(await this.stored("task-b"));
    for (const q of statements) {
      // REST (the query method of this transport is PUT), on a filtered and a post-filtered model
      assert.strictEqual((await this.request(USER_B, "PUT", "/perm/permTasks", { q })).status, 400, q);
      assert.strictEqual((await this.request(USER_B, "PUT", "/perm/aclDocs", { q })).status, 400, q);
      // A model without any canAct check still refuses it with a 400, before the empty page
      assert.strictEqual((await this.request(USER_B, "PUT", "/perm/openNotes", { q })).status, 400, q);
    }
    assert.strictEqual(JSON.stringify(await this.stored("task-b")), before, "nothing was changed");
    // A `@serverOnly` attribute in a field list or a SET target: refused as such
    for (const q of ["SELECT __secret", "UPDATE SET __secret = 'x'", "SELECT inner.__h WHERE text = 't'"]) {
      const res = await this.request(USER_B, "PUT", "/perm/openNotes", { q });
      assert.strictEqual(res.status, 400, q);
    }
    // The filter form keeps working, including fields named like the keywords in lowercase
    assert.strictEqual((await this.request(USER_B, "PUT", "/perm/permTasks", { q: "uuid = 'task-b'" })).status, 200);
    assert.strictEqual(
      (await this.request(USER_B, "PUT", "/perm/permTasks", { q: "select = 1 OR delete = 2 OR update = 3" })).status,
      200
    );
  }

  @test
  hiddenFieldsInStatements() {
    for (const [query, field] of [
      ["DELETE WHERE __secret = 'x'", "__secret"],
      ["UPDATE SET __secret = 'x'", "__secret"],
      ["UPDATE SET title = 'a', inner.__hash = 'x' WHERE text = 'b'", "inner.__hash"],
      ["SELECT title ORDER BY __secret", "__secret"],
      ["NOT_IN.THE.SCHEMA = 'x'", "NOT_IN.THE.SCHEMA"]
    ]) {
      assert.throws(
        () => assertVisibleFields(new QueryValidator(query), OpenNote),
        (err: any) => err instanceof WebdaError.BadRequest && err.message === `Unknown field "${field}"`,
        query
      );
    }
    for (const query of ["UPDATE SET _user = 'x'", "DELETE WHERE _user = 'x' OR title IS NULL", "", "TRUE", "FALSE"]) {
      assertVisibleFields(new QueryValidator(query), OpenNote);
    }
    // Without output schema nothing is known to be visible: only a query reading nothing is accepted
    for (const model of [class {}, { Metadata: {} }, { Metadata: { Schemas: {} } }]) {
      assertVisibleFields(new QueryValidator("LIMIT 10"), model);
      assert.throws(() => assertVisibleFields(new QueryValidator("uuid = 'x'"), model), /Unknown field "uuid"/);
    }
  }

  @test
  filterOnly() {
    for (const query of ["", "a = 1", "a = 1 ORDER BY b DESC LIMIT 5 OFFSET 'x'", "select = 1 AND where = 2"]) {
      assertFilterOnly(new QueryValidator(query));
    }
    for (const query of [
      "DELETE",
      "DELETE WHERE a = 1 LIMIT 2",
      "UPDATE SET a = 1",
      "SELECT a",
      "SELECT a WHERE b = 1"
    ]) {
      assert.throws(() => assertFilterOnly(new QueryValidator(query)), WebdaError.BadRequest, query);
    }
  }

  @test
  queryStatements() {
    for (const query of ["", "a = 1", "SELECT a", "SELECT a, b.c WHERE d = 1 ORDER BY e LIMIT 5 OFFSET 'x'"]) {
      assertQueryStatement(new QueryValidator(query));
    }
    for (const query of ["DELETE", "DELETE WHERE a = 1 LIMIT 2", "UPDATE SET a = 1"]) {
      assert.throws(
        () => assertQueryStatement(new QueryValidator(query)),
        /(DELETE|UPDATE) statements are not accepted by queries/,
        query
      );
    }
    for (const query of ["SELECT COUNT(*) AS n", "SELECT a, SUM(b) AS s WHERE c = 1 GROUP BY a"]) {
      assert.throws(
        () => assertQueryStatement(new QueryValidator(query)),
        (err: any) =>
          err instanceof WebdaError.BadRequest && /Aggregations are not accepted by queries/.test(err.message),
        query
      );
    }
  }

  @test
  selectFieldsAreCheckedAgainstTheOutputSchema() {
    /**
     * Class carrying only metadata
     * @param Metadata - the model metadata
     * @returns the class
     */
    const model = (Metadata: any): any =>
      class {
        static Metadata = Metadata;
      };
    const output = (...names: string[]) => ({
      Schemas: { Output: { properties: Object.fromEntries(names.map(name => [name, {}])) } } as any
    });
    const child = model({ ...output("title", "extra"), Subclasses: [model(output("deep"))] });
    const parent = model({
      ...output("title", "profile"),
      Subclasses: [child],
      PrimaryKey: ["org", "slug"],
      // Server-only fields named by the other schemas are not selectable
      Reflection: { internal: {} }
    });
    parent.Metadata.Schemas.Stored = { properties: { internal: {} } };
    parent.Metadata.Schemas.Input = { properties: { password: {} } };
    const check = (clazz: any, query: string) => assertSelectFields(clazz, new QueryValidator(query));
    // No field list: nothing to check
    check(parent, "missing = 1 ORDER BY other");
    // Output fields, their sub-paths, the primary key, and the fields of the subclasses at any level
    check(parent, "SELECT title, profile.email, profile.address.city, org, slug, extra, deep WHERE missing = 1");
    for (const [query, field] of [
      ["SELECT title, missing", "missing"],
      ["SELECT missing.title", "missing.title"],
      ["SELECT internal", "internal"],
      ["SELECT password", "password"],
      ["SELECT uuid", "uuid"]
    ]) {
      assert.throws(
        () => check(parent, query),
        (err: any) => err instanceof WebdaError.BadRequest && err.message === `Unknown field "${field}"`,
        query
      );
    }
    // The fields of a parent's other subclasses are not those of a subclass
    assert.throws(() => check(child, "SELECT profile"), /Unknown field "profile"/);
    check(child, "SELECT uuid, extra, deep");
    // Without Output schema metadata, fields are not checked...
    for (const clazz of [model(undefined), model({}), model({ Schemas: {} }), model({ Schemas: { Output: {} } })]) {
      check(clazz, "SELECT anything, at.all");
      // ...but a member of Object.prototype is never a field
      for (const field of ["constructor", "a.constructor.b", "prototype", "a.prototype"]) {
        assert.throws(() => check(clazz, `SELECT ${field}`), new RegExp(`Unknown field "${field}"`), field);
      }
    }
    assert.throws(() => check(parent, "SELECT profile.constructor"), /Unknown field "profile.constructor"/);
    // A class defined without metadata inherits the one of its parent, which does not describe it: not checked
    check(class extends parent {}, "SELECT anything");
    // A subclass without Output schema adds nothing, a parent without one is not checked
    check(model({ Subclasses: [child] }), "SELECT anything");
    assert.throws(() => check(model({ ...output("title"), Subclasses: [model({})] }), "SELECT other"), /Unknown field/);
    // Bounded: number of paths and depth
    const many = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`).join(", ");
    check(model({}), `SELECT ${many(MAX_SELECT_FIELDS)}`);
    assert.throws(
      () => check(model({}), `SELECT ${many(MAX_SELECT_FIELDS + 1)}`),
      (err: any) => err instanceof WebdaError.BadRequest && /more than 64 fields/.test(err.message)
    );
    const deep = (depth: number) => Array.from({ length: depth }, () => "a").join(".");
    check(model({}), `SELECT ${deep(MAX_SELECT_DEPTH)}`);
    assert.throws(
      () => check(model({}), `SELECT ${deep(MAX_SELECT_DEPTH + 1)}`),
      (err: any) => err instanceof WebdaError.BadRequest && /more than 16 segments/.test(err.message)
    );
  }

  /**
   * Three dossiers: two of the open team, one of a closed team
   */
  async createDossiers() {
    await Dossier.create({
      uuid: "d1",
      title: "One",
      team: "open",
      salary: 10,
      profile: { email: "one@test", phone: "1" },
      tags: [
        { name: "a", color: "red" },
        { name: "b", color: "blue" }
      ]
    } as any);
    await Dossier.create({ uuid: "d2", title: "Two", team: "closed", salary: 20 } as any);
    await Dossier.create({ uuid: "d3", title: "Three", team: "open", salary: 30, profile: null } as any);
  }

  @test
  async fieldListsProjectTheResults() {
    await this.createDossiers();
    const query = async (q: string, user: string = USER_A) => {
      const res = await this.request(user, "PUT", "/perm/dossiers", { q });
      assert.strictEqual(res.status, 200, `${q}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    // Without a field list: whole objects, as before
    const full = await query("ORDER BY uuid ASC");
    assert.deepStrictEqual(full, {
      results: [
        {
          uuid: "d1",
          title: "One",
          team: "open",
          profile: { email: "one@test", phone: "1" },
          tags: [
            { name: "a", color: "red" },
            { name: "b", color: "blue" }
          ]
        },
        { uuid: "d3", title: "Three", team: "open", profile: null }
      ]
    });
    // The selected fields plus the primary key; the filter and the ORDER BY may use other fields
    assert.deepStrictEqual(await query("SELECT title WHERE team = 'open' ORDER BY uuid DESC"), {
      results: [
        { uuid: "d3", title: "Three" },
        { uuid: "d1", title: "One" }
      ]
    });
    // Dotted paths, through objects, arrays and null
    assert.deepStrictEqual((await query("SELECT profile.email, tags.name ORDER BY uuid ASC")).results, [
      { uuid: "d1", profile: { email: "one@test" }, tags: [{ name: "a" }, { name: "b" }] },
      { uuid: "d3" }
    ]);
    assert.deepStrictEqual((await query("SELECT profile, profile.email, uuid WHERE uuid = 'd3'")).results, [
      { uuid: "d3", profile: null }
    ]);
    // 400s, before the store is asked
    const spy = sinon.spy(Dossier.getRepository(), "query");
    try {
      for (const [q, message] of [
        ["SELECT missing", 'Unknown field "missing"'],
        ["SELECT title, missing.sub WHERE uuid = 'd1'", 'Unknown field "missing.sub"'],
        ["SELECT title.constructor", 'Unknown field "title.constructor"'],
        ["SELECT title.__proto__", 'Unknown field "title.__proto__"'],
        ["SELECT __secret", 'Unknown field "__secret"'],
        ["SELECT profile.__hash", 'Unknown field "profile.__hash"'],
        ["SELECT team, COUNT(*) AS n GROUP BY team", "Aggregations are not accepted by queries"],
        ["DELETE WHERE uuid = 'd1'", "DELETE statements are not accepted by queries"],
        ["UPDATE SET title = 'x'", "UPDATE statements are not accepted by queries"]
      ]) {
        const res = await this.request(USER_A, "PUT", "/perm/dossiers", { q });
        assert.strictEqual(res.status, 400, q);
        await assert.rejects(
          () => queryModelWithPermissions(Dossier, q, { getCurrentUserId: () => USER_A } as any),
          (err: any) => err instanceof WebdaError.BadRequest && err.message === message,
          q
        );
      }
      assert.strictEqual(spy.callCount, 0, "a refused query never reaches the store");
      // The store never receives the field list
      await query("SELECT title WHERE team = 'open'");
      assert.ok(spy.callCount > 0);
      for (const call of spy.getCalls()) {
        assert.doesNotMatch(String(call.args[0]), /SELECT/);
      }
    } finally {
      spy.restore();
    }
    assert.strictEqual(((await Dossier.ref("d1").get()) as any).title, "One");
  }

  @test
  async fieldListsKeepThePermissionChecks() {
    await this.createDossiers();
    const uuids = async (q: string, user: string) =>
      (await this.request(user, "PUT", "/perm/dossiers", { q })).body.results.map((r: any) => r.uuid);
    // canAct reads `team`, which is not selected: it still receives the whole row
    for (const user of [USER_A, "hr"]) {
      assert.deepStrictEqual(
        await uuids("SELECT title ORDER BY uuid ASC", user),
        await uuids("ORDER BY uuid ASC", user),
        user
      );
    }
    assert.deepStrictEqual(await uuids("SELECT title ORDER BY uuid ASC", USER_A), ["d1", "d3"]);
    assert.deepStrictEqual(await uuids("SELECT title ORDER BY uuid ASC", "hr"), ["d1", "d2", "d3"]);
    // A field toDTO() hides from this caller stays hidden when selected: absent, not a 400
    const hidden = await this.request(USER_A, "PUT", "/perm/dossiers", { q: "SELECT salary, title WHERE uuid = 'd1'" });
    assert.strictEqual(hidden.status, 200);
    assert.deepStrictEqual(hidden.body.results, [{ uuid: "d1", title: "One" }]);
    const shown = await this.request("hr", "PUT", "/perm/dossiers", { q: "SELECT salary WHERE uuid = 'd1'" });
    assert.deepStrictEqual(shown.body.results, [{ uuid: "d1", salary: 10 }]);
    // The same with a toDTOAsync(), with and without a field list
    Dossier.slow = true;
    try {
      for (const [user, salary] of [
        [USER_A, {}],
        ["hr", { salary: 10 }]
      ] as const) {
        const selected = await this.request(user, "PUT", "/perm/dossiers", { q: "SELECT salary WHERE uuid = 'd1'" });
        assert.deepStrictEqual(selected.body.results, [{ uuid: "d1", ...salary }]);
        const whole = await this.request(user, "PUT", "/perm/dossiers", { q: "uuid = 'd1'" });
        assert.deepStrictEqual(whole.body.results[0].salary, (salary as any).salary);
        assert.strictEqual(whole.body.results[0].title, "One");
        const one = await this.request(user, "GET", "/perm/dossiers/d1");
        assert.deepStrictEqual([one.status, one.body.salary], [200, (salary as any).salary]);
      }
    } finally {
      Dossier.slow = false;
    }
    // Deny by default: a model without canAct returns nothing, and still checks the query
    await OpenNote.create({ uuid: "sn1", text: "t" } as any);
    assert.deepStrictEqual((await this.request(USER_A, "PUT", "/perm/openNotes", { q: "SELECT text" })).body, {
      results: []
    });
    // The permission query is merged as for a filter: B only reads its own tasks and the public one
    const tasks = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "SELECT title ORDER BY uuid ASC" });
    assert.deepStrictEqual(tasks.body.results, [
      { uuid: "task-b", title: "B private" },
      { uuid: "task-public", title: "A public" }
    ]);
    // A natural key is kept instead of uuid
    await this.request(USER_A, "POST", "/perm/slugged", { slug: "my-slug", text: "hello" });
    const slugged = await this.request(USER_A, "PUT", "/perm/slugged", { q: "SELECT text" });
    assert.deepStrictEqual(slugged.body.results, [{ slug: "my-slug", text: "hello" }]);
  }

  @test
  async fieldListsOnTheSampleAppModels() {
    const { useModel } = await import("../application/hooks.js");
    // The compiled metadata: the Output schema of each model, subclasses resolved to classes
    const Project: any = useModel("WebdaDemo/Project");
    const select = (model: any, fields: string) => assertSelectFields(model, new QueryValidator(`SELECT ${fields}`));
    select(Project, "uuid, name, company, acls.principal");
    // A field declared by a subclass of a subclass: a query on Project returns its rows
    select(Project, "attribute1");
    assert.throws(() => select(Project, "nope"), /Unknown field "nope"/);
    const Contact: any = useModel("WebdaDemo/Contact");
    select(Contact, "firstName, lastName, owner, photos.name");
    // `custom` is @SchemaIgnore: stored, but not part of what clients see
    assert.throws(() => select(Contact, "custom"), /Unknown field "custom"/);

    // A guest-style caller: canAct only opens the personal contacts, and toDTO() hides `age` from guests
    registerRepository(Contact, new MemoryRepository(Contact, ["uuid"]));
    await Contact.create({ uuid: "c1", firstName: "Ada", lastName: "L", type: "PERSONAL", age: 36 });
    await Contact.create({ uuid: "c2", firstName: "Bob", lastName: "M", type: "PROFESSIONAL", age: 50 });
    const isGuest = (context: IOperationContext) => context.getCurrentUserId() === "guest";
    const canAct = sinon.stub(Contact.prototype, "canAct").callsFake(async function guestCanAct(
      this: any,
      context: any
    ) {
      return !isGuest(context) || this.type === "PERSONAL";
    });
    const baseDTO = Contact.prototype.toDTO;
    const toDTO = sinon.stub(Contact.prototype, "toDTO").callsFake(function guestDTO(this: any) {
      const dto = baseDTO.call(this);
      if (isGuest(useContext())) {
        delete dto.age;
      }
      return dto;
    });
    try {
      const run = async (query: string, user: string) => {
        const context: any = { getCurrentUserId: () => user };
        const res = await queryModelWithPermissions(Contact, query, context);
        // What the operation writes: the public form, built as the caller
        return runWithContext(context, () =>
          res.results.map(r => JSON.parse(JSON.stringify(typeof r.toDTO === "function" ? r.toDTO() : r)))
        );
      };
      const fields = ["uuid", "firstName", "age"];
      for (const user of ["guest", "member"]) {
        // The same rows, and of each row the selected fields this caller already receives
        const full = await run("ORDER BY uuid ASC", user);
        const expected = full.map(row => Object.fromEntries(fields.filter(f => f in row).map(f => [f, row[f]])));
        assert.deepStrictEqual(await run("SELECT firstName, age ORDER BY uuid ASC", user), expected, user);
      }
      assert.deepStrictEqual(await run("SELECT firstName, age", "guest"), [{ uuid: "c1", firstName: "Ada" }]);
      assert.deepStrictEqual(await run("SELECT firstName, age ORDER BY uuid ASC", "member"), [
        { uuid: "c1", firstName: "Ada", age: 36 },
        { uuid: "c2", firstName: "Bob", age: 50 }
      ]);
    } finally {
      canAct.restore();
      toDTO.restore();
    }
  }

  @test
  async fieldListsDoNotChangePagingOrTotals() {
    // Interleave rows B cannot read with rows B can read: pages are refilled
    for (let i = 0; i < 8; i++) {
      await AclDoc.create({
        uuid: `r${i}`,
        title: `t${i}`,
        acl: [{ action: "get", type: "USER", principal: i % 2 ? USER_B : USER_A, allow: true }]
      } as any);
    }
    const ctx: any = { getCurrentUserId: () => USER_B };
    /**
     * Read every page of a query
     * @param head - the field list of each page, in turn
     * @returns the pages
     */
    const pages = async (head: string[]) => {
      const res: any[][] = [];
      let token: string | undefined;
      do {
        const select = head[res.length % head.length];
        const page = await queryModelWithPermissions(
          AclDoc,
          `${select} ORDER BY uuid ASC LIMIT 2${token ? ` OFFSET "${token}"` : ""}`.trim(),
          ctx
        );
        res.push(page.results);
        token = page.continuationToken;
      } while (token && res.length < 10);
      return res;
    };
    const plain = await pages([""]);
    const selected = await pages(["SELECT title"]);
    assert.deepStrictEqual(
      selected.map(page => page.map(r => r.uuid)),
      plain.map(page => page.map(r => r.uuid))
    );
    assert.deepStrictEqual(
      selected.flat().map(r => r.uuid),
      ["r1", "r3", "r5", "r7"]
    );
    assert.ok(selected.flat().every(r => Object.keys(r).join() === "uuid,title"));
    // A token is bound to the filter and the ORDER BY, not to the field list: it can change between pages
    const mixed = await pages(["SELECT title", "", "SELECT _user, title"]);
    assert.deepStrictEqual(
      mixed.map(page => page.map(r => r.uuid)),
      plain.map(page => page.map(r => r.uuid))
    );
    assert.ok(mixed[1][0] instanceof AclDoc, "no field list: model instances, as before");
    // Rows without toDTO() (a model class built without `@webda/models`) are projected as they are
    const rawModel: any = {
      canAct: () => true,
      query: async () => ({ results: [{ uuid: "p1", title: "Plain", other: 1 }] })
    };
    assert.deepStrictEqual((await queryModelWithPermissions(rawModel, "SELECT title", ctx)).results, [
      { uuid: "p1", title: "Plain" }
    ]);
    assert.deepStrictEqual((await queryModelWithPermissions(rawModel, undefined, ctx)).results, [
      { uuid: "p1", title: "Plain", other: 1 }
    ]);
    // A field list reads the public form of a model that the public form of the row holds
    const note = { uuid: "n1", secret: "s", toDTO: () => ({ uuid: "n1" }) };
    const threadModel: any = {
      canAct: () => true,
      query: async () => ({ results: [{ uuid: "t1", toDTO: () => ({ uuid: "t1", last: note }) }] })
    };
    assert.deepStrictEqual(
      (await queryModelWithPermissions(threadModel, "SELECT last.uuid, last.secret", ctx)).results,
      [{ uuid: "t1", last: { uuid: "n1" } }]
    );
    // The total is the one of the filter
    const counted = await queryModelWithPermissions(PermTask, "SELECT title LIMIT 1", ctx, { count: true });
    assert.deepStrictEqual(counted.total, { value: 2, relation: "eq" });
    assert.deepStrictEqual(Object.keys(counted.results[0]), ["uuid", "title"]);
    assert.ok(counted.continuationToken);
    assert.deepStrictEqual(await countModelWithPermissions(PermTask, "SELECT title", ctx), {
      value: 2,
      relation: "eq"
    });
    const rest = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "SELECT title LIMIT 1", count: true });
    assert.deepStrictEqual(rest.body.total, { value: 2, relation: "eq" });
  }

  @test
  async otherTransportsTakeAFilterOnly() {
    // gRPC and MCP dispatch through callOperation with a non-HTTP OperationContext
    const call = async (operation: string, input: any) => {
      const ctx = new SimpleOperationContext();
      await ctx.init();
      const session = new Session();
      session.login(USER_B, USER_B);
      ctx.setSession(session);
      ctx.setInput(Buffer.from(JSON.stringify(input)));
      ctx.setParameters(input);
      await callOperation(ctx, operation);
      return JSON.parse(<string>ctx.getOutput());
    };
    for (const query of [
      "DELETE WHERE uuid = 'task-b'",
      "UPDATE SET title = 'x'",
      "SELECT COUNT(*) AS n",
      "SELECT __secret"
    ]) {
      await assert.rejects(() => call("PermTasks.Query", { query }), WebdaError.BadRequest, query);
    }
    assert.strictEqual((await this.stored("task-b")).title, "B private");
    assert.deepStrictEqual((await call("PermTasks.Query", { query: "uuid = 'task-b'" })).results.length, 1);
    // A field list projects the results on these transports too
    assert.deepStrictEqual((await call("PermTasks.Query", { query: "SELECT title WHERE uuid = 'task-b'" })).results, [
      { uuid: "task-b", title: "B private" }
    ]);
  }

  @test
  async continuationTokensAreOpaque() {
    registerRepository(AclDoc, new OffsetRepository(AclDoc, ["uuid"]) as any);
    const acl = (user: string) => [{ action: "get", type: "USER", principal: user, allow: true }];
    await AclDoc.create({ uuid: "secret1", title: "secret", acl: acl(USER_A) } as any);
    await AclDoc.create({ uuid: "zmine", title: "mine", acl: acl(USER_B) } as any);
    // Anchored on B's own row: the raw offset token would be "2" on a hit (hidden row scanned) and "1" on a miss
    const hit = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: "title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1"
    });
    const miss = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: "title LIKE 'nope%' OR uuid = 'zmine' LIMIT 1"
    });
    assert.strictEqual(hit.status, 200);
    assert.deepStrictEqual(hit.body.results, miss.body.results);
    assert.ok(hit.body.continuationToken && miss.body.continuationToken);
    assert.ok(!["1", "2"].includes(hit.body.continuationToken));
    assert.strictEqual(hit.body.continuationToken.length, miss.body.continuationToken.length);
    assert.notStrictEqual(hit.body.continuationToken, miss.body.continuationToken, "tokens are not deterministic");
    // The opaque token pages on
    const next = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: `title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1 OFFSET "${hit.body.continuationToken}"`
    });
    assert.strictEqual(next.status, 200);
    assert.deepStrictEqual(next.body.results, []);
    // A raw or forged token is refused
    for (const token of ["1", "2", "garbage"]) {
      const forged = await this.request(USER_B, "PUT", "/perm/aclDocs", { q: `uuid = 'zmine' OFFSET "${token}"` });
      assert.strictEqual(forged.status, 400, token);
    }
  }

  @test
  async inheritedStoreFiltersAreKept() {
    const ctxB: any = { getCurrentUserId: () => USER_B };
    /**
     * Adds a restriction and calls super: keeps the OwnerModel store filter
     */
    class Restricted extends PermTask {
      async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
        if (action === "delete") return "never";
        return super.canAct(context, action);
      }
    }
    /**
     * Same for users
     */
    class RestrictedUser extends SimpleUser {
      async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
        return super.canAct(context, action);
      }
    }
    assert.ok(Restricted.getPermissionQuery(ctxB)?.query.includes(USER_B));
    assert.ok(RestrictedUser.getPermissionQuery(ctxB)?.query.includes(USER_B));
    // A more permissive subclass opts out explicitly (sample-app User)
    const { useModel } = await import("../application/hooks.js");
    assert.strictEqual((useModel("User") as any).getPermissionQuery(ctxB), null);
  }

  @test
  async limitIsCappedAndRefillIsBounded() {
    const queries: string[] = [];
    let scanned = 0;
    const hidden = (uuid: string) => ({ uuid, canAct: async () => false });
    const model: any = {
      prototype: { canAct: () => true },
      query: async (q: string) => {
        queries.push(q);
        const limit = new QueryValidator(q).getLimit();
        scanned += limit;
        return { results: Array.from({ length: limit }, (_, i) => hidden(`h${scanned}-${i}`)), continuationToken: "t" };
      }
    };
    const res = await queryModelWithPermissions(model, "LIMIT 5000", { getCurrentUserId: () => "u" } as any);
    assert.match(queries[0], /LIMIT 1000\b/);
    assert.deepStrictEqual(res.results, []);
    assert.ok(res.continuationToken, "past the limits, the rest can still be read");
    assert.strictEqual(scanned, DEFAULT_SCAN_LIMITS.maxItems);
    // A model with neither canAct form denies every row: the store is not even asked
    let asked = 0;
    const plain: any = { query: async () => (asked++, { results: [{ uuid: "x" }] }) };
    const none = await queryModelWithPermissions(plain, "LIMIT 99999", { getCurrentUserId: () => "u" } as any);
    assert.deepStrictEqual(none, { results: [], continuationToken: undefined });
    assert.strictEqual(asked, 0);
  }

  @test
  async refillStopsOnEmptyPagesAndBoundsItsIterations() {
    const ctx: any = { getCurrentUserId: () => "u" };
    // A store answering empty pages with a token forever
    let empties = 0;
    const empty: any = {
      prototype: { canAct: () => true },
      query: async () => {
        if (++empties > 2000) throw new Error("LOOP");
        return { results: [], continuationToken: "t" };
      }
    };
    const res = await queryModelWithPermissions(empty, "LIMIT 10", ctx);
    assert.deepStrictEqual(res.results, []);
    assert.strictEqual(res.continuationToken, undefined);
    assert.ok(empties <= 2, `${empties} store calls`);
    // A store answering one hidden row per page: the number of store pages is capped too
    let pages = 0;
    const slow: any = {
      prototype: { canAct: () => true },
      query: async () => {
        if (++pages > 2000) throw new Error("LOOP");
        return { results: [{ uuid: `h${pages}`, canAct: async () => false }], continuationToken: "t" };
      }
    };
    const capped = await queryModelWithPermissions(slow, "LIMIT 1000", ctx);
    assert.deepStrictEqual(capped.results, []);
    assert.ok(capped.continuationToken, "the rows after them can be reached");
    assert.ok(pages <= MAX_REFILL_PAGES, `${pages} store pages`);
  }

  @test
  async aQueryOutOfTimeHasATokenOnlyWithRowsOrCountedItems() {
    const slow = (counted: number): any => ({
      prototype: { canAct: () => true },
      query: async () => {
        scanBudget()!.take(counted);
        await new Promise(resolve => setTimeout(resolve, 5));
        return { results: [], continuationToken: "t" };
      }
    });
    setScanLimits({ maxTime: 1 });
    try {
      const ctx: any = { getCurrentUserId: () => "u" };
      assert.strictEqual((await queryModelWithPermissions(slow(0), "LIMIT 10", ctx)).continuationToken, undefined);
      assert.ok((await queryModelWithPermissions(slow(1), "LIMIT 10", ctx)).continuationToken);
    } finally {
      setScanLimits();
    }
  }

  @test
  async aClientQueryReadsABoundedNumberOfItems() {
    const ctx: any = { getCurrentUserId: () => "u" };
    // A store of `size` items reading a hundred per call, all refused (`hidden`) or none matching
    const store = (size: number, hidden: boolean) => {
      const state = { read: 0, checks: 0 };
      const model: any = {
        prototype: { canAct: () => true },
        query: async (q: string) => {
          const budget = scanBudget()!;
          const from = Number(new QueryValidator(q).getOffset() || 0);
          const limit = hidden ? Math.min(100, new QueryValidator(q).getLimit()) : 100;
          const end = Math.min(size, from + Math.min(limit, budget.limits.maxItems - budget.used));
          budget.take(end - from);
          state.read += end - from;
          const row = (_: unknown, i: number) => ({
            uuid: `h${from + i}`,
            canAct: async () => (state.checks++, false)
          });
          return {
            results: hidden ? Array.from({ length: end - from }, row) : [],
            continuationToken: end < size ? String(end) : undefined
          };
        }
      };
      return { model, state };
    };
    setScanLimits({ maxItems: 5000, maxTime: 600_000 });
    try {
      for (const [size, more] of [
        [50_000, true],
        [3_000, false]
      ] as const) {
        for (const hidden of [false, true]) {
          const { model, state } = store(size, hidden);
          const res = await queryModelWithPermissions(model, "LIMIT 10", ctx);
          assert.deepStrictEqual(res.results, []);
          // Refused rows and no match answer the same, for the same items read
          assert.strictEqual(res.continuationToken !== undefined, more, `size ${size} hidden ${hidden}`);
          assert.strictEqual(state.read, Math.min(size, 5000));
          assert.ok(state.checks <= 5000);
        }
      }
    } finally {
      setScanLimits();
    }
    assert.strictEqual(scanBudget(), undefined);
  }

  @test({ timeout: 60000 })
  async anEmptyPageDoesNotTellThatRowsWereRefused() {
    const acl = [{ action: "get", type: "USER", principal: USER_A, allow: true }];
    // As PostgreSQL: the items read are not counted
    class Uncounted extends MemoryRepository<any> {
      /** @override */
      async query(q: any): Promise<any> {
        return runWithScanBudget(new ScanBudget({ maxItems: 1e6, maxTime: 1e6 }), () => super.query(q));
      }
    }
    setScanLimits({ maxItems: 2000, maxTime: 600_000 });
    try {
      for (const Type of [MemoryRepository, Uncounted]) {
        const repository = new Type(AclDoc, ["uuid"]);
        registerRepository(AclDoc, repository as any);
        for (let i = 0; i < 1000; i++) {
          await AclDoc.create({ uuid: `s${i}`, title: "secret", acl } as any);
        }
        for (const order of ["", "ORDER BY title ASC ", "ORDER BY title DESC, uuid ASC "]) {
          const [hit, miss] = await Promise.all(
            ["secret%", "nope%"].map(async like =>
              queryModelWithPermissions(AclDoc, `title LIKE '${like}' ${order}LIMIT 1`, {
                getCurrentUserId: () => USER_B
              } as any)
            )
          );
          assert.deepStrictEqual([hit.results, miss.results], [[], []]);
          assert.strictEqual(hit.continuationToken !== undefined, miss.continuationToken !== undefined, order);
        }
      }
    } finally {
      setScanLimits();
    }
  }

  @test({ timeout: 60000 })
  async followingTheTokensDoesNotCountTheRefusedRows() {
    setScanLimits({ maxItems: 500, maxTime: 600_000 });
    try {
      registerRepository(AclDoc, new MemoryRepository(AclDoc, ["uuid"]) as any);
      for (let i = 0; i < 1800; i++) {
        const principal = i === 1700 ? USER_B : USER_A;
        await AclDoc.create({
          uuid: `s${i}`,
          title: i % 3 ? "some" : "few",
          acl: [{ action: "get", type: "USER", principal, allow: true }]
        } as any);
      }
      const pages = async (filter: string, limit: number) => {
        const sizes: number[] = [];
        let token: string | undefined;
        do {
          const page = await queryModelWithPermissions(
            AclDoc,
            `${filter} LIMIT ${limit}${token ? ` OFFSET '${token}'` : ""}`,
            { getCurrentUserId: () => USER_B } as any
          );
          sizes.push(page.results.length);
          token = page.continuationToken;
        } while (token);
        return sizes;
      };
      for (const limit of [1, 10, 200]) {
        const none = await pages("title = 'none'", limit);
        assert.deepStrictEqual(none, [0, 0, 0, 0]);
        assert.deepStrictEqual(await pages("title = 'few'", limit), none);
        // The readable row is found, wherever it is
        assert.strictEqual(
          (await pages("title = 'some'", limit)).reduce((a, b) => a + b),
          1
        );
      }
    } finally {
      setScanLimits();
    }
  }

  @test
  async aLargerPageStopsAtTheRowFillingTheAnswer() {
    // 40 refused rows, then readable ones: read on by larger pages, one of them holds more than what is missing
    const rows = Array.from({ length: 100 }, (_, i) => ({ uuid: `r${i}`, canAct: async () => i >= 40 }));
    const model: any = {
      prototype: { canAct: () => true },
      query: async (q: string) => {
        const query = new QueryValidator(q);
        const from = Number(query.getOffset() || 0);
        const end = from + query.getLimit();
        return { results: rows.slice(from, end), continuationToken: end < rows.length ? String(end) : undefined };
      }
    };
    const seen: string[] = [];
    let token: string | undefined;
    do {
      const page = await queryModelWithPermissions(model, `LIMIT 3${token ? ` OFFSET '${token}'` : ""}`, {
        getCurrentUserId: () => "u"
      } as any);
      assert.ok(page.results.length <= 3);
      seen.push(...page.results.map((r: any) => r.uuid));
      token = page.continuationToken;
    } while (token);
    assert.deepStrictEqual(
      seen,
      rows.slice(40).map(r => r.uuid)
    );
  }

  @test
  async continuationTokensAreBoundToTheQueryModelAndCaller() {
    registerRepository(AclDoc, new OffsetRepository(AclDoc, ["uuid"]) as any);
    const acl = (user: string) => [{ action: "get", type: "USER", principal: user, allow: true }];
    for (const i of [1, 2, 3]) {
      await AclDoc.create({ uuid: `secret${i}`, title: "secret", acl: acl(USER_A) } as any);
    }
    await AclDoc.create({ uuid: "zmine", title: "mine", acl: acl(USER_B) } as any);
    for (const i of [1, 2, 3, 4, 5]) {
      await AclDoc.create({ uuid: `b${i}`, title: "ruler", acl: acl(USER_B) } as any);
    }
    // The "ruler" attack: the offset hidden in the token would show as the row returned by a fully readable query
    const hit = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: "title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1"
    });
    const miss = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: "title LIKE 'nope%' OR uuid = 'zmine' LIMIT 1"
    });
    assert.ok(hit.body.continuationToken && miss.body.continuationToken);
    for (const token of [hit.body.continuationToken, miss.body.continuationToken]) {
      // Another query, same model and caller
      const replay = await this.request(USER_B, "PUT", "/perm/aclDocs", {
        q: `title = 'ruler' LIMIT 1 OFFSET "${token}"`
      });
      assert.strictEqual(replay.status, 400);
      // Another model
      assert.strictEqual(
        (await this.request(USER_B, "PUT", "/perm/permTasks", { q: `LIMIT 1 OFFSET "${token}"` })).status,
        400
      );
      // Another caller, same query
      assert.strictEqual(
        (
          await this.request(USER_A, "PUT", "/perm/aclDocs", {
            q: `title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1 OFFSET "${token}"`
          })
        ).status,
        400
      );
      assert.strictEqual(
        (
          await this.request(undefined, "PUT", "/perm/aclDocs", {
            q: `title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1 OFFSET "${token}"`
          })
        ).status,
        400
      );
    }
    // The same query by the same caller pages on
    const next = await this.request(USER_B, "PUT", "/perm/aclDocs", {
      q: `title LIKE 'secret%' OR uuid = 'zmine' LIMIT 1 OFFSET "${hit.body.continuationToken}"`
    });
    assert.strictEqual(next.status, 200);
    assert.deepStrictEqual(next.body.results, []);
    // Models whose query is only filtered in the store get sealed tokens as well (a raw memory token counts hidden rows)
    await PermTask.create({ uuid: "task-c", title: "C private", _user: "user-c" } as any);
    const page = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "LIMIT 1" });
    assert.strictEqual(page.status, 200);
    assert.ok(page.body.continuationToken);
    assert.ok(!/^[0-9]+$/.test(page.body.continuationToken), page.body.continuationToken);
  }

  @test
  async continuationTokensExpireAndCarryATypeTag() {
    const binding = { model: "WebdaDemo/AclDoc", query: "title = 'x'", user: USER_B };
    const fresh = await sealContinuationToken("3", binding);
    assert.strictEqual(await unsealContinuationToken(fresh, binding), "3");
    for (const other of [
      { ...binding, model: "WebdaDemo/PermTask" },
      { ...binding, query: "title = 'y'" },
      { ...binding, user: USER_A },
      { ...binding, user: "anonymous" }
    ]) {
      await assert.rejects(() => unsealContinuationToken(fresh, other), WebdaError.BadRequest);
    }
    const expired = await sealContinuationToken("3", binding, -1);
    await assert.rejects(() => unsealContinuationToken(expired, binding), WebdaError.BadRequest);
    // Any other ciphertext of the application is refused, even with the same fields
    const fields = { t: "3", m: binding.model, q: binding.query, u: binding.user };
    const untagged = await useCrypto().encrypt(fields, "webda-query-token");
    await assert.rejects(() => unsealContinuationToken(untagged, binding), WebdaError.BadRequest);
    const content = await useCrypto().decrypt(fresh, "webda-query-token");
    const elsewhere = await useCrypto().encrypt(content);
    await assert.rejects(() => unsealContinuationToken(elsewhere, binding), WebdaError.BadRequest);
  }

  @test
  async updateCannotSwapThePrimaryKey() {
    const a = await this.stored("task-a");
    const b = await this.stored("task-b");
    // B updates its own URL with A's key in the body
    const put = await this.request(USER_B, "PUT", "/perm/permTasks/task-b", { uuid: "task-a", title: "x" });
    assert.strictEqual(put.status, 400);
    const patch = await this.request(USER_B, "PATCH", "/perm/permTasks/task-b", { uuid: "task-a", title: "x" });
    assert.strictEqual(patch.status, 400);
    // A's URL with B's key in the body: the URL key wins, and B may not touch it
    const patch2 = await this.request(USER_B, "PATCH", "/perm/permTasks/task-a", { uuid: "task-b", title: "x2" });
    assert.ok(patch2.status >= 400, `status ${patch2.status}`);
    assert.deepStrictEqual(await this.stored("task-a"), a);
    assert.deepStrictEqual(await this.stored("task-b"), b);
    // The same key in the body is accepted
    const same = await this.request(USER_B, "PATCH", "/perm/permTasks/task-b", { uuid: "task-b", title: "ok" });
    assert.strictEqual(same.status, 200);
    assert.strictEqual((await this.stored("task-b")).title, "ok");
  }

  @test
  async underscoreAttributesCannotBeSetByClients() {
    await PermUser.create({ uuid: USER_A, displayName: "A" } as any);
    const roles = async () => {
      const u: any = await PermUser.ref(USER_A).get();
      return { roles: [...(u._roles ?? [])], groups: [...(u._groups ?? [])], name: u.displayName };
    };
    // A can update itself, but not grant itself roles or groups
    const patch = await this.request(USER_A, "PATCH", `/perm/permUsers/${USER_A}`, {
      displayName: "A2",
      _roles: ["admin"],
      _groups: ["admins"]
    });
    assert.strictEqual(patch.status, 200);
    assert.deepStrictEqual(await roles(), { roles: [], groups: [], name: "A2" });
    const put = await this.request(USER_A, "PUT", `/perm/permUsers/${USER_A}`, {
      uuid: USER_A,
      displayName: "A3",
      _roles: ["admin"],
      _groups: ["admins"]
    });
    assert.strictEqual(put.status, 200);
    assert.deepStrictEqual(await roles(), { roles: [], groups: [], name: "A3" });
    // A `_` name alone protects nothing: PermTask does not mark these attributes
    const created = await this.request(USER_A, "POST", "/perm/permTasks", {
      title: "t",
      _roles: ["admin"],
      _groups: ["admins"]
    });
    assert.strictEqual(created.status, 200);
    const c: any = await PermTask.ref(created.body.uuid).get();
    assert.deepStrictEqual([...c._roles], ["admin"]);
    assert.deepStrictEqual([...c._groups], ["admins"]);
  }

  @test
  async prefixesMeanNothing() {
    /**
     * Model marking one attribute `@readOnly` and one `@serverOnly`
     */
    class Marked {
      static Metadata = {
        Relations: {},
        Schemas: storedSchema({ stamp: { readOnly: true }, hash: { serverOnly: true } })
      };
    }
    assert.deepStrictEqual(
      sanitizeModelInput(Marked as any, {
        _color: "red",
        __secret: 1,
        name: "n",
        nested: { _k: 1, __k: 2 },
        stamp: "s",
        hash: "h"
      }),
      { _color: "red", __secret: 1, name: "n", nested: { _k: 1, __k: 2 } }
    );
    // OwnerModel protects its owner attribute
    assert.deepStrictEqual(sanitizeModelInput(PermTask as any, { _user: USER_B, title: "t" }), { title: "t" });
  }

  @test
  async nestedCreateChecksTheParent() {
    // B creates a child under A's private task
    const refused = await this.request(USER_B, "POST", "/perm/permTasks/task-a/permSubTasks", {
      uuid: "sub-b",
      label: "x"
    });
    assert.strictEqual(refused.status, 404);
    assert.strictEqual((await PermSubTask.query("")).results.length, 0, "nothing created");
    // Unknown parent
    const missing = await this.request(USER_A, "POST", "/perm/permTasks/nope/permSubTasks", { uuid: "sub-x" });
    assert.strictEqual(missing.status, 404);
    // Over a non-HTTP transport, the parent comes from the input
    const ctx = new SimpleOperationContext();
    await ctx.init();
    const session = new Session();
    session.login(USER_B, USER_B);
    ctx.setSession(session);
    ctx.setInput(Buffer.from(JSON.stringify({ uuid: "sub-b2", task: "task-a", label: "x" })));
    await assert.rejects(() => callOperation(ctx, "PermSubTask.Create"), WebdaError.NotFound);
    assert.strictEqual((await PermSubTask.query("")).results.length, 0, "nothing created");
    // The parent owner can
    const ok = await this.request(USER_A, "POST", "/perm/permTasks/task-a/permSubTasks", { label: "a" });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await PermSubTask.ref(ok.body.uuid).get()).task, "task-a");
    // Re-parenting to a parent the caller cannot read is refused too
    const b3 = await this.request(USER_B, "POST", "/perm/permTasks/task-b/permSubTasks", { label: "b" });
    assert.strictEqual(b3.status, 200);
    const move = await this.request(USER_B, "PATCH", `/perm/permTasks/task-b/permSubTasks/${b3.body.uuid}`, {
      task: "task-a"
    });
    assert.strictEqual(move.status, 404);
    assert.strictEqual((await PermSubTask.ref(b3.body.uuid).get()).task, "task-b");
  }

  @test
  async filteredPagesDoNotLeakHiddenMatches() {
    await AclDoc.create({
      uuid: "doc1",
      title: "secret-title",
      acl: [{ action: "get", type: "USER", principal: USER_A, allow: true }]
    } as any);
    await AclDoc.create({
      uuid: "doc2",
      title: "other",
      acl: [{ action: "get", type: "USER", principal: USER_A, allow: true }]
    } as any);
    const hit = await this.request(USER_B, "PUT", "/perm/aclDocs", { q: "title LIKE 'secret%' LIMIT 1" });
    const miss = await this.request(USER_B, "PUT", "/perm/aclDocs", { q: "title LIKE 'nope%' LIMIT 1" });
    assert.deepStrictEqual(hit.body, miss.body, "a query matching only hidden rows looks like one matching nothing");
    assert.strictEqual(hit.body.continuationToken, undefined);
  }

  @test
  async filteredPagesAreRefilled() {
    // Interleave rows B cannot read with rows B can read
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      await AclDoc.create({
        uuid: `r${i}`,
        title: `t${i}`,
        acl: [{ action: "get", type: "USER", principal: i % 2 ? USER_B : USER_A, allow: true }]
      } as any);
      if (i % 2) ids.push(`r${i}`);
    }
    const seen: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const q = token ? `LIMIT 2 OFFSET "${token}"` : "LIMIT 2";
      const res = await this.request(USER_B, "PUT", "/perm/aclDocs", { q });
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.results.length <= 2);
      if (res.body.continuationToken) {
        assert.ok(res.body.results.length > 0, "no token on an empty page");
      }
      seen.push(...res.body.results.map((r: any) => r.uuid));
      token = res.body.continuationToken;
    } while (token && ++pages < 10);
    assert.deepStrictEqual(seen.sort(), ids);
    // The first page is full despite the hidden rows
    const first = await this.request(USER_B, "PUT", "/perm/aclDocs", { q: "LIMIT 2" });
    assert.strictEqual(first.body.results.length, 2);
  }

  @test
  async usersCannotBeEnumerated() {
    await PermUser.create({ uuid: USER_A, displayName: "A" } as any);
    await PermUser.create({ uuid: USER_B, displayName: "B" } as any);
    const res = await this.request(USER_A, "PUT", "/perm/permUsers", { q: "" });
    assert.deepStrictEqual(
      res.body.results.map((r: any) => r.uuid),
      [USER_A]
    );
    assert.deepStrictEqual((await this.request(undefined, "PUT", "/perm/permUsers", { q: "" })).body.results, []);
    // Filtered in the store, with the id escaped
    const perm = PermUser.getPermissionQuery({ getCurrentUserId: () => "x' OR uuid != 'y" } as any);
    assert.ok(perm);
    assert.deepStrictEqual((await PermUser.query(perm.query)).results, []);
    assert.deepStrictEqual(
      (await PermUser.query(PermUser.getPermissionQuery({ getCurrentUserId: () => USER_B } as any).query)).results.map(
        r => r.uuid
      ),
      [USER_B]
    );
  }

  @test
  async throwingCanActRefusesOnlyItsRow() {
    const row = (uuid: string, canAct: any) => ({ uuid, canAct });
    const model: any = {
      prototype: { canAct: () => true },
      query: async () => ({
        results: [
          row("ok", async () => true),
          row("boom", async () => {
            throw new Error("db down");
          })
        ]
      })
    };
    const res = await queryModelWithPermissions(model, "", { getCurrentUserId: () => "u" } as any);
    assert.deepStrictEqual(
      res.results.map((r: any) => r.uuid),
      ["ok"]
    );
  }

  @test
  async totalIsCountedWithThePermissionQuery() {
    const ctx = (user?: string): any => ({ getCurrentUserId: () => user });
    // OwnerModel declares a complete permission query (partial: false): the rows it hides are not counted
    assert.deepStrictEqual(await countModelWithPermissions(PermTask, "", ctx(USER_B)), { value: 2, relation: "eq" });
    assert.deepStrictEqual(await countModelWithPermissions(PermTask, "", ctx()), { value: 1, relation: "eq" });
    assert.deepStrictEqual(await countModelWithPermissions(PermTask, "title = 'A private'", ctx(USER_B)), {
      value: 0,
      relation: "eq"
    });
    const res = await queryModelWithPermissions(PermTask, "LIMIT 1", ctx(USER_B), { count: true });
    assert.strictEqual(res.results.length, 1);
    assert.ok(res.continuationToken);
    assert.deepStrictEqual(res.total, { value: 2, relation: "eq" }, "the total ignores the LIMIT");
    // Without the option, no count runs and no total is returned
    const counts: any[] = [];
    const original = (PermTask as any).count;
    (PermTask as any).count = async (...args: any[]) => (counts.push(args), original.apply(PermTask, args));
    try {
      const plain = await queryModelWithPermissions(PermTask, "", ctx(USER_B));
      assert.ok(!("total" in plain));
      assert.strictEqual(counts.length, 0);
      // The count runs on the merged filter, without ORDER BY, LIMIT or OFFSET, capped at MAX_QUERY_COUNT
      await countModelWithPermissions(PermTask, "title = 'x' ORDER BY title ASC LIMIT 5", ctx(USER_B));
      assert.strictEqual(counts.length, 1);
      const [filter, params, options] = counts[0];
      assert.doesNotMatch(filter, /ORDER BY|LIMIT|OFFSET/);
      assert.match(filter, /title = ["']x["']/);
      assert.match(filter, new RegExp(USER_B));
      assert.strictEqual(params, undefined);
      assert.deepStrictEqual(options, { max: MAX_QUERY_COUNT });
    } finally {
      (PermTask as any).count = original;
    }
    // The client query is checked like a query
    await assert.rejects(
      () => countModelWithPermissions(PermTask, "__secret = 1", ctx(USER_B)),
      /Unknown field "__secret"/
    );
    await assert.rejects(() => countModelWithPermissions(PermTask, "DELETE", ctx(USER_B)), /DELETE statements/);
  }

  @test
  async totalIsOmittedWhenTheStoreCountWouldNotMatch() {
    const ctx: any = { getCurrentUserId: () => "u" };
    let counted = 0;
    /**
     * @param extra - model members
     * @returns a stub model returning one row and counting 42
     */
    const stub = (extra: any): any => ({
      prototype: { canAct: () => true },
      query: async () => ({ results: [{ uuid: "x", canAct: async () => true }] }),
      count: async () => (counted++, { value: 42, relation: "eq", native: true }),
      ...extra
    });
    const cases: [string, any][] = [
      ["partial: true", stub({ getPermissionQuery: () => ({ query: "a = 1", partial: true }) })],
      ["partial undefined", stub({ getPermissionQuery: () => ({ query: "a = 1" }) })],
      ["null permission query", stub({ getPermissionQuery: () => null })],
      ["no permission query", stub({})],
      ["no permission check", { ...stub({ getPermissionQuery: () => ({ query: "", partial: false }) }), prototype: {} }]
    ];
    for (const [name, model] of cases) {
      const res = await queryModelWithPermissions(model, "", ctx, { count: true });
      assert.ok(!("total" in res), name);
      assert.strictEqual(await countModelWithPermissions(model, "", ctx), undefined, name);
    }
    assert.strictEqual(counted, 0, "the store is never asked");
    // A complete permission query: the total is returned, without the native flag
    const full = stub({ getPermissionQuery: () => ({ query: "a = 1", partial: false }) });
    assert.deepStrictEqual((await queryModelWithPermissions(full, "", ctx, { count: true })).total, {
      value: 42,
      relation: "eq"
    });
    // A store refusing the in-memory fallback (deny): no total, no error
    const denied = stub({
      getPermissionQuery: () => ({ query: "", partial: false }),
      count: async () => {
        throw new AggregationError("AGGREGATION_NOT_NATIVE", "Count on X runs in memory");
      }
    });
    const res = await queryModelWithPermissions(denied, "", ctx, { count: true });
    assert.strictEqual(res.results.length, 1);
    assert.ok(!("total" in res));
    // Any other error is not hidden
    const broken = stub({
      getPermissionQuery: () => ({ query: "", partial: false }),
      count: async () => {
        throw new Error("db down");
      }
    });
    await assert.rejects(() => queryModelWithPermissions(broken, "", ctx, { count: true }), /db down/);
  }

  @test
  async totalIsOmittedWhenCanActIsOverriddenBelowThePermissionQuery() {
    const ctx: any = { getCurrentUserId: () => USER_B };
    /**
     * Inherits the complete permission query of OwnerModel but refuses more rows: the filter no longer decides
     */
    class Stricter extends PermTask {
      async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
        return action === "get" && this.title === "secret" ? "hidden" : super.canAct(context, action);
      }
    }
    Stricter.registerSerializer();
    registerRepository(Stricter, new MemoryRepository(Stricter, ["uuid"]));
    assert.strictEqual(Stricter.getPermissionQuery(ctx)?.partial, false);
    assert.strictEqual(await countModelWithPermissions(Stricter, "", ctx), undefined);
    // Re-declaring the permission query takes the new canAct into account
    class Restated extends Stricter {
      static getPermissionQuery(context: IOperationContext) {
        return { query: `(${super.getPermissionQuery(context).query}) AND title != 'secret'`, partial: false };
      }
    }
    Restated.registerSerializer();
    registerRepository(Restated, new MemoryRepository(Restated, ["uuid"]));
    await Restated.create({ uuid: "r1", title: "secret", _user: USER_B } as any);
    await Restated.create({ uuid: "r2", title: "open", _user: USER_B } as any);
    assert.deepStrictEqual(await countModelWithPermissions(Restated, "", ctx), { value: 1, relation: "eq" });
    // A subclass whose rows are reached through the model, with its own canAct below the permission query
    class Base {
      static Metadata: any = { Subclasses: [] };
      static getPermissionQuery() {
        return { query: "", partial: false };
      }
      static async count() {
        return { value: 2, relation: "eq", native: true };
      }
      canAct() {
        return true;
      }
    }
    class Child extends Base {
      canAct() {
        return false;
      }
    }
    assert.deepStrictEqual(await countModelWithPermissions(Base, "", ctx), { value: 2, relation: "eq" });
    Base.Metadata.Subclasses.push(Child);
    assert.strictEqual(await countModelWithPermissions(Base, "", ctx), undefined);
  }

  @test
  async totalRunsConcurrentlyWithTheFirstPage() {
    let queried!: () => void;
    const queryCalled = new Promise<void>(resolve => (queried = resolve));
    let counting!: () => void;
    const countCalled = new Promise<void>(resolve => (counting = resolve));
    const model: any = {
      prototype: { canAct: () => true },
      getPermissionQuery: () => ({ query: "", partial: false }),
      // Each side only resolves once the other one was called: run in sequence, they would never resolve
      query: async () => {
        queried();
        await countCalled;
        return { results: [{ uuid: "x", canAct: async () => true }] };
      },
      count: async () => {
        counting();
        await queryCalled;
        return { value: 7, relation: "gte", native: true };
      }
    };
    const res = await queryModelWithPermissions(model, "", { getCurrentUserId: () => "u" } as any, { count: true });
    assert.deepStrictEqual(res.total, { value: 7, relation: "gte" });
  }

  @test
  async totalThroughRest() {
    // PUT { q, count: true }
    const put = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "LIMIT 1", count: true });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    assert.strictEqual(put.body.results.length, 1);
    assert.deepStrictEqual(put.body.total, { value: 2, relation: "eq" });
    // No count: no total
    const plain = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "", count: false });
    assert.strictEqual(plain.status, 200);
    assert.ok(!("total" in plain.body));
    assert.ok(!("total" in (await this.request(USER_B, "PUT", "/perm/permTasks", { q: "" })).body));
    // An invalid count type is a client error
    for (const count of ["yes", 1, "true", {}]) {
      const bad = await this.request(USER_B, "PUT", "/perm/permTasks", { q: "", count });
      assert.strictEqual(bad.status, 400, JSON.stringify(count));
    }
    // No complete permission query: no total, no error
    const notes = await this.request(USER_A, "PUT", "/perm/publicNotes", { q: "", count: true });
    assert.strictEqual(notes.status, 200);
    assert.ok(!("total" in notes.body));
  }

  @test
  async totalThroughRestGet() {
    const transport = new RESTOperationsTransport(
      "PermGetTransport",
      new RESTOperationsTransportParameters().load({ url: "/permget/", exposeOpenAPI: false, queryMethod: "GET" })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
    for (const value of ["true", "1"]) {
      const res = await this.request(USER_B, "GET", `/permget/permTasks?q=LIMIT%201&count=${value}`);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.results.length, 1);
      assert.deepStrictEqual(res.body.total, { value: 2, relation: "eq" }, value);
    }
    for (const value of ["false", "0"]) {
      const res = await this.request(USER_B, "GET", `/permget/permTasks?q=&count=${value}`);
      assert.strictEqual(res.status, 200);
      assert.ok(!("total" in res.body), value);
    }
    assert.ok(!("total" in (await this.request(USER_B, "GET", "/permget/permTasks?q=")).body));
    assert.strictEqual((await this.request(USER_B, "GET", "/permget/permTasks?count=maybe")).status, 400);
    // OpenAPI documents the parameter and the total
    const routes: any = useRouter().getRoutes();
    // The query route of a model, among the routes sharing its URL
    const openapi = (prefix: string, method: string) =>
      Object.entries(routes)
        .filter(([url]) => url.startsWith(`${prefix}permTasks{?`) || url === `${prefix}permTasks`)
        .flatMap(([, infos]: [string, any]) => infos)
        .find((info: any) => info.openapi?.[method]?.operationId === "PermTasks.Query").openapi[method];
    const get = openapi("/permget/", "get");
    assert.ok(get.parameters.find((p: any) => p.name === "count" && p.in === "query" && p.schema.type === "boolean"));
    const total = get.responses["200"].content["application/json"].schema.properties.total;
    assert.deepStrictEqual(total.properties.relation, { type: "string", enum: ["eq", "gte"] });
    const put: any = openapi("/perm/", "put");
    assert.strictEqual(put.requestBody.content["application/json"].schema.properties.count.type, "boolean");
    assert.ok(put.responses["200"].content["application/json"].schema.properties.total);
  }

  @test
  async queryResultSchemaDocumentsTheTotal() {
    const schema: any = useApplication<Application>().getSchema("WebdaDemo/PermTask.queryResult");
    assert.deepStrictEqual(schema.properties.total, {
      type: "object",
      properties: { value: { type: "integer" }, relation: { type: "string", enum: ["eq", "gte"] } },
      required: ["value", "relation"]
    });
    const search: any = useApplication<Application>().getSchema("searchRequest");
    assert.deepStrictEqual(search.properties.count, { type: "boolean" });
    // The field list is documented on the query input and on the results
    assert.match(search.properties.query.description, /SELECT f1, f2\.g WHERE/);
    assert.match(schema.properties.results.description, /partial when the query has a field list/);
  }

  @test
  async permissionHelpersWithoutObjectClassOrReason() {
    const ctx = { getCurrentUserId: () => "u" } as any;
    // A static check failing with an error that is not a refusal: still a refusal
    class BrokenStatic extends UuidModel {
      static async canAct(): Promise<boolean> {
        throw new Error("db down");
      }
    }
    await assert.rejects(() => checkStaticModelPermission(BrokenStatic, ctx, "rebuild"), WebdaError.Forbidden);
    // A thrown value that is not an Error carries no reason
    class ThrowsAValue extends UuidModel {
      static async canAct(): Promise<boolean> {
        throw "nope";
      }
    }
    await assert.rejects(
      () => checkStaticModelPermission(ThrowsAValue, ctx, "rebuild"),
      (err: any) => err instanceof WebdaError.Forbidden && err.message === "Action rebuild not allowed"
    );
    // Neither object nor model: the base check denies
    await assert.rejects(() => checkStaticModelPermission(undefined, ctx, "rebuild"), WebdaError.Forbidden);
    await assert.rejects(() => checkModelPermission(undefined, ctx, "create", OpenNote), WebdaError.Forbidden);
    // Without client query, the permission query is the query
    assert.strictEqual(mergePermissionQuery(undefined as any, { query: "team = 'a'" } as any), 'team = "a"');
  }

  @test
  async queryOfAStoreWithoutResultsAndAModelWithoutIdentifier() {
    const ctx: any = { getCurrentUserId: () => "u" };
    // A store answering no results at all
    const bare: any = { prototype: { canAct: () => true }, query: async () => ({}) };
    assert.deepStrictEqual(await queryModelWithPermissions(bare, "", ctx), {
      results: [],
      continuationToken: undefined
    });
    // One readable row per page: once the refill is bounded, the token is kept since rows were returned
    let pages = 0;
    const slow: any = {
      name: "SlowModel",
      Metadata: {},
      prototype: { canAct: () => true },
      query: async () => ({
        results: [{ uuid: `r${++pages}`, canAct: async () => true }],
        continuationToken: `t${pages}`
      })
    };
    const res = await queryModelWithPermissions(slow, "LIMIT 1000", ctx);
    assert.strictEqual(res.results.length, MAX_REFILL_PAGES);
    assert.ok(res.continuationToken);
    // The token is bound to the class name of a model without identifier
    assert.strictEqual(
      await unsealContinuationToken(res.continuationToken!, { model: "SlowModel", query: "", user: "u" }),
      `t${MAX_REFILL_PAGES}`
    );
    // And to a constant for an anonymous class
    const anonymous: any = { ...slow, name: undefined };
    const other = await queryModelWithPermissions(anonymous, "LIMIT 1000", ctx);
    assert.ok(await unsealContinuationToken(other.continuationToken!, { model: "model", query: "", user: "u" }));
  }

  @test
  async parentChecksOnAnObjectWithoutParent() {
    const service: any = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const events: any[] = [];
    service.on("Store.WebNotFound", (evt: any) => events.push(evt));
    const ctx = new SimpleOperationContext();
    await ctx.init();
    const session = new Session();
    session.login(USER_B, USER_B);
    ctx.setSession(session);
    // An orphan moved under a parent the caller cannot read
    await assert.rejects(
      () => service.checkReparent(PermSubTask, new PermSubTask(), { task: "task-a" }, ctx),
      WebdaError.NotFound
    );
    assert.deepStrictEqual(
      events.map(e => e.uuid),
      ["task-a"]
    );
    // A composite parent key is reported as JSON
    await assert.rejects(() => service.checkParent(PermSubTask, { a: 1 }, ctx), WebdaError.NotFound);
    assert.strictEqual(events[1].uuid, JSON.stringify({ a: 1 }));
    // Its own parent: nothing to check
    await service.checkReparent(
      PermSubTask,
      new PermSubTask().load({ task: "task-a" } as any),
      { task: "task-a" },
      ctx
    );
    assert.strictEqual(events.length, 2);
    // Non-not-found errors rethrow without emitting Store.WebNotFound
    const taskRepo = PermTask.getRepository();
    const origGet = taskRepo.get.bind(taskRepo);
    taskRepo.get = async () =>
      ({
        isDeleted() {
          throw new Error("boom");
        }
      }) as any;
    try {
      await assert.rejects(() => service.checkParent(PermSubTask, "task-a", ctx), /boom/);
    } finally {
      taskRepo.get = origGet;
    }
    assert.strictEqual(events.length, 2);
  }
}
