import { useInstanceStorage } from "./instancestorage.js";
import { suite, test } from "@webda/test";
import { getMetadata } from "@webda/decorators";
import * as assert from "assert";
import { vi } from "vitest";
import { useWorkerOutput } from "@webda/workout";
import {
  registerOperation,
  listOperations,
  callOperation,
  resolveArguments,
  Operation,
  RestParameters,
  GrpcParameters,
  GraphQLParameters,
  canCallOperation,
  probeOperation,
  getOperationRefusal,
  checkOperationPermission,
  checkOperationMfa,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  listOperationAuthorizers,
  toOperationOutput,
  toOperationOutputAsync,
  useCoreEvents,
  registerOperationTransactionParticipant,
  unregisterOperationTransactionParticipant,
  listOperationTransactionParticipants,
  runWithTransaction,
  useOperationTransaction,
  runAsSystem
} from "../index.js";
import type { OperationTransactionParticipant } from "../index.js";
import { getOperationStreaming, validateOperationInput } from "./operations.js";
import * as WebdaError from "../errors/errors.js";
import type { OperationDefinition } from "../index.js";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { OperationContext } from "../contexts/operationcontext.js";
import * as WebdaError from "../errors/errors.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { Application } from "../application/application.js";
import { authenticatedSession, Session } from "../session/session.js";
import { registerSchema } from "../schemas/hooks.js";
import { MfaRequired, MfaStepUpRequired } from "../errors/mfa.js";
import { scopeAuthorizer } from "../services/scopeauthorizer.js";
import { runAsSystem, runWithContext, useContext } from "../contexts/execution.js";
import { useSystem } from "../contexts/globaloperationcontext.js";
import { InstanceCache } from "../cache/cache.js";

/**
 * Fake operation context that allows setting custom input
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

/**
 * Service with an operation method for testing
 */
class OperationTestService extends Service {
  called: boolean = false;

  constructor(name: string, params: Partial<ServiceParameters> = {}) {
    super(name, new ServiceParameters().load(params));
  }

  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async doSomething(ctx: OperationContext) {
    this.called = true;
    ctx.write("done");
  }

  async doFail(_ctx: OperationContext) {
    throw new Error("Operation failed");
  }

  async writeAndReturn(ctx: OperationContext) {
    ctx.write("written");
    return "returned";
  }

  computed: number = 0;

  @InstanceCache()
  async cachedVersion(...args: any[]) {
    this.computed++;
    return `computed with ${args.length} arguments`;
  }
}

