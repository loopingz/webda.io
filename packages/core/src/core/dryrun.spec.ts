import { useInstanceStorage } from "./instancestorage.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaApplicationTest, auditEntries, clearAuditEntries } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { HttpContext } from "../contexts/httpcontext.js";
import {
  callOperation,
  registerOperation,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  isReadOnlyOperation,
  matchesOperationPattern,
  matchesAnyPattern,
  maskArguments,
  maskValue,
  resolveDryRun,
  type DryRunResult
} from "./operations.js";
import { registerSchema, hasSchema } from "../schemas/hooks.js";
import { useApplication } from "../application/hooks.js";
import { runAsSystem, runWithContext, useCurrentUser, useCurrentUserId } from "../contexts/execution.js";
import { useDryRun, runDryRun, useDryRunState } from "../contexts/dryrun.js";
import { useSystem } from "../contexts/globaloperationcontext.js";
import { useCoreEvents } from "../events/events.js";
import { Masked } from "../models/decorator.js";
import { AuditService } from "../services/audit.model.js";
import { useWorkerOutput, type WorkerMessage } from "@webda/workout";
import * as WebdaError from "../errors/errors.js";

/**
 * Service used for dry run testing
 */
class DryRunTargetService extends Service {
  called: Record<string, number> = {};
  lastArgs: Record<string, any[]> = {};
  delegateSawDry: boolean = false;
  delegateSawDryAfterAwait: boolean = false;

  static createConfiguration(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  reset() {
    this.called = {};
    this.lastArgs = {};
    this.delegateSawDry = false;
    this.delegateSawDryAfterAwait = false;
    this.sawAsSystem = [];
    this.nested = undefined;
    this.seen = [];
  }

  async deleteUser(ctx: OperationContext): Promise<void> {
    this.called["deleteUser"] = (this.called["deleteUser"] || 0) + 1;
    this.lastArgs["deleteUser"] = [ctx];
    ctx.write({ deleted: true });
  }

  async deleteWithArgs(uuid: string, payload: any): Promise<void> {
    this.called["deleteWithArgs"] = (this.called["deleteWithArgs"] || 0) + 1;
    this.lastArgs["deleteWithArgs"] = [uuid, payload];
  }

  async login(email: string, password: string, device?: any): Promise<void> {
    this.called["login"] = (this.called["login"] || 0) + 1;
    this.lastArgs["login"] = [email, password, device];
    if (email === "unknown@webda.io") {
      throw new WebdaError.Forbidden("Unknown account");
    }
  }

  async pay(...args: any[]): Promise<void> {
    this.lastArgs["pay"] = args;
  }

  async withContext(ctx: OperationContext, token: string): Promise<void> {
    this.lastArgs["withContext"] = [ctx, token];
  }

  async getUser(ctx: OperationContext): Promise<{ id: string; name: string }> {
    this.called["getUser"] = (this.called["getUser"] || 0) + 1;
    return { id: "123", name: "Alice" };
  }

  async checkHealth(): Promise<{ status: string }> {
    this.called["checkHealth"] = (this.called["checkHealth"] || 0) + 1;
    return { status: "ok" };
  }

  async migrate(): Promise<{ report: string }> {
    this.called["migrate"] = (this.called["migrate"] || 0) + 1;
    this.delegateSawDry = useDryRun();
    await new Promise(resolve => setTimeout(resolve, 5));
    this.delegateSawDryAfterAwait = useDryRun();
    return { report: "done" };
  }

  async parentOp(ctx: OperationContext): Promise<void> {
    this.called["parentOp"] = (this.called["parentOp"] || 0) + 1;
    await callOperation(ctx, "Health.Check");
  }

  sawAsSystem: boolean[] = [];
  nested?: OperationContext;
  seen: any[] = [];

  async asSystem(): Promise<void> {
    await runAsSystem(async () => {
      this.sawAsSystem.push(useDryRun());
      await callOperation(useSystem(), "User.Delete");
      this.sawAsSystem.push(useDryRun());
    });
  }

  async callsDelete(ctx: OperationContext): Promise<void> {
    const before = [ctx.getExtension("operation"), ctx.getExtension("operationContext")];
    await callOperation(this.nested ?? ctx, "User.Delete");
    this.seen = [before, [ctx.getExtension("operation"), ctx.getExtension("operationContext")], useDryRun()];
  }
}

@suite
class DryRunTest extends WebdaApplicationTest {
  @test
  async createsAnIsolatedContextOutsideAnOperation() {
    await runAsSystem(async () => {
      assert.strictEqual(useDryRun(), false);
      await runDryRun(async () => {
        assert.strictEqual(useDryRun(), true);
        await Promise.resolve();
        assert.strictEqual(useDryRun(), true);
      });
      assert.strictEqual(useDryRun(), false);
    });
  }

