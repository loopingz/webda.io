import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getStartReads, WebdaApplicationTest, withUncheckedOutputs } from "../test/index.js";
import bcrypt from "bcryptjs";
import {
  DomainServiceParameters,
  DomainService,
  copyClientInput,
  sanitizeModelInput,
  prepareCreateInput
} from "./domainservice.service.js";
import { getReadOnlyAttributes, getServerOnlyAttributes } from "../models/visibility.js";
import { registerLoginMfa } from "../models/mfa.model.js";
import { Restrict } from "../models/restrict.js";
import { callOperation, canCallOperation, listOperations } from "../core/operations.js";
import { OperationContext } from "../contexts/operationcontext.js";
import * as WebdaError from "../errors/errors.js";
import { ROUTE_PARENTS } from "../models/permissions.js";
import { useApplication, useModel } from "../application/hooks.js";
import { isForUpdate, MemoryRepository, registerRepository, UnknownStoredTypeError } from "@webda/models";
import type { UuidModel } from "@webda/models";
import { runWithContext } from "../contexts/execution.js";
import { useDynamicService, useModelMetadata } from "../core/hooks.js";
import { Ident } from "../models/ident.model.js";
import { RefreshToken } from "../models/refreshtoken.model.js";
import { useInstanceStorage } from "../core/instancestorage.js";

/**
 * Fake operation context that allows setting custom input for testing
 */
class FakeOpContext extends OperationContext {
  input: string = "";
  setInput(input: string) {
    this.input = input;
  }

  async getRawInputAsString(
    _limit: number = 1024 * 1024 * 10,
    _timeout: number = 60000,
    _encoding?: string
  ): Promise<string> {
    return this.input;
  }

  async getRawInput(_limit: number = 1024 * 1024 * 10, _timeout: number = 60000): Promise<Buffer> {
    return Buffer.from(this.input);
  }
}