@suite
class RegisterOperationTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      services: {
        OpService: {
          type: "OperationTestService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/OperationTestService", OperationTestService);
  }

  @test
  async registerOperationBasic() {
    // Register a valid operation
    registerOperation("OpService.DoSomething", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });

    // Verify it appears in listOperations
    const ops = listOperations();
    assert.ok(ops["OpService.DoSomething"]);
    // service and method should be stripped from the list
    assert.strictEqual(ops["OpService.DoSomething"]["service"], undefined);
    assert.strictEqual(ops["OpService.DoSomething"]["method"], undefined);
    assert.strictEqual(ops["OpService.DoSomething"].id, "OpService.DoSomething");
  }

  @test
  async registerOperationBadNaming() {
    // Operation IDs must match ^([A-Z][A-Za-z0-9]*.)*([A-Z][a-zA-Z0-9]*)$
    assert.throws(
      () =>
        registerOperation("lowercase", {
          service: "OpService",
          method: "doSomething",
          input: "void",
          output: "void"
        }),
      /OperationId lowercase must match/
    );
    assert.throws(
      () =>
        registerOperation("has-dash.Op", {
          service: "OpService",
          method: "doSomething",
          input: "void",
          output: "void"
        }),
      /OperationId has-dash.Op must match/
    );
  }

  @test
  async registerOperationMissingServiceAndModel() {
    // Must have service or model
    assert.throws(
      () =>
        registerOperation("Op.NoTarget", {
          method: "doSomething",
          input: "void",
          output: "void"
        } as any),
      /must have a service or a model/
    );
  }

  @test
  async registerOperationBadService() {
    // Service exists but method does not
    assert.throws(
      () =>
        registerOperation("Op.BadMethod", {
          service: "OpService",
          method: "nonExistentMethod",
          input: "void",
          output: "void"
        }),
      /method nonExistentMethod not found/
    );
  }

  @test
  async registerOperationUnknownService() {
    // Service does not exist
    assert.throws(
      () =>
        registerOperation("Op.Unknown", {
          service: "NonExistentService",
          method: "doSomething",
          input: "void",
          output: "void"
        }),
      /method doSomething not found/
    );
  }

  @test
  async registerOperationWithInputSchema() {
    // An input schema that does not exist would leave the input unchecked
    assert.throws(
      () =>
        registerOperation("OpService.WithBadInput", {
          service: "OpService",
          method: "doSomething",
          input: "nonexistent.schema",
          output: "void"
        }),
      /Operation OpService.WithBadInput: its input schema 'nonexistent.schema' does not exist/
    );
    assert.strictEqual(listOperations()["OpService.WithBadInput"], undefined);
    // A schema registered at run time is known
    registerSchema("registered.at.runtime", { type: "object" }, true);
    registerOperation("OpService.WithRegisteredInput", {
      service: "OpService",
      method: "doSomething",
      input: "registered.at.runtime",
      output: ""
    });
    assert.strictEqual(listOperations()["OpService.WithRegisteredInput"].input, "registered.at.runtime");
    assert.strictEqual(listOperations()["OpService.WithRegisteredInput"].output, "void");
  }

  @test
  async listOperationsEmpty() {
    // Before registering any operations, list should be empty (or contain only previously registered)
    const ops = listOperations();
    assert.ok(typeof ops === "object");
  }

  @test
  async listOperationsMultiple() {
    registerOperation("OpService.First", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    registerOperation("OpService.Second", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    const ops = listOperations();
    assert.ok(ops["OpService.First"]);
    assert.ok(ops["OpService.Second"]);
  }

  @test
  async anInputWithoutDeclaredPropertiesHoldsNoQueryToCheck() {
    const service: any = useInstanceStorage().core.getServices()["OpService"];
    service.free = (input: any) => input;
    const schemas = useApplication().getSchemas();
    schemas["OpService.free.input"] = { type: "object" };
    registerOperation("OpService.Free", { service: "OpService", method: "free", input: "OpService.free.input" });
    try {
      const ctx = new FakeOpContext();
      ctx.setInput(JSON.stringify({ query: "name = " }));
      await callOperation(ctx, "OpService.Free");
      assert.strictEqual(ctx.getOutput(), '{"query":"name = "}');
    } finally {
      delete useInstanceStorage().operations["OpService.Free"];
      delete schemas["OpService.free.input"];
    }
  }

  @test
  async outputIsValidatedWhenTheApplicationAsksForIt() {
    const service: any = useInstanceStorage().core.getServices()["OpService"];
    let result: any = { name: 12 };
    service.answer = () => result;
    const app: any = useApplication();
    const parameters = app.getConfiguration().parameters;
    app.getSchemas()["OpService.answer.output"] = {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"]
    };
    app.getSchemas()["OpService.broken.output"] = { $ref: "elsewhere.json#/definitions/Missing" };
    registerOperation("OpService.Answer", {
      service: "OpService",
      method: "answer",
      output: "OpService.answer.output"
    });
    registerOperation("OpService.Broken", {
      service: "OpService",
      method: "answer",
      output: "OpService.broken.output"
    });
    registerOperation("OpService.Silent", { service: "OpService", method: "answer" });
    const warnings: string[] = [];
    const listener = (msg: any) =>
      msg.type === "log" && msg.log?.level === "WARN" && warnings.push(msg.log.args.join(" "));
    useWorkerOutput().on("message", listener);
    const call = async (id: string) => {
      const ctx = new OperationContext();
      await callOperation(ctx, id);
      return ctx.getOutput();
    };
    try {
      // Not checked by default: the tests ask for it
      assert.strictEqual(parameters.operationOutputValidation, "error");
      delete parameters.operationOutputValidation;
      assert.strictEqual(await call("OpService.Answer"), '{"name":12}');
      parameters.operationOutputValidation = "off";
      assert.strictEqual(await call("OpService.Answer"), '{"name":12}');
      assert.deepStrictEqual(warnings, []);

      parameters.operationOutputValidation = "warn";
      assert.strictEqual(await call("OpService.Answer"), '{"name":12}');
      assert.deepStrictEqual(warnings.splice(0), [
        "Operation OpService.Answer: its result does not match its output schema 'OpService.answer.output': /name must be string"
      ]);
      result = {};
      await call("OpService.Answer");
      assert.match(warnings.splice(0)[0], /: \/ must have required property 'name'$/);

      parameters.operationOutputValidation = "error";
      await assert.rejects(() => call("OpService.Answer"), /Operation OpService.Answer: its result does not match/);
      result = { name: "ok" };
      assert.strictEqual(await call("OpService.Answer"), '{"name":"ok"}');
      // Without an output schema, with bytes or with a schema that cannot be compiled: not checked
      assert.strictEqual(await call("OpService.Silent"), '{"name":"ok"}');
      assert.strictEqual(await call("OpService.Broken"), '{"name":"ok"}');
      assert.strictEqual(await call("OpService.Broken"), '{"name":"ok"}');
      assert.strictEqual(warnings.length, 1);
      assert.match(
        warnings[0],
        /Operation OpService.Broken: its output schema 'OpService.broken.output' cannot be used/
      );
      result = Buffer.from("bytes");
      assert.strictEqual(await call("OpService.Answer"), "bytes");
      // An object of a model is checked on what it holds: its Create accepts one without its required attributes
      app.getSchemas()["Test/Answer"] = app.getSchemas()["OpService.answer.output"];
      app.getModels()["Test/Answer"] = { Metadata: { Schemas: { Output: app.getSchemas()["Test/Answer"] } } };
      registerOperation("OpService.Model", { service: "OpService", method: "answer", output: "Test/Answer" });
      result = {};
      assert.strictEqual(await call("OpService.Model"), "{}");
      assert.strictEqual(await call("OpService.Model"), "{}");
      result = { name: 12 };
      await assert.rejects(() => call("OpService.Model"), /output schema 'Test\/Answer': \/name must be string/);
    } finally {
      delete app.getSchemas()["Test/Answer"];
      delete app.getModels()["Test/Answer"];
      useWorkerOutput().off("message", listener);
      parameters.operationOutputValidation = "error";
      delete app.getSchemas()["OpService.answer.output"];
      delete app.getSchemas()["OpService.broken.output"];
    }
  }

  @test
  async registerOperationWithOutputSchema() {
    assert.throws(
      () =>
        registerOperation("OpService.WithBadOutput", {
          service: "OpService",
          method: "doSomething",
          input: "void",
          output: "nonexistent.output.schema"
        }),
      /Operation OpService.WithBadOutput: its output schema 'nonexistent.output.schema' does not exist/
    );
  }

  @test
  async registerOperationOverwrite() {
    // Register same operation ID twice - should overwrite
    registerOperation("OpService.Overwrite", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    registerOperation("OpService.Overwrite", {
      service: "OpService",
      method: "doFail",
      input: "void",
      output: "void"
    });
    const ops = listOperations();
    assert.ok(ops["OpService.Overwrite"]);
  }

  @test
  async callOperationUnknown() {
    // callOperation on unknown operation should throw NotFound
    const ctx = new FakeOpContext();
    await ctx.init();
    // checkOperation calls checkOperationPermission which throws NotFound for unknown
    await assert.rejects(() => callOperation(ctx, "Unknown.Op"), /Unknown/);
  }

  @test
  async callOperationSetsExtension() {
    // Register a valid operation so checkOperationPermission passes
    registerOperation("OpService.TestExt", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    // callOperation will call checkOperation which uses this.validateSchema
    // Since the operation has no input/parameters, checkOperation passes
    // But callOperation then uses this.getService which will fail
    // This tests the extension-setting and event-emitting paths
    try {
      await callOperation(ctx, "OpService.TestExt");
    } catch {
      // Expected - this.getService is not a function in standalone context
    }
    // The operation extension should have been set before the error
    assert.strictEqual(ctx.getExtension("operation"), "OpService.TestExt");
    // The event extension should be cleared in finally
    assert.strictEqual(ctx.getExtension("event"), undefined);
  }

  @test
  async authorizersRefusingWithoutAReason() {
    registerOperation("OpService.Authorized", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setSession(new Session());
    const refuses = async () => false as const;
    const fails = async () => {
      throw "not an error";
    };
    registerOperationAuthorizer(refuses);
    try {
      assert.strictEqual(await probeOperation(ctx, "OpService.Authorized"), "refused");
      assert.strictEqual(await canCallOperation(ctx, "OpService.Authorized"), false);
    } finally {
      unregisterOperationAuthorizer(refuses);
    }
    registerOperationAuthorizer(fails as any);
    try {
      assert.strictEqual(await probeOperation(ctx, "OpService.Authorized"), "authorizer error");
    } finally {
      unregisterOperationAuthorizer(fails as any);
    }
    assert.strictEqual(await probeOperation(ctx, "OpService.Authorized"), true);
  }

  @test
  async theRefusalOfACallIsTheErrorTheCallThrows() {
    registerOperation("OpService.Refusable", {
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setSession(new Session());
    let answer: true | string | Error = true;
    const authorizer = async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const refusal = () => getOperationRefusal(ctx, "OpService.Refusable", { step: "access" });
    registerOperationAuthorizer(authorizer);
    try {
      assert.strictEqual(await refusal(), undefined);
      // The error an authorizer throws for the client
      answer = new WebdaError.TooManyRequests("Access temporarily blocked");
      assert.strictEqual(await refusal(), answer);
      // A reason, and an error that is not for the client, are only logged
      for (answer of ["not you", new Error("store down")]) {
        const error = await refusal();
        assert.ok(error instanceof WebdaError.Forbidden);
        assert.strictEqual(error.message, "OpService.Refusable PermissionDenied");
      }
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
    // An operation that does not exist, or that a feature flag turns off, is unknown as for a call of it
    const missing = await getOperationRefusal(ctx, "OpService.Missing", {});
    assert.ok(missing instanceof WebdaError.NotFound);
    assert.strictEqual(missing.message, "OpService.Missing Unknown");
    const operation = useInstanceStorage().operations["OpService.Refusable"];
    operation.featureFlag = "refusable-is-off";
    try {
      const disabled = await refusal();
      assert.ok(disabled instanceof WebdaError.NotFound);
      assert.strictEqual(disabled.message, "OpService.Refusable Unknown");
    } finally {
      delete operation.featureFlag;
    }
  }

  @test
  streamingModeFromTheGrpcHint() {
    assert.strictEqual(getOperationStreaming({ grpc: { streaming: "server" } } as any), "server");
    assert.strictEqual(getOperationStreaming({ grpc: {} } as any), "none");
    assert.strictEqual(getOperationStreaming({ grpc: false } as any), "none");
    assert.strictEqual(getOperationStreaming({ streaming: "bidi", grpc: { streaming: "server" } } as any), "bidi");
    assert.strictEqual(getOperationStreaming(), "none");
  }

  @test
  invalidInputAtTheRootIsReportedOnTheRootPath() {
    const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
    useApplication().getSchemas()["OpService.RootInput"] = schema;
    registerSchema("OpService.RootInput", schema as any, true);
    assert.throws(
      () => validateOperationInput("OpService.Root", "OpService.RootInput", "not an object"),
      (err: any) =>
        err instanceof WebdaError.BadRequest && /OpService\.Root InvalidInput: \/ must be object/.test(err.message)
    );
    assert.throws(
      () => validateOperationInput("OpService.Root", "OpService.RootInput", {}),
      (err: any) => err instanceof WebdaError.BadRequest && /InvalidInput: \/name /.test(err.message)
    );
  }

  @test
  async streamedInputWithoutSchemaIsNotValidated() {
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setExtension(
      "operationInputStream",
      (async function* incoming() {
        yield 1;
        yield { anything: true };
      })()
    );
    const [stream] = await resolveArguments(ctx, {
      id: "OpService.Stream",
      service: "OpService",
      method: "doSomething",
      input: "void",
      output: "void",
      streaming: "client"
    } as any);
    const received: any[] = [];
    for await (const item of stream) received.push(item);
    assert.deepStrictEqual(received, [1, { anything: true }]);
  }

  @test
  async operationWithoutParametersIsCalledWithoutArguments() {
    useApplication<Application>().getSchemas()["Test.NoParameters"] = { type: "object", properties: {} } as any;
    registerOperation("OpService.CachedVersion", {
      service: "OpService",
      method: "cachedVersion",
      input: "Test.NoParameters",
      output: "void"
    });
    const service = this.getService<OperationTestService>("OpService");
    for (let i = 0; i < 2; i++) {
      const ctx = new FakeOpContext();
      await ctx.init();
      await callOperation(ctx, "OpService.CachedVersion");
      assert.strictEqual(ctx.getOutput(), "computed with 0 arguments");
    }
    // The context is not an argument: the second call hits the cache
    assert.strictEqual(service.computed, 1);
  }

  @test
  async returnValueDoesNotReplaceWhatTheMethodWrote() {
    registerOperation("OpService.WriteAndReturn", {
      service: "OpService",
      method: "writeAndReturn",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    // A context without parameters is called like one with none
    ctx.setParameters(undefined as any);
    await callOperation(ctx, "OpService.WriteAndReturn");
    assert.strictEqual(ctx.getOutput(), "written");
  }
}

@suite
class OperationDecoratorTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      services: {
        TestSvc: {
          type: "DecoratedService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/DecoratedService", DecoratedService);
  }

  @test
  async decoratorRegistersMetadata() {
    // The @Operation decorator stores metadata on the class
    const metadata = DecoratedService[Symbol.metadata];
    assert.ok(metadata);
    const ops = metadata["webda.operations"];
    assert.ok(Array.isArray(ops));
    assert.ok(ops.length >= 1);
    // Check that the myOp method is registered
    const myOp = ops.find((o: any) => o.id === "myOp");
    assert.ok(myOp, "myOp should be registered in metadata");
  }

  @test
  async decoratorWithOptions() {
    const metadata = DecoratedService[Symbol.metadata];
    const ops = metadata["webda.operations"] as any[];
    const customOp = ops.find((o: any) => o.id === "CustomId");
    assert.ok(customOp, "CustomId operation should exist");
    assert.strictEqual(customOp.id, "CustomId");
  }

  @test
  async aPermissionQueryOptionIsRefused() {
    const register = (options: any) =>
      registerOperation("TestSvc.Refused", { service: "TestSvc", method: "myOp", ...options });
    try {
      for (const options of [
        { permissionQuery: "TRUE" },
        { permissionQuery: "TRUE", permission: "TRUE" },
        { permissionQuery: null }
      ]) {
        assert.throws(
          () => register(options),
          (err: Error) =>
            err instanceof WebdaError.FatalInitError &&
            err.message === "Operation TestSvc.Refused: permissionQuery is not supported, use permission"
        );
        assert.ok(!("TestSvc.Refused" in useInstanceStorage().operations));
      }
      // The parsed permission is not written on the operation: a definition can be registered again once called
      register({ permission: "role = 'admin'", permissionQuery: undefined });
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setSession(new Session());
      assert.strictEqual(checkOperationPermission(ctx, "TestSvc.Refused"), false);
      register(useInstanceStorage().operations["TestSvc.Refused"]);
      // The permission is the current one of the definition
      useInstanceStorage().operations["TestSvc.Refused"].permission = "TRUE";
      ctx.getSession<any>().role = "admin";
      assert.strictEqual(checkOperationPermission(ctx, "TestSvc.Refused"), true);
      assert.strictEqual(checkOperationPermission(ctx, "TestSvc.Refused"), true);
    } finally {
      delete useInstanceStorage().operations["TestSvc.Refused"];
    }
  }

  @test
  async decoratorWithDynamicPermissionNow() {
    vi.useFakeTimers();
    try {
      const now = 1000000000000;
      vi.setSystemTime(now);
      const ctx = new FakeOpContext();
      await ctx.init();
      const session = new Session();
      session.authAt = now;
      ctx.setSession(session);

      // Initially authAt === now > now - 5m (allowed)
      assert.strictEqual(checkOperationPermission(ctx, "TestSvc.FreshOp"), true);

      // Advance by 10 minutes (600,000 ms) without reparsing the query
      vi.advanceTimersByTime(600000);

      // authAt is now 10m in the past < now - 5m (refused)
      assert.strictEqual(checkOperationPermission(ctx, "TestSvc.FreshOp"), false);
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async decoratorMaxMfaAge() {
    assert.strictEqual(listOperations()["TestSvc.StepUpOp"].maxMfaAge, "10m");
    const ctx = new FakeOpContext();
    await ctx.init();
    const session = new Session();
    session.login("u1", "ident", { amr: ["pwd", "totp"], mfa: "verified", mfaAt: Date.now() });
    ctx.setSession(session);
    assert.strictEqual(await canCallOperation(ctx, "TestSvc.StepUpOp"), true);
    session.mfaAt = Date.now() - 11 * 60 * 1000;
    assert.strictEqual(await canCallOperation(ctx, "TestSvc.StepUpOp"), false);
  }
}

class DecoratedService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  @Operation
  async myOp(ctx: OperationContext) {
    ctx.write("decorated");
  }

  @Operation({ id: "CustomId", summary: "A custom op" })
  async customOperation(ctx: OperationContext) {
    ctx.write("custom");
  }

  @Operation({ id: "FreshOp", permission: "authAt > NOW('-5m')" })
  async freshOp(ctx: OperationContext) {
    ctx.write("fresh");
  }

  @Operation({ id: "StepUpOp", maxMfaAge: "10m" })
  async stepUpOp(ctx: OperationContext) {
    ctx.write("step-up");
  }
}

/**
 * Service with decorated operations using transport hints
 */
class TransportHintService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  @Operation<RestParameters>({
    id: "RestOp",
    summary: "REST operation",
    rest: { method: "post", path: "/tasks" }
  })
  async restOp(ctx: OperationContext) {
    ctx.write("rest");
  }

  @Operation<GrpcParameters>({
    id: "GrpcOp",
    grpc: { streaming: "server" }
  })
  async grpcOp(ctx: OperationContext) {
    ctx.write("grpc");
  }

  @Operation<GraphQLParameters>({
    id: "GraphQLOp",
    graphql: { query: "getTasks" }
  })
  async graphqlOp(ctx: OperationContext) {
    ctx.write("graphql");
  }

  @Operation<RestParameters & GrpcParameters>({
    id: "MultiTransportOp",
    summary: "Multi-transport",
    description: "Supports REST and gRPC",
    tags: ["tasks", "multi"],
    deprecated: true,
    rest: { method: "get", path: "/tasks/multi" },
    grpc: { streaming: "bidi" }
  })
  async multiOp(ctx: OperationContext) {
    ctx.write("multi");
  }

  @Operation<RestParameters>({
    id: "HiddenOp",
    hidden: true,
    rest: false
  })
  async hiddenOp(ctx: OperationContext) {
    ctx.write("hidden");
  }

  async doSomething(_ctx: OperationContext) {
    // plain method for registerOperation tests
  }
}

@suite
class OperationMetadataTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      services: {
        TransportSvc: {
          type: "TransportHintService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/TransportHintService", TransportHintService);
  }

  @test
  async registerOperationWithMetadata() {
    registerOperation("TransportSvc.WithMeta", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      summary: "A short summary",
      description: "A full description of this operation",
      tags: ["admin", "tasks"],
      deprecated: true,
      hidden: false
    });

    const ops = listOperations();
    const op = ops["TransportSvc.WithMeta"];
    assert.ok(op, "Operation should be registered");
    assert.strictEqual(op.summary, "A short summary");
    assert.strictEqual(op.description, "A full description of this operation");
    assert.deepStrictEqual(op.tags, ["admin", "tasks"]);
    assert.strictEqual(op.deprecated, true);
    assert.strictEqual(op.hidden, false);
  }

  @test
  async registerOperationWithRestHints() {
    registerOperation("TransportSvc.RestHint", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      rest: {
        method: "post",
        path: "/api/tasks",
        responses: {
          "200": { description: "Success" },
          "400": { description: "Bad request" }
        }
      }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.RestHint"];
    assert.ok(op, "Operation should be registered");
    assert.ok(op.rest !== false && typeof op.rest === "object");
    assert.strictEqual(op.rest.method, "post");
    assert.strictEqual(op.rest.path, "/api/tasks");
    assert.ok(op.rest.responses);
    assert.strictEqual(op.rest.responses["200"].description, "Success");
  }

  @test
  async registerOperationWithRestFalse() {
    registerOperation("TransportSvc.NoRest", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      rest: false
    });

    const ops = listOperations();
    const op = ops["TransportSvc.NoRest"];
    assert.ok(op, "Operation should be registered");
    assert.strictEqual(op.rest, false);
  }

  @test
  async registerOperationWithGrpcHints() {
    registerOperation("TransportSvc.GrpcHint", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      grpc: { streaming: "bidi" }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.GrpcHint"];
    assert.ok(op);
    assert.ok(op.grpc !== false && typeof op.grpc === "object");
    assert.strictEqual(op.grpc.streaming, "bidi");
  }

  @test
  async registerOperationWithGraphQLHints() {
    registerOperation("TransportSvc.GqlHint", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      graphql: {
        query: "getTasks",
        mutation: "createTask",
        subscription: "onTaskCreated"
      }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.GqlHint"];
    assert.ok(op);
    assert.ok(op.graphql !== false && typeof op.graphql === "object");
    assert.strictEqual(op.graphql.query, "getTasks");
    assert.strictEqual(op.graphql.mutation, "createTask");
    assert.strictEqual(op.graphql.subscription, "onTaskCreated");
  }

  @test
  async registerOperationWithAllTransportHints() {
    registerOperation("TransportSvc.AllHints", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      summary: "Full operation",
      description: "An operation with all transport hints",
      tags: ["complete"],
      deprecated: false,
      hidden: false,
      rest: { method: "put", path: "/tasks/{id}" },
      grpc: { streaming: "server" },
      graphql: { mutation: "updateTask" }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.AllHints"];
    assert.ok(op);
    assert.strictEqual(op.summary, "Full operation");
    assert.strictEqual(op.description, "An operation with all transport hints");
    assert.deepStrictEqual(op.tags, ["complete"]);
    assert.strictEqual(op.deprecated, false);
    assert.strictEqual(op.hidden, false);
    // REST
    assert.ok(op.rest !== false && typeof op.rest === "object");
    assert.strictEqual(op.rest.method, "put");
    assert.strictEqual(op.rest.path, "/tasks/{id}");
    // gRPC
    assert.ok(op.grpc !== false && typeof op.grpc === "object");
    assert.strictEqual(op.grpc.streaming, "server");
    // GraphQL
    assert.ok(op.graphql !== false && typeof op.graphql === "object");
    assert.strictEqual(op.graphql.mutation, "updateTask");
  }

  @test
  async registerOperationWithExtensions() {
    // The extensions field allows future transport hints
    registerOperation("TransportSvc.CustomTransport", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      extensions: { websocket: { event: "taskUpdate" } }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.CustomTransport"];
    assert.ok(op);
    assert.deepStrictEqual(op.extensions, { websocket: { event: "taskUpdate" } });
  }

  @test
  async decoratorWithRestTransportHints() {
    const metadata = TransportHintService[Symbol.metadata];
    assert.ok(metadata);
    const ops = metadata["webda.operations"] as any[];
    assert.ok(Array.isArray(ops));

    // Check REST operation
    const restOp = ops.find((o: any) => o.id === "RestOp");
    assert.ok(restOp, "RestOp should be registered in metadata");
    assert.strictEqual(restOp.summary, "REST operation");
    assert.ok(restOp.rest);
    assert.strictEqual(restOp.rest.method, "post");
    assert.strictEqual(restOp.rest.path, "/tasks");
  }

  @test
  async decoratorWithGrpcTransportHints() {
    const metadata = TransportHintService[Symbol.metadata];
    const ops = metadata["webda.operations"] as any[];

    const grpcOp = ops.find((o: any) => o.id === "GrpcOp");
    assert.ok(grpcOp, "GrpcOp should be registered in metadata");
    assert.ok(grpcOp.grpc);
    assert.strictEqual(grpcOp.grpc.streaming, "server");
  }

  @test
  async decoratorWithGraphQLTransportHints() {
    const metadata = TransportHintService[Symbol.metadata];
    const ops = metadata["webda.operations"] as any[];

    const gqlOp = ops.find((o: any) => o.id === "GraphQLOp");
    assert.ok(gqlOp, "GraphQLOp should be registered in metadata");
    assert.ok(gqlOp.graphql);
    assert.strictEqual(gqlOp.graphql.query, "getTasks");
  }

  @test
  async decoratorWithMultipleTransportHints() {
    const metadata = TransportHintService[Symbol.metadata];
    const ops = metadata["webda.operations"] as any[];

    const multiOp = ops.find((o: any) => o.id === "MultiTransportOp");
    assert.ok(multiOp, "MultiTransportOp should be registered in metadata");
    assert.strictEqual(multiOp.summary, "Multi-transport");
    assert.strictEqual(multiOp.description, "Supports REST and gRPC");
    assert.deepStrictEqual(multiOp.tags, ["tasks", "multi"]);
    assert.strictEqual(multiOp.deprecated, true);
    assert.ok(multiOp.rest);
    assert.strictEqual(multiOp.rest.method, "get");
    assert.ok(multiOp.grpc);
    assert.strictEqual(multiOp.grpc.streaming, "bidi");
  }

  @test
  async decoratorWithHiddenAndRestFalse() {
    const metadata = TransportHintService[Symbol.metadata];
    const ops = metadata["webda.operations"] as any[];

    const hiddenOp = ops.find((o: any) => o.id === "HiddenOp");
    assert.ok(hiddenOp, "HiddenOp should be registered in metadata");
    assert.strictEqual(hiddenOp.hidden, true);
    assert.strictEqual(hiddenOp.rest, false);
  }

  @test
  async metadataFieldsPreservedInListOperations() {
    // Register with metadata, then check that listOperations preserves them
    // but still strips service/method
    registerOperation("TransportSvc.PreservedMeta", {
      service: "TransportSvc",
      method: "doSomething",
      input: "void",
      output: "void",
      summary: "Preserved",
      tags: ["test"],
      rest: { method: "get", path: "/preserved" }
    });

    const ops = listOperations();
    const op = ops["TransportSvc.PreservedMeta"];
    assert.ok(op);
    // Metadata preserved
    assert.strictEqual(op.summary, "Preserved");
    assert.deepStrictEqual(op.tags, ["test"]);
    assert.ok(op.rest !== false && typeof op.rest === "object");
    assert.strictEqual(op.rest.path, "/preserved");
    // Internal fields stripped
    assert.strictEqual(op["service"], undefined);
    assert.strictEqual(op["method"], undefined);
  }

  @test
  async operationDefinitionTypeCheck() {
    // Type-level test: ensure OperationDefinition includes all expected fields
    const def: OperationDefinition = {
      id: "Test.TypeCheck",
      method: "test",
      service: "svc",
      input: "void",
      output: "void",
      summary: "sum",
      description: "desc",
      tags: ["a"],
      deprecated: true,
      hidden: false,
      rest: { method: "get", path: "/test" },
      grpc: { streaming: "none" },
      graphql: { query: "testQuery" }
    };
    assert.strictEqual(def.id, "Test.TypeCheck");
    assert.strictEqual(def.summary, "sum");
    assert.strictEqual(def.description, "desc");
    assert.deepStrictEqual(def.tags, ["a"]);
    assert.strictEqual(def.deprecated, true);
    assert.strictEqual(def.hidden, false);
    assert.ok(def.rest !== false && typeof def.rest === "object");
    assert.strictEqual(def.rest.method, "get");
    assert.ok(def.grpc !== false && typeof def.grpc === "object");
    assert.strictEqual(def.grpc.streaming, "none");
    assert.ok(def.graphql !== false && typeof def.graphql === "object");
    assert.strictEqual(def.graphql.query, "testQuery");
  }
}

/**
 * A model whose public form depends on the caller: only its owner sees the secret
 */
class CallerDTO {
  constructor(
    public owner: string,
    public secret: string
  ) {}

  /**
   * @returns the fields the current caller may see
   */
  toDTO(): any {
    const dto =
      useContext().getCurrentUserId() === this.owner
        ? { owner: this.owner, secret: this.secret }
        : { owner: this.owner };
    return dto;
  }

  /** Whether the public forms are built asynchronously: the class has a `toDTOAsync()` */
  static set slow(enabled: boolean) {
    if (enabled) {
      (this.prototype as any).toDTOAsync = async function slow(this: CallerDTO) {
        await new Promise(resolve => setImmediate(resolve));
        return this.toDTO();
      };
    } else {
      delete (this.prototype as any).toDTOAsync;
    }
  }
}

/**
 * Service with typed methods (not taking context) for testing the new callOperation behavior
 */
class ReturnValueService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  /**
   * Return a string value
   */
  async getString(): Promise<string> {
    return "hello world";
  }

  /**
   * Return an object value
   */
  async getObject(): Promise<{ name: string; count: number }> {
    return { name: "test", count: 42 };
  }

  /**
   * Return the received arguments
   * @param args - the arguments
   * @returns the arguments
   */
  async echoArgs(...args: any[]): Promise<any[]> {
    return args;
  }

  /**
   * Return a model
   */
  async getModel(): Promise<CallerDTO> {
    return new CallerDTO("alice", "s1");
  }

  /**
   * Return a query page of models
   */
  async getPage(): Promise<{ results: CallerDTO[]; continuationToken: string }> {
    return { results: [new CallerDTO("alice", "s1"), new CallerDTO("bob", "s2")], continuationToken: "next" };
  }

  /**
   * Stream models
   */
  async *streamModels(): AsyncGenerator<CallerDTO> {
    yield new CallerDTO("alice", "s1");
    yield new CallerDTO("bob", "s2");
  }

  /**
   * Return void (no value)
   */
  async doNothing(): Promise<void> {
    // intentionally empty
  }

  /**
   * Return an AsyncGenerator that yields chunks
   */
  async *streamChunks(): AsyncGenerator<string> {
    yield "chunk1";
    yield "chunk2";
    yield "chunk3";
  }

  /**
   * Takes typed parameters (name, age) - not a context
   */
  async greet(name: string, age: number): Promise<string> {
    return `Hello ${name}, you are ${age} years old`;
  }

  /**
   * Takes a single typed parameter
   */
  async echo(message: string): Promise<string> {
    return `echo: ${message}`;
  }

  /**
   * Method that throws
   */
  async throwError(): Promise<string> {
    throw new Error("intentional error");
  }
}

@suite
class CallOperationReturnValueTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      services: {
        ReturnSvc: {
          type: "ReturnValueService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/ReturnValueService", ReturnValueService);
  }

  @test
  async pendingSessionHasNoPermission() {
    const queries = ["amr CONTAINS 'pwd'", "provider = 'email'", "userId = 'alice'", "userId != ''", "authAt > 0"];
    queries.forEach((permission, i) =>
      registerOperation(`ReturnSvc.Pending${i}`, {
        service: "ReturnSvc",
        method: "getString",
        input: "void",
        output: "void",
        permission
      } as any)
    );
    const ctx = new FakeOpContext();
    await ctx.init();
    const session = new Session();
    ctx.setSession(session);
    const allowed = async () => Promise.all(queries.map((_, i) => canCallOperation(ctx, `ReturnSvc.Pending${i}`)));
    // Anonymous: no attribute to compare
    assert.deepStrictEqual(await allowed(), [false, false, false, false, false]);
    // The first factor alone grants nothing
    session.login("alice", "alice", { provider: "email", amr: ["pwd"], mfa: "pending" });
    session.authAt = Date.now();
    assert.deepStrictEqual(await allowed(), [false, false, false, false, false]);
    assert.strictEqual(checkOperationPermission(ctx, "ReturnSvc.Pending0"), false);
    session.markMfaVerified(["totp"]);
    assert.deepStrictEqual(await allowed(), [true, true, true, true, true]);
    assert.deepStrictEqual(authenticatedSession(undefined), {});
  }

  @test
  async canCallOperationChecksPermission() {
    registerOperation("ReturnSvc.Guarded", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void",
      permission: "userId = 'alice'"
    } as any);
    const ctx = new FakeOpContext();
    await ctx.init();
    const session = new Session();
    ctx.setSession(session);
    assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Guarded"), false);
    session.login("alice", "alice");
    assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Guarded"), true);
    assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.DoesNotExist"), false);
    assert.throws(() => checkOperationMfa(ctx, "ReturnSvc.DoesNotExist"), WebdaError.NotFound);
  }

  /**
   * Context with a session in the given MFA state
   * @param mfa - MFA state, undefined for an anonymous session
   * @param mfaAt - when the second factor was verified
   * @returns the context
   */
  async mfaContext(mfa?: "none" | "pending" | "verified", mfaAt?: number): Promise<FakeOpContext> {
    const ctx = new FakeOpContext();
    await ctx.init();
    const session = new Session();
    if (mfa) {
      session.login("alice", "alice", { amr: mfa === "verified" ? ["pwd", "totp"] : ["pwd"], mfa, mfaAt });
    }
    ctx.setSession(session);
    return ctx;
  }

  @test
  async maxMfaAge() {
    for (const [id, maxMfaAge] of [
      ["ReturnSvc.StepUpSeconds", 600],
      ["ReturnSvc.StepUpDuration", "10m"]
    ] as const) {
      registerOperation(id, {
        service: "ReturnSvc",
        method: "getString",
        input: "void",
        output: "void",
        maxMfaAge
      } as any);
      const now = Date.now();
      // Fresh second factor: allowed
      let ctx = await this.mfaContext("verified", now - 60000);
      assert.strictEqual(checkOperationPermission(ctx, id), true);
      assert.strictEqual(await canCallOperation(ctx, id), true);
      checkOperationMfa(ctx, id);
      await callOperation(ctx, id);
      // Stale second factor: step-up required, with the max age in seconds
      ctx = await this.mfaContext("verified", now - 11 * 60000);
      assert.strictEqual(await canCallOperation(ctx, id), false);
      await assert.rejects(
        () => callOperation(ctx, id),
        (err: any) => {
          assert.ok(err instanceof MfaStepUpRequired);
          assert.strictEqual(err.getResponseCode(), 401);
          assert.strictEqual(err.code, "MFA_STEP_UP_REQUIRED");
          assert.deepStrictEqual(err.details, { maxAge: 600 });
          return true;
        }
      );
      // Verified by a token issued before mfaAt existed: never fresh
      ctx = await this.mfaContext("verified");
      await assert.rejects(() => callOperation(ctx, id), MfaStepUpRequired);
      // No second factor enrolled: MFA is mandatory
      ctx = await this.mfaContext("none");
      assert.strictEqual(await canCallOperation(ctx, id), false);
      await assert.rejects(
        () => callOperation(ctx, id),
        (err: any) => {
          assert.ok(err instanceof MfaRequired);
          assert.strictEqual(err.getResponseCode(), 403);
          assert.strictEqual(err.code, "MFA_REQUIRED");
          return true;
        }
      );
      // Pending second factor or anonymous: not logged
      for (const state of ["pending", undefined] as const) {
        ctx = await this.mfaContext(state);
        assert.strictEqual(await canCallOperation(ctx, id), false);
        await assert.rejects(
          () => callOperation(ctx, id),
          (err: any) => err instanceof WebdaError.Unauthorized && err.getResponseCode() === 401
        );
      }
    }
  }

  @test
  async maxMfaAgeAfterPermission() {
    registerOperation("ReturnSvc.StepUpGuarded", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void",
      permission: "userId = 'bob'",
      maxMfaAge: 600
    } as any);
    // The permission query is checked first
    const ctx = await this.mfaContext("none");
    await assert.rejects(() => callOperation(ctx, "ReturnSvc.StepUpGuarded"), WebdaError.Forbidden);
    await assert.rejects(() => callOperation(ctx, "ReturnSvc.StepUpGuarded"), /PermissionDenied/);
  }

  @test
  async probeSeparatesScopeFromPermission() {
    registerOperation("ReturnSvc.ProbeScoped", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    registerOperation("ReturnSvc.ProbeGuarded", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void",
      permission: "userId = 'alice'"
    } as any);
    registerOperationAuthorizer(scopeAuthorizer);
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      const session = new Session();
      ctx.setSession(session);
      session.scopes = ["ReturnSvc.Other"];
      // probeReportsScopeRefusal
      assert.strictEqual(await probeOperation(ctx, "ReturnSvc.ProbeScoped"), "insufficient_scope");
      // probeReportsPermissionDenied
      session.scopes = undefined;
      assert.strictEqual(await probeOperation(ctx, "ReturnSvc.ProbeGuarded"), false);
      assert.strictEqual(await probeOperation(ctx, "ReturnSvc.DoesNotExist"), false);
      // probeAllowed
      assert.strictEqual(await probeOperation(ctx, "ReturnSvc.ProbeScoped"), true);
      // canCallOperationUnchanged
      session.scopes = ["ReturnSvc.Other"];
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.ProbeScoped"), false);
      session.scopes = undefined;
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.ProbeGuarded"), false);
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.ProbeScoped"), true);
    } finally {
      unregisterOperationAuthorizer(scopeAuthorizer);
    }
  }

  @test
  async systemCallRunsPipeline() {
    registerOperation("ReturnSvc.SystemCall", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    const events: string[] = [];
    const offBefore = useCoreEvents("Webda.BeforeOperation", evt => {
      events.push(`before:${evt.operationId}`);
    });
    const offSuccess = useCoreEvents("Webda.OperationSuccess", evt => {
      events.push(`success:${evt.operationId}`);
    });
    const calls: string[] = [];
    const authorizer = async (_ctx, operationId) => {
      calls.push(operationId);
      return true as const;
    };
    registerOperationAuthorizer(authorizer);
    try {
      const ctx = useSystem();
      await callOperation(ctx, "ReturnSvc.SystemCall");
      assert.deepStrictEqual(events, ["before:ReturnSvc.SystemCall", "success:ReturnSvc.SystemCall"]);
      assert.deepStrictEqual(calls, ["ReturnSvc.SystemCall"]);
      assert.strictEqual(ctx.getOutput(), "hello world");
    } finally {
      unregisterOperationAuthorizer(authorizer);
      offBefore();
      offSuccess();
    }
  }

  @test
  async listenersOfTheOperationEventsAreAwaited() {
    registerOperation("ReturnSvc.Awaited", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    const events: string[] = [];
    const later = (name: string) => async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      events.push(name);
    };
    let refusal: Error | undefined;
    const offs = [
      useCoreEvents("Webda.BeforeOperation", later("before")),
      useCoreEvents("Webda.BeforeOperation", async () => {
        if (refusal) throw refusal;
      }),
      useCoreEvents("Webda.BeforeOperation", () => {
        events.push("before, not async");
      }),
      useCoreEvents("Webda.OperationSuccess", async evt => {
        await later("success")();
        assert.ok(evt.duration >= 5, `duration ${evt.duration}`);
        assert.deepStrictEqual(evt.arguments, []);
        throw new Error("a listener that fails changes nothing");
      }),
      useCoreEvents("Webda.OperationFailure", async evt => {
        await later("failure")();
        assert.strictEqual(evt.error, refusal);
        assert.strictEqual(evt.arguments, undefined, "refused before the arguments");
        assert.strictEqual(typeof evt.duration, "number");
      })
    ];
    try {
      const ctx = useSystem();
      assert.strictEqual(ctx.getTransport(), "internal");
      await callOperation(ctx, "ReturnSvc.Awaited");
      assert.deepStrictEqual(events, ["before, not async", "before", "success"]);
      assert.strictEqual(ctx.getOutput(), "hello world");

      // A listener of BeforeOperation refuses the call with what it throws, once the others are done
      events.length = 0;
      refusal = new WebdaError.Forbidden("not now");
      const refused = useSystem();
      await assert.rejects(
        () => callOperation(refused, "ReturnSvc.Awaited"),
        (err: any) => err === refusal
      );
      assert.deepStrictEqual(events, ["before, not async", "before", "failure"]);
      assert.strictEqual(refused.getOutput(), undefined);
    } finally {
      offs.forEach(off => off());
    }
  }

  @test
  async systemCallValidatesInput() {
    const schema = { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] };
    useApplication<Application>().getSchemas()["system.input.schema"] = schema;
    registerSchema("system.input.schema", schema);
    registerOperation("ReturnSvc.SystemValidated", {
      service: "ReturnSvc",
      method: "getString",
      input: "system.input.schema",
      output: "void"
    } as any);
    await assert.rejects(
      () => callOperation(useSystem({ amount: "x" }), "ReturnSvc.SystemValidated"),
      (err: any) => err.message.includes("InvalidInput")
    );
  }

  @test
  async systemBypassesPermissionQuery() {
    registerOperation("ReturnSvc.Guarded2", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void",
      permission: "userId = 'alice'"
    } as any);
    assert.strictEqual(await canCallOperation(useSystem(), "ReturnSvc.Guarded2"), true);
    const anonymous = new FakeOpContext();
    await anonymous.init();
    anonymous.setSession(new Session());
    assert.strictEqual(await canCallOperation(anonymous, "ReturnSvc.Guarded2"), false);
  }

  @test
  async systemPassesMfaGate() {
    registerOperation("ReturnSvc.MfaGuarded", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void",
      maxMfaAge: "5m"
    } as any);
    assert.strictEqual(await canCallOperation(useSystem(), "ReturnSvc.MfaGuarded"), true);
    const ctx = useSystem();
    await callOperation(ctx, "ReturnSvc.MfaGuarded");
    assert.strictEqual(ctx.getOutput(), "hello world");
    const anonymous = new FakeOpContext();
    await anonymous.init();
    anonymous.setSession(new Session());
    assert.strictEqual(await canCallOperation(anonymous, "ReturnSvc.MfaGuarded"), false);
  }

  @test
  async authorizerCanRefuseSystem() {
    registerOperation("ReturnSvc.NoSystem", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    const authorizer = async ctx => (ctx.isGlobalContext() ? "no system" : (true as const));
    registerOperationAuthorizer(authorizer);
    try {
      await assert.rejects(() => callOperation(useSystem(), "ReturnSvc.NoSystem"), WebdaError.Forbidden);
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  async concurrentSystemCalls() {
    registerOperation("ReturnSvc.SysString", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    registerOperation("ReturnSvc.SysObject", {
      service: "ReturnSvc",
      method: "getObject",
      input: "void",
      output: "void"
    } as any);
    const call = (id: string) =>
      runAsSystem(async () => {
        const ctx = useContext<OperationContext>();
        await callOperation(ctx, id);
        return ctx.getOutput();
      });
    const [str, obj] = await Promise.all([call("ReturnSvc.SysString"), call("ReturnSvc.SysObject")]);
    assert.strictEqual(str, "hello world");
    assert.deepStrictEqual(JSON.parse(obj), { name: "test", count: 42 });
  }

  @test
  async nestedRunAsSystemRestoresUser() {
    const userCtx = new FakeOpContext();
    await userCtx.init();
    const result = await runWithContext(userCtx, async () => {
      await runAsSystem(async () => {});
      return useContext();
    });
    assert.strictEqual(result, userCtx);
  }

  @test
  async authorizersGateCallOperation() {
    const authzSchema = { type: "object", properties: { amount: { type: "number" } } };
    useApplication<Application>().getSchemas()["authz.input"] = authzSchema;
    registerSchema("authz.input", authzSchema);
    registerOperation("ReturnSvc.Authorized", {
      service: "ReturnSvc",
      method: "getString",
      input: "authz.input",
      output: "void"
    } as any);
    const calls: any[] = [];
    const before: string[] = [];
    const off = useCoreEvents("Webda.BeforeOperation", evt => {
      before.push(evt.operationId);
    });
    const authorizer = async (_ctx, operationId, _operation, options) => {
      calls.push({ operationId, ...options });
      // Asked before the input is read: some input is allowed
      if (options.probe) return true;
      return options.input?.amount < 10 ? true : "too much";
    };
    registerOperationAuthorizer(authorizer);
    try {
      assert.ok(listOperationAuthorizers().includes(authorizer));
      const refused = new FakeOpContext();
      refused.setInput(JSON.stringify({ amount: 50 }));
      await refused.init();
      await assert.rejects(() => callOperation(refused, "ReturnSvc.Authorized"), WebdaError.Forbidden);
      assert.deepStrictEqual(calls, [
        { operationId: "ReturnSvc.Authorized", input: undefined, probe: true },
        { operationId: "ReturnSvc.Authorized", input: { amount: 50 }, probe: false }
      ]);
      assert.deepStrictEqual(before, [], "BeforeOperation must not fire for a refused operation");
      const allowed = new FakeOpContext();
      allowed.setInput(JSON.stringify({ amount: 5 }));
      await allowed.init();
      await callOperation(allowed, "ReturnSvc.Authorized");
      assert.deepStrictEqual(before, ["ReturnSvc.Authorized"]);
    } finally {
      unregisterOperationAuthorizer(authorizer);
      off();
    }
    assert.ok(!listOperationAuthorizers().includes(authorizer));
  }

  @test
  async authorizerErrors() {
    registerOperation("ReturnSvc.Throwing", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    let error: Error = new Error("boom");
    const authorizer = async () => {
      throw error;
    };
    registerOperationAuthorizer(authorizer);
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      // A plain error is a refusal (fail closed)
      await assert.rejects(() => callOperation(ctx, "ReturnSvc.Throwing"), WebdaError.Forbidden);
      // An HttpError propagates as is
      error = new WebdaError.BadRequest("bad policy");
      await assert.rejects(() => callOperation(ctx, "ReturnSvc.Throwing"), WebdaError.BadRequest);
      // canCallOperation never throws
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Throwing", { input: undefined }), false);
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  async canCallOperationModes() {
    registerOperation("ReturnSvc.Modes", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    } as any);
    const seen: any[] = [];
    const authorizer = async (_ctx, _id, _op, options) => {
      seen.push(options);
      return true as const;
    };
    registerOperationAuthorizer(authorizer);
    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Modes"), true);
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Modes", { input: { a: 1 } }), true);
      assert.strictEqual(await canCallOperation(ctx, "ReturnSvc.Modes", {}), true);
      assert.deepStrictEqual(seen, [
        { input: undefined, probe: true },
        { input: { a: 1 }, probe: false },
        { input: undefined, probe: false }
      ]);
    } finally {
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  async callOperationFlagsStreaming() {
    registerOperation("ReturnSvc.StreamChunks", {
      service: "ReturnSvc",
      method: "streamChunks",
      input: "void",
      output: "void"
    });
    registerOperation("ReturnSvc.GetObject", {
      service: "ReturnSvc",
      method: "getObject",
      input: "void",
      output: "void"
    });
    const streamed = new FakeOpContext();
    await streamed.init();
    await callOperation(streamed, "ReturnSvc.StreamChunks");
    assert.strictEqual(streamed.getExtension("operationStreaming"), true);
    const single = new FakeOpContext();
    await single.init();
    await callOperation(single, "ReturnSvc.GetObject");
    assert.strictEqual(single.getExtension("operationStreaming"), undefined);
  }

  @test
  async callOperationReturnsString() {
    registerOperation("ReturnSvc.GetString", {
      service: "ReturnSvc",
      method: "getString",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    await callOperation(ctx, "ReturnSvc.GetString");
    assert.strictEqual(ctx.getOutput(), "hello world");
  }

  @test
  async callOperationReturnsObject() {
    registerOperation("ReturnSvc.GetObject", {
      service: "ReturnSvc",
      method: "getObject",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    await callOperation(ctx, "ReturnSvc.GetObject");
    const output = ctx.getOutput();
    assert.ok(output);
    const parsed = JSON.parse(output);
    assert.strictEqual(parsed.name, "test");
    assert.strictEqual(parsed.count, 42);
  }

  /**
   * A transport that builds its answer from the objects takes the result as the method returned it
   */
  @test
  async callOperationHandsTheResultToTheTransport() {
    registerOperation("ReturnSvc.TakenObject", {
      service: "ReturnSvc",
      method: "getObject",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    const taken: unknown[] = [];
    const succeeded: string[] = [];
    const stop = useCoreEvents("Webda.OperationSuccess", ({ operationId }) => void succeeded.push(operationId));
    try {
      await callOperation(ctx, "ReturnSvc.TakenObject", {
        takeResult: (result, info) => void taken.push(result, info)
      });
    } finally {
      stop();
    }
    assert.deepStrictEqual(taken, [{ name: "test", count: 42 }, { dryRun: false }]);
    // Nothing is written: the transport answers
    assert.strictEqual(ctx.getOutput(), undefined);
    assert.deepStrictEqual(succeeded, ["ReturnSvc.TakenObject"]);
  }

  /**
   * Context of a signed-in user
   * @param userId - the caller
   * @returns the context
   */
  async userContext(userId: string): Promise<FakeOpContext> {
    const ctx = new FakeOpContext();
    await ctx.init();
    const session = new Session();
    session.login(userId, userId);
    ctx.setSession(session);
    return ctx;
  }

  @test
  async callOperationWritesTheDTOForTheCaller() {
    for (const method of ["getModel", "getPage", "streamModels"]) {
      registerOperation(`ReturnSvc.${method[0].toUpperCase()}${method.slice(1)}`, {
        service: "ReturnSvc",
        method,
        input: "void",
        output: "void"
      });
    }
    const call = async (userId: string, id: string) => {
      const ctx = await this.userContext(userId);
      await callOperation(ctx, `ReturnSvc.${id}`);
      return ctx;
    };
    const check = async () => {
      assert.deepStrictEqual(JSON.parse((await call("alice", "GetModel")).getOutput()), {
        owner: "alice",
        secret: "s1"
      });
      assert.deepStrictEqual(JSON.parse((await call("bob", "GetModel")).getOutput()), { owner: "alice" });
      // A query page: the models inside the wrapper too
      assert.deepStrictEqual(JSON.parse((await call("bob", "GetPage")).getOutput()), {
        results: [{ owner: "alice" }, { owner: "bob", secret: "s2" }],
        continuationToken: "next"
      });
      // Streamed chunks
      const chunks: any[] = [];
      const streamed = await this.userContext("alice");
      streamed.write = (chunk: any) => {
        chunks.push(chunk);
        return true;
      };
      await callOperation(streamed, "ReturnSvc.StreamModels");
      assert.deepStrictEqual(chunks, [{ owner: "alice", secret: "s1" }, { owner: "bob" }]);
    };
    await check();
    // A toDTOAsync() is awaited, as the caller
    CallerDTO.slow = true;
    try {
      await check();
      assert.deepStrictEqual(await toOperationOutputAsync([new CallerDTO("alice", "s1")]), [{ owner: "alice" }]);
      // Written by the operation itself: nothing waits for it
      const ctx = await this.userContext("alice");
      assert.throws(() => ctx.write(new CallerDTO("alice", "s1")), /CallerDTO has a toDTOAsync\(\)/);
    } finally {
      CallerDTO.slow = false;
    }
  }

  @test
  toOperationOutputKeepsWhatIsNotAModel() {
    const buffer = Buffer.from("raw");
    assert.strictEqual(toOperationOutput(buffer), buffer);
    const date = new Date();
    assert.strictEqual(toOperationOutput(date), date);
    for (const value of ["text", 3, null, undefined]) {
      assert.strictEqual(toOperationOutput(value), value);
    }
    // A circular structure is left to the serializer: its copy is circular too
    const circular: any = { name: "loop" };
    circular.self = circular;
    const copy = toOperationOutput(circular);
    assert.notStrictEqual(copy, circular);
    assert.strictEqual(copy.self, copy);
    // A `__proto__` entry, as JSON.parse() creates one, is copied like the others
    const text = '{"__proto__":{"a":1},"b":2}';
    assert.strictEqual(JSON.stringify(toOperationOutput(JSON.parse(text))), text);
  }

  @test
  toOperationOutputConvertsSharedReferences() {
    const model = { secret: "s", toDTO: () => ({ ok: 1 }) };
    // An object or an array met again has the copy made the first time, not the original
    const item = { model };
    const list = [model];
    assert.deepStrictEqual(toOperationOutput({ first: item, second: item, lists: [list, list] }), {
      first: { model: { ok: 1 } },
      second: { model: { ok: 1 } },
      lists: [[{ ok: 1 }], [{ ok: 1 }]]
    });
    // Through a circular reference too
    const circular: any = { model, items: [] };
    circular.items.push(circular, circular.items);
    const copy = toOperationOutput(circular);
    assert.deepStrictEqual(copy.items[0].model, { ok: 1 });
    assert.strictEqual(copy.items[0], copy);
    assert.strictEqual(copy.items[1], copy.items);
  }

  @test
  toOperationOutputConvertsTheModelsHeldByAnything() {
    /** Hides an attribute */
    class Hiding {
      /** Hidden */
      secret = "s";
      /**
       * The public form
       * @returns the DTO
       */
      toDTO(): any {
        return { ok: 1 };
      }
    }
    /** Holds a value */
    class Holder {
      /**
       * Create a holder
       * @param held - the value
       */
      constructor(public held: any) {}
    }
    /** Serialized as something else */
    class Serialized extends Holder {
      /**
       * What is serialized
       * @returns the held value
       */
      toJSON(): any {
        return this.held;
      }
    }
    /** A model whose public form is something else */
    class Adding extends Holder {
      /**
       * The public form
       * @returns the held value
       */
      toDTO(): any {
        return this.held;
      }
    }
    const model = new Hiding();
    const ok = { ok: 1 };
    const cases: [any, any][] = [
      // A class instance
      [new Holder(model), { held: ok }],
      [new Holder([new Holder(model)]), { held: [{ held: ok }] }],
      // What a toJSON() returns
      [new Serialized(model), ok],
      [new Serialized({ model }), { model: ok }],
      [{ model, toJSON: () => ({ list: [model] }) }, { list: [ok] }],
      // What a toDTO() returns
      [new Adding({ model }), { model: ok }],
      [new Adding(new Holder(model)), { held: ok }],
      [new Adding(model), ok],
      [new Adding(undefined), undefined]
    ];
    for (const [value, expected] of cases) {
      assert.deepStrictEqual(toOperationOutput(value), expected);
      assert.deepStrictEqual(toOperationOutput([value, value]), [expected, expected]);
    }
    // A toDTO() returning the model itself is not called again, one returning another model hands over to it
    const same: any = new Adding(undefined);
    same.held = same;
    const copy = toOperationOutput(same);
    assert.strictEqual(copy.held, copy);
    const other = new Adding({ model });
    assert.deepStrictEqual(toOperationOutput(new Adding(other)), { model: ok });
    // Two models that hold each other
    const parent = new Adding({ name: "parent" });
    parent.held.child = new Adding({ name: "child", parent });
    const family = toOperationOutput(parent);
    assert.strictEqual(family.child.name, "child");
    assert.strictEqual(family.child.parent, family);
  }

  @test
  toOperationOutputKeepsWhatTheSerializerWrites() {
    const bytes = new Uint8Array([1]);
    const text = new String("text");
    const url = new URL("https://example.com/");
    for (const value of [bytes, text]) {
      assert.strictEqual(toOperationOutput(value), value);
    }
    const values = [url, new Map([["a", 1]]), new Set([1]), new (class Empty {})(), { d: new Date(0), text, url }];
    for (const value of values) {
      assert.strictEqual(JSON.stringify(toOperationOutput(value)), JSON.stringify(value));
    }
  }

  @test
  async callOperationReturnsVoid() {
    registerOperation("ReturnSvc.DoNothing", {
      service: "ReturnSvc",
      method: "doNothing",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    await callOperation(ctx, "ReturnSvc.DoNothing");
    // No output should be written for void
    const output = ctx.getOutput();
    assert.strictEqual(output, undefined);
  }

  @test
  async callOperationStreamsAsyncGenerator() {
    registerOperation("ReturnSvc.StreamChunks", {
      service: "ReturnSvc",
      method: "streamChunks",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    await callOperation(ctx, "ReturnSvc.StreamChunks");
    const output = ctx.getOutput();
    // Each chunk is written as a string, concatenated
    assert.strictEqual(output, "chunk1chunk2chunk3");
  }

  @test
  async callOperationWithSchemaArgs() {
    // Register a schema with two properties for greet(name, age)
    const greetSchema = {
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "number" }
      },
      required: ["name", "age"]
    };
    const app = useApplication<Application>();
    app.getSchemas()["ReturnSvc.Greet"] = greetSchema;
    registerSchema("ReturnSvc.Greet", greetSchema);

    registerOperation("ReturnSvc.Greet", {
      service: "ReturnSvc",
      method: "greet",
      input: "ReturnSvc.Greet",
      output: "void"
    });

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ name: "Alice", age: 30 }));
    await callOperation(ctx, "ReturnSvc.Greet");
    assert.strictEqual(ctx.getOutput(), "Hello Alice, you are 30 years old");
  }

  /**
   * Register `ReturnSvc.<id>` calling echoArgs with the given input schema
   * @param id - operation id suffix
   * @param properties - input schema properties
   * @returns the operation id
   */
  registerEchoOperation(id: string, properties: any): string {
    const schema = { type: "object", properties };
    const name = `ReturnSvc.${id}.input`;
    useApplication<Application>().getSchemas()[name] = schema;
    registerSchema(name, schema);
    registerOperation(`ReturnSvc.${id}`, { service: "ReturnSvc", method: "echoArgs", input: name, output: "void" });
    return `ReturnSvc.${id}`;
  }

  /**
   * Call an echo operation with URL parameters and a body
   * @param operationId - the operation
   * @param params - path/query parameters (strings)
   * @param body - the request body
   * @returns the arguments the method received
   */
  async echo(operationId: string, params: any, body?: any): Promise<any[]> {
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters(params);
    if (body !== undefined) ctx.setInput(JSON.stringify(body));
    await callOperation(ctx, operationId);
    return JSON.parse(ctx.getOutput());
  }

  @test
  async coercesQueryNumbers() {
    const op = this.registerEchoOperation("CoerceNumber", { limit: { type: "number" } });
    assert.deepStrictEqual(await this.echo(op, { limit: "20" }), [20]);
  }

  @test
  async rejectsNonNumericQueryValues() {
    const op = this.registerEchoOperation("CoerceNaN", { limit: { type: "number" } });
    await assert.rejects(
      () => this.echo(op, { limit: "abc" }),
      (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("/limit")
    );
  }

  @test
  async rejectsInfiniteQueryValues() {
    const op = this.registerEchoOperation("CoerceInfinity", { limit: { type: "number" } });
    for (const limit of ["Infinity", "-Infinity", "1e999"]) {
      await assert.rejects(
        () => this.echo(op, { limit }),
        (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("/limit"),
        limit
      );
    }
  }

  @test
  async coercesQueryBooleansFromDigits() {
    const op = this.registerEchoOperation("CoerceBoolean", { notify: { type: "boolean" } });
    assert.deepStrictEqual(await this.echo(op, { notify: "1" }), [true]);
    assert.deepStrictEqual(await this.echo(op, { notify: "0" }), [false]);
    assert.deepStrictEqual(await this.echo(op, { notify: "true" }), [true]);
  }

  @test
  async coercesCommaSeparatedArrays() {
    const op = this.registerEchoOperation("CoerceArray", { ids: { type: "array", items: { type: "number" } } });
    assert.deepStrictEqual(await this.echo(op, { ids: "1,2,3" }), [[1, 2, 3]]);
  }

  @test
  async neverCoercesTheBody() {
    const op = this.registerEchoOperation("CoerceBody", { limit: { type: "number" } });
    await assert.rejects(
      () => this.echo(op, {}, { limit: "20" }),
      (err: any) => err instanceof WebdaError.BadRequest && err.message.includes("/limit")
    );
  }

  @test
  async callOperationWithSingleSchemaArg() {
    // Register a schema with one property for echo(message)
    const echoSchema = {
      type: "object",
      properties: {
        message: { type: "string" }
      },
      required: ["message"]
    };
    const app = useApplication<Application>();
    app.getSchemas()["ReturnSvc.Echo"] = echoSchema;
    registerSchema("ReturnSvc.Echo", echoSchema);

    registerOperation("ReturnSvc.Echo", {
      service: "ReturnSvc",
      method: "echo",
      input: "ReturnSvc.Echo",
      output: "void"
    });

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ message: "test123" }));
    await callOperation(ctx, "ReturnSvc.Echo");
    assert.strictEqual(ctx.getOutput(), "echo: test123");
  }

  @test
  async callOperationThrowsError() {
    registerOperation("ReturnSvc.ThrowError", {
      service: "ReturnSvc",
      method: "throwError",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    await assert.rejects(() => callOperation(ctx, "ReturnSvc.ThrowError"), /intentional error/);
  }

  @test
  async callOperationWithInputNoSchema() {
    // When there is no input schema but context has input, pass as single arg
    registerOperation("ReturnSvc.EchoNoSchema", {
      service: "ReturnSvc",
      method: "echo",
      input: "void",
      output: "void"
    });
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify("directString"));
    await callOperation(ctx, "ReturnSvc.EchoNoSchema");
    assert.strictEqual(ctx.getOutput(), "echo: directString");
  }
}

@suite
class ResolveArgumentsTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      services: {
        ArgSvc: {
          type: "ReturnValueService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/ReturnValueService", ReturnValueService);
  }

  @test
  async resolveArgsNoSchemaNoInput() {
    const ctx = new FakeOpContext();
    await ctx.init();
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "void", output: "void" });
    assert.deepStrictEqual(args, []);
  }

  @test
  async resolveArgsNoSchemaWithInput() {
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ key: "value" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "void", output: "void" });
    assert.deepStrictEqual(args, [{ key: "value" }]);
  }

  @test
  async resolveArgsNoSchemaWithParams() {
    // Without an input schema, params alone are not passed as arguments
    // (they are only merged when a schema defines the expected properties)
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "abc123" });
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "void", output: "void" });
    // No input schema and no body input, so no args
    assert.deepStrictEqual(args, []);
  }

  @test
  async resolveArgsWithMultiPropertySchema() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.MultiProp"] = {
      type: "object",
      properties: {
        firstName: { type: "string" },
        lastName: { type: "string" },
        age: { type: "number" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ firstName: "John", lastName: "Doe", age: 25 }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.MultiProp",
      output: "void"
    });
    // Should return values in schema property order
    assert.deepStrictEqual(args, ["John", "Doe", 25]);
  }

  @test
  async resolveArgsInjectsTheContext() {
    useApplication<Application>().getSchemas()["Test.Ctx"] = {
      type: "object",
      properties: { message: { type: "string" } },
      "x-webda-arguments": ["context", "message"],
      "x-webda-context": ["context"]
    } as any;
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ message: "hi" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Ctx", output: "void" });
    assert.strictEqual(args.length, 2);
    assert.strictEqual(args[0], ctx);
    assert.strictEqual(args[1], "hi");
  }

  @test
  async resolveArgsInjectsTheContextInTheMiddle() {
    useApplication<Application>().getSchemas()["Test.CtxMiddle"] = {
      type: "object",
      properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
      "x-webda-arguments": ["text", "ctx", "tags"],
      "x-webda-context": ["ctx"]
    } as any;
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ text: "t", tags: ["a"] }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.CtxMiddle",
      output: "void"
    });
    assert.deepStrictEqual(args, ["t", ctx, ["a"]]);
  }

  @test
  async resolveArgsOnlyContext() {
    useApplication<Application>().getSchemas()["Test.CtxOnly"] = {
      type: "object",
      properties: {},
      "x-webda-arguments": ["context"],
      "x-webda-context": ["context"]
    } as any;
    const ctx = new FakeOpContext();
    await ctx.init();
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.CtxOnly", output: "void" });
    assert.deepStrictEqual(args, [ctx]);
  }

  @test
  async resolveArgsSinglePropertySchema() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.SingleProp"] = {
      type: "object",
      properties: {
        data: { type: "object" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ data: { nested: true } }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.SingleProp",
      output: "void"
    });
    // Single property: extract the value directly
    assert.deepStrictEqual(args, [{ nested: true }]);
  }

  @test
  async resolveArgsMergesParamsAndInput() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.Merge"] = {
      type: "object",
      properties: {
        uuid: { type: "string" },
        name: { type: "string" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "abc" });
    ctx.setInput(JSON.stringify({ name: "Alice" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Merge", output: "void" });
    // Should merge params and input, in schema property order
    assert.deepStrictEqual(args, ["abc", "Alice"]);
  }

  @test
  async resolveArgsRejectsBodyConflictingWithParams() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.Override"] = {
      type: "object",
      properties: {
        name: { type: "string" },
        value: { type: "number" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ name: "fromParams", value: 1 });
    ctx.setInput(JSON.stringify({ name: "fromBody" }));
    // A body value must never replace a path/query parameter
    await assert.rejects(
      () => resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Override", output: "void" }),
      (err: any) => err.getResponseCode?.() === 400 && /\/name conflicts with path parameter/.test(err.message)
    );
  }

  @test
  async resolveArgsAcceptsBodyMatchingParams() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.Same"] = {
      type: "object",
      properties: {
        uuid: { type: "string" },
        name: { type: "string" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "abc" });
    ctx.setInput(JSON.stringify({ uuid: "abc", name: "Alice" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Same", output: "void" });
    assert.deepStrictEqual(args, ["abc", "Alice"]);
  }

  @test
  async resolveArgsIgnoresUndefinedParams() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.Undef"] = {
      type: "object",
      properties: {
        parent: { type: "string" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    // Transports may blank a parameter by setting it to undefined
    ctx.setParameters({ parent: undefined });
    ctx.setInput(JSON.stringify({ parent: "p1" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Undef", output: "void" });
    assert.deepStrictEqual(args, ["p1"]);
  }

  @test
  async resolveArgsSchemaWithNoProperties() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.Empty"] = {
      type: "object"
      // No properties
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ foo: "bar" }));
    const args = await resolveArguments(ctx, { id: "Test.Op", method: "test", input: "Test.Empty", output: "void" });
    // Falls through to the no-schema path since schema has no properties
    assert.deepStrictEqual(args, [{ foo: "bar" }]);
  }

  @test
  async resolveArgsSchemaNotFound() {
    // Schema reference that doesn't exist in the application
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setInput(JSON.stringify({ key: "value" }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "NonExistent.Schema",
      output: "void"
    });
    // When schema not found, getSchema returns undefined, falls to no-schema path
    assert.deepStrictEqual(args, [{ key: "value" }]);
  }

  @test
  async resolveArgsInputSchemaFromParams() {
    // When input schema is defined and params carry the values (e.g., from REST path params),
    // extract args by schema property names from merged params + body
    const app = useApplication<Application>();
    app.getSchemas()["Test.ParamsOnly"] = {
      type: "object",
      properties: {
        uuid: { type: "string" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "my-uuid-123" });
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.ParamsOnly",
      output: "void"
    });
    assert.deepStrictEqual(args, ["my-uuid-123"]);
  }

  @test
  async resolveArgsInputSchemaMultiplePropsFromParams() {
    // Input schema with multiple properties, values from params
    const app = useApplication<Application>();
    app.getSchemas()["Test.ParamsOnlyMulti"] = {
      type: "object",
      properties: {
        uuid: { type: "string" },
        index: { type: "number" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "abc", index: 3 });
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.ParamsOnlyMulti",
      output: "void"
    });
    assert.deepStrictEqual(args, ["abc", 3]);
  }

  @test
  async resolveArgsInputSchemaNotResolvable() {
    // When input schema is not resolvable, fall through to no-schema path
    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ uuid: "fallback-uuid" });
    ctx.setInput(JSON.stringify({ name: "fallback" }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "NonExistent.Input",
      output: "void"
    });
    // Falls through to no-schema path — input is returned as single arg
    assert.deepStrictEqual(args, [{ name: "fallback" }]);
  }

  @test
  async resolveArgsSinglePropertySchemaKeyPresent() {
    // Single property schema where the key matches merged data
    const app = useApplication<Application>();
    app.getSchemas()["Test.SingleWhole"] = {
      type: "object",
      properties: {
        body: { type: "object" }
      }
    };

    const ctx = new FakeOpContext();
    await ctx.init();
    // Input has the expected "body" key
    ctx.setInput(JSON.stringify({ body: { nested: true } }));
    const args = await resolveArguments(ctx, {
      id: "Test.Op",
      method: "test",
      input: "Test.SingleWhole",
      output: "void"
    });
    // Extracts the "body" property from merged
    assert.deepStrictEqual(args, [{ nested: true }]);
  }

  /**
   * `checkOperation` coerces string-shaped path/query params to the
   * primitive type the schema declares before validation runs. Without
   * this, a `{index}` URL slot (literal `"0"`) gets rejected against
   * `{ type: "number" }`. Verified via `callOperation` so we exercise
   * the full path: schema validation → context.setExtension(...) →
   * resolveArguments → method invocation.
   */
  @test
  async checkOperationCoercesStringNumberParams() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.NumericIndex"] = {
      type: "object",
      properties: {
        index: { type: "number" }
      },
      required: ["index"]
    };

    let received: any;
    class CoercionService extends Service {
      static createConfiguration(params: any) {
        return new ServiceParameters().load(params);
      }
      static filterParameters(params: any) {
        return params;
      }
      async coerceTarget(index: number) {
        received = { value: index, kind: typeof index };
      }
    }
    const svc = new CoercionService("CoercionService");
    this.registerService(svc);

    registerOperation("Coerce.Op", {
      service: "CoercionService",
      method: "coerceTarget",
      input: "Test.NumericIndex",
      output: "void"
    });

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ index: "42" }); // string from URL slot
    await callOperation(ctx, "Coerce.Op");
    assert.strictEqual(received.value, 42);
    assert.strictEqual(received.kind, "number");
  }

  /**
   * Boolean coercion: `"true"`/`"false"` from a query string become
   * actual booleans before validation, but anything else is left as
   * a string so AJV can flag it.
   */
  @test
  async checkOperationCoercesStringBooleanParams() {
    const app = useApplication<Application>();
    app.getSchemas()["Test.BooleanFlag"] = {
      type: "object",
      properties: {
        flag: { type: "boolean" }
      },
      required: ["flag"]
    };

    let received: any;
    class BoolService extends Service {
      static createConfiguration(params: any) {
        return new ServiceParameters().load(params);
      }
      static filterParameters(params: any) {
        return params;
      }
      async withFlag(flag: boolean) {
        received = { value: flag, kind: typeof flag };
      }
    }
    const svc = new BoolService("BoolService");
    this.registerService(svc);

    registerOperation("Bool.Op", {
      service: "BoolService",
      method: "withFlag",
      input: "Test.BooleanFlag",
      output: "void"
    });

    const ctx = new FakeOpContext();
    await ctx.init();
    ctx.setParameters({ flag: "true" });
    await callOperation(ctx, "Bool.Op");
    assert.strictEqual(received.value, true);
    assert.strictEqual(received.kind, "boolean");
  }
}