  targetService!: DryRunTargetService;
  audits: AuditService[] = [];

  async afterEach(): Promise<void> {
    await clearAuditEntries();
    for (const audit of this.audits.splice(0)) {
      await audit.stop();
    }
    this.targetService?.reset();
    useApplication().getConfiguration().parameters.dryRun = { allowRequest: false };
    await super.afterEach();
  }

  getTestConfiguration() {
    return {
      parameters: {
        dryRun: {
          allowRequest: false
        }
      },
      services: {
        DryTarget: {
          type: "DryTarget"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/DryTarget", DryRunTargetService);
    app.addModda("Webda/AuditService", AuditService);
  }

  async setupAudit(): Promise<AuditService> {
    const audit = this.registerService(new AuditService("AuditSvc", { operations: ["*"] } as any));
    this.audits.push(audit);
    audit.resolve();
    await audit.init();
    return audit;
  }

  registerOps() {
    const schema = {
      type: "object",
      properties: {
        uuid: { type: "string" },
        payload: {
          type: "object",
          properties: {
            password: { type: "string" },
            token: { type: "string" },
            secretData: { type: "string" },
            normalField: { type: "string" }
          }
        }
      },
      required: ["uuid"]
    };
    useApplication().getSchemas()["deleteWithArgsInput"] = schema as any;
    if (!hasSchema("deleteWithArgsInput")) {
      registerSchema("deleteWithArgsInput", schema);
    }

    const tryRegister = (id: string, opts: any) => {
      try {
        registerOperation(id, opts);
      } catch {
        // already registered
      }
    };

    tryRegister("User.Delete", {
      service: "DryTarget",
      method: "deleteUser",
      input: "void",
      output: "void",
      dryRun: "skip"
    });

    tryRegister("User.DeleteWithArgs", {
      service: "DryTarget",
      method: "deleteWithArgs",
      input: "deleteWithArgsInput",
      output: "void",
      dryRun: "skip"
    });

    tryRegister("User.Get", {
      service: "DryTarget",
      method: "getUser",
      input: "void",
      output: "void"
      // dryRun should default to "execute"
    });

    tryRegister("Health.Check", {
      service: "DryTarget",
      method: "checkHealth",
      input: "void",
      output: "void",
      dryRun: "execute"
    });

    tryRegister("System.Migrate", {
      service: "DryTarget",
      method: "migrate",
      input: "void",
      output: "void",
      dryRun: "delegate"
    });

    tryRegister("Parent.Call", {
      service: "DryTarget",
      method: "parentOp",
      input: "void",
      output: "void",
      dryRun: "delegate"
    });

    tryRegister("System.Switch", {
      service: "DryTarget",
      method: "asSystem",
      input: "void",
      output: "void",
      dryRun: "delegate"
    });

    tryRegister("Order.Checkout", {
      service: "DryTarget",
      method: "callsDelete",
      input: "void",
      output: "void",
      context: { model: "Order" },
      dryRun: "delegate"
    });

    this.targetService = this.getService<DryRunTargetService>("DryTarget");
  }

  @test
  async dryRunFollowsTheExecutionAcrossContexts() {
    this.registerOps();
    const ctx = new OperationContext();
    ctx.setExtension("requestedDryRun", true);
    await callOperation(ctx, "System.Switch");
    // Dry inside runAsSystem, and the operation called with a system context did not run
    assert.deepStrictEqual(this.targetService.sawAsSystem, [true, true]);
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
    assert.strictEqual(useDryRun(), false);
    assert.strictEqual(useDryRunState(), undefined);

    await runDryRun(() => runAsSystem(() => callOperation(useSystem(), "User.Delete")));
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
  }

  @test
  async runDryRunGivesBackTheStateOfItsCaller() {
    this.registerOps();
    const ctx = new OperationContext();
    await runWithContext(ctx, async () => {
      await runDryRun(async () => {
        assert.strictEqual(useDryRun(), true);
        await callOperation(ctx, "User.Delete");
      });
      assert.strictEqual(this.targetService.called["deleteUser"], undefined);
      assert.strictEqual(useDryRun(), false);
      await callOperation(ctx, "User.Delete");
      assert.strictEqual(this.targetService.called["deleteUser"], 1);
    });
    // With a context, the function runs with it
    const other = new OperationContext();
    other.getCurrentUserId = () => "other";
    assert.strictEqual(
      runDryRun(() => useCurrentUserId(), other),
      "other"
    );
  }

  @test
  async nestedDryCallLeavesTheCallerAsItWas() {
    this.registerOps();
    const config = useApplication().getConfiguration();
    config.parameters.dryRun = { enforce: ["User.Delete"] };
    const ctx = new WebContext(new HttpContext("localhost", "POST", "/orders/checkout", "http", 80, {}));
    await callOperation(ctx, "Order.Checkout");
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
    const [before, after, dry] = this.targetService.seen;
    assert.deepStrictEqual(before, ["Order.Checkout", { model: "Order" }]);
    // The nested operation gave back the operation of its caller, which is not dry
    assert.deepStrictEqual(after, before);
    assert.strictEqual(dry, false);
    // The call of the transport ran for real
    assert.strictEqual(ctx.getResponseHeaders()["X-Webda-Dry-Run"], undefined);
    assert.strictEqual(ctx.getExtension("operationDepth"), undefined);
  }

  @test
  async requestDeclinedByAnExcludedOperationIsNotAskedAgainOnItsContext() {
    this.registerOps();
    const config = useApplication().getConfiguration();
    config.parameters.dryRun = { allowRequest: true, exclude: ["Order.*"] };
    const ctx = new WebContext(
      new HttpContext("localhost", "POST", "/orders/checkout", "http", 80, { "x-webda-dry-run": "true" })
    );
    await callOperation(ctx, "Order.Checkout");
    assert.strictEqual(this.targetService.called["deleteUser"], 1);
    assert.strictEqual(ctx.getResponseHeaders()["X-Webda-Dry-Run"], undefined);
    // A call made with another context is resolved with that context
    this.targetService.nested = new OperationContext().setExtension("requestedDryRun", true);
    await callOperation(ctx, "Order.Checkout");
    assert.strictEqual(this.targetService.called["deleteUser"], 1);
    assert.strictEqual(JSON.parse(this.targetService.nested.getOutput()).dryRun, true);
  }

  @test
  async isReadOnlyOperationHelper() {
    assert.strictEqual(isReadOnlyOperation("User.Get"), true);
    assert.strictEqual(isReadOnlyOperation("Users.Query"), true);
    assert.strictEqual(isReadOnlyOperation("User.Delete"), false);
    assert.strictEqual(isReadOnlyOperation("User.Create"), false);

    assert.strictEqual(isReadOnlyOperation("Custom.Op", { rest: { method: "get" } } as any), true);
    assert.strictEqual(isReadOnlyOperation("Custom.Op", { rest: { method: "GET" } } as any), true);
    assert.strictEqual(isReadOnlyOperation("Custom.Op", { rest: { method: "post" } } as any), false);

    assert.strictEqual(isReadOnlyOperation("User.Get", { mcp: { readOnly: false } } as any), false);
    assert.strictEqual(isReadOnlyOperation("User.Delete", { mcp: { readOnly: true } } as any), true);
  }

  @test
  matchingAndMaskingHandleBoundaryInputs() {
    assert.throws(() => matchesOperationPattern("x".repeat(1025), "other"), /too long/);
    assert.strictEqual(matchesOperationPattern("Task.???", "Task.Get"), true);
    assert.strictEqual(matchesAnyPattern(undefined, "Task.Get"), false);
    assert.strictEqual(matchesAnyPattern("*" as any, "Task.Get"), false);
    assert.strictEqual(matchesAnyPattern([], "Task.Get"), false);
    const cyclic: any = { password: "secret", data: [null, undefined, 1, { token: "hidden" }] };
    cyclic.self = cyclic;
    assert.deepStrictEqual(maskValue(cyclic), {
      password: "********",
      data: [null, undefined, 1, { token: "********" }],
      self: "[Circular]"
    });
    assert.strictEqual(maskValue({ getValue: () => "secret" }), "********");
    assert.deepStrictEqual(maskValue({ getValue: "ordinary" }), { getValue: "ordinary" });
    const date = new Date();
    const pattern = /x/;
    assert.strictEqual(maskValue(date), date);
    assert.strictEqual(maskValue(pattern), pattern);
  }

  @test
  async explicitRequestsAndHeaderVariantsResolveDryRun() {
    const config = useApplication().getConfiguration();
    config.parameters.dryRun = { allowRequest: true };
    const ctx = new OperationContext();
    ctx.setExtension("requestedDryRun", true);
    assert.strictEqual(resolveDryRun(ctx, "User.Delete"), true);
    await runWithContext(ctx, () => runDryRun(() => assert.strictEqual(useDryRun(), true)));
    for (const header of ["true", ["true"], "false", ["false"], undefined]) {
      const expected = header === "true" || (Array.isArray(header) && header[0] === "true");
      assert.strictEqual(resolveDryRun({ getHeader: () => header } as any, "User.Delete"), expected);
      assert.strictEqual(
        resolveDryRun({ getHttpContext: () => ({ getHeader: () => header }) } as any, "User.Delete"),
        expected
      );
    }
    assert.strictEqual(resolveDryRun(undefined, "User.Delete"), false);
  }

  @test
  async excludesRestoreRequestedStateAndSkippedStreamsStayStreams() {
    this.registerOps();
    const config = useApplication().getConfiguration();
    config.parameters.dryRun = { exclude: ["User.Delete"] };
    const excluded = new OperationContext();
    excluded.setExtension("requestedDryRun", true);
    await callOperation(excluded, "User.Delete");
    assert.strictEqual(this.targetService.called.deleteUser, 1);
    assert.strictEqual(excluded.getExtension("requestedDryRun"), true);
    config.parameters.dryRun = { enabled: true };
    for (const [index, definition] of [
      { streaming: "server" },
      { streaming: "bidi" },
      { generator: true },
      {}
    ].entries()) {
      const id = `Dry.Stream${index}`;
      registerOperation(id, { service: "DryTarget", method: "deleteUser", input: "void", ...definition } as any);
      const ctx = new OperationContext();
      if (definition.streaming === "bidi") ctx.setExtension("operationInputStream", (async function* incoming() {})());
      ctx.setHeader = () => {
        throw new Error("Headers unavailable");
      };
      await callOperation(ctx, id);
      assert.strictEqual(ctx.getExtension("operationStreaming"), index < 3 ? true : undefined);
      assert.strictEqual(JSON.parse(ctx.getOutput()).dryRun, true);
    }
  }

  @test
  async implicitWritePoliciesRetainTheSubjectAndContextHelpers() {
    this.registerOps();
    registerOperation("Dry.Subject", {
      service: "DryTarget",
      method: "deleteUser",
      input: "void",
      context: { model: "Webda/User" }
    } as any);
    const ctx = new OperationContext();
    ctx.parameters = { uuid: "subject-id" };
    ctx.setExtension("requestedDryRun", true);
    ctx.getCurrentUserId = () => "subject-id";
    const user = { uuid: "subject-id" };
    ctx.getCurrentUser = async () => user as any;
    await runWithContext(ctx, async () => {
      assert.strictEqual(useCurrentUserId(), "subject-id");
      assert.strictEqual(await useCurrentUser(), user);
    });
    delete useInstanceStorage().operations["Dry.Subject"].dryRun;
    await callOperation(ctx, "Dry.Subject");
    assert.deepStrictEqual(JSON.parse(ctx.getOutput()).subject, { model: "Webda/User", key: "subject-id" });
    assert.strictEqual(this.targetService.called.deleteUser, undefined);
    registerOperation("Dry.Get", { service: "DryTarget", method: "getUser", input: "void" } as any);
    delete useInstanceStorage().operations["Dry.Get"].dryRun;
    const read = new OperationContext();
    read.setExtension("requestedDryRun", true);
    await callOperation(read, "Dry.Get");
    assert.strictEqual(this.targetService.called.getUser, 1);
  }

  @test
  async skipInDryContext() {
    this.registerOps();

    const dryEvents: any[] = [];
    const successEvents: any[] = [];
    const offDry = useCoreEvents("Webda.OperationDryRun", evt => dryEvents.push(evt));
    const offSuccess = useCoreEvents("Webda.OperationSuccess", evt => successEvents.push(evt));

    const messages: WorkerMessage[] = [];
    const logListener = (msg: WorkerMessage) => messages.push(msg);
    useWorkerOutput().on("message", logListener);

    try {
      const ctx = new OperationContext();
      await runDryRun(async () => {
        await callOperation(ctx, "User.Delete");
      }, ctx);

      // Method was not called
      assert.strictEqual(this.targetService.called["deleteUser"], undefined);

      // Context output is DryRunResult
      const output = JSON.parse(ctx.getOutput());
      assert.strictEqual(output.dryRun, true);
      assert.strictEqual(output.operationId, "User.Delete");
      assert.deepStrictEqual(output.arguments, []);

      // Webda.OperationDryRun emitted
      assert.strictEqual(dryEvents.length, 1);
      assert.strictEqual(dryEvents[0].operationId, "User.Delete");

      // Webda.OperationSuccess emitted with dryRun: true
      assert.strictEqual(successEvents.length, 1);
      assert.strictEqual(successEvents[0].dryRun, true);

      // INFO log contains DRY RUN User.Delete
      const dryLog = messages.find(
        m =>
          m.type === "log" &&
          m.log?.level === "INFO" &&
          m.log?.args?.some(part => String(part).includes("DRY RUN User.Delete"))
      );
      assert.ok(dryLog, "Expected an INFO log containing 'DRY RUN User.Delete'");
    } finally {
      offDry();
      offSuccess();
      useWorkerOutput().off("message", logListener);
    }
  }

  @test
  async secretMaskingInDryRun() {
    this.registerOps();

    const ctx = new OperationContext();
    ctx.setParameters({
      uuid: "user-1",
      payload: {
        password: "SuperSecretPassword123",
        token: "tok_secret_abc",
        secretData: "my-secret-value",
        normalField: "public-info"
      }
    });

    await runDryRun(async () => {
      await callOperation(ctx, "User.DeleteWithArgs");
    }, ctx);

    assert.strictEqual(this.targetService.called["deleteWithArgs"], undefined);

    const output: DryRunResult = JSON.parse(ctx.getOutput());
    assert.strictEqual(output.dryRun, true);
    assert.strictEqual(output.operationId, "User.DeleteWithArgs");

    const payloadArg = (output.arguments as any[])[1];
    assert.strictEqual(payloadArg.normalField, "public-info");
    assert.strictEqual(payloadArg.password, "********");
    assert.strictEqual(payloadArg.token, "********");
    assert.strictEqual(payloadArg.secretData, "********");
  }

  @test
  async maskedFieldsOfTheModelInARequest() {
    this.registerOps();
    /** A model with fields that are not shown */
    class PaymentCard {
      @Masked("XXXX-XXXX-XXXX-____")
      number: string = "";
      @Masked
      pin: string = "";
    }
    registerOperation("Card.Pay", {
      service: "DryTarget",
      method: "deleteWithArgs",
      input: "deleteWithArgsInput",
      output: "void",
      dryRun: "skip",
      context: { model: PaymentCard }
    } as any);
    const events: any[] = [];
    const off = useCoreEvents("Webda.OperationDryRun", event => void events.push(event.arguments));
    const ctx = new OperationContext();
    // As a request gives it: an object that is not an instance of the model
    ctx.setParameters({ uuid: "card-1", payload: { number: "1234-5678-9012-3456", pin: "0000", label: "mine" } });
    try {
      await runDryRun(() => callOperation(ctx, "Card.Pay"), ctx);
    } finally {
      off();
    }
    const expected = ["card-1", { number: "XXXX-XXXX-XXXX-3456", pin: "********", label: "mine" }];
    assert.deepStrictEqual(JSON.parse(ctx.getOutput()).arguments, expected);
    assert.deepStrictEqual(events, [expected]);
  }

  /**
   * Register an operation of the test service with the schema of its parameters
   * @param id - the operation
   * @param method - the method of the test service
   * @param schema - the input schema
   * @param more - more of the definition
   */
  registerWithSchema(id: string, method: string, schema: any, more: any = {}) {
    this.targetService = this.getService<DryRunTargetService>("DryTarget");
    useApplication().getSchemas()[`${id}.input`] = schema;
    registerOperation(id, { service: "DryTarget", method, input: `${id}.input`, output: "void", ...more } as any);
  }

  /**
   * Call an operation and collect what its listeners, the audit and the logs receive
   * @param operationId - the operation
   * @param input - the input of the call
   * @param dry - call it dry
   * @returns the arguments of each event, the audit entries, the output and the `DRY RUN` log
   */
  async collectArguments(operationId: string, input: any, dry: boolean = false) {
    await clearAuditEntries();
    const audit = this.audits[0] ?? (await this.setupAudit());
    (audit as any).parameters.recordInput = true;
    const events: Record<string, any> = {};
    const logs: any[] = [];
    const logListener = (m: WorkerMessage) => {
      if (m.type === "log" && m.log?.args?.[0] === `DRY RUN ${operationId}`) logs.push(m.log.args.slice(1));
    };
    useWorkerOutput().on("message", logListener);
    const offs = (["Webda.OperationSuccess", "Webda.OperationFailure", "Webda.OperationDryRun"] as const).map(name =>
      useCoreEvents(name, event => {
        if (event.operationId === operationId) events[name.substring(6)] = (event as any).arguments;
      })
    );
    const ctx = new OperationContext();
    ctx.setParameters(input);
    let error: any;
    try {
      await (dry ? runDryRun(() => callOperation(ctx, operationId), ctx) : callOperation(ctx, operationId));
    } catch (err) {
      error = err;
    } finally {
      offs.forEach(off => off());
      useWorkerOutput().off("message", logListener);
    }
    const output = ctx.getOutput();
    return {
      events,
      error,
      logs,
      output: output ? JSON.parse(output) : undefined,
      audit: (await auditEntries()).filter(e => e.operationId === operationId).map(e => e.input)
    };
  }

  @test
  async secretInAPositionalArgumentIsMasked() {
    this.registerWithSchema(
      "Account.Login",
      "login",
      {
        type: "object",
        properties: { email: { type: "string" }, password: { type: "string" }, device: { type: "object" } },
        required: ["email", "password"]
      },
      { dryRun: "skip" }
    );
    const device = { name: "phone", refreshToken: "rt-1", keys: [{ secret: "s-1", id: 1 }] };
    const masked = [
      "me@webda.io",
      "********",
      { name: "phone", refreshToken: "********", keys: [{ secret: "********", id: 1 }] }
    ];

    // The operation receives its values, every listener and record their masked form
    const real = await this.collectArguments("Account.Login", { email: "me@webda.io", password: "Clear#1", device });
    assert.deepStrictEqual(this.targetService.lastArgs["login"], ["me@webda.io", "Clear#1", device]);
    assert.deepStrictEqual(real.events, { OperationSuccess: masked });
    assert.deepStrictEqual(real.audit, [masked]);

    const failed = await this.collectArguments("Account.Login", { email: "unknown@webda.io", password: "Clear#2" });
    assert.ok(failed.error instanceof WebdaError.Forbidden);
    assert.deepStrictEqual(failed.events, { OperationFailure: ["unknown@webda.io", "********", undefined] });
    assert.deepStrictEqual(failed.audit, [["unknown@webda.io", "********", undefined]]);

    const dry = await this.collectArguments(
      "Account.Login",
      { email: "me@webda.io", password: "Clear#3", device },
      true
    );
    assert.strictEqual(this.targetService.called["login"], 2);
    assert.deepStrictEqual(dry.events, { OperationDryRun: masked, OperationSuccess: masked });
    assert.deepStrictEqual(dry.output.arguments, masked);
    // The logger has its own redaction of the keys of an object
    assert.deepStrictEqual(dry.logs[0].slice(0, 2), ["me@webda.io", "********"]);
    assert.ok(!JSON.stringify(dry.logs).includes("rt-1"));
  }

  @test
  async maskedFieldsOfTheModelInPositionalArguments() {
    /** A model with fields that are not shown */
    class StoredCard {
      @Masked("XXXX-XXXX-XXXX-____")
      number: string = "";
      @Masked
      pin: string = "";
      label: string = "";
      history: any[] = [];
    }
    // As the operations of a model are declared: one argument per attribute
    this.registerWithSchema(
      "StoredCard.Create",
      "pay",
      {
        type: "object",
        properties: {
          label: { type: "string" },
          number: { type: "string" },
          pin: { type: "string" },
          history: { type: "array" }
        }
      },
      { context: { model: StoredCard } }
    );
    const input = { label: "mine", number: "1234-5678-9012-3456", pin: "0000", history: [{ password: "old", at: 1 }] };
    const result = await this.collectArguments("StoredCard.Create", input);
    assert.deepStrictEqual(this.targetService.lastArgs["pay"], ["mine", "1234-5678-9012-3456", "0000", input.history]);
    const masked = ["mine", "XXXX-XXXX-XXXX-3456", "********", [{ password: "********", at: 1 }]];
    assert.deepStrictEqual(result.events, { OperationSuccess: masked });
    assert.deepStrictEqual(result.audit, [masked]);
    // An attribute that is not sent stays absent
    const partial = await this.collectArguments("StoredCard.Create", { label: "other" });
    assert.deepStrictEqual(partial.events, { OperationSuccess: ["other", undefined, undefined, undefined] });
  }

  @test
  async contextArgumentIsNotDumped() {
    this.registerWithSchema("Account.Rotate", "withContext", {
      type: "object",
      properties: { token: { type: "string" } },
      "x-webda-arguments": ["ctx", "token"],
      "x-webda-context": ["ctx"]
    });
    const result = await this.collectArguments("Account.Rotate", { token: "tok-1" });
    assert.ok(this.targetService.lastArgs["withContext"][0] instanceof OperationContext);
    assert.strictEqual(this.targetService.lastArgs["withContext"][1], "tok-1");
    assert.deepStrictEqual(result.events, { OperationSuccess: ["[Context]", "********"] });
    assert.deepStrictEqual(result.audit, [["[Context]", "********"]]);

    // A streamed input passes the stream as its single argument, not positional schema properties
    useApplication().getSchemas()["Account.StreamInput"] = {
      type: "object",
      properties: { token: { type: "string" } },
      "x-webda-stream": true
    } as any;
    const stream = (async function* emptyStream() {})();
    assert.deepStrictEqual(maskArguments([stream], undefined, { input: "Account.StreamInput" }), [{}]);
  }

  @test
  async executeDefaultRunsNormallyInDryContext() {
    this.registerOps();

    const successEvents: any[] = [];
    const off = useCoreEvents("Webda.OperationSuccess", evt => successEvents.push(evt));

    try {
      const ctx = new OperationContext();
      await runDryRun(async () => {
        await callOperation(ctx, "User.Get");
      }, ctx);

      // Method was executed
      assert.strictEqual(this.targetService.called["getUser"], 1);

      // Normal output
      const output = JSON.parse(ctx.getOutput());
      assert.strictEqual(output.name, "Alice");

      // Webda.OperationSuccess had dryRun: true
      assert.strictEqual(successEvents.length, 1);
      assert.strictEqual(successEvents[0].dryRun, true);
    } finally {
      off();
    }
  }

  @test
  async delegateOperationReadsUseDryRun() {
    this.registerOps();

    // Call normally (not dry)
    const normalCtx = new OperationContext();
    await callOperation(normalCtx, "System.Migrate");
    assert.strictEqual(this.targetService.called["migrate"], 1);
    assert.strictEqual(this.targetService.delegateSawDry, false);
    assert.strictEqual(this.targetService.delegateSawDryAfterAwait, false);

    // Call in dry mode
    this.targetService.reset();
    const dryCtx = new OperationContext();
    await runDryRun(async () => {
      await callOperation(dryCtx, "System.Migrate");
    }, dryCtx);

    assert.strictEqual(this.targetService.called["migrate"], 1);
    assert.strictEqual(this.targetService.delegateSawDry, true);
    assert.strictEqual(this.targetService.delegateSawDryAfterAwait, true);
  }

  @test
  async refusalsAndValidationThrownInDryMode() {
    this.registerOps();

    // Authorizer refusal
    const authorizer = async (_ctx: any, opId: string) => {
      if (opId === "User.Delete") return "ForbiddenByAuthorizer";
      return true;
    };
    registerOperationAuthorizer(authorizer);

    try {
      const ctx = new OperationContext();
      await assert.rejects(() => runDryRun(() => callOperation(ctx, "User.Delete"), ctx), WebdaError.Forbidden);
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }

    // Schema validation failure
    const invalidCtx = new OperationContext();
    invalidCtx.setParameters({
      // missing required uuid
      payload: {}
    });

    await assert.rejects(
      () => runDryRun(() => callOperation(invalidCtx, "User.DeleteWithArgs"), invalidCtx),
      WebdaError.BadRequest
    );
  }

  @test
  async enforcePatternForcesDryRunAndWinsOverExclude() {
    this.registerOps();

    const config = useApplication().getConfiguration();
    config.parameters ??= {};
    config.parameters.dryRun = {
      enforce: ["User.Delete"],
      exclude: ["User.*"]
    };

    const ctx = new OperationContext();
    // No request flag passed!
    await callOperation(ctx, "User.Delete");

    // Enforce made it dry, exclude did NOT override enforce
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
    const output = JSON.parse(ctx.getOutput());
    assert.strictEqual(output.dryRun, true);
    // Dry for that call only: the next one on the same context runs
    assert.strictEqual(ctx.getExtension("dryRun"), undefined);
    await callOperation(ctx, "Health.Check");
    assert.strictEqual(this.targetService.called["checkHealth"], 1);
  }

  @test
  async enabledWithExcludeRunsExcludedNormally() {
    this.registerOps();

    const config = useApplication().getConfiguration();
    config.parameters ??= {};
    config.parameters.dryRun = {
      enabled: true,
      exclude: ["Health.*"]
    };

    // Health.Check is excluded, so it should run normally
    const healthCtx = new OperationContext();
    await callOperation(healthCtx, "Health.Check");
    assert.strictEqual(this.targetService.called["checkHealth"], 1);

    // User.Delete is NOT excluded, so enabled: true makes it dry
    const deleteCtx = new OperationContext();
    await callOperation(deleteCtx, "User.Delete");
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
    const output = JSON.parse(deleteCtx.getOutput());
    assert.strictEqual(output.dryRun, true);
  }

  @test
  async restHeaderRespectedOnlyWhenAllowed() {
    this.registerOps();

    const config = useApplication().getConfiguration();
    config.parameters ??= {};
    config.parameters.dryRun = {
      allowRequest: false
    };

    // Header sent, but allowRequest is false -> should NOT be dry
    const httpCtx1 = new HttpContext("localhost", "POST", "/users/123", "http", 80, {
      "x-webda-dry-run": "true"
    });
    const webCtx1 = new WebContext(httpCtx1);
    await callOperation(webCtx1, "User.Delete");
    assert.strictEqual(this.targetService.called["deleteUser"], 1);
    assert.strictEqual(webCtx1.getResponseHeaders()["X-Webda-Dry-Run"], undefined);

    // Turn allowRequest: true
    config.parameters.dryRun.allowRequest = true;
    this.targetService.reset();

    const httpCtx2 = new HttpContext("localhost", "POST", "/users/123", "http", 80, {
      "x-webda-dry-run": "true"
    });
    const webCtx2 = new WebContext(httpCtx2);
    await callOperation(webCtx2, "User.Delete");
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);
    assert.strictEqual(webCtx2.getResponseHeaders()["X-Webda-Dry-Run"], "true");
  }

  @test
  async nestedOperationInheritsDryRun() {
    this.registerOps();

    // Even if Health.* is in exclude, if called from inside a dry operation, it stays dry!
    const config = useApplication().getConfiguration();
    config.parameters ??= {};
    config.parameters.dryRun = {
      exclude: ["Health.*"]
    };

    const ctx = new OperationContext();
    await runDryRun(async () => {
      await callOperation(ctx, "Parent.Call");
    }, ctx);

    assert.strictEqual(this.targetService.called["parentOp"], 1);
    // The caller is not dry once runDryRun returned
    assert.strictEqual(useDryRun(), false);
  }

  @test
  async noAuditRecordWrittenForDryCall() {
    this.registerOps();
    const audit = await this.setupAudit();

    const ctx = new OperationContext();
    await runDryRun(async () => {
      await callOperation(ctx, "User.Delete");
    }, ctx);

    // User.Delete was skipped in dry mode
    assert.strictEqual(this.targetService.called["deleteUser"], undefined);

    // No audit entry was recorded
    assert.strictEqual((await auditEntries()).length, 0);
  }
}