@suite
class DomainServiceTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    // Remove beans
    core.getBeans = () => {};
    core.registerBeans = () => {};
    return core;
  }

  @test
  theOperationsAreRegisteredWithTheParametersOfTheStart() {
    assert.deepStrictEqual(getStartReads("DomainService"), ["models", "operationNaming", "operations", "queryMethod"]);
  }

  @test
  async operations() {
    const operations = listOperations();
    assert.deepStrictEqual(Object.keys(operations).sort(), [
      "AbstractProject.Delete",
      "AbstractProject.Get",
      "AbstractProject.Patch",
      "AbstractProject.Update",
      "AbstractProjects.Query",
      "AnotherSubProject.Create",
      "AnotherSubProject.Delete",
      "AnotherSubProject.Get",
      "AnotherSubProject.Patch",
      "AnotherSubProject.Update",
      "AnotherSubProjects.Query",
      "Brand.Create",
      "Brand.Delete",
      "Brand.Get",
      "Brand.Patch",
      "Brand.Update",
      "Brands.Query",
      "Classroom.Create",
      "Classroom.Delete",
      "Classroom.Get",
      "Classroom.Patch",
      "Classroom.Rename",
      "Classroom.Test",
      "Classroom.Update",
      "Classrooms.Query",
      "Companies.Query",
      "Company.Create",
      "Company.Delete",
      "Company.Get",
      "Company.Patch",
      "Company.Update",
      "Computer.Create",
      "Computer.Delete",
      "Computer.Get",
      "Computer.Patch",
      "Computer.Update",
      "ComputerScreen.Create",
      "ComputerScreen.Delete",
      "ComputerScreen.Get",
      "ComputerScreen.Patch",
      "ComputerScreen.Update",
      "ComputerScreens.Query",
      "Computers.Query",
      "Contact.Avatar.Attach",
      "Contact.Avatar.AttachChallenge",
      "Contact.Avatar.Complete",
      "Contact.Avatar.Delete",
      "Contact.Avatar.Download",
      "Contact.Avatar.DownloadUrl",
      "Contact.Avatar.SetMetadata",
      "Contact.Create",
      "Contact.Delete",
      "Contact.Get",
      "Contact.Patch",
      "Contact.Photos.Attach",
      "Contact.Photos.AttachChallenge",
      "Contact.Photos.Complete",
      "Contact.Photos.DeleteAt",
      "Contact.Photos.Get",
      "Contact.Photos.GetUrl",
      "Contact.Photos.SetMetadata",
      "Contact.Update",
      "Contacts.Query",
      "Course.Create",
      "Course.Delete",
      "Course.Get",
      "Course.Patch",
      "Course.Update",
      "Courses.Query",
      "Hardware.Create",
      "Hardware.Delete",
      "Hardware.Get",
      "Hardware.GlobalAction",
      "Hardware.Patch",
      "Hardware.Update",
      "Hardwares.Query",
      "Note.Content.Set",
      "Note.Create",
      "Note.Delete",
      "Note.Get",
      "Note.Patch",
      "Note.Update",
      "Notes.Query",
      "Project.Create",
      "Project.Delete",
      "Project.Get",
      "Project.Patch",
      "Project.Update",
      "Projects.Query",
      "Student.Create",
      "Student.Delete",
      "Student.Get",
      "Student.Patch",
      "Student.Update",
      "Students.Query",
      "SubProject.Create",
      "SubProject.Delete",
      "SubProject.Get",
      "SubProject.Patch",
      "SubProject.Update",
      "SubProjects.Query",
      "SubSubProject.Action",
      "SubSubProject.Action2",
      "SubSubProject.Action3",
      "SubSubProject.Action4",
      "SubSubProject.Create",
      "SubSubProject.Delete",
      "SubSubProject.Get",
      "SubSubProject.Patch",
      "SubSubProject.Update",
      "SubSubProjects.Query",
      "Teacher.Create",
      "Teacher.Delete",
      "Teacher.Get",
      "Teacher.Patch",
      "Teacher.Update",
      "Teachers.Query",
      "User.Create",
      "User.Delete",
      "User.Get",
      "User.Images.Attach",
      "User.Images.AttachChallenge",
      "User.Images.Complete",
      "User.Images.DeleteAt",
      "User.Images.Get",
      "User.Images.GetUrl",
      "User.Images.SetMetadata",
      "User.Keys.GetEscrow",
      "User.Keys.GetKeyring",
      "User.Keys.RegisterDevice",
      "User.Keys.RemoveEscrow",
      "User.Keys.RevokeDevice",
      "User.Keys.Rotate",
      "User.Keys.SetEscrow",
      "User.Keys.Setup",
      "User.Mfa.Challenge",
      "User.Mfa.Confirm",
      "User.Mfa.Disable",
      "User.Mfa.Enroll",
      "User.Mfa.Recover",
      "User.Mfa.RecoveryCodes",
      "User.Mfa.Verify",
      "User.Password.Change",
      "User.Patch",
      "User.ProfilePicture.Attach",
      "User.ProfilePicture.AttachChallenge",
      "User.ProfilePicture.Complete",
      "User.ProfilePicture.Delete",
      "User.ProfilePicture.Download",
      "User.ProfilePicture.DownloadUrl",
      "User.ProfilePicture.SetMetadata",
      "User.Update",
      "Users.Query"
    ]);

    // Verify enriched metadata fields
    const userCreate = operations["User.Create"];
    assert.strictEqual(userCreate.summary, "Create a new User");
    assert.deepStrictEqual(userCreate.tags, ["User"]);
    assert.deepStrictEqual(userCreate.rest, { method: "post", path: "" });

    const userGet = operations["User.Get"];
    assert.strictEqual(userGet.summary, "Retrieve a User");
    assert.deepStrictEqual(userGet.rest, { method: "get", path: "{uuid}" });

    const userDelete = operations["User.Delete"];
    assert.deepStrictEqual(userDelete.rest, { method: "delete", path: "{uuid}" });

    const usersQuery = operations["Users.Query"];
    assert.deepStrictEqual(usersQuery.rest, { method: "put", path: "" });
    assert.deepStrictEqual(usersQuery.tags, ["User"]);

    const userPatch = operations["User.Patch"];
    assert.deepStrictEqual(userPatch.rest, { method: "patch", path: "{uuid}" });

    // Verify custom action metadata
    const classroomTest = operations["Classroom.Test"];
    assert.ok(classroomTest);
    assert.deepStrictEqual(classroomTest.tags, ["Classroom"]);
    assert.ok(classroomTest.summary.includes("Classroom"));

    const hwGlobal = operations["Hardware.GlobalAction"];
    assert.ok(hwGlobal);
    assert.deepStrictEqual(hwGlobal.tags, ["Hardware"]);
    assert.ok(hwGlobal.rest);
  }

  @test
  async authModelSubclassesAreInternal() {
    const app: any = useApplication();
    const models = app.getModels();
    const created: string[] = [];
    // Application subclasses of the auth models, final in the application namespace
    for (const [name, parent] of [
      ["CustomIdent", Ident],
      ["CustomRefreshToken", RefreshToken]
    ] as const) {
      const Sub: any = class extends (parent as any) {};
      Sub.Metadata = { ...((parent as any).Metadata ?? {}), Identifier: `WebdaDemo/${name}`, ShortName: name };
      if (!(parent as any).Metadata) {
        (parent as any).Metadata = { Identifier: `Webda/${name.replace("Custom", "")}` };
        created.push(name);
      }
      Sub.Metadata.Actions ??= {};
      Sub.Metadata.Plural = `${name}s`;
      models[`WebdaDemo/${name}`] = Sub;
    }
    try {
      assert.ok(app.isFinalModel("WebdaDemo/CustomIdent"));
      this.registerService(new DomainService("internalCheck", new DomainServiceParameters().load({})), "internalCheck");
      useDynamicService<DomainService>("internalCheck").initOperations();
      let ops = Object.keys(listOperations());
      assert.ok(!ops.some(o => o.startsWith("CustomIdent.") || o.startsWith("CustomRefreshToken.")), ops.join(","));
      // An explicit listing opts in
      this.registerService(
        new DomainService("internalOptIn", new DomainServiceParameters().load({ models: ["WebdaDemo/CustomIdent"] })),
        "internalOptIn"
      );
      useDynamicService<DomainService>("internalOptIn").initOperations();
      ops = Object.keys(listOperations());
      assert.ok(ops.includes("CustomIdent.Update"));
    } finally {
      delete models["WebdaDemo/CustomIdent"];
      delete models["WebdaDemo/CustomRefreshToken"];
    }
  }

  @test async deleteAsyncHttp() {
    const Contact = useModel<UuidModel & { firstName: string }>("Contact");
    // Register a MemoryRepository so Contact model operations work
    const repo = new MemoryRepository(Contact, ["uuid"]);
    registerRepository(Contact, repo);
    // Create then delete so the object no longer exists
    const uuid = "test-deleted-contact-uuid";
    await Contact.create({ uuid, firstName: "deleted" } as any);
    await repo.delete(uuid);
    const getCtx = new OperationContext();
    await getCtx.init();
    getCtx.setParameters({ uuid });
    await assert.rejects(() => callOperation(getCtx, "Contact.Get"), WebdaError.NotFound);
    const deleteCtx = new OperationContext();
    await deleteCtx.init();
    deleteCtx.setParameters({ uuid });
    await assert.rejects(() => callOperation(deleteCtx, "Contact.Delete"), WebdaError.NotFound);
  }

  @test
  async schemasRestoredInSecondApplication() {
    // Schemas stay registered process-wide when a previous Application ran: the
    // application's own map must still receive them.
    const schemas = useApplication().getSchemas();
    const names = ["WebdaDemo/Contact.primaryKey", "WebdaDemo/Contact.queryResult"].filter(n => schemas[n]);
    assert.ok(names.length > 0, "model schemas are registered by the DomainService");
    for (const n of names) {
      delete schemas[n];
    }
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    service.initOperations();
    for (const n of names) {
      assert.ok(schemas[n], `${n} is back in the application schema map`);
    }
    assert.ok(useApplication().getSchema(names[0])?.properties);
  }

  @test
  async parametersCov() {
    const params = new DomainServiceParameters().load({
      models: ["!User", "!Company"]
    });
    assert.ok(params.isIncluded("Plop"));
    assert.ok(!params.isIncluded("User"));
    assert.ok(!params.isIncluded("Company"));
    assert.ok(params.isIncluded("Plop2"));
    assert.ok(!params.isExcluded("Plop"));
    assert.ok(params.isExcluded("User"));
    assert.ok(params.isExcluded("Company"));
    assert.ok(!params.isExcluded("Plop2"));
  }

  /**
   * Helper to set up a Brand model with a MemoryRepository
   */
  private setupBrandRepo() {
    const Brand = useModel<UuidModel & { name: string }>("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);
    return { Brand, repo };
  }

  /**
   * Helper to set up all models needed for Classroom (which has relations)
   */
  private setupClassroomRepos() {
    const Classroom = useModel<UuidModel>("Classroom");
    const Course = useModel<UuidModel>("Course");
    const Hardware = useModel<UuidModel>("Hardware");
    const Brand = useModel<UuidModel>("Brand");
    const Student = useModel<UuidModel>("Student");
    const Teacher = useModel<UuidModel>("Teacher");
    registerRepository(Classroom, new MemoryRepository(Classroom, ["uuid"]));
    registerRepository(Course, new MemoryRepository(Course, ["uuid"]));
    registerRepository(Hardware, new MemoryRepository(Hardware, ["uuid"]));
    registerRepository(Brand, new MemoryRepository(Brand, ["uuid"]));
    registerRepository(Student, new MemoryRepository(Student, ["email"]));
    registerRepository(Teacher, new MemoryRepository(Teacher, ["uuid"]));
    return { Classroom, Course, Hardware };
  }

  @test
  async modelCreateWithInput() {
    const { Brand } = this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ name: "TestBrand" }));
    await callOperation(ctx, "Brand.Create");
    // Verify the output was written (Brand.Create returns the created model)
    const output = ctx.getOutput();
    assert.ok(output, "Output should have been written");
  }

  @test
  copyClientInputHelper() {
    // The name of a key means nothing: a copy keeps the `_` and `__` keys
    const input = { a: 1, __b: 2, c: { __d: 1, e: [{ _f: 1, g: 2 }, 3] }, h: null };
    const copy = copyClientInput(input);
    assert.deepStrictEqual(copy, input);
    assert.notStrictEqual(copy.c, input.c);
    assert.strictEqual(copyClientInput("x"), "x");
    // Prototype pollution vectors are dropped, at any depth
    const polluted = copyClientInput(
      JSON.parse('{"a":1,"constructor":{"x":1},"prototype":{"y":1},"n":{"__proto__":{"polluted":true},"ok":1}}')
    );
    assert.deepStrictEqual(polluted, { a: 1, n: { ok: 1 } });
    assert.strictEqual(({} as any).polluted, undefined);
    assert.strictEqual(Object.getPrototypeOf(polluted.n), Object.prototype);
    assert.strictEqual(copyClientInput(undefined), undefined);
  }

  /**
   * Run handlers against the sample-app User declared with a Behavior-typed `password` attribute
   * @param fn - the test body, given a runner executing a DomainService call in an operation context with a body
   */
  private async withPasswordBehavior(
    fn: (
      run: (body: any, call: (s: DomainService) => Promise<any>) => Promise<any>,
      User: any,
      uuid: string
    ) => Promise<void>
  ) {
    const User = useModel<any>("User");
    registerRepository(User, new MemoryRepository(User, ["uuid"]));
    const previous = User.Metadata;
    User.Metadata = Object.freeze({
      ...previous,
      Relations: { ...(previous.Relations || {}), behaviors: [{ attribute: "password", behavior: "Webda/Password" }] }
    });
    const uuid = "550e8400-e29b-41d4-a716-446655440077";
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const run = async (body: any, call: (s: DomainService) => Promise<any>) => {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setInput(JSON.stringify(body));
      ctx.setExtension("operationContext", { model: User });
      ctx.setParameters({ uuid });
      return runWithContext(ctx, () => call(service));
    };
    try {
      await User.create({
        uuid,
        displayName: "Orig",
        password: { __hash: await bcrypt.hash("original-pass", 4), changedAt: 1 }
      });
      await fn(run, User, uuid);
    } finally {
      User.Metadata = previous;
    }
  }

  /**
   * Assert the stored password is untouched
   * @param User - model class
   * @param uuid - user uuid
   * @returns the stored user
   */
  private async assertPasswordIntact(User: any, uuid: string) {
    const stored: any = await User.ref(uuid).get();
    assert.ok(await bcrypt.compare("original-pass", stored.password.__hash));
    assert.strictEqual(stored.password.changedAt, 1);
    return stored;
  }

  @test
  async behaviorAttributesNotClientWritablePatch() {
    await this.withPasswordBehavior(async (run, User, uuid) => {
      await run({ uuid, displayName: "Patched", password: { changedAt: 1, __hash: "h" } }, s => s.modelPatch());
      const stored = await this.assertPasswordIntact(User, uuid);
      assert.strictEqual(stored.displayName, "Patched");
    });
  }

  @test
  async behaviorAttributesNotClientWritableUpdate() {
    await this.withPasswordBehavior(async (run, User, uuid) => {
      // No password in the PUT
      let updated = await run({ uuid, displayName: "Put1" }, s => s.modelUpdate());
      assert.strictEqual(updated.displayName, "Put1");
      assert.ok(await bcrypt.compare("original-pass", updated.password.__hash));
      // Password in the PUT is ignored
      updated = await run({ uuid, displayName: "Put2", password: { changedAt: 1 } }, s => s.modelUpdate());
      assert.strictEqual(updated.displayName, "Put2");
      assert.ok(await bcrypt.compare("original-pass", updated.password.__hash));
      assert.strictEqual(updated.password.changedAt, 1);
      await this.assertPasswordIntact(User, uuid);
    });
  }

  @test
  async behaviorAttributesNotClientWritableCreate() {
    const Company = useModel<any>("WebdaDemo/Company");
    registerRepository(Company, new MemoryRepository(Company, ["uuid"]));
    await Company.create({ uuid: "company-1", name: "Company" });
    await this.withPasswordBehavior(async (run, User) => {
      const created = await run(
        { uuid: "created-1", displayName: "New", company: "company-1", password: { __hash: "x" } },
        s => s.modelCreate()
      );
      assert.strictEqual(created.displayName, "New");
      assert.strictEqual(created.password?.__hash, undefined);
      // UuidModel: the client uuid is ignored, the key is generated
      assert.notStrictEqual(created.uuid, "created-1");
      const stored: any = await User.ref(created.uuid).get();
      assert.strictEqual(stored.password?.__hash, undefined);
    });
  }

  @test
  async modelGetWithUuid() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440009";
    await Brand.create({ uuid, name: "GetBrand" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    await callOperation(ctx, "Brand.Get");
    const output = ctx.getOutput();
    assert.ok(output, "Output should have been written for Get");
    const parsed = JSON.parse(output);
    assert.strictEqual(parsed.uuid, uuid);
  }

  @test
  async modelUpdateWithUuidAndInput() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    await Brand.create({ uuid, name: "Before" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "After" }));
    await callOperation(ctx, "Brand.Update");
    const output = ctx.getOutput();
    assert.ok(output, "Output should have been written for Update");
  }

  @test
  async modelPatchWithUuidAndInput() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440001";
    await Brand.create({ uuid, name: "Original" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "Patched" }));
    await callOperation(ctx, "Brand.Patch");
    const output = ctx.getOutput();
    assert.ok(output, "Output should have been written for Patch");
    // Verify the patch was applied in the repo
    const patched = await repo.get(uuid);
    assert.strictEqual((patched as any).name, "Patched");
  }

  @test
  async modelPatchWritesOnlyTheAttributesOfTheInput() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440011";
    await Brand.create({ uuid, name: "Original", country: "FR" } as any);
    const patches: any[] = [];
    const patch = repo.patch.bind(repo);
    repo.patch = async (key: any, data: any, ...condition: any[]) => {
      patches.push({ ...data });
      return patch(key, data, ...condition);
    };
    const call = async (input: any) => {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid });
      ctx.setInput(JSON.stringify(input));
      await callOperation(ctx, "Brand.Patch");
    };
    // The stored object holds an attribute its schema does not describe
    await withUncheckedOutputs(() => call({ name: "Patched" }));
    assert.deepStrictEqual(patches, [{ name: "Patched" }]);
    // A path would write inside an attribute without being checked against the schema of the model
    await assert.rejects(() => call({ "name.first": "x" }), WebdaError.BadRequest);
    // The operation refuses it by itself: the schema of a model that accepts any attribute lets a path through
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ "name.first": "x" }));
    ctx.setExtension("operationContext", { model: Brand });
    const service = useDynamicService<DomainService>("DomainService");
    await assert.rejects(() => runWithContext(ctx, () => service.modelPatch()), /names attributes, not paths/);
    assert.strictEqual(patches.length, 1);
  }

  @test
  async modelUpdateWritesTheWholeObject() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440012";
    await Brand.create({ uuid, name: "Before" } as any);
    const written: any[] = [];
    const patch = repo.patch.bind(repo);
    repo.patch = async (key: any, data: any, ...condition: any[]) => {
      written.push(data);
      return patch(key, data, ...condition);
    };
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "After" }));
    await callOperation(ctx, "Brand.Update");
    assert.strictEqual(written.length, 1);
    assert.ok(written[0] instanceof Brand, "an update should write the object itself");
    assert.strictEqual(((await repo.get(uuid)) as any).name, "After");
  }

  @test
  async modelActionRunsOnTheEditableObject() {
    const { Classroom } = this.setupClassroomRepos();
    const uuid = "550e8400-e29b-41d4-a716-446655440013";
    await Classroom.create({ uuid, name: "Before" } as any);
    const repo: any = Classroom.getRepository();
    const patches: any[] = [];
    const patch = repo.patch.bind(repo);
    repo.patch = async (key: any, data: any, ...condition: any[]) => {
      patches.push({ ...data });
      return patch(key, data, ...condition);
    };
    const prototype: any = Classroom.prototype;
    const test = prototype.test;
    prototype.test = async function rename(this: any) {
      this.name = "Renamed";
      await this.save();
      return isForUpdate(this);
    };
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      ctx.setParameters({ uuid });
      // The stub answers what the action does not declare
      await withUncheckedOutputs(() => callOperation(ctx, "Classroom.Test"));
      assert.strictEqual(ctx.getOutput(), "true");
      assert.deepStrictEqual(patches, [{ name: "Renamed" }]);
    } finally {
      prototype.test = test;
    }
  }

  @test
  async modelDeleteWithUuid() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "delete-test-uuid";
    await Brand.create({ uuid, name: "ToDelete" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    await callOperation(ctx, "Brand.Delete");
    // Verify the object was deleted - MemoryRepository throws on get for missing
    let found = false;
    try {
      const obj = await repo.get(uuid);
      // If we get here, check if it's marked as deleted
      found = obj !== undefined && !obj.isDeleted();
    } catch {
      // Object not found means it was deleted
    }
    assert.ok(!found, "Object should be deleted");
  }

  @test
  async modelQueryWithQueryString() {
    const { Brand } = this.setupBrandRepo();
    await Brand.create({ uuid: "q1", name: "Alice" } as any);
    await Brand.create({ uuid: "q2", name: "Bob" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ query: "" });
    await callOperation(ctx, "Brands.Query");
    const output = ctx.getOutput();
    assert.ok(output);
    const parsed = JSON.parse(output);
    assert.ok(parsed.results);
    assert.ok(parsed.results.length >= 2);
  }

  @test
  async modelActionGlobal() {
    // Hardware.GlobalAction is a global static action receiving the context: `globalAction(context)`
    this.setupClassroomRepos();
    // Hardware only lets the "test" user act, static actions included
    const anonymous = new FakeOpContext();
    await anonymous.init();
    await assert.rejects(() => callOperation(anonymous, "Hardware.GlobalAction"), WebdaError.Forbidden);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.newSession().login("test", "test");
    await callOperation(ctx, "Hardware.GlobalAction");
    // The globalAction writes {} to the context it received
    assert.strictEqual(ctx.getOutput(), "{}");
  }

  @test
  async modelActionInstance() {
    // Classroom.Test is an instance action
    const { Classroom } = this.setupClassroomRepos();
    const uuid = "550e8400-e29b-41d4-a716-446655440001";
    await Classroom.create({ uuid, name: "Room101" } as any);

    // Classroom only lets the "test" user act on it
    const anonymous = new FakeOpContext();
    await anonymous.init();
    anonymous.setParameters({ uuid });
    await assert.rejects(() => callOperation(anonymous, "Classroom.Test"), WebdaError.NotFound);

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.newSession().login("test", "test");
    ctx.setParameters({ uuid });
    await callOperation(ctx, "Classroom.Test");
    const output = ctx.getOutput();
    assert.ok(output !== undefined);
  }

  @test
  async modelActionInstanceReceivesTypedArguments() {
    // `rename(name: string, force: boolean = false)` gets its parameters, its return value is the output
    const { Classroom } = this.setupClassroomRepos();
    const uuid = "550e8400-e29b-41d4-a716-446655440010";
    await Classroom.create({ uuid, name: "Room201" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.newSession().login("test", "test");
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ name: "Room202" }));
    await callOperation(ctx, "Classroom.Rename");
    assert.deepStrictEqual(JSON.parse(ctx.getOutput()), { name: "Room202", force: false });
  }

  @test
  async modelActionInstanceValidatesItsInput() {
    const { Classroom } = this.setupClassroomRepos();
    const uuid = "550e8400-e29b-41d4-a716-446655440011";
    await Classroom.create({ uuid, name: "Room203" } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.newSession().login("test", "test");
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({}));
    await assert.rejects(
      () => callOperation(ctx, "Classroom.Rename"),
      (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("/name")
    );
  }

  @test
  async modelActionInstanceRegistersARequestSchema() {
    this.setupClassroomRepos();
    const op: any = listOperations()["Classroom.Rename"];
    assert.strictEqual(op.input, "WebdaDemo/Classroom.rename.request");
    const schema: any = useApplication().getSchema(op.input);
    assert.deepStrictEqual(schema.required, ["uuid", "name"]);
    assert.deepStrictEqual(schema["x-webda-arguments"], ["uuid", "name", "force"]);
  }

  @test
  async modelActionParameterNamedLikeThePrimaryKeyIsRejected() {
    const service: any = useDynamicService<DomainService>("DomainService");
    assert.throws(
      () =>
        service.actionRequestSchema("WebdaDemo/Classroom", "link", {
          type: "object",
          properties: { uuid: { type: "number" } },
          required: ["uuid"]
        }),
      /WebdaDemo\/Classroom\.link: parameter "uuid" conflicts with the object primary key/
    );
  }

  @test
  async modelActionFromAnOldModuleStillGetsTheContext() {
    // A webda.module.json built before x-webda-context expanded the OperationContext parameter into .input
    const { Classroom } = this.setupClassroomRepos();
    const schemas = useApplication().getSchemas();
    const name = "WebdaDemo/Classroom.test.input";
    const saved = schemas[name];
    schemas[name] = {
      type: "object",
      properties: {
        context: {
          type: "object",
          description: "OperationContext is used when call to an operation",
          properties: { _promises: { type: "array" }, caches: {}, parameters: {} },
          required: ["_promises", "caches", "parameters"]
        }
      },
      required: ["context"]
    } as any;
    try {
      useDynamicService<DomainService>("DomainService").initOperations();
      assert.strictEqual((listOperations()["Classroom.Test"] as any).input, "WebdaDemo/Classroom.primaryKey");
      const uuid = "550e8400-e29b-41d4-a716-446655440012";
      await Classroom.create({ uuid, name: "Room204" } as any);
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      ctx.setParameters({ uuid });
      await callOperation(ctx, "Classroom.Test");
      assert.strictEqual(ctx.getOutput(), "{}");
    } finally {
      schemas[name] = saved;
      useDynamicService<DomainService>("DomainService").initOperations();
    }
  }

  @test
  async staticActionFromAnOldModuleStillGetsTheContext() {
    this.setupClassroomRepos();
    const schemas = useApplication().getSchemas();
    const name = "WebdaDemo/Hardware.globalAction.input";
    const saved = schemas[name];
    schemas[name] = {
      type: "object",
      properties: {
        context: { type: "object", properties: { _promises: { type: "array" } }, required: ["_promises"] }
      },
      required: ["context"]
    } as any;
    try {
      useDynamicService<DomainService>("DomainService").initOperations();
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      await callOperation(ctx, "Hardware.GlobalAction");
      assert.strictEqual(ctx.getOutput(), "{}");
    } finally {
      schemas[name] = saved;
      useDynamicService<DomainService>("DomainService").initOperations();
    }
  }

  @test
  async staticActionReceivesTypedArguments() {
    // A static action with parameters gets them positionally, without uuid
    const { Hardware } = this.setupClassroomRepos();
    const metadata = useModelMetadata(Hardware);
    const schemas = useApplication().getSchemas();
    const name = "WebdaDemo/Hardware.countTest.input";
    (Hardware as any).countTest = async function countTest(prefix: string, limit: number = 10) {
      return { prefix, limit };
    };
    metadata.Actions["countTest"] = { global: true } as any;
    schemas[name] = {
      type: "object",
      properties: { prefix: { type: "string" }, limit: { type: "number" } },
      required: ["prefix"]
    } as any;
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    try {
      useDynamicService<DomainService>("DomainService").initOperations();
      assert.strictEqual((listOperations()["Hardware.CountTest"] as any).input, name);
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      ctx.setInput(JSON.stringify({ prefix: "a" }));
      await callOperation(ctx, "Hardware.CountTest");
      assert.deepStrictEqual(JSON.parse(ctx.getOutput()), { prefix: "a", limit: 10 });
    } finally {
      delete (Hardware as any).countTest;
      delete metadata.Actions["countTest"];
      delete schemas[name];
      delete getStorage().operations["Hardware.CountTest"];
    }
  }

  @test
  async modelActionFeatureFlag() {
    // `@Action({ featureFlag })`: the flag reaches the registered operation, which is off until a provider enables it
    const { Classroom } = this.setupClassroomRepos();
    const metadata = useModelMetadata(Classroom);
    metadata.Actions["flaggedTest"] = { handler: "test", featureFlag: "classroom-flag" } as any;
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    try {
      useDynamicService<DomainService>("DomainService").initOperations();
      const op: any = listOperations()["Classroom.FlaggedTest"];
      assert.strictEqual(op.featureFlag, "classroom-flag");
      assert.deepStrictEqual(op.featureFlags, ["classroom-flag"]);
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      assert.strictEqual(await canCallOperation(ctx, "Classroom.FlaggedTest"), false);
    } finally {
      delete metadata.Actions["flaggedTest"];
      delete getStorage().operations["Classroom.FlaggedTest"];
    }
  }

  @test
  async modelActionNamed() {
    // `@Action({ name: "exposed" })` on a method `test`: the compiler keys the
    // action by its name and records the method as `handler`
    const { Classroom } = this.setupClassroomRepos();
    const metadata = useModelMetadata(Classroom);
    metadata.Actions["exposedTest"] = { handler: "test" } as any;
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    try {
      useDynamicService<DomainService>("DomainService").initOperations();
      const op: any = listOperations()["Classroom.ExposedTest"];
      assert.ok(op, "operation registered under the exposed name");
      assert.strictEqual(op.rest.path, "{uuid}/exposedTest");

      const uuid = "550e8400-e29b-41d4-a716-446655440002";
      await Classroom.create({ uuid, name: "Room102" } as any);
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.newSession().login("test", "test");
      ctx.setParameters({ uuid });
      await callOperation(ctx, "Classroom.ExposedTest");
      // `test` writes {} to the context
      assert.strictEqual(ctx.getOutput(), "{}");
    } finally {
      delete metadata.Actions["exposedTest"];
      delete getStorage().operations["Classroom.ExposedTest"];
    }
  }

  @test
  async modelActionInstanceNotFound() {
    // Instance action on a non-existent object should throw
    // The modelAction method catches the repository error and throws NotFound,
    // but if the repo throws first (MemoryRepository), that error propagates
    this.setupClassroomRepos();

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "nonexistent-uuid" });
    await assert.rejects(() => callOperation(ctx, "Classroom.Test"), /not found|Not found|Object not found/i);
  }

  @test
  async modelGetNotFound() {
    // Get on a non-existent uuid should throw NotFound
    this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "does-not-exist" });
    await assert.rejects(() => callOperation(ctx, "Brand.Get"), WebdaError.NotFound);
  }

  /**
   * The caller gets a missing object, the operator the type to declare
   */
  @test
  async unknownStoredTypeIsLogged() {
    this.setupBrandRepo();
    const service: any = useDynamicService<DomainService>("DomainService");
    const model = { ref: () => ({ get: async () => Promise.reject(new UnknownStoredTypeError("b1", "Gone/Brand")) }) };
    const logs: any[][] = [];
    service.log = (...args: any[]) => logs.push(args);
    const ctx = new FakeOpContext();
    await ctx.init();
    try {
      await assert.rejects(() => runWithContext(ctx, () => service.loadModel(model, "b1")), WebdaError.NotFound);
    } finally {
      delete service.log;
    }
    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0][0], "ERROR");
    assert.match(logs[0][1], /Gone\/Brand/);
  }

  @test
  async modelDeleteNotFound() {
    // Delete on a non-existent uuid should throw NotFound
    this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "does-not-exist" });
    await assert.rejects(() => callOperation(ctx, "Brand.Delete"), WebdaError.NotFound);
  }

  @test
  async modelUpdateNotFound() {
    // Update on a non-existent uuid should throw NotFound
    this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440099";
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "Nope" }));
    await assert.rejects(() => callOperation(ctx, "Brand.Update"), WebdaError.NotFound);
  }

  @test
  async modelPatchNotFound() {
    // Patch on a non-existent uuid should throw NotFound
    this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    const uuid = "550e8400-e29b-41d4-a716-446655440099";
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "Nope" }));
    await assert.rejects(() => callOperation(ctx, "Brand.Patch"), WebdaError.NotFound);
  }

  @test
  async modelQuerySyntaxError() {
    // Query with invalid syntax should throw BadRequest
    this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    // Use an invalid query that triggers SyntaxError in the query parser
    ctx.setParameters({ query: "INVALID ~~~ QUERY" });
    await assert.rejects(() => callOperation(ctx, "Brands.Query"), WebdaError.BadRequest);
  }

  @test
  async modelCreateWithContextFallback() {
    // Test the path where input is undefined (no input schema) and falls back to context.getInput()
    const { Brand } = this.setupBrandRepo();
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const op = getStorage().operations["Brand.Create"];
    // Temporarily set input to "void" to force context fallback
    const savedInput = op.input;
    op.input = "void";
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setInput(JSON.stringify({ name: "FallbackCreate" }));
      await callOperation(ctx, "Brand.Create");
      const output = ctx.getOutput();
      assert.ok(output, "Create with context fallback should produce output");
    } finally {
      op.input = savedInput;
    }
  }

  @test
  async modelUpdateWithInputFallback() {
    // Test modelUpdate when input argument is undefined (falls back to context.getInput)
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440002";
    await Brand.create({ uuid, name: "BeforeFallback" } as any);
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const op = getStorage().operations["Brand.Update"];
    // Set input to "void" so resolveArguments can't extract the body
    const savedInput = op.input;
    op.input = "void";
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid });
      ctx.setInput(JSON.stringify({ uuid, name: "AfterFallback" }));
      await callOperation(ctx, "Brand.Update");
      const output = ctx.getOutput();
      assert.ok(output, "Update with fallback should produce output");
    } finally {
      op.input = savedInput;
    }
  }

  @test
  async modelPatchWithInputFallback() {
    // Test modelPatch when resolveArguments passes the body as the first arg
    // (because the "ModelKey?" schema isn't in the registry with the ? suffix).
    // modelPatch detects this case and reads uuid from context params instead.
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440002";
    await Brand.create({ uuid, name: "BeforePatchFallback" } as any);

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid });
    ctx.setInput(JSON.stringify({ uuid, name: "PatchedFallback" }));
    await callOperation(ctx, "Brand.Patch");
    const output = ctx.getOutput();
    assert.ok(output, "Patch with fallback should produce output");
    const patched = await repo.get(uuid);
    assert.strictEqual((patched as any).name, "PatchedFallback");
  }

  @test
  async modelUpdateWithMultiFieldPkFromParams() {
    // pkFields with multiple entries triggers the reduce branch: PK is built as an
    // object from URL params when the body lacks those fields. Call modelUpdate
    // directly to bypass the schema validator and hit the pk-assembly code.
    const { Brand } = this.setupBrandRepo();
    const service = new (await import("./domainservice.service.js")).DomainService(
      "DomainService",
      new DomainServiceParameters().load({})
    );
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setExtension("operationContext", { model: Brand, pkFields: ["namespace", "slug"] });
    ctx.setParameters({ namespace: "ns-1", slug: "my-brand" });
    ctx.setInput(JSON.stringify({ name: "Updated" }));
    await runWithContext(ctx, async () => {
      await assert.rejects(() => service.modelUpdate(), WebdaError.NotFound);
    });
  }

  @test
  async modelPatchWithSingleNonUuidPkField() {
    // pkFields=["slug"] triggers the single-field branch with a non-uuid PK.
    const { Brand } = this.setupBrandRepo();
    const service = new (await import("./domainservice.service.js")).DomainService(
      "DomainService",
      new DomainServiceParameters().load({})
    );
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setExtension("operationContext", { model: Brand, pkFields: ["slug"] });
    ctx.setParameters({ slug: "does-not-exist" });
    ctx.setInput(JSON.stringify({ name: "NopePatched" }));
    await runWithContext(ctx, async () => {
      await assert.rejects(() => service.modelPatch(), WebdaError.NotFound);
    });
  }

  @test
  async modelCreateReadsContextInput() {
    // modelCreate takes no argument: the model data is always the context body
    const { Brand } = this.setupBrandRepo();
    const service = new (await import("./domainservice.service.js")).DomainService(
      "DomainService",
      new DomainServiceParameters().load({})
    );
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setExtension("operationContext", { model: Brand });
    ctx.setInput(JSON.stringify({ name: "FromContext" }));
    let created: any;
    await runWithContext(ctx, async () => {
      created = await service.modelCreate();
    });
    assert.strictEqual(created.name, "FromContext");
  }

  /**
   * Run the test with Brand's CRUD operations taking an input schema listing `first` as its first (sorted) property,
   * so resolveArguments passes that property value as the first positional argument of the CRUD methods (#911)
   * @param first - the property schema to prepend
   * @param fn - the test body
   */
  private async withFirstInputProperty(first: Record<string, any>, fn: () => Promise<void>) {
    const operations = useInstanceStorage().operations;
    const schemas = useApplication().getSchemas();
    const name = `Test911/Brand${Object.keys(first)[0]}`;
    const base: any = useApplication().getSchema(operations["Brand.Create"].input.replace(/\?$/, ""));
    schemas[name] = { ...base, properties: { ...first, ...base.properties } };
    const previous: Record<string, string> = {};
    for (const id of ["Brand.Create", "Brand.Update", "Brand.Patch"]) {
      previous[id] = operations[id].input;
      operations[id].input = name + (previous[id].endsWith("?") ? "?" : "");
    }
    try {
      // The output schema is still the one of the model, without the added property
      await withUncheckedOutputs(fn);
    } finally {
      for (const id in previous) {
        operations[id].input = previous[id];
      }
      delete schemas[name];
    }
  }

  @test
  async crudUsesFullBodyWhenFirstPropertyIsArrayOrObject() {
    const { Brand, repo } = this.setupBrandRepo();
    for (const first of [{ _linkKeys: { type: "array", items: { type: "string" } } }, { author: { type: "object" } }]) {
      await this.withFirstInputProperty(first, async () => {
        const extra = first._linkKeys ? { _linkKeys: ["x"] } : { author: { name: "a" } };
        // Create
        let ctx = new FakeOpContext();
        await ctx.init();
        ctx.setInput(JSON.stringify({ ...extra, name: "Created" }));
        await callOperation(ctx, "Brand.Create");
        const created = JSON.parse(ctx.getOutput());
        assert.strictEqual(created.name, "Created");
        assert.strictEqual(created["0"], undefined);
        const uuid = created.uuid;
        // Update
        ctx = new FakeOpContext();
        await ctx.init();
        ctx.setParameters({ uuid });
        ctx.setInput(JSON.stringify({ ...extra, uuid, name: "Updated" }));
        await callOperation(ctx, "Brand.Update");
        assert.strictEqual(((await repo.get(uuid)) as any).name, "Updated");
        // Patch
        ctx = new FakeOpContext();
        await ctx.init();
        ctx.setParameters({ uuid });
        ctx.setInput(JSON.stringify({ ...extra, uuid, name: "Patched" }));
        await callOperation(ctx, "Brand.Patch");
        const stored: any = await repo.get(uuid);
        assert.strictEqual(stored.name, "Patched");
        assert.strictEqual(stored["0"], undefined);
      });
    }
  }

  @test
  async crudRejectsNonObjectInput() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440911";
    await Brand.create({ uuid, name: "Original" } as any);
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    for (const body of [["x"], "x", 1, true, null]) {
      for (const method of ["modelCreate", "modelUpdate", "modelPatch"]) {
        const ctx = new FakeOpContext();
        await ctx.init();
        ctx.setExtension("operationContext", { model: Brand });
        ctx.setParameters({ uuid });
        ctx.setInput(JSON.stringify(body));
        const label = `${method}(${JSON.stringify(body)})`;
        await runWithContext(ctx, async () => {
          // A body that is not an object is refused
          await assert.rejects(() => service[method](), WebdaError.BadRequest, label);
        });
      }
    }
    const stored: any = await repo.get(uuid);
    assert.strictEqual(stored.name, "Original");
    assert.strictEqual(stored["0"], undefined);
  }

  @test
  async loadModelWithObjectPkSerializesForEvent() {
    // loadModel receives a non-string PK — on NotFound, the emitted event uses
    // JSON.stringify of the object so the event bus gets a loggable key.
    const service = new (await import("./domainservice.service.js")).DomainService(
      "DomainService",
      new DomainServiceParameters().load({})
    );
    const events: any[] = [];
    service.on("Store.WebNotFound", (evt: any) => events.push(evt));
    const { Brand } = this.setupBrandRepo();
    const ctx = new FakeOpContext();
    await ctx.init();
    await runWithContext(ctx, async () => {
      await assert.rejects(() => (service as any).loadModel(Brand, { namespace: "x", slug: "y" }), WebdaError.NotFound);
    });
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].uuid, JSON.stringify({ namespace: "x", slug: "y" }));
  }

  @test
  async additionalDomainServiceCoverage() {
    const { Brand } = this.setupBrandRepo();
    assert.strictEqual(sanitizeModelInput(Brand, null as any), null);
    assert.strictEqual(prepareCreateInput(Brand, null as any), null);
    assert.deepStrictEqual(getReadOnlyAttributes(null), []);

    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    assert.strictEqual(service.transformName("helloWorld"), "helloWorld");

    // resolveUpdateKey mismatch
    assert.throws(
      () => (service as any).resolveUpdateKey({ uuid: "b" }, ["uuid"], { uuid: "a" }),
      WebdaError.BadRequest
    );

    // modelQuery non-string query
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setExtension("operationContext", { model: Brand });
    await runWithContext(ctx, async () => {
      await assert.rejects(() => service.modelQuery(123 as any), WebdaError.BadRequest);
    });

    // initOperations when operations is false or models map has null/unmetadated entries
    const noOps = new DomainService("NoOps", new DomainServiceParameters().load({ operations: false }));
    noOps.initOperations();

    const models = useApplication().getModels() as any;
    models["NullModel"] = null;
    class NoMetaModel extends (Brand as any) {
      static Metadata: any = undefined;
    }
    models["WebdaDemo/NoMetaModel"] = NoMetaModel;
    try {
      service.initOperations();
    } finally {
      delete models["NullModel"];
      delete models["WebdaDemo/NoMetaModel"];
    }

    // modelBehaviorAction with loginMfa
    await this.withPasswordBehavior(async (_run, User, uuid) => {
      const modelId = useModelMetadata(User).Identifier;
      registerLoginMfa({
        model: modelId,
        attribute: "password",
        run: async (_mfa, _action, _method, next) => next()
      });
      try {
        const bCtx = new FakeOpContext();
        await bCtx.init();
        await bCtx.newSession();
        bCtx.setExtension("operationContext", {
          model: User,
          attribute: "password",
          action: "nonexistent",
          behavior: "Webda/Password",
          pkFields: ["uuid"]
        });
        bCtx.setParameters({ uuid });
        await runWithContext(bCtx, async () => {
          // No session.userId -> Unauthorized
          await assert.rejects(() => service.modelBehaviorAction(), WebdaError.Unauthorized);
          // Matching session.userId -> loads instance via runAsSystem
          bCtx.getSession().login(uuid, "ident-1");
          // verify is not a function on plain object password, hits NotFound after line 1102
          await assert.rejects(() => service.modelBehaviorAction(), WebdaError.NotFound);
        });
      } finally {
        registerLoginMfa(undefined);
      }
    });
  }

  @test
  async loginMfaOfARestrictedSubclass() {
    await this.withPasswordBehavior(async (_run, User, uuid) => {
      @Restrict("password.verify")
      class LockedUser extends User {}
      (LockedUser as any).Metadata = User.Metadata;
      const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
      const attribute = "password";
      registerLoginMfa({
        model: useModelMetadata(User).Identifier,
        attribute,
        run: async (_mfa, _action, _method, next) => next()
      });
      const ref = User.ref;
      try {
        const call = async (stored: any, action: string, parents: string[] = []) => {
          User.ref = () => ({ get: async () => stored });
          const ctx = new FakeOpContext();
          await ctx.init();
          await ctx.newSession();
          const operationContext = { model: User, attribute, action, pkFields: ["uuid"] };
          ctx.setExtension("operationContext", operationContext);
          ctx.setExtension(ROUTE_PARENTS, { operationContext, ids: parents });
          ctx.setParameters({ uuid });
          ctx.getSession().login(uuid, "ident-1");
          return runWithContext(ctx, () => service.modelBehaviorAction());
        };
        const password = { verify: async () => "verified", set: async () => "set" };
        const user = Object.assign(new User(), { uuid, password });
        const locked = Object.assign(new (LockedUser as any)(), { uuid, password });
        assert.strictEqual(await call(user, "verify"), "verified");
        // Restricted by the class of the stored object: as if it did not exist
        await assert.rejects(
          () => call(locked, "verify"),
          (err: any) => err instanceof WebdaError.NotFound && err.message === "Object not found"
        );
        assert.strictEqual(await call(locked, "set"), "set");
        // Through a nested route: the user must be under the parent of the URL
        user.company = "company-1";
        assert.strictEqual(await call(user, "verify", ["company-1"]), "verified");
        await assert.rejects(() => call(user, "verify", ["company-2"]), WebdaError.NotFound);
      } finally {
        User.ref = ref;
        registerLoginMfa(undefined);
      }
    });
  }

  @test
  async helpersAndKeysFromTheBody() {
    // A schema without properties declares no read-only attribute
    assert.deepStrictEqual(
      getReadOnlyAttributes({
        Metadata: {
          Schemas: {
            Input: { type: "object" },
            Output: { type: "object", properties: { createdAt: { readOnly: true }, name: { type: "string" } } }
          }
        }
      }),
      ["createdAt"]
    );

    // The compiler records the `@serverOnly` attributes in the `ServerOnly` schema: never taken from client input
    const account = {
      Metadata: {
        Schemas: {
          Input: { type: "object" },
          Stored: { type: "object", properties: { passwordHash: { serverOnly: true }, name: { type: "string" } } },
          // An object holding a server-only attribute is not one itself
          ServerOnly: { properties: { passwordHash: { serverOnly: true }, keys: { properties: { k: {} } } } }
        }
      }
    };
    assert.deepStrictEqual(getServerOnlyAttributes(account), ["passwordHash"]);
    assert.deepStrictEqual(getServerOnlyAttributes(null), []);
    // The ones of the parent classes too, whatever the module of the class says
    class Parent {
      static Metadata: any = { Schemas: { ServerOnly: { properties: { secret: { serverOnly: true }, held: {} } } } };
    }
    class Child extends Parent {
      static Metadata: any = { Schemas: {} };
    }
    assert.deepStrictEqual(getServerOnlyAttributes(Child), ["secret"]);
    // Metadata without schemas
    assert.deepStrictEqual(getReadOnlyAttributes({ Metadata: {} }), []);
    assert.deepStrictEqual(getServerOnlyAttributes({ Metadata: {} }), []);
    assert.deepStrictEqual(getServerOnlyAttributes({ Metadata: { Schemas: {} } }), []);
    assert.deepStrictEqual(sanitizeModelInput(account as any, { passwordHash: "h", name: "n" }), { name: "n" });

    const service: any = new DomainService("DomainService", new DomainServiceParameters().load({}));
    // Without URL parameter the key comes from the body, and is removed from it
    const input = { uuid: "b", name: "x" };
    assert.strictEqual(service.resolveUpdateKey(input, ["uuid"], {}), "b");
    assert.deepStrictEqual(input, { name: "x" });

    // An action input schema that is not an object is used as it is
    const schema = { type: "string" };
    useApplication().getSchemas()["WebdaDemo/Brand.rename.input"] = schema as any;
    try {
      assert.strictEqual(service.actionInput("WebdaDemo/Brand", "rename"), schema);
    } finally {
      delete useApplication().getSchemas()["WebdaDemo/Brand.rename.input"];
    }
  }

  @test
  async updateAndPatchOnAContextWithoutParameters() {
    const { Brand, repo } = this.setupBrandRepo();
    const uuid = "550e8400-e29b-41d4-a716-446655440042";
    await Brand.create({ uuid, name: "Before" } as any);
    for (const [operation, name] of [
      ["Brand.Update", "Updated"],
      ["Brand.Patch", "Patched"]
    ]) {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters(undefined as any);
      ctx.setInput(JSON.stringify({ uuid, name }));
      await callOperation(ctx, operation);
      assert.strictEqual(((await repo.get(uuid)) as any).name, name);
    }
  }

  @test
  async modelsDeclaringTheirOwnQueryAndUpdate() {
    const { Brand } = this.setupBrandRepo();
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const models = useApplication().getModels() as any;
    class CustomCrud extends (Brand as any) {
      static Metadata: any = {
        ...(Brand as any).Metadata,
        Identifier: "WebdaDemo/CustomCrud",
        Plural: "CustomCruds",
        PrimaryKey: undefined,
        Relations: {},
        Actions: { query: {}, update: {} }
      };
    }
    models["WebdaDemo/CustomCrud"] = CustomCrud;
    const operations = useInstanceStorage().operations!;
    try {
      service.initOperations();
      // The model serves its own query and update: no generic Query nor Patch
      assert.strictEqual(operations["CustomCruds.Query"], undefined);
      assert.strictEqual(operations["CustomCrud.Patch"], undefined);
      // Without declared primary key, the uuid is the key
      assert.deepStrictEqual((operations["CustomCrud.Get"].context as any).pkFields, ["uuid"]);
      assert.deepStrictEqual((operations["CustomCrud.Get"].rest as any).path, "{uuid}");
    } finally {
      delete models["WebdaDemo/CustomCrud"];
      Object.keys(operations)
        .filter(id => id.startsWith("CustomCrud"))
        .forEach(id => delete operations[id]);
    }
  }

  @test
  async behaviorWithoutActionsRegistersNoOperation() {
    const { Brand } = this.setupBrandRepo();
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const app: any = useApplication();
    const getBehaviorMetadata = app.getBehaviorMetadata;
    app.getBehaviorMetadata = () => ({});
    const before = Object.keys(useInstanceStorage().operations!).length;
    try {
      service.addBehaviorOperations(
        Brand as any,
        { Relations: { behaviors: [{ attribute: "logo", behavior: "WebdaDemo/NoActions" }] } },
        "Brand"
      );
    } finally {
      app.getBehaviorMetadata = getBehaviorMetadata;
    }
    assert.strictEqual(Object.keys(useInstanceStorage().operations!).length, before);
  }

  @test
  async behaviorAttributeWithLeadingUnderscoreRegistersItsOperations() {
    const { Brand } = this.setupBrandRepo();
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const app: any = useApplication();
    const getBehaviorMetadata = app.getBehaviorMetadata;
    app.getBehaviorMetadata = () => ({ Actions: { attach: {} } });
    const operations = useInstanceStorage().operations!;
    const Metadata = (attributes: string[]) => ({
      Identifier: "WebdaDemo/UnderscoreJob",
      Relations: { behaviors: attributes.map(attribute => ({ attribute, behavior: "WebdaDemo/Files" })) }
    });
    try {
      service.addBehaviorOperations(Brand as any, Metadata(["_outputs", "__my_files"]), "UnderscoreJob");
      // The id is built from the letters of the attribute, the path and the dispatch keep its real name
      const attach = operations["UnderscoreJob.Outputs.Attach"];
      assert.strictEqual((attach.context as any).attribute, "_outputs");
      assert.strictEqual((attach.context as any).restPath, "{uuid}/_outputs.attach");
      assert.strictEqual((attach.rest as any).path, "{uuid}/_outputs.attach");
      assert.strictEqual(attach.summary, "Attach on UnderscoreJob._outputs");
      assert.strictEqual((operations["UnderscoreJob.MyFiles.Attach"].context as any).attribute, "__my_files");
      // Two attributes giving the same id are refused instead of one replacing the other
      assert.throws(
        () => service.addBehaviorOperations(Brand as any, Metadata(["outputs", "_outputs"]), "UnderscoreJob"),
        /UnderscoreJob: behavior attributes "outputs" and "_outputs" both give the operation id UnderscoreJob\.Outputs/
      );
      // No letter to build an id from
      assert.throws(
        () => service.addBehaviorOperations(Brand as any, Metadata(["_1"]), "UnderscoreJob"),
        /"_1" contains no ASCII letter/
      );
    } finally {
      app.getBehaviorMetadata = getBehaviorMetadata;
      Object.keys(operations)
        .filter(id => id.startsWith("UnderscoreJob"))
        .forEach(id => delete operations[id]);
    }
  }

  @test
  async operationNamingModes() {
    const { Brand } = this.setupBrandRepo();
    const models = useApplication().getModels() as any;
    class NamingItem extends (Brand as any) {
      static Metadata: any = {
        ...(Brand as any).Metadata,
        Identifier: "WebdaDemo/NamingItem",
        Plural: "NamingItems",
        Relations: {},
        Actions: { archive: {} }
      };
    }
    models["WebdaDemo/NamingItem"] = NamingItem;
    const operations = useInstanceStorage().operations!;
    const clearOps = () => {
      Object.keys(operations)
        .filter(id => id.startsWith("NamingItem"))
        .forEach(id => delete operations[id]);
    };

    try {
      // Default ("mixed"): singular for item operations, plural for Query
      const mixedService = new DomainService("DomainService", new DomainServiceParameters().load({}));
      assert.strictEqual(mixedService.getParameters().operationNaming, "mixed");
      mixedService.initOperations();
      assert.ok(operations["NamingItem.Create"]);
      assert.ok(operations["NamingItem.Get"]);
      assert.ok(operations["NamingItem.Update"]);
      assert.ok(operations["NamingItem.Delete"]);
      assert.ok(operations["NamingItem.Patch"]);
      assert.ok(operations["NamingItem.Archive"]);
      assert.ok(operations["NamingItems.Query"]);
      assert.strictEqual(operations["NamingItem.Query"], undefined);
      assert.strictEqual(operations["NamingItems.Create"], undefined);

      clearOps();

      // "singular": all operations use singular model name
      const singularService = new DomainService(
        "DomainService",
        new DomainServiceParameters().load({ operationNaming: "singular" })
      );
      singularService.initOperations();
      assert.ok(operations["NamingItem.Create"]);
      assert.ok(operations["NamingItem.Get"]);
      assert.ok(operations["NamingItem.Query"]);
      assert.ok(operations["NamingItem.Archive"]);
      assert.strictEqual(operations["NamingItems.Query"], undefined);

      clearOps();

      // "plural": all operations use plural model name
      const pluralService = new DomainService(
        "DomainService",
        new DomainServiceParameters().load({ operationNaming: "plural" })
      );
      pluralService.initOperations();
      assert.ok(operations["NamingItems.Create"]);
      assert.ok(operations["NamingItems.Get"]);
      assert.ok(operations["NamingItems.Update"]);
      assert.ok(operations["NamingItems.Delete"]);
      assert.ok(operations["NamingItems.Patch"]);
      assert.ok(operations["NamingItems.Archive"]);
      assert.ok(operations["NamingItems.Query"]);
      assert.strictEqual(operations["NamingItem.Create"], undefined);
      assert.strictEqual(operations["NamingItem.Query"], undefined);
    } finally {
      delete models["WebdaDemo/NamingItem"];
      clearOps();
    }
  }
}