/**
 * Service that records the uuid used to call a model instance method
 */
class ModelInstanceService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async doSomething(_ctx: OperationContext) {
    // no-op
  }
}

@suite
class CallOperationModelPathTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    core.getBeans = () => {};
    core.registerBeans = () => {};
    return core;
  }

  @test
  async callOperationNoServiceOrModel() {
    // An operation with neither service nor model should throw
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const storage = getStorage();
    storage.operations["Fake.NoTarget"] = {
      id: "Fake.NoTarget",
      method: "doSomething",
      input: "void",
      output: "void"
    } as any;

    const ctx = new FakeOpContext();
    await ctx.init();
    await assert.rejects(() => callOperation(ctx, "Fake.NoTarget"), /NoServiceOrModel/);
    // Clean up
    delete storage.operations["Fake.NoTarget"];
  }

  @test
  async registerOperationWithModel() {
    // Register an operation with model= instead of service=
    // Brand has static query method from the mixin
    registerOperation("Brand.StaticQuery", {
      model: "Brand",
      method: "query",
      input: "void",
      output: "void"
    });
    const ops = listOperations();
    assert.ok(ops["Brand.StaticQuery"]);
    // listOperations strips service and method, but model is preserved
    assert.strictEqual(ops["Brand.StaticQuery"]["method"], undefined);
    assert.strictEqual(ops["Brand.StaticQuery"]["service"], undefined);
  }

  @test
  async registerOperationWithModelBadMethod() {
    // Model exists but method doesn't
    assert.throws(
      () =>
        registerOperation("Brand.BadMethod", {
          model: "Brand",
          method: "nonExistentMethod",
          input: "void",
          output: "void"
        }),
      /method nonExistentMethod not found/
    );
  }

  @test
  async callOperationModelStaticMethod() {
    // Test the static model method path in callOperation (lines 200-204)
    // Register a model-based operation calling a static method
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");

    const Brand = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);

    // Manually insert the operation as model-based with static=true (or not false)
    getStorage().operations["Brand.StaticQueryOp"] = {
      id: "Brand.StaticQueryOp",
      model: "Brand",
      method: "query",
      input: "searchRequest",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ query: "" });
      await callOperation(ctx, "Brand.StaticQueryOp");
      const output = ctx.getOutput();
      assert.ok(output, "Static model method should produce output");
    } finally {
      delete getStorage().operations["Brand.StaticQueryOp"];
    }
  }

  @test
  async callOperationModelInstanceMethod() {
    // Test the instance model method path in callOperation (lines 188-198)
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");

    const Brand = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);

    const uuid = "instance-method-test";
    await Brand.create({ uuid, name: "TestBrand" } as any);

    // Register a model-based instance operation (static=false)
    // Use "delete" which is an instance method
    getStorage().operations["Brand.InstanceDelete"] = {
      id: "Brand.InstanceDelete",
      model: "Brand",
      method: "delete",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid });
      await callOperation(ctx, "Brand.InstanceDelete");
      // Verify the object was deleted
      let found = false;
      try {
        const obj = await repo.get(uuid);
        found = obj !== undefined && !obj.isDeleted();
      } catch {
        // Not found means deleted
      }
      assert.ok(!found, "Object should be deleted after instance method call");
    } finally {
      delete getStorage().operations["Brand.InstanceDelete"];
    }
  }

  @test
  async callOperationModelOperationsAreGated() {
    // Model-registered operations go through the model's static canAct too
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");
    const Brand: any = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);
    const uuid = "gated-instance";
    await Brand.create({ uuid, name: "Gated" } as any);
    getStorage().operations["Brand.GatedDelete"] = {
      id: "Brand.GatedDelete",
      model: "Brand",
      method: "delete",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;
    getStorage().operations["Brand.GatedQuery"] = {
      id: "Brand.GatedQuery",
      model: "Brand",
      method: "query",
      input: "searchRequest",
      output: "void"
    } as any;
    const open = Brand.canAct;
    // Only user "owner" may act, nobody may run static methods
    Brand.canAct = (ctx: any, _action: string, object?: any) =>
      object !== undefined && ctx.getCurrentUserId() === "owner";
    try {
      const anonymous = new FakeOpContext();
      await anonymous.init();
      anonymous.setParameters({ uuid });
      await assert.rejects(() => callOperation(anonymous, "Brand.GatedDelete"), WebdaError.NotFound);
      assert.ok(await repo.get(uuid), "the refused delete did not run");
      const owner = new FakeOpContext();
      await owner.init();
      owner.newSession().login("owner", "owner");
      owner.setParameters({ uuid });
      await callOperation(owner, "Brand.GatedDelete");
      await assert.rejects(() => repo.get(uuid));
      owner.setParameters({ query: "" });
      await assert.rejects(() => callOperation(owner, "Brand.GatedQuery"), WebdaError.Forbidden);
    } finally {
      Brand.canAct = open;
      delete getStorage().operations["Brand.GatedDelete"];
      delete getStorage().operations["Brand.GatedQuery"];
    }
  }

  @test
  async callOperationBodyCannotRetargetPathPrimaryKey() {
    // PUT /brands/A/... with body { uuid: "B" } must not act on B
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");

    const Brand = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);

    await Brand.create({ uuid: "brand-a", name: "A" } as any);
    await Brand.create({ uuid: "brand-b", name: "B" } as any);

    getStorage().operations["Brand.InstanceRetarget"] = {
      id: "Brand.InstanceRetarget",
      model: "Brand",
      method: "delete",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid: "brand-a" });
      ctx.setInput(JSON.stringify({ uuid: "brand-b" }));
      await assert.rejects(
        () => callOperation(ctx, "Brand.InstanceRetarget"),
        (err: any) => err.getResponseCode?.() === 400 && /\/uuid conflicts with path parameter/.test(err.message)
      );
      for (const uuid of ["brand-a", "brand-b"]) {
        const obj = await repo.get(uuid);
        assert.ok(obj && !obj.isDeleted(), `${uuid} must not be deleted`);
      }
    } finally {
      delete getStorage().operations["Brand.InstanceRetarget"];
    }
  }

  @test
  async callOperationModelInstanceNotFound() {
    // Test the instance model method path when object not found (lines 194-196)
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");

    const Brand = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);

    getStorage().operations["Brand.InstanceGetMissing"] = {
      id: "Brand.InstanceGetMissing",
      model: "Brand",
      method: "delete",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid: "nonexistent" });
      await assert.rejects(() => callOperation(ctx, "Brand.InstanceGetMissing"), /not found|Not found/i);
    } finally {
      delete getStorage().operations["Brand.InstanceGetMissing"];
    }
  }

  @test
  async callOperationModelInstanceDeleted() {
    // Test the instance model path when object exists but isDeleted() returns true (line 195)
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");
    const { MemoryRepository, registerRepository } = await import("@webda/models");
    const { useModel } = await import("../application/hooks.js");

    const Brand = useModel("Brand");
    const repo = new MemoryRepository(Brand, ["uuid"]);
    registerRepository(Brand, repo);

    const uuid = "deleted-instance-test";
    const obj = await Brand.create({ uuid, name: "WillBeDeleted" } as any);
    // Soft-delete the object so isDeleted() returns true
    await repo.delete(uuid);

    getStorage().operations["Brand.InstanceOnDeleted"] = {
      id: "Brand.InstanceOnDeleted",
      model: "Brand",
      method: "delete",
      static: false,
      input: "uuidRequest",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      ctx.setParameters({ uuid });
      await assert.rejects(() => callOperation(ctx, "Brand.InstanceOnDeleted"), /not found|Not found/i);
    } finally {
      delete getStorage().operations["Brand.InstanceOnDeleted"];
    }
  }

  @test
  async callOperationInputValidationError() {
    // Test the input validation error path
    const { useInstanceStorage: getStorage } = await import("../core/instancestorage.js");

    // Register a schema that requires specific input fields
    registerSchema("strict.input.schema", {
      type: "object",
      properties: {
        uuid: { type: "string", minLength: 1 }
      },
      required: ["uuid"]
    });

    getStorage().operations["Brand.StrictInput"] = {
      id: "Brand.StrictInput",
      model: "Brand",
      method: "query",
      input: "strict.input.schema",
      output: "void"
    } as any;

    try {
      const ctx = new FakeOpContext();
      await ctx.init();
      // Provide empty input - should fail validation
      ctx.setInput(JSON.stringify({}));
      await assert.rejects(
        () => callOperation(ctx, "Brand.StrictInput"),
        (err: any) => err.message.includes("InvalidInput")
      );
    } finally {
      delete getStorage().operations["Brand.StrictInput"];
    }
  }
}

