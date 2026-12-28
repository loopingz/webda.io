import { suite, test } from "@webda/test";
import { MemoryRepository, registerRepository } from "@webda/models";
import * as assert from "assert";
import * as sinon from "sinon";
import { useModel } from "../application/hooks.js";
import { runWithContext } from "../contexts/execution.js";
import { HttpContext, type HttpMethodType } from "../contexts/httpcontext.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { useModelMetadata, useService } from "../core/hooks.js";
import { callOperation } from "../core/operations.js";
import * as WebdaError from "../errors/errors.js";
import {
  checkModelReparent,
  checkParentPresence,
  getParentKey,
  isParentPath,
  isParentRequired,
  isUnderParents
} from "../models/permissions.js";
import { WebdaApplicationTest } from "../test/index.js";
import { useRouter } from "./hooks.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "./restoperationstransport.service.js";

/** Url prefix of the routes of this suite */
const PREFIX = "/nr";

/** Keys of the companies, users and computers, and one of nothing */
const [c1, c2, u1, u2, m1, m2, none] = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);

/** The object under its real parent, the paths of the same object under others */
const REAL = `${PREFIX}/companies/${c1}/users/${u1}`;
const OTHERS = [c2, none].map(id => `${PREFIX}/companies/${id}/users/${u1}`);

/**
 * Nested routes of the sample application: Company > User > Computer
 */
@suite
class NestedRoutesTest extends WebdaApplicationTest {
  /** Models of the sample application */
  models: Record<string, any> = {};

