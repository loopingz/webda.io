import { suite, test } from "@webda/test";
import { MemoryRepository, registerRepository, UuidModel } from "@webda/models";
import * as assert from "assert";
import { escape } from "@webda/ql";
import { WebdaApplicationTest, auditEntries, clearAuditEntries } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { useApplication, useModel } from "../application/hooks.js";
import { callOperation, registerOperation } from "../core/operations.js";
import * as WebdaError from "../errors/errors.js";
import { registerUserResolver } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { runWithContext } from "../contexts/execution.js";
import { waitCoreEvent, emitCoreEvent } from "../events/events.js";
import { Restrict } from "../models/restrict.js";
import { AuditEntry, AuditService, AuditServiceParameters } from "./audit.model.js";

/**
 * Operation context with a JSON body
 */
class JsonOpContext extends OperationContext {
  protected body: string;

  constructor(body: any = undefined) {
    super();
    this.body = body === undefined ? "" : JSON.stringify(body);
  }

  async getRawInputAsString(): Promise<string> {
    return this.body;
  }

  async getRawInput(): Promise<Buffer> {
    return Buffer.from(this.body);
  }
}

/**
 * Target service for recording tests
 */
class RecordTargetService extends Service {
  static createConfiguration(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async touch(): Promise<string> {
    return "touched";
  }

  async fail(): Promise<void> {
    throw new Error("touch failed");
  }
}

/** Everyone may do anything: only the exposure of the model stands between a caller and its audit */
class OpenItem extends UuidModel {
  static canAct(): boolean {
    return true;
  }
}

@Restrict()
class HiddenItem extends OpenItem {}

@Restrict("get")
class UnreadableItem extends OpenItem {}

@Restrict("delete")
class KeptItem extends OpenItem {}

/** Kept in the store of its exposed parent */
@Restrict()
class SecretItem extends OpenItem {}

let counter = 0;

@suite
class AuditReadTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return { services: { RecordTarget: { type: "RecordTarget" } } };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/RecordTarget", RecordTargetService);
    app.addModda("Webda/AuditService", AuditService);
  }

  /**
   * AuditServices created by the current test, stopped after it so their
   * listeners do not record the next tests' operations
   */
  audits: AuditService[] = [];

  async afterEach(): Promise<void> {
    await clearAuditEntries();
    for (const audit of this.audits.splice(0)) {
      await audit.stop();
    }
    await super.afterEach();
  }

  /** Unique id so tests sharing the memory store stay isolated */
  unique(prefix: string): string {
    return `${prefix}-${Date.now()}-${counter++}`;
  }

  /** Create an AuditService exposing the read operations unless params say otherwise */
  async setupAudit(params: Partial<AuditServiceParameters> = {}): Promise<AuditService> {
    const audit = this.registerService(
      new AuditService(this.unique("AuditRead"), { exposeReadOperations: true, ...params } as any)
    );
    this.audits.push(audit);
    audit.resolve();
    await audit.init();
    return audit;
  }

  registerRecordOps() {
    const User: any = useModel("Webda/User");
    for (const [id, method] of [
      ["AuditRec.Touch", "touch"],
      ["AuditRec.Fail", "fail"]
    ]) {
      try {
        registerOperation(id, {
          service: "RecordTarget",
          method,
          context: { model: User, pkFields: ["uuid"] }
        });
      } catch {
        // Already registered by a previous test
      }
    }
  }

  /** Call an operation with a JSON body, optionally logged in */
  async call(operationId: string, body: any, user?: { id: string; roles?: string[] }): Promise<any> {
    const ctx = new JsonOpContext(body);
    const session = ctx.newSession();
    if (user) {
      session.login(user.id, "test");
      // Asserted by the credential: no user object holds them
      session.stateless = true;
      session.roles = user.roles ?? [];
    }
    await callOperation(ctx, operationId);
    return JSON.parse(ctx.getOutput());
  }

  /** Save an audit entry directly */
  async seed(fields: Partial<AuditEntry>, at: Date = new Date()): Promise<AuditEntry> {
    const entry = new AuditEntry();
    entry.operationId = "Seed.Op";
    entry.success = true;
    entry.timestamp = at;
    Object.assign(entry, fields);
    await entry.save();
    return entry;
  }

  @test
  async readOperationsAreOptIn() {
    const operations = useInstanceStorage().operations;
    for (const id of ["Audit.Subject", "Audit.Actor", "Audit.Query"]) {
      delete operations[id];
    }
    await this.setupAudit({ exposeReadOperations: undefined });
    for (const id of ["Audit.Subject", "Audit.Actor", "Audit.Query"]) {
      assert.strictEqual(operations[id], undefined, `${id} is not registered by default`);
    }
    await this.setupAudit({ exposeReadOperations: true });
    for (const id of ["Audit.Subject", "Audit.Actor", "Audit.Query"]) {
      assert.ok(operations[id], `${id} is registered with exposeReadOperations`);
    }
  }

  @test
  async pendingSessionDoesNotRead() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    await this.seed({ subjectModel: "Webda/User", subjectKey: "pending", operationId: "User.Delete" });
    const read = async (mfa?: "pending") => {
      const ctx = new JsonOpContext({ model: "Webda/User", key: "pending" });
      const session = ctx.newSession();
      session.login("root", "test", { mfa });
      await callOperation(ctx, "Audit.Subject");
      return JSON.parse(ctx.getOutput()).results.length;
    };
    registerUserResolver({ resolve: async () => ({ getUUID: () => "root", getRoles: () => ["admin"] }) as any });
    try {
      assert.strictEqual(await read(), 1);
      // A session waiting for its second factor reads like an anonymous one
      assert.strictEqual(await read("pending").catch(err => err.constructor.name), await this.anonymousRead());
    } finally {
      registerUserResolver(undefined);
    }
  }

  /**
   * Read the audit of the seeded subject without session
   * @returns the number of entries, or the name of the error
   */
  async anonymousRead(): Promise<any> {
    const ctx = new JsonOpContext({ model: "Webda/User", key: "pending" });
    ctx.newSession();
    try {
      await callOperation(ctx, "Audit.Subject");
      return JSON.parse(ctx.getOutput()).results.length;
    } catch (err) {
      return err.constructor.name;
    }
  }

  @test
  async numericSubjectKey() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    await this.seed({ subjectModel: "Webda/User", subjectKey: "5", operationId: "User.Delete" });
    // The request schema accepts a number; it matches the canonical string key
    const res = await this.call("Audit.Subject", { model: "Webda/User", key: 5 }, { id: "root", roles: ["admin"] });
    assert.deepStrictEqual(
      res.results.map((e: any) => e.operationId),
      ["User.Delete"]
    );
  }

  @test
  async stopUnsubscribesFromCoreEvents() {
    this.registerRecordOps();
    const audit = await this.setupAudit({ operations: ["AuditRec.*"] });
    await audit.stop();
    const ctx = new JsonOpContext();
    ctx.setParameters({ uuid: this.unique("u") });
    await callOperation(ctx, "AuditRec.Touch");
    assert.strictEqual((await auditEntries()).length, 0);
  }

  @test
  async resolveTwiceSubscribesOnce() {
    this.registerRecordOps();
    const audit = await this.setupAudit({ operations: ["AuditRec.*"] });
    audit.resolve();
    const ctx = new JsonOpContext();
    ctx.setParameters({ uuid: this.unique("u") });
    await callOperation(ctx, "AuditRec.Touch");
    assert.strictEqual((await auditEntries()).length, 1);
  }

  @test
  async recordsSubjectOnSuccessAndFailure() {
    this.registerRecordOps();
    const audit = await this.setupAudit({ operations: ["AuditRec.*"] });
    const okKey = this.unique("u");
    const failKey = this.unique("u");

    const ok = new JsonOpContext();
    ok.setParameters({ uuid: okKey });
    await callOperation(ok, "AuditRec.Touch");
    const ko = new JsonOpContext();
    ko.setParameters({ uuid: failKey });
    await assert.rejects(() => callOperation(ko, "AuditRec.Fail"), /touch failed/);

    const touched = (await auditEntries()).find(e => e.subjectKey === okKey);
    assert.ok(touched, "the successful operation is recorded with its subject");
    assert.strictEqual(touched.subjectModel, "Webda/User");
    assert.strictEqual(touched.success, true);
    const failed = (await auditEntries()).find(e => e.subjectKey === failKey);
    assert.ok(failed, "the failed operation is recorded with its subject");
    assert.strictEqual(failed.success, false);
    assert.strictEqual(failed.error, "touch failed");

    // Persisted through the AuditEntry repository
    const stored = await AuditEntry.query(escape(["subjectKey = ", ""], [okKey]));
    assert.strictEqual(stored.results.length, 1);
    assert.strictEqual(stored.results[0].subjectModel, "Webda/User");
    assert.strictEqual(stored.results[0].operationId, "AuditRec.Touch");
  }

  @test
  async auditReadsFollowTheLevel() {
    const write = await this.setupAudit({ level: "write" });
    assert.strictEqual(write.shouldAudit("Audit.Subject", true), false);
    assert.strictEqual(write.shouldAudit("Audit.Actor", true), false);
    assert.strictEqual(write.shouldAudit("Audit.Query", true), false);
    // Other Audit.* operations are not reads
    assert.strictEqual(write.shouldAudit("Audit.Create", true), true);
    const all = await this.setupAudit({ level: "all" });
    assert.strictEqual(all.shouldAudit("Audit.Subject", true), true);
    assert.strictEqual(all.shouldAudit("Audit.Actor", true), true);
  }

  /** Create a core User the caller can log in as */
  async user(uuid: string = this.unique("user")): Promise<string> {
    const User: any = useModel("Webda/User");
    await User.create({ uuid });
    return uuid;
  }

  isError(type: any) {
    return (err: any) => err instanceof type;
  }

  @test
  async subjectAllowedByCanAct() {
    await this.setupAudit({ level: "write" });
    const alice = await this.user();
    await this.seed({ subjectModel: "Webda/User", subjectKey: alice, operationId: "User.Update" });
    await this.seed({ subjectModel: "Webda/User", subjectKey: alice, operationId: "User.Patch" });
    const res = await this.call("Audit.Subject", { model: "Webda/User", key: alice }, { id: alice });
    assert.deepStrictEqual(res.results.map((e: any) => e.operationId).sort(), ["User.Patch", "User.Update"]);
  }

  @test
  async subjectHistoryStopsAtTheLastDelete() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const key = this.unique("reused");
    const subject = { subjectModel: "Webda/User", subjectKey: key };
    const at = (seconds: number) => new Date(Date.UTC(2024, 0, 1, 0, 0, seconds));
    // A first object with this key, deleted, then another one created with the same key
    await this.seed({ ...subject, operationId: "User.Create", userId: "first" }, at(1));
    await this.seed({ ...subject, operationId: "User.Patch", userId: "first", success: false, error: "secret" }, at(2));
    await this.seed({ ...subject, operationId: "User.Delete", userId: "first", success: false }, at(3));
    await this.seed({ ...subject, operationId: "User.Delete", userId: "first" }, at(4));
    await this.seed({ ...subject, operationId: "User.Create", userId: key }, at(5));
    await this.seed({ ...subject, operationId: "User.Patch", userId: key }, at(6));
    await this.user(key);
    const request = { model: "Webda/User", key };
    const own = await this.call("Audit.Subject", request, { id: key });
    assert.deepStrictEqual(
      own.results.map((e: any) => [e.operationId, e.userId]),
      [
        ["User.Patch", key],
        ["User.Create", key]
      ]
    );
    // A page offset does not reach behind the delete
    const paged = await this.call("Audit.Subject", { ...request, limit: 1, continuationToken: "3" }, { id: key });
    assert.deepStrictEqual(paged.results, []);
    // readPermission reads the whole history of the key, once the object is gone
    await (useModel("Webda/User") as any).ref(key).delete();
    const all = await this.call("Audit.Subject", request, { id: "root", roles: ["admin"] });
    assert.strictEqual(all.results.length, 6);
  }

  @test
  async deleteOfASubjectIsRecordedAtEveryLevel() {
    const audit = await this.setupAudit({ level: "failure", operations: ["*", "!Skipped.Delete"] });
    const subject = { model: "Webda/User", key: this.unique("gone") };
    const recorded = async () => (await auditEntries()).map(e => e.operationId);
    await audit.addAuditEntry("User.Delete", "u", undefined, subject);
    // Not a delete, no subject, excluded: the level and the filter decide
    await audit.addAuditEntry("User.Patch", "u", undefined, subject);
    await audit.addAuditEntry("Jobs.Delete", "u", undefined, undefined);
    await audit.addAuditEntry("Skipped.Delete", "u", undefined, subject);
    await audit.addAuditEntry("User.Delete", "u", new Error("refused"), subject);
    assert.deepStrictEqual(await recorded(), ["User.Delete", "User.Delete"]);
    assert.deepStrictEqual(
      (await auditEntries()).map(e => e.success),
      [true, false]
    );
  }

  @test
  async subjectDeniedByCanAct() {
    await this.setupAudit({ level: "write" });
    const alice = await this.user();
    const bob = await this.user();
    await assert.rejects(
      () => this.call("Audit.Subject", { model: "Webda/User", key: alice }, { id: bob }),
      // Bob cannot read Alice: her audit answers like a missing object
      this.isError(WebdaError.NotFound)
    );
  }

  @test
  async subjectRefusalFollowsTheNotFoundRule() {
    await this.setupAudit({ level: "write" });
    const alice = await this.user();
    const User = useModel<any>("Webda/User");
    const original = User.prototype.canAct;
    try {
      // Readable, audit refused with a reason: Forbidden without the reason
      User.prototype.canAct = async (_ctx: any, action: string) => (action === "get" ? true : "secret reason");
      await assert.rejects(
        () => this.call("Audit.Subject", { model: "Webda/User", key: alice }, { id: "bob" }),
        (err: any) => err instanceof WebdaError.Forbidden && !err.message.includes("secret reason")
      );
      // A canAct that throws is a refusal: unreadable answers like a missing object
      User.prototype.canAct = async () => {
        throw new Error("backend down");
      };
      const missing = await this.call("Audit.Subject", { model: "Webda/User", key: "ghost-user" }, { id: "bob" }).catch(
        err => err
      );
      const refused = await this.call("Audit.Subject", { model: "Webda/User", key: alice }, { id: "bob" }).catch(
        err => err
      );
      assert.ok(refused instanceof WebdaError.NotFound, String(refused));
      assert.strictEqual(refused.constructor, missing.constructor);
      assert.strictEqual(refused.message, missing.message);
    } finally {
      User.prototype.canAct = original;
    }
  }

  @test
  async subjectWithoutCanActIsDenied() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    // AuditEntry (a CoreModel) defines no canAct: denied by default, so it answers like a missing object
    const target = await this.seed({ operationId: "Some.Op" });
    const refused = await this.call(
      "Audit.Subject",
      { model: "Webda/AuditEntry", key: target.getUUID() },
      { id: "anyone" }
    ).catch(err => err);
    const missing = await this.call(
      "Audit.Subject",
      { model: "Webda/AuditEntry", key: this.unique("ghost") },
      { id: "anyone" }
    ).catch(err => err);
    assert.ok(refused instanceof WebdaError.NotFound);
    assert.strictEqual(refused.message, missing.message);
    // readPermission may see that the object exists, not its history through canAct
    await assert.rejects(
      () =>
        this.call(
          "Audit.Subject",
          { model: "Webda/AuditEntry", key: target.getUUID() },
          { id: "admin", roles: ["admin"] }
        ),
      this.isError(WebdaError.Forbidden)
    );
  }

  @test
  async missingSubjectNeedsReadPermission() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const ghost = this.unique("ghost");
    await this.seed({ subjectModel: "Webda/User", subjectKey: ghost, operationId: "User.Delete" });
    await assert.rejects(
      () => this.call("Audit.Subject", { model: "Webda/User", key: ghost }, { id: "someone" }),
      this.isError(WebdaError.NotFound)
    );
    const res = await this.call(
      "Audit.Subject",
      { model: "Webda/User", key: ghost },
      { id: "admin", roles: ["admin"] }
    );
    assert.deepStrictEqual(
      res.results.map((e: any) => e.operationId),
      ["User.Delete"]
    );
  }

  @test
  async unknownModel() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    await assert.rejects(
      () => this.call("Audit.Subject", { model: "Webda/Nope", key: "x" }, { id: "admin", roles: ["admin"] }),
      this.isError(WebdaError.NotFound)
    );
    const app = useApplication();
    const origGetModelId = app.getModelId.bind(app);
    app.getModelId = () => undefined as any;
    try {
      await assert.rejects(
        () => this.call("Audit.Subject", { model: "Webda/User", key: "x" }, { id: "admin", roles: ["admin"] }),
        this.isError(WebdaError.NotFound)
      );
    } finally {
      app.getModelId = origGetModelId;
    }
  }

  @test
  async modelOutOfTheDomain() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const app = useApplication() as any;
    const models: Record<string, any> = { OpenItem, SecretItem, HiddenItem, UnreadableItem, KeptItem };
    for (const [name, model] of Object.entries(models)) {
      model.registerSerializer(true, `Audit${name}`);
      app.addModel(`WebdaDemo/${name}`, model, {
        Identifier: `WebdaDemo/${name}`,
        Ancestors: [],
        Subclasses: [],
        Relations: {},
        PrimaryKey: ["uuid"],
        Events: [],
        Schemas: {},
        Actions: {},
        Import: "",
        Plural: `${name}s`,
        Reflection: {}
      });
      registerRepository(model, new MemoryRepository(model, ["uuid"]));
      await model.create({ uuid: "one" });
      await this.seed({ subjectModel: `WebdaDemo/${name}`, subjectKey: "one", operationId: `${name}.Touch` });
    }
    // An object of a restricted subclass, reached through its exposed parent
    const items = new Map<string, string>();
    for (const [uuid, model] of Object.entries({ one: OpenItem, secret: SecretItem }) as [string, any][]) {
      registerRepository(model, new MemoryRepository(model, ["uuid"], undefined, items));
      await model.create({ uuid });
    }
    await this.seed({ subjectModel: "WebdaDemo/OpenItem", subjectKey: "secret", operationId: "SecretItem.Touch" });
    const answer = (model: string, key: unknown, roles?: string[]) =>
      this.call("Audit.Subject", { model, key }, { id: "anyone", roles }).then(
        res => res.results.map((entry: any) => entry.operationId),
        err => `${err.constructor.name}: ${err.message}`
      );
    // The operation answers for the models of the domain
    assert.deepStrictEqual(await answer("WebdaDemo/OpenItem", "one"), ["OpenItem.Touch"]);
    assert.deepStrictEqual(await answer("WebdaDemo/KeptItem", "one"), ["KeptItem.Touch"]);
    const missing = await answer("WebdaDemo/OpenItem", "ghost");
    assert.match(`${missing}`, /NotFound/);
    assert.strictEqual(await answer("WebdaDemo/OpenItem", "secret"), missing);
    // `readPermission` may know that it exists, and reads it under its own class
    assert.match(`${await answer("WebdaDemo/OpenItem", "secret", ["admin"])}`, /^Forbidden: /);
    assert.deepStrictEqual(await answer("WebdaDemo/SecretItem", "secret", ["admin"]), []);
    const unknown = await answer("WebdaDemo/Nope", "one");
    for (const model of ["WebdaDemo/HiddenItem", "WebdaDemo/UnreadableItem", "Webda/Ident"]) {
      // An existing key, a missing one and an invalid one: exactly an unknown model
      for (const key of ["one", "ghost", ""]) {
        assert.strictEqual(await answer(model, key), unknown, `${model} ${JSON.stringify(key)}`);
      }
    }
    assert.deepStrictEqual(await answer("WebdaDemo/HiddenItem", "one", ["admin"]), ["HiddenItem.Touch"]);
  }

  @test
  async invalidKey() {
    await this.setupAudit({ level: "write" });
    await assert.rejects(
      () => this.call("Audit.Subject", { model: "Webda/User", key: "" }, { id: "someone" }),
      this.isError(WebdaError.BadRequest)
    );
  }

  @test
  async quotedKey() {
    await this.setupAudit({ level: "write" });
    const obrien = await this.user(this.unique("o'brien"));
    await this.seed({ subjectModel: "Webda/User", subjectKey: obrien, operationId: "User.Update" });
    const res = await this.call("Audit.Subject", { model: "Webda/User", key: obrien }, { id: obrien });
    assert.strictEqual(res.results.length, 1);
  }

  @test
  async actorReads() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const alice = this.unique("actor");
    await this.seed({ userId: alice, operationId: "Post.Create" });
    // Own activity
    const own = await this.call("Audit.Actor", {}, { id: alice });
    assert.deepStrictEqual(
      own.results.map((e: any) => e.operationId),
      ["Post.Create"]
    );
    // Someone else's activity needs readPermission
    await assert.rejects(
      () => this.call("Audit.Actor", { userId: alice }, { id: "bob" }),
      this.isError(WebdaError.Forbidden)
    );
    const asAdmin = await this.call("Audit.Actor", { userId: alice }, { id: "root", roles: ["admin"] });
    assert.deepStrictEqual(
      asAdmin.results.map((e: any) => e.operationId),
      ["Post.Create"]
    );
    // Anonymous callers have no activity of their own to read
    await assert.rejects(() => this.call("Audit.Actor", {}), this.isError(WebdaError.Forbidden));
  }

  @test
  async queryRequiresPermission() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const op = `Seed.${this.unique("Q").replace(/[^A-Za-z0-9]/g, "")}`;
    await this.seed({ operationId: op });
    await assert.rejects(
      () => this.call("Audit.Query", { q: `operationId = '${op}'` }, { id: "bob" }),
      this.isError(WebdaError.Forbidden)
    );
    const res = await this.call("Audit.Query", { q: `operationId = '${op}'` }, { id: "root", roles: ["admin"] });
    assert.strictEqual(res.results.length, 1);
    await assert.rejects(
      () => this.call("Audit.Query", { q: "operationId = = 'x'" }, { id: "root", roles: ["admin"] }),
      this.isError(WebdaError.BadRequest)
    );
    // The query is not HTML-sanitized: comparisons parse, and a literal is compared as written with what the
    // server recorded
    await this.seed({ operationId: op, error: "a < b & c" });
    const admin = { id: "root", roles: ["admin"] };
    await assert.rejects(
      () => this.call("Audit.Query", { q: "nothing = 'x'" }, admin),
      (err: any) => err instanceof WebdaError.BadRequest && err.message === 'Unknown field "nothing"'
    );
    const failed = await this.call("Audit.Query", { q: `operationId = '${op}' AND error = 'a < b & c'` }, admin);
    assert.strictEqual(failed.results.length, 1);
    const since = await this.call("Audit.Query", { q: `operationId = '${op}' AND timestamp > 0` }, admin);
    assert.strictEqual(since.results.length, 2);
  }

  @test
  async queryTakesAFilterOnly() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    const op = `Seed.${this.unique("S").replace(/[^A-Za-z0-9]/g, "")}`;
    await this.seed({ operationId: op });
    // A statement never runs as its WHERE, and a field list is not a projection
    for (const q of [
      `DELETE WHERE operationId = '${op}'`,
      `UPDATE SET operationId = 'x' WHERE operationId = '${op}'`,
      `SELECT operationId WHERE operationId = '${op}'`
    ]) {
      await assert.rejects(
        () => this.call("Audit.Query", { q }, { id: "root", roles: ["admin"] }),
        this.isError(WebdaError.BadRequest),
        q
      );
    }
    const res = await this.call("Audit.Query", { q: `operationId = '${op}'` }, { id: "root", roles: ["admin"] });
    assert.strictEqual(res.results.length, 1);
  }

  @test
  async newestFirstAndPaginated() {
    await this.setupAudit({ level: "write" });
    const alice = await this.user();
    const start = Date.now();
    for (let i = 0; i < 3; i++) {
      await this.seed(
        { subjectModel: "Webda/User", subjectKey: alice, operationId: `User.Step${i}` },
        new Date(start + i * 1000)
      );
    }
    const page1 = await this.call("Audit.Subject", { model: "Webda/User", key: alice, limit: 2 }, { id: alice });
    assert.deepStrictEqual(
      page1.results.map((e: any) => e.operationId),
      ["User.Step2", "User.Step1"]
    );
    assert.ok(page1.continuationToken, "a second page is announced");
    const page2 = await this.call(
      "Audit.Subject",
      { model: "Webda/User", key: alice, limit: 2, continuationToken: page1.continuationToken },
      { id: alice }
    );
    assert.deepStrictEqual(
      page2.results.map((e: any) => e.operationId),
      ["User.Step0"]
    );
  }

  @test
  async limitIsClamped() {
    await this.setupAudit({ level: "write" });
    const alice = await this.user();
    await this.seed({ subjectModel: "Webda/User", subjectKey: alice });
    await this.seed({ subjectModel: "Webda/User", subjectKey: alice });
    const res = await this.call("Audit.Subject", { model: "Webda/User", key: alice, limit: -5 }, { id: alice });
    assert.strictEqual(res.results.length, 1, "a negative limit becomes 1");
    const big = await this.call("Audit.Subject", { model: "Webda/User", key: alice, limit: 100000 }, { id: alice });
    assert.strictEqual(big.results.length, 2);
  }

  @test
  async readsWithoutSessionNorFilter() {
    const audit = await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    // A context without session matches no readPermission
    await assert.rejects(
      () => runWithContext(new JsonOpContext(), () => audit.queryEntries()),
      this.isError(WebdaError.Forbidden)
    );
    // Without filter, every entry is returned
    const op = `Seed.${this.unique("All").replace(/[^A-Za-z0-9]/g, "")}`;
    await this.seed({ operationId: op });
    const res = await this.call("Audit.Query", {}, { id: "root", roles: ["admin"] });
    assert.ok(res.results.some((e: any) => e.operationId === op));
  }

  @test
  async subjectOfAModelWithoutPrimaryKeyMetadata() {
    await this.setupAudit({ level: "write", readPermission: "roles CONTAINS 'admin'" });
    class AuditNoPk extends (useModel("Webda/User") as any) {}
    useApplication().addModel("Webda/AuditNoPk", AuditNoPk, { Identifier: "Webda/AuditNoPk" } as any);
    const key = this.unique("nopk");
    await this.seed({ subjectModel: "Webda/AuditNoPk", subjectKey: key, operationId: "AuditNoPk.Delete" });
    // The uuid is the key of a model that declares none
    const res = await this.call(
      "Audit.Subject",
      { model: "Webda/AuditNoPk", key: { uuid: key } },
      { id: "root", roles: ["admin"] }
    );
    assert.deepStrictEqual(
      res.results.map((e: any) => e.operationId),
      ["AuditNoPk.Delete"]
    );
  }

  @test
  async dryRunFailuresAreNotRecorded() {
    const audit = await this.setupAudit();
    const context = new JsonOpContext();
    await waitCoreEvent("Webda.OperationFailure", {
      context,
      operationId: "AuditRec.Fail",
      error: new Error("refused"),
      dryRun: true
    } as any);
    assert.strictEqual((await auditEntries()).length, 0);
    await waitCoreEvent("Webda.OperationFailure", {
      context,
      operationId: "AuditRec.Fail",
      error: new Error("refused")
    } as any);
    assert.strictEqual((await auditEntries()).length, 1);
    // Parameters built without their defaults audit everything
    (audit as any).parameters.level = undefined;
    assert.strictEqual(audit.shouldAudit("AuditRec.Get", true), true);
    // A cleared timestamp is not turned into a date
    const entry = new AuditEntry();
    entry.timestamp = undefined as any;
    assert.strictEqual(entry.timestamp, undefined);
    entry.timestamp = "2026-01-02T03:04:05.000Z" as any;
    assert.strictEqual(entry.timestamp.getTime(), Date.UTC(2026, 0, 2, 3, 4, 5));
  }
}