/** Parent service declaring one operation */
class InheritParentService extends Service {
  /** Parent operation */
  @Operation()
  async parentOp(): Promise<void> {}
}

/** Subclass adding its own operation */
class InheritChildService extends InheritParentService {
  /** Child operation */
  @Operation()
  async childOp(): Promise<void> {}
}

@suite
class OperationMetadataInheritanceTest {
  @test
  subclassOperationsDoNotLeakIntoParent() {
    const names = (target: any) =>
      ((getMetadata(target)?.["webda.operations"] as any[]) ?? []).map(op => op._methodName).sort();
    assert.deepStrictEqual(names(InheritParentService), ["parentOp"]);
    assert.deepStrictEqual(names(InheritChildService), ["childOp", "parentOp"]);
  }
}

/**
 * Calls recorded by the fake transaction participants, shared with TxTestService
 */
let txLog: string[] = [];

/**
 * Fake participant recording its calls in {@link txLog}
 */
class FakeParticipant implements OperationTransactionParticipant {
  seen: { begin?: OperationDefinition; rollback?: unknown; context?: any } = {};
  /**
   * @param name - the participant name
   * @param fail - the call throwing
   */
  constructor(
    public readonly name: string,
    public fail: { begin?: Error; commit?: Error; rollback?: Error } = {}
  ) {}