  /** @returns the sample application */
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  /** Register the routes, and two companies with their users and computers */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    const transport = new RESTOperationsTransport(
      "NestedRoutes",
      new RESTOperationsTransportParameters().load({ url: `${PREFIX}/`, exposeOpenAPI: false })
    );
    this.registerService(transport);
    transport.resolve();
    await transport.init();
    for (const name of ["Company", "User", "Computer"]) {
      this.models[name] = useModel<any>(`WebdaDemo/${name}`);
      registerRepository(this.models[name], new MemoryRepository(this.models[name], ["uuid"]));
    }
    const { Company, User, Computer } = this.models;
    for (const [company, user, computer, name] of [
      [c1, u1, m1, "one"],
      [c2, u2, m2, "two"]
    ]) {
      await Company.create({ uuid: company, name });
      await User.create({ uuid: user, name, company });
      await Computer.create({ uuid: computer, name, _user: user });
    }
  }

  /** Remove the stubs of the test */
  async afterEach(): Promise<void> {
    sinon.restore();
    await super.afterEach();
  }

  /**
   * Send a request to the router
   * @param method - http method
   * @param url - path
   * @param body - body
   * @param userId - logged-in user
   * @returns the status, 200 for any success, and the body or the message of the error
   */
  async send(method: HttpMethodType, url: string, body?: any, userId?: string): Promise<{ status: number; body: any }> {
    const http = new HttpContext("test.webda.io", method, url, "http", 80, {});
    if (body !== undefined) http.setBody(body);
    http.setClientIp("127.0.0.1");
    const ctx = new WebContext(http);
    ctx.newSession();
    if (userId) ctx.getSession().login(userId, userId);
    try {
      await runWithContext(ctx, () => useRouter().execute(ctx));
    } catch (err: any) {
      return { status: err.getResponseCode?.() ?? 500, body: err.message };
    }
    const res = <string>ctx.getResponseBody();
    return { status: ctx.statusCode >= 400 ? ctx.statusCode : 200, body: res ? JSON.parse(res) : undefined };
  }

  /**
   * Call an operation as the other transports do, without URL
   * @param id - the operation
   * @param input - its input
   * @returns its output
   */
  async operation(id: string, input: any): Promise<any> {
    const ctx = new SimpleOperationContext();
    await ctx.init();
    ctx.setInput(Buffer.from(JSON.stringify(input)));
    await runWithContext(ctx, () => callOperation(ctx, id));
    const output = ctx.getOutput();
    return output ? JSON.parse(output) : undefined;
  }

  @test
  async itemUnderItsParentOnly() {
    const missing = await this.send("GET", `${PREFIX}/companies/${c1}/users/${none}`);
    assert.strictEqual(missing.status, 404);
    for (const url of OTHERS) {
      for (const [method, body] of [
        ["GET"],
        ["PUT", { name: "changed", company: c1 }],
        ["PATCH", { name: "changed" }],
        ["DELETE"]
      ] as [HttpMethodType, any][]) {
        assert.deepStrictEqual(await this.send(method, url, body), missing, `${method} ${url}`);
      }
    }
    const stored = await this.models.User.ref(u1).get();
    assert.strictEqual(stored.name, "one");
    assert.strictEqual((await this.send("GET", REAL)).body.name, "one");
    assert.strictEqual((await this.send("PATCH", REAL, { name: "patched" })).body.name, "patched");
    assert.strictEqual((await this.send("PUT", REAL, { name: "updated", company: c1 })).body.name, "updated");
    assert.strictEqual((await this.send("DELETE", REAL)).status, 200);
  }

  @test
  async mismatchIsReportedLikeAMissingObject() {
    const seen: string[] = [];
    const domain = useService("DomainService" as any) as any;
    const listener = (evt: any) => {
      seen.push(evt.uuid);
    };
    domain.on("Store.WebNotFound", listener);
    try {
      await this.send("GET", OTHERS[0]);
    } finally {
      domain.off("Store.WebNotFound", listener);
    }
    assert.deepStrictEqual(seen, [u1]);
  }

  @test
  async childStaysReadableUnderAnUnreadableParent() {
    sinon.stub(this.models.Company.prototype, "canAct").resolves("Not yours");
    assert.strictEqual((await this.send("GET", REAL)).status, 200);
    assert.strictEqual((await this.send("POST", `${PREFIX}/companies/${c1}/users`, { name: "new" })).status, 404);
  }

  @test
  async everyParentOfTheUrlIsCompared() {
    const read = (path: string) => this.send("GET", `${PREFIX}/companies/${path}`, undefined, u1);
    assert.strictEqual((await read(`${c1}/users/${u1}/computers/${m1}`)).status, 200);
    for (const path of [`${c2}/users/${u1}`, `${c1}/users/${u2}`, `${c1}/users/${none}`]) {
      assert.strictEqual((await read(`${path}/computers/${m1}`)).status, 404, path);
    }
    const list = async (path: string) => {
      const res = await this.send("PUT", `${PREFIX}/companies/${path}/computers`, { q: "" }, u1);
      assert.strictEqual(res.status, 200, path);
      return res.body.results.map((computer: any) => computer.uuid);
    };
    assert.deepStrictEqual(await list(`${c1}/users/${u1}`), [m1]);
    assert.deepStrictEqual(await list(`${c2}/users/${u1}`), []);
    assert.deepStrictEqual(await list(`${c1}/users/${none}`), []);
    const create = (path: string) => this.send("POST", `${PREFIX}/companies/${path}/computers`, { name: "new" }, u1);
    assert.strictEqual((await create(`${c2}/users/${u1}`)).status, 404);
    // The link to the user is not an input a client can send: only the URL gives it
    assert.strictEqual((await create(`${c1}/users/${u1}`)).body._user, u1);
  }

  @test
  async deletedParentBreaksTheChain() {
    const { User, Computer } = this.models;
    const computer = await Computer.ref(m1).get();
    assert.strictEqual(await isUnderParents(Computer, computer, [c1, u1]), true);
    sinon.stub(User.prototype, "isDeleted").returns(true);
    assert.strictEqual(await isUnderParents(Computer, computer, [c1, u1]), false);
    assert.strictEqual(await isUnderParents(Computer, computer, []), true);
    assert.strictEqual(await isParentPath(Computer, [u1]), true);
  }

  @test
  async actionUnderItsParentOnly() {
    const Project = useModel<any>("WebdaDemo/SubSubProject");
    registerRepository(Project, new MemoryRepository(Project, ["uuid"]));
    await Project.create({ uuid: m1, name: "project", company: c1 });
    const action = sinon.stub(Project.prototype, "action");
    const run = (company: string) =>
      this.send("PUT", `${PREFIX}/companies/${company}/subSubProjects/${m1}/action`, { param: "x" });
    assert.strictEqual((await run(c2)).status, 404);
    assert.ok(action.notCalled);
    assert.strictEqual((await run(c1)).status, 200);
    assert.ok(action.calledOnce);
  }

  @test
  async createWithoutParentIsRefused() {
    const count = async () => (await this.models.User.query("")).results.length;
    const before = await count();
    await assert.rejects(
      () => this.operation("User.Create", { name: "orphan" }),
      (err: any) => err instanceof WebdaError.BadRequest && /"company" is required/.test(err.message)
    );
    await assert.rejects(() => this.operation("User.Create", { name: "orphan", company: "" }), WebdaError.BadRequest);
    await assert.rejects(() => this.operation("User.Create", { name: "o", company: none }), WebdaError.NotFound);
    assert.strictEqual(await count(), before);
    assert.strictEqual((await this.operation("User.Create", { name: "child", company: c1 })).company, c1);
  }

  @test
  async refusedCreateDoesNotNameTheParent() {
    sinon.stub(this.models.User.prototype, "canAct").resolves("Never");
    await assert.rejects(() => this.operation("User.Create", { name: "orphan" }), WebdaError.Forbidden);
  }

  @test
  async createFromTheUrlAlone() {
    const url = `${PREFIX}/companies/${c1}/users`;
    assert.strictEqual((await this.send("POST", url)).body.company, c1);
    assert.strictEqual((await this.send("POST", url, ["not", "an", "object"])).status, 400);
    assert.strictEqual((await this.send("POST", url, { name: "elsewhere", company: c2 })).body.company, c1);
  }

  @test
  async parentSetByTheServerIsAccepted() {
    this.models.User.prototype.prepareCreate = function prepareCreate() {
      this.company = c2;
    };
    try {
      assert.strictEqual((await this.operation("User.Create", { name: "set by the server" })).company, c2);
    } finally {
      delete this.models.User.prototype.prepareCreate;
    }
  }

  @test
  async updateCannotRemoveTheParent() {
    for (const method of ["PATCH", "PUT"] as HttpMethodType[]) {
      assert.strictEqual((await this.send(method, REAL, { name: "x", company: "" })).status, 400, method);
    }
    assert.strictEqual(getParentKey(this.models.User, await this.models.User.ref(u1).get()), c1);
    assert.strictEqual((await this.send("PATCH", REAL, { company: none })).status, 404);
    assert.strictEqual((await this.send("PATCH", REAL, { company: c2 })).body.company, c2);
    assert.strictEqual((await this.send("GET", REAL)).status, 404);
    assert.strictEqual((await this.send("GET", OTHERS[0])).status, 200);
  }

  @test
  async optionalParent() {
    const { User } = this.models;
    const context: any = {};
    assert.strictEqual(isParentRequired(User), true);
    assert.strictEqual(isParentRequired(this.models.Company), false);
    const stored = (useModelMetadata(User) as any).Schemas.Stored;
    const required = stored.required;
    stored.required = required.filter((name: string) => name !== "company");
    try {
      checkParentPresence(User, {});
      await checkModelReparent(User, { company: c1 }, { company: "" }, context);
      await checkModelReparent(User, { company: c1 }, { company: null }, context);
    } finally {
      stored.required = required;
    }
    await assert.rejects(() => checkModelReparent(User, {}, { company: null }, context), WebdaError.BadRequest);
  }

  @test
  parentKeys() {
    const { User, Company } = this.models;
    assert.strictEqual(getParentKey(Company, { company: c1 }), undefined);
    assert.strictEqual(getParentKey(User, undefined), undefined);
    assert.strictEqual(getParentKey(User, { company: "" }), undefined);
    assert.strictEqual(getParentKey(User, { company: c1 }), c1);
    assert.strictEqual(getParentKey(User, { company: { uuid: c1 } }), c1);
    const unset = {
      getPrimaryKey: () => {
        throw new Error("Relation key is not initialized");
      }
    };
    assert.strictEqual(getParentKey(User, { company: unset }), undefined);
  }
}