  async begin(context: any, operation?: OperationDefinition): Promise<void> {
    this.seen.begin = operation;
    this.seen.context = context;
    txLog.push(`${this.name}.begin:${operation?.id}:${operation?.transaction}`);
    if (this.fail.begin) throw this.fail.begin;
  }

  async commit(): Promise<void> {
    txLog.push(`${this.name}.commit`);
    if (this.fail.commit) throw this.fail.commit;
  }

  async rollback(_context: any, error: unknown): Promise<void> {
    this.seen.rollback = error;
    txLog.push(`${this.name}.rollback:${(error as Error)?.message}`);
    if (this.fail.rollback) throw this.fail.rollback;
  }
}

/**
 * Service whose operations record their execution in {@link txLog}
 */
class TxTestService extends Service {
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async write(): Promise<string> {
    txLog.push(`method:${useOperationTransaction() !== undefined}`);
    return "ok";
  }

  async fail(): Promise<string> {
    txLog.push("method");
    throw new Error("method failed");
  }

  async *stream(): AsyncGenerator<string> {
    yield "a";
    txLog.push("after-a");
    yield "b";
    txLog.push("after-b");
  }

  async outer(): Promise<string> {
    txLog.push("outer");
    const inner = new FakeOpContext();
    await inner.init();
    await callOperation(inner, "TxSvc.Inner");
    return "outer";
  }
}

@suite
class OperationTransactionTest extends WebdaApplicationTest {
  participants: FakeParticipant[] = [];
  offs: (() => void)[] = [];

  getTestConfiguration() {
    return {
      services: {
        TxSvc: {
          type: "TxTestService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/TxTestService", TxTestService);
  }

  async beforeEach() {
    await super.beforeEach();
    txLog = [];
    for (const [id, method, extra] of [
      ["TxSvc.Write", "write", {}],
      ["TxSvc.Fail", "fail", {}],
      ["TxSvc.Stream", "stream", { generator: true }],
      ["TxSvc.Outer", "outer", {}],
      ["TxSvc.Inner", "write", {}],
      ["TxSvc.NoTx", "write", { transaction: false }]
    ] as const) {
      registerOperation(id, { service: "TxSvc", method, input: "void", output: "void", ...extra } as any);
    }
    this.offs.push(
      useCoreEvents("Webda.BeforeOperation", evt => {
        txLog.push(`before:${evt.operationId}`);
      }),
      useCoreEvents("Webda.OperationSuccess", evt => {
        // Success listeners of the outermost operation run once the transaction is committed
        const tx = useOperationTransaction();
        txLog.push(`success:${evt.operationId}${tx && txLog.some(l => l.endsWith(".commit")) ? ":open" : ""}`);
      }),
      useCoreEvents("Webda.OperationFailure", evt => {
        txLog.push(`failure:${evt.operationId}:${evt.error?.message}`);
      })
    );
  }

  async afterEach() {
    this.participants.forEach(p => unregisterOperationTransactionParticipant(p));
    this.participants = [];
    this.offs.forEach(off => off());
    this.offs = [];
    await super.afterEach();
  }

  /**
   * Register fake participants for the test
   * @param participants - the participants
   * @returns the participants
   */
  register(...participants: FakeParticipant[]): FakeParticipant[] {
    participants.forEach(p => registerOperationTransactionParticipant(p));
    this.participants.push(...participants);
    return participants;
  }

  /**
   * @param operationId - the operation
   * @returns the operation context after the call
   */
  async call(operationId: string): Promise<FakeOpContext> {
    const ctx = new FakeOpContext();
    await ctx.init();
    await callOperation(ctx, operationId);
    return ctx;
  }

  @test
  async registerAndList() {
    const [p] = this.register(new FakeParticipant("p"));
    // Registering twice keeps one entry
    registerOperationTransactionParticipant(p);
    assert.deepStrictEqual(listOperationTransactionParticipants(), [p]);
    unregisterOperationTransactionParticipant(p);
    assert.deepStrictEqual(listOperationTransactionParticipants(), []);
  }

  @test
  async noParticipantNoTransaction() {
    await this.call("TxSvc.Write");
    assert.deepStrictEqual(txLog, ["before:TxSvc.Write", "method:false", "success:TxSvc.Write"]);
  }

  @test
  async commitBeforeSuccess() {
    const [p] = this.register(new FakeParticipant("p"));
    const ctx = await this.call("TxSvc.Write");
    assert.deepStrictEqual(txLog, [
      "p.begin:TxSvc.Write:undefined",
      "before:TxSvc.Write",
      "method:true",
      "p.commit",
      "success:TxSvc.Write"
    ]);
    assert.strictEqual(p.seen.context, ctx);
    assert.strictEqual(useOperationTransaction(), undefined, "no transaction outlives the operation");
  }

  @test
  async rollbackOnMethodError() {
    const [p] = this.register(new FakeParticipant("p"));
    const ctx = new FakeOpContext();
    await ctx.init();
    let thrown: unknown;
    await callOperation(ctx, "TxSvc.Fail").catch(err => (thrown = err));
    assert.strictEqual((thrown as Error).message, "method failed");
    assert.strictEqual(p.seen.rollback, thrown, "rollback receives the original error");
    assert.deepStrictEqual(txLog, [
      "p.begin:TxSvc.Fail:undefined",
      "before:TxSvc.Fail",
      "method",
      "p.rollback:method failed",
      "failure:TxSvc.Fail:method failed"
    ]);
  }

  @test
  async commitFailureRollsBackTheOthers() {
    const commitError = new Error("commit failed");
    this.register(
      new FakeParticipant("a"),
      new FakeParticipant("b", { commit: commitError }),
      new FakeParticipant("c")
    );
    await assert.rejects(() => this.call("TxSvc.Write"), /commit failed/);
    assert.deepStrictEqual(txLog, [
      "a.begin:TxSvc.Write:undefined",
      "b.begin:TxSvc.Write:undefined",
      "c.begin:TxSvc.Write:undefined",
      "before:TxSvc.Write",
      "method:true",
      "a.commit",
      "b.commit",
      // Participants are committed in registration order: a stays committed, b and c roll back
      "b.rollback:commit failed",
      "c.rollback:commit failed",
      "failure:TxSvc.Write:commit failed"
    ]);
  }

  @test
  async rollbackFailureKeepsOriginalError() {
    this.register(new FakeParticipant("a", { rollback: new Error("rollback failed") }), new FakeParticipant("b"));
    await assert.rejects(() => this.call("TxSvc.Fail"), /method failed/);
    // A failing rollback does not prevent the next participants from rolling back
    assert.deepStrictEqual(txLog.slice(-3), [
      "a.rollback:method failed",
      "b.rollback:method failed",
      "failure:TxSvc.Fail:method failed"
    ]);
  }

  @test
  async beginFailure() {
    this.register(new FakeParticipant("a"), new FakeParticipant("b", { begin: new Error("begin failed") }));
    await assert.rejects(() => this.call("TxSvc.Write"), /begin failed/);
    assert.deepStrictEqual(txLog, [
      "a.begin:TxSvc.Write:undefined",
      "b.begin:TxSvc.Write:undefined",
      "a.rollback:begin failed",
      "b.rollback:begin failed",
      "failure:TxSvc.Write:begin failed"
    ]);
  }

  @test
  async streamCommitsAfterLastChunk() {
    this.register(new FakeParticipant("p"));
    await this.call("TxSvc.Stream");
    assert.deepStrictEqual(txLog, [
      "p.begin:TxSvc.Stream:undefined",
      "before:TxSvc.Stream",
      "after-a",
      "after-b",
      "p.commit",
      "success:TxSvc.Stream"
    ]);
  }

  @test
  async nestedOperationsJoinTheOuterTransaction() {
    this.register(new FakeParticipant("p"));
    await this.call("TxSvc.Outer");
    assert.deepStrictEqual(txLog, [
      "p.begin:TxSvc.Outer:undefined",
      "before:TxSvc.Outer",
      "outer",
      "before:TxSvc.Inner",
      "method:true",
      "success:TxSvc.Inner",
      "p.commit",
      "success:TxSvc.Outer"
    ]);
  }

  @test
  async operationOptOutIsHandedToParticipants() {
    const [p] = this.register(new FakeParticipant("p"));
    await this.call("TxSvc.NoTx");
    assert.strictEqual(p.seen.begin?.transaction, false);
    assert.deepStrictEqual(txLog, [
      "p.begin:TxSvc.NoTx:false",
      "before:TxSvc.NoTx",
      "method:true",
      "p.commit",
      "success:TxSvc.NoTx"
    ]);
  }

  @test
  async operationDecoratorTransactionOption() {
    class Decorated {
      @Operation({ transaction: false })
      async streamed() {}
    }
    const ops = (Decorated as any)[Symbol.metadata]["webda.operations"] as any[];
    assert.strictEqual(ops[0].transaction, false);
  }

  @test
  async runWithTransactionOutsideOperation() {
    const [p] = this.register(new FakeParticipant("p"));
    const result = await runWithTransaction(async () => {
      assert.ok(useOperationTransaction());
      txLog.push("fn");
      return 42;
    });
    assert.strictEqual(result, 42);
    assert.deepStrictEqual(txLog, ["p.begin:undefined:undefined", "fn", "p.commit"]);
    txLog = [];
    await assert.rejects(
      () =>
        runWithTransaction(async () => {
          throw new Error("fn failed");
        }, [p]),
      /fn failed/
    );
    assert.deepStrictEqual(txLog, ["p.begin:undefined:undefined", "p.rollback:fn failed"]);
    assert.strictEqual(useOperationTransaction(), undefined);
  }

  @test
  async runWithTransactionJoinsCurrent() {
    const [a] = this.register(new FakeParticipant("a"));
    const b = new FakeParticipant("b");
    await runWithTransaction(async () => {
      // Joining: b is enlisted in the current transaction, a is not begun twice
      await runWithTransaction(async () => {
        txLog.push("inner");
      }, [a, b]);
      txLog.push("outer");
    });
    assert.deepStrictEqual(txLog, [
      "a.begin:undefined:undefined",
      "b.begin:undefined:undefined",
      "inner",
      "outer",
      "a.commit",
      "b.commit"
    ]);
  }

  @test
  async participantsReachTheTransactionWhileFinishing() {
    const seen: string[] = [];
    const participant: OperationTransactionParticipant = {
      name: "reader",
      begin: async () => {
        useOperationTransaction()!.set("reader", "state");
      },
      commit: async () => {
        seen.push(`commit:${useOperationTransaction()?.get("reader")}`);
      },
      rollback: async () => {
        seen.push(`rollback:${useOperationTransaction()?.get("reader")}`);
      }
    };
    registerOperationTransactionParticipant(participant);
    try {
      await this.call("TxSvc.Write");
      await assert.rejects(() => this.call("TxSvc.Fail"), /method failed/);
    } finally {
      unregisterOperationTransactionParticipant(participant);
    }
    assert.deepStrictEqual(seen, ["commit:state", "rollback:state"]);
  }

  @test
  async committedParticipantIsNotCommittedTwice() {
    this.register(new FakeParticipant("p"));
    await runWithTransaction(async () => {
      const transaction = useOperationTransaction()!;
      await transaction.commit();
      await transaction.commit();
    });
    assert.deepStrictEqual(txLog, ["p.begin:undefined:undefined", "p.commit"]);
  }

  @test
  async transactionSlots() {
    this.register(new FakeParticipant("p"));
    await runWithTransaction(async () => {
      const tx = useOperationTransaction()!;
      assert.strictEqual(tx.get("k"), undefined);
      tx.set("k", 1);
      assert.strictEqual(tx.get("k"), 1);
      // A separate async chain started inside the transaction shares it
      await Promise.resolve().then(() => assert.strictEqual(useOperationTransaction()?.get("k"), 1));
      // Switching to the system context keeps the transaction: it follows the async chain, not the context
      assert.strictEqual(
        runAsSystem(() => useOperationTransaction()),
        tx
      );
    });
  }
}
