import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as sinon from "sinon";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/index.js";
import { DomainService, DomainServiceParameters } from "./domainservice.service.js";
import { callOperation, listFullOperations, Operation } from "../core/operations.js";
import { Action } from "../models/decorator.js";
import { useApplication, useModel } from "../application/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import type { Application } from "../application/application.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import * as WebdaError from "../errors/errors.js";
import { hasSchema, registerSchema } from "../schemas/hooks.js";
import { runWithContext } from "../contexts/execution.js";
import { runDryRun } from "../contexts/dryrun.js";
import { Session } from "../session/session.js";
import { RESTOperationsTransport, RESTOperationsTransportParameters } from "../rest/restoperationstransport.service.js";

/**
 * Task 8: addBehaviorOperations registers one operation per Behavior action
 * onto DomainService so all transports can dispatch behavior actions through
 * the operation registry.
 *
 * This spec patches the loaded sample-app User model with a hand-rolled
 * Behavior relation pointing at a hand-rolled Behavior metadata blob. The
 * tests stub `User.ref(...)` so the dispatcher resolves directly to a fake
 * user instance carrying a fake Behavior — no runtime class hydration is
 * needed here, the operation registration logic only consults the metadata.
 */
@suite
class DomainServiceBehaviorOperationsTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    // Match the existing domainservice.spec.ts pattern — strip beans so we
    // don't accidentally re-trigger initOperations from another DomainService
    // instance.
    core.getBeans = () => {};
    core.registerBeans = () => {};
    return core;
  }

  /**
   * Inject a Behavior into the loaded application's behaviors registry and
   * splice a `behaviors` relation into the User model metadata. This mimics
   * what `Application.loadModule` + the compiler do for a real Behavior, but
   * without needing a real source file. Returns an undo callback that restores
   * the original Metadata so tests don't leak state into each other.
   *
   * Only the metadata blob is wired — there is no runtime registry of
   * Behavior classes any more (the per-model `__hydrateBehaviors` method
   * emitted at compile time holds the static class reference). The test
   * stubs `User.ref(...)` so the dispatcher resolves to a fake user that
   * already carries a fake Behavior instance.
   *
   * @param _FakeMFA - kept as the parameter name for backwards readability;
   *   ignored by the registry since runtime class lookup no longer exists.
   */
  private patchUserWithMfaBehavior(
    _FakeMFA: any = class FakeMFA {
      verify() {}
      set() {}
    }
  ): () => void {
    const app = useApplication<Application>() as any;
    const previousBehavior = app.behaviors["Test/MFA"];
    app.behaviors["Test/MFA"] = {
      metadata: {
        Identifier: "Test/MFA",
        Import: "fake:FakeMFA",
        ActionsAccess: true,
        Actions: {
          verify: { method: "PUT" },
          set: { method: "PUT" }
        }
      }
    };
    const User = useModel("User") as any;
    const previousMetadata = User.Metadata;
    User.Metadata = Object.freeze({
      ...previousMetadata,
      Relations: {
        ...(previousMetadata.Relations || {}),
        behaviors: [{ attribute: "mfa", behavior: "Test/MFA" }]
      }
    });
    return () => {
      User.Metadata = previousMetadata;
      if (previousBehavior === undefined) {
        delete app.behaviors["Test/MFA"];
      } else {
        app.behaviors["Test/MFA"] = previousBehavior;
      }
    };
  }

  /**
   * Wire a fresh DomainService instance and run its initOperations so the
   * registry contains the behavior operations under test. The sample-app User
   * class is returned so tests can stub `User.ref(...)`.
   *
   * We don't register a real Repository: the dispatcher only needs
   * `model.ref(uuid).get()` to resolve to (or reject for) a hand-rolled User
   * instance, so stubbing `ref` directly keeps the tests narrowly focused on
   * the dispatcher rather than the in-memory store internals.
   */
  private setupBehaviorDispatcher() {
    const ops = useInstanceStorage().operations!;
    for (const k of Object.keys(ops)) delete ops[k];
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    useInstanceStorage().core!.getServices()["DomainService"] = service;
    service.initOperations();
    const User = useModel<any>("User");
    return { service, User };
  }

  /**
   * Stub `User.ref(uuid)` so the dispatcher's `model.ref(uuid).get()` call
   * resolves to `instance` (or rejects to simulate a missing parent). Returns
   * a sinon stub for inspection / restoration.
   *
   * @param User - the model class to patch
   * @param instance - what `ref(...).get()` should resolve to (or null/undefined for a miss)
   * @param mode - "resolve" returns instance from get(); "reject" makes get() throw
   */
  private stubModelRef(User: any, instance: any, mode: "resolve" | "reject" = "resolve") {
    return sinon.stub(User, "ref").callsFake(() => ({
      async get() {
        if (mode === "reject") throw new Error("Not found");
        return instance;
      }
    }));
  }

  @test
  async directBehaviorCallsReadTheParentKeyFromTheInput() {
    const restore = this.patchUserWithMfaBehavior();
    let ref: sinon.SinonStub | undefined;
    try {
      const { service, User } = this.setupBehaviorDispatcher();
      const verify = sinon.stub().resolves(true);
      ref = this.stubModelRef(User, {
        isDeleted: () => false,
        canAct: async () => true,
        mfa: { verify }
      });
      const context = new SimpleOperationContext().setInput(Buffer.from(JSON.stringify({ uuid: "legacy-parent" })));
      await context.init();
      context.setExtension("operationContext", {
        model: User,
        attribute: "mfa",
        action: "verify",
        behavior: "Test/MFA"
      });
      assert.strictEqual(await runWithContext(context, () => service.modelBehaviorAction("123456")), true);
      assert.deepStrictEqual(ref.firstCall.args, ["legacy-parent"]);
      assert.deepStrictEqual(verify.firstCall.args, ["123456"]);
      sinon.stub(context, "getInput").rejects(new Error("missing legacy input"));
      ref.withArgs(undefined).returns({
        async get() {
          throw new Error("missing parent");
        }
      });
      await assert.rejects(
        () => runWithContext(context, () => service.modelBehaviorAction("123456")),
        WebdaError.NotFound
      );
      assert.strictEqual(verify.callCount, 1);
    } finally {
      ref?.restore();
      restore();
    }
  }

  @test
  registersWholeBodyBindingsAndLegacySchemasWithoutProperties() {
    const restore = this.patchUserWithMfaBehavior();
    const app: any = useApplication();
    const User: any = useModel("User");
    const metadata = User.Metadata;
    const inputName = "Test/MFA.verify.input";
    const actionName = `${metadata.Identifier}.apply.input`;
    const schemas = app.getSchemas();
    const previous = schemas[inputName];
    const previousAction = schemas[actionName];
    try {
      const payload = { type: "object", properties: { payload: { type: "object" } } };
      schemas[inputName] = payload;
      registerSchema(inputName, payload, true);
      schemas[actionName] = payload;
      registerSchema(actionName, payload, true);
      app.behaviors["Test/MFA"].metadata.Actions.verify.rest = { method: "post", body: "payload" };
      User.Metadata = {
        ...metadata,
        Actions: { ...metadata.Actions, apply: { rest: { method: "post", path: "{uuid}/apply", body: "payload" } } }
      };
      this.setupBehaviorDispatcher();
      const operations = listFullOperations();
      assert.deepStrictEqual(operations["User.Apply"].rest, { method: "post", path: "{uuid}/apply", body: "payload" });
      assert.strictEqual((operations["User.Mfa.Verify"].rest as any).body, "payload");
      // Hand-written schemas may omit properties altogether.
      schemas[inputName] = {};
      registerSchema(inputName, {}, true);
      delete app.behaviors["Test/MFA"].metadata.Actions.verify.rest;
      this.setupBehaviorDispatcher();
      const request: any = app.getSchema(listFullOperations()["User.Mfa.Verify"].input);
      assert.deepStrictEqual(request["x-webda-arguments"], ["uuid"]);
    } finally {
      User.Metadata = metadata;
      if (previous === undefined) delete schemas[inputName];
      else schemas[inputName] = previous;
      if (previousAction === undefined) delete schemas[actionName];
      else schemas[actionName] = previousAction;
      restore();
    }
  }

  @test
  async registersBehaviorOperations() {
    const restore = this.patchUserWithMfaBehavior();
    try {
      const ops = useInstanceStorage().operations!;
      // Wipe pre-existing operations so we get a clean re-register from a
      // fresh DomainService instance.
      for (const k of Object.keys(ops)) delete ops[k];

      const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
      // Replace the bean version of DomainService with our test instance so
      // registerOperation's `service[method]` lookup resolves to it.
      useInstanceStorage().core!.getServices()["DomainService"] = service;
      service.initOperations();

      const all = listFullOperations();

      const verify = all["User.Mfa.Verify"];
      assert.ok(verify, `expected User.Mfa.Verify to be registered, got: ${Object.keys(all).join(",")}`);
      assert.strictEqual(verify.service, "DomainService");
      assert.strictEqual(verify.method, "modelBehaviorAction");
      assert.deepStrictEqual(verify.rest, { method: "put", path: "{uuid}/mfa.verify" });
      assert.deepStrictEqual(verify.tags, ["User"]);
      const verifyCtx = verify.context as any;
      assert.strictEqual(verifyCtx.attribute, "mfa");
      assert.strictEqual(verifyCtx.behavior, "Test/MFA");
      assert.strictEqual(verifyCtx.action, "verify");
      assert.ok(verifyCtx.model, "expected the registered context to carry the model class");

      const set = all["User.Mfa.Set"];
      assert.ok(set, "expected User.Mfa.Set to be registered");
      assert.strictEqual(set.method, "modelBehaviorAction");
      assert.deepStrictEqual(set.rest, { method: "put", path: "{uuid}/mfa.set" });
      const setCtx = set.context as any;
      assert.strictEqual(setCtx.attribute, "mfa");
      assert.strictEqual(setCtx.action, "set");
    } finally {
      restore();
    }
  }

  @test
  async typedBehaviorInputIncludesCompositeParentKeyAndContextPosition() {
    const restore = this.patchUserWithMfaBehavior();
    const app = useApplication<Application>();
    const User: any = useModel("User");
    const metadata = User.Metadata;
    const schemas = app.getSchemas();
    const inputName = "Test/MFA.verify.input";
    const previous = schemas[inputName];
    schemas[inputName] = {
      type: "object",
      properties: { code: { type: "string" }, force: { type: "boolean" } },
      required: ["code"],
      "x-webda-arguments": ["code", "context", "force"],
      "x-webda-context": ["context"]
    } as any;
    User.Metadata = { ...metadata, PrimaryKey: ["tenant", "userId"] };
    const calls: any[] = [];
    const ref = this.stubModelRef(User, {
      isDeleted: () => false,
      canAct: async () => true,
      mfa: {
        verify: (...args: any[]) => {
          calls.push(args);
          return true;
        }
      }
    });
    try {
      this.setupBehaviorDispatcher();
      const op = listFullOperations()["User.Mfa.Verify"];
      const schema: any = app.getSchema(op.input);
      assert.deepStrictEqual(schema.required, ["tenant", "userId", "code"]);
      assert.strictEqual(op.rest && op.rest.path, "{tenant}/{userId}/mfa.verify");
      const ctx = new SimpleOperationContext().setInput(
        Buffer.from(JSON.stringify({ tenant: "org", userId: "u1", code: "123" }))
      );
      await ctx.init();
      await callOperation(ctx, op.id);
      assert.deepStrictEqual(ref.firstCall.args, [{ tenant: "org", userId: "u1" }]);
      assert.deepStrictEqual(calls, [["123", ctx, undefined]]);
      const invalid = new SimpleOperationContext().setInput(
        Buffer.from(JSON.stringify({ tenant: "org", userId: "u1" }))
      );
      await invalid.init();
      await assert.rejects(() => callOperation(invalid, op.id), /InvalidInput.*code/);
      assert.strictEqual(calls.length, 1);
    } finally {
      ref.restore();
      User.Metadata = metadata;
      if (previous === undefined) delete schemas[inputName];
      else schemas[inputName] = previous;
      restore();
    }
  }

  @test
  async forwardsMaxMfaAgeOfActions() {
    const app = useApplication<Application>() as any;
    const previousBehavior = app.behaviors["Test/MFA"];
    app.behaviors["Test/MFA"] = {
      metadata: {
        Identifier: "Test/MFA",
        Import: "fake:FakeMFA",
        ActionsAccess: true,
        Actions: { verify: { method: "PUT" }, disable: { method: "PUT", maxMfaAge: "5m" } }
      }
    };
    const User = useModel("User") as any;
    const previousMetadata = User.Metadata;
    User.Metadata = Object.freeze({
      ...previousMetadata,
      Actions: { ...previousMetadata.Actions, payout: { method: "POST", maxMfaAge: 600 } },
      Relations: {
        ...(previousMetadata.Relations || {}),
        behaviors: [{ attribute: "mfa", behavior: "Test/MFA" }]
      }
    });
    try {
      this.setupBehaviorDispatcher();
      const all = listFullOperations();
      assert.strictEqual(all["User.Payout"].maxMfaAge, 600);
      assert.strictEqual(all["User.Mfa.Disable"].maxMfaAge, "5m");
      assert.strictEqual(all["User.Mfa.Verify"].maxMfaAge, undefined);
    } finally {
      User.Metadata = previousMetadata;
      if (previousBehavior === undefined) {
        delete app.behaviors["Test/MFA"];
      } else {
        app.behaviors["Test/MFA"] = previousBehavior;
      }
    }
  }

  @test
  async appliesTheAccessOptionsOfActions() {
    const app = useApplication<Application>() as any;
    const previousBehavior = app.behaviors["Test/MFA"];
    const closed = {
      hidden: true,
      permission: "userId = 'admin'",
      rest: false,
      graphql: false,
      grpc: false,
      mcp: false
    };
    const rest = { method: "post" };
    app.behaviors["Test/MFA"] = {
      metadata: {
        Identifier: "Test/MFA",
        Import: "fake:FakeMFA",
        ActionsAccess: true,
        Actions: { closed, offRest: { rest: false }, open: { rest, mcp: { readOnly: true } } }
      }
    };
    const User = useModel("User") as any;
    const previousMetadata = User.Metadata;
    User.Metadata = Object.freeze({
      ...previousMetadata,
      Actions: {
        ...previousMetadata.Actions,
        closed: { ...closed, global: true },
        offRest: { rest: false },
        guarded: { global: true, permission: "userId = 'admin'" },
        open: { global: true, rest, graphql: { query: "opened" } }
      },
      ActionsAccess: true,
      Relations: { ...previousMetadata.Relations, behaviors: [{ attribute: "mfa", behavior: "Test/MFA" }] }
    });
    const calls: string[] = [];
    User.guarded = async () => calls.push("guarded");
    const canAct = sinon.stub(User, "canAct").resolves(true);
    const routes = sinon.stub(RESTOperationsTransport.prototype, "addRoute" as any);
    try {
      this.setupBehaviorDispatcher();
      const all = listFullOperations();
      for (const prefix of ["User", "User.Mfa"]) {
        for (const [option, value] of Object.entries(closed)) {
          assert.deepStrictEqual(all[`${prefix}.Closed`][option], value, `${prefix} ${option}`);
        }
        assert.strictEqual(all[`${prefix}.OffRest`].rest, false);
        assert.ok(!("hidden" in all[`${prefix}.OffRest`]) && !("permission" in all[`${prefix}.OffRest`]));
        assert.strictEqual((all[`${prefix}.Open`].rest as any).method, "post");
      }
      assert.deepStrictEqual(all["User.Open"].graphql, { query: "opened" });
      assert.deepStrictEqual(all["User.Mfa.Open"].mcp, { readOnly: true });

      // The REST transport only serves the open ones
      const transport = new RESTOperationsTransport("Rest", new RESTOperationsTransportParameters().load({ url: "/" }));
      transport["initTransport"]();
      const paths = routes.args.map(([path]) => String(path)).filter(path => /closed|offRest|open$/i.test(path));
      assert.deepStrictEqual(paths.map(path => path.split("/").pop()).sort(), ["mfa.open", "open"]);

      // The session must have the permission, and the model must accept the call too
      const call = async (userId: string) => {
        const context = new SimpleOperationContext().setSession(Object.assign(new Session(), { userId }));
        await callOperation(context, "User.Guarded");
      };
      await assert.rejects(() => call("bob"), WebdaError.Forbidden);
      assert.deepStrictEqual(calls, []);
      await call("admin");
      assert.deepStrictEqual(calls, ["guarded"]);
      canAct.resolves(false);
      await assert.rejects(() => call("admin"), WebdaError.Forbidden);
      assert.deepStrictEqual(calls, ["guarded"]);
    } finally {
      routes.restore();
      canAct.restore();
      delete User.guarded;
      User.Metadata = previousMetadata;
      if (previousBehavior === undefined) {
        delete app.behaviors["Test/MFA"];
      } else {
        app.behaviors["Test/MFA"] = previousBehavior;
      }
    }
  }

  /**
   * Run with the User model replaced by a class whose decorators and module metadata differ
   * @param clazz - the class, with the decorated methods
   * @param actions - the actions of the model in its module
   * @param behaviorActions - the actions of the behavior of its `mfa` attribute in its module
   * @param run - receives the messages of the service by level, and how to call an operation
   */
  private async withOlderModule(
    clazz: any,
    actions: Record<string, any>,
    behaviorActions: Record<string, any>,
    run: (logs: string[], call: (id: string, userId?: string) => Promise<unknown>) => Promise<void>
  ) {
    const app = useApplication<Application>() as any;
    const User = useModel("User") as any;
    const metadata = User.Metadata;
    const logs: string[] = [];
    const log = sinon.stub(DomainService.prototype, "log").callsFake((level, ...args) => {
      if (["WARN", "ERROR"].includes(level)) logs.push(`${level} ${args.join(" ")}`);
    });
    const names = Object.getOwnPropertyNames(clazz).filter(name => !["length", "name", "prototype"].includes(name));
    const symbol = Object.getOwnPropertyDescriptor(User, Symbol.metadata);
    const hydrate = Object.getOwnPropertyDescriptor(User.prototype, "__hydrateBehaviors");
    app.behaviors["Test/MFA"] = {
      metadata: { Identifier: "Test/MFA", Import: "fake:FakeMFA", Actions: behaviorActions }
    };
    User.Metadata = Object.freeze({
      ...metadata,
      Actions: actions,
      ActionsAccess: undefined,
      Relations: { ...metadata.Relations, behaviors: [{ attribute: "mfa", behavior: "Test/MFA" }] }
    });
    names.forEach(name => Object.defineProperty(User, name, Object.getOwnPropertyDescriptor(clazz, name)!));
    Object.defineProperty(User, Symbol.metadata, { value: clazz[Symbol.metadata], configurable: true });
    Object.defineProperty(User.prototype, "__hydrateBehaviors", {
      value: clazz.prototype.__hydrateBehaviors,
      configurable: true
    });
    const canAct = sinon.stub(User, "canAct").resolves(true);
    try {
      await run(logs, async (id, userId) => {
        const context = new SimpleOperationContext().setSession(Object.assign(new Session(), { userId }));
        context.setInput(Buffer.from(JSON.stringify({ uuid: "u1" })));
        await callOperation(context, id);
      });
    } finally {
      canAct.restore();
      log.restore();
      names.forEach(name => delete User[name]);
      if (symbol) Object.defineProperty(User, Symbol.metadata, symbol);
      else delete User[Symbol.metadata];
      if (hydrate) Object.defineProperty(User.prototype, "__hydrateBehaviors", hydrate);
      else delete User.prototype.__hydrateBehaviors;
      User.Metadata = metadata;
      delete app.behaviors["Test/MFA"];
    }
  }

  @test
  async reportsAnActionWithParametersAndNoInputSchema() {
    class Behavior {
      @Operation()
      rename(name: string) {
        return name;
      }
      @Operation()
      reset() {}
    }
    class Stale {
      // `length` is 0 for a first parameter with a default value, and for a rest parameter
      @Operation()
      static rebuild(full: boolean = true) {
        return full;
      }
      @Operation()
      archive(...reasons: string[]) {
        return reasons;
      }
      @Operation()
      touch(/* nothing */) {}
      /** Hydrate the behavior as the compiler does */
      __hydrateBehaviors() {
        (this as any).mfa = new Behavior();
      }
    }
    const logger = new MemoryLogger(useWorkerOutput(), "ERROR");
    const app = useApplication<Application>() as any;
    const User = useModel("User") as any;
    try {
      // The methods of the instance actions are read on the prototype
      for (const name of ["archive", "touch"]) User.prototype[name] = (Stale.prototype as any)[name];
      await this.withOlderModule(
        Stale,
        { rebuild: { global: true }, archive: {}, touch: {} },
        { rename: {}, reset: {} },
        async () => {
          // Classes that the module does not import, those of a test: reported only
          app.moduleClasses.delete(User);
          try {
            this.setupBehaviorDispatcher();
            // The class of the behavior is the one its module exports: the application does not start
            app.behaviors["Test/MFA"].metadata.Import = "lib/behaviors/mfa:Behavior";
            assert.throws(
              () => this.setupBehaviorDispatcher(),
              /Operation User\.Mfa\.Rename: its method has parameters and the application has no input schema 'Test\/MFA\.rename\.input'/
            );
          } finally {
            app.moduleClasses.add(User);
          }
          // Nor with a model that its module imports, whatever name it is exported under
          const compiled = User.Metadata;
          User.Metadata = Object.freeze({ ...compiled, Import: "lib/models/user:default" });
          try {
            assert.throws(
              () => this.setupBehaviorDispatcher(),
              /Operation User\.Rebuild: its method has parameters and the application has no input schema 'WebdaDemo\/User\.rebuild\.input'/
            );
          } finally {
            User.Metadata = compiled;
          }
        }
      );
    } finally {
      logger.close();
      for (const name of ["archive", "touch"]) delete User.prototype[name];
    }
    const reported = logger
      .getLogs()
      .map(message => (message as any).log.args.join(" "))
      .filter(line => line.includes("has no input schema"))
      .map(line =>
        line
          .match(/^Operation (\S+): .* input schema '([^']+)'/)!
          .slice(1)
          .join(" ")
      );
    assert.deepStrictEqual(reported.sort(), [
      "User.Archive WebdaDemo/User.archive.input",
      "User.Mfa.Rename Test/MFA.rename.input",
      "User.Rebuild WebdaDemo/User.rebuild.input"
    ]);
  }

  @test
  async appliesTheDecoratorsAnOlderModuleDoesNotHave() {
    const calls: string[] = [];
    class Behavior {
      @Action({ hidden: true, permission: "userId = 'admin'" })
      reset() {
        calls.push("reset");
      }
      @Action
      show() {
        calls.push("show");
      }
    }
    class Older {
      @Operation({ hidden: true, rest: false, graphql: false, grpc: false, mcp: false })
      static closed() {}
      @Action({ permission: "userId = 'admin'", name: "protect" })
      static guarded() {
        calls.push("guarded");
      }
      @Operation({ permission: "userId = 'admin'", rest: { method: "post", path: "same" } })
      static same() {}
      @Operation()
      static open() {
        calls.push("open");
      }
      /** Hydrate the behavior as the compiler does */
      __hydrateBehaviors() {
        (this as any).mfa = new Behavior();
      }
    }
    const actions = {
      closed: { global: true },
      protect: { global: true, handler: "guarded" },
      same: { global: true, permission: "userId = 'admin'", rest: { method: "post", path: "same" } },
      open: { global: true },
      // Declared without decorator: nothing tells that it has no option
      typed: { global: true, rest: { method: "post" } },
      create: { global: true }
    };
    await this.withOlderModule(Older, actions, { reset: {}, show: {} }, async (logs, call) => {
      const { User } = this.setupBehaviorDispatcher();
      const all = listFullOperations();
      const { hidden, rest, graphql, grpc, mcp } = all["User.Closed"];
      assert.deepStrictEqual(
        { hidden, rest, graphql, grpc, mcp },
        {
          hidden: true,
          rest: false,
          graphql: false,
          grpc: false,
          mcp: false
        }
      );
      assert.strictEqual(all["User.Mfa.Reset"].hidden, true);
      assert.strictEqual((all["User.Same"].rest as any).path, "same");
      const typed = all["User.Typed"];
      assert.deepStrictEqual([typed.hidden, typed.permission], [true, "FALSE"]);
      assert.deepStrictEqual(
        logs.filter(line => line.includes("Rebuild the module")),
        [
          "WARN User: its module does not have the access options of its actions: only the system can call typed; the " +
            "options of the decorator apply to closed (hidden, rest, graphql, grpc, mcp), protect (permission); the " +
            "options of create, if any, do not apply. Rebuild the module",
          "WARN User.mfa: its module does not have the access options of its actions: the options of the decorator " +
            "apply to reset (hidden, permission). Rebuild the module"
        ]
      );
      const ref = this.stubModelRef(User, { isDeleted: () => false, canAct: async () => true, mfa: new Behavior() });
      try {
        await call("User.Open");
        await call("User.Mfa.Show");
        assert.deepStrictEqual(calls, ["open", "show"]);
        for (const id of ["User.Protect", "User.Mfa.Reset"]) {
          await assert.rejects(() => call(id, "bob"), WebdaError.Forbidden, id);
        }
        assert.deepStrictEqual(calls, ["open", "show"]);
        await call("User.Protect", "admin");
        await call("User.Mfa.Reset", "admin");
        assert.deepStrictEqual(calls, ["open", "show", "guarded", "reset"]);
      } finally {
        ref.restore();
      }
    });
  }

  @test
  async closesTheActionsWithoutRecord() {
    const calls: string[] = [];
    // A decorator that records nothing: a legacy one, or the one of another copy of the core
    const other: any = () => (value: any) => value;
    class Unrecorded {
      @other({ hidden: true, permission: "userId = 'admin'" })
      static guarded() {
        calls.push("guarded");
      }
    }
    Action({ hidden: true, permission: "userId = 'admin'" })(
      Unrecorded.guarded as any,
      { kind: "method", name: "guarded", static: true } as any
    );
    class Behavior {
      @Action({ hidden: true, permission: "userId = 'admin'" })
      reset() {
        calls.push("reset");
      }
    }
    const hydrations: Record<string, (this: any, data?: any) => void> = {
      plainObject() {
        this.mfa = { reset: () => calls.push("reset") };
      },
      array() {
        this.mfa = [];
      },
      nothing() {},
      needsData(data) {
        this.mfa = data.mfa;
      }
    };
    for (const [label, hydrate] of Object.entries(hydrations)) {
      (Unrecorded.prototype as any).__hydrateBehaviors = hydrate;
      await this.withOlderModule(Unrecorded, { guarded: { global: true } }, { reset: {} }, async (logs, call) => {
        const { User } = this.setupBehaviorDispatcher();
        const all = listFullOperations();
        for (const id of ["User.Guarded", "User.Mfa.Reset"]) {
          assert.deepStrictEqual([all[id].hidden, all[id].permission], [true, "FALSE"], `${label} ${id}`);
        }
        assert.deepStrictEqual(
          logs.filter(line => line.includes("Rebuild the module")),
          ["User", "User.mfa"].map(
            (name, i) =>
              `WARN ${name}: its module does not have the access options of its actions: only the system can call ` +
              `${["guarded", "reset"][i]}. Rebuild the module`
          ),
          label
        );
        const ref = this.stubModelRef(User, { isDeleted: () => false, canAct: async () => true, mfa: new Behavior() });
        try {
          for (const user of ["bob", "admin"]) {
            await assert.rejects(() => call("User.Guarded", user), WebdaError.Forbidden, label);
            await assert.rejects(() => call("User.Mfa.Reset", user), WebdaError.Forbidden, label);
          }
        } finally {
          ref.restore();
        }
      });
    }
    assert.deepStrictEqual(calls, []);
  }

  @test
  async refusesToStartWithADecoratorItCannotApply() {
    const start = (clazz: any, actions: any, behaviorActions: any = {}) =>
      this.withOlderModule(clazz, actions, behaviorActions, async () => {
        this.setupBehaviorDispatcher();
      });
    const fatal = (message: RegExp) => (err: Error) =>
      err instanceof WebdaError.FatalInitError && message.test(err.message);
    class Invalid {
      @Operation({ permission: "", hidden: true })
      static empty() {}
    }
    await assert.rejects(
      () => start(Invalid, { empty: { global: true } }),
      fatal(/Action User\.empty: permission of its decorator is not valid.*rebuild the module/)
    );
    class Domain {
      @Operation({ hidden: true, permission: "userId = 'admin'" })
      static query() {}
      @Action({ name: "patch", rest: false })
      static change() {}
      @Operation({ rest: { method: "get", path: "one" } })
      static get() {}
    }
    await assert.rejects(
      () => start(Domain, { query: { global: true } }),
      fatal(/Action User\.query: hidden, permission cannot apply to an operation of the domain, use @Restrict/)
    );
    await assert.rejects(
      () => start(Domain, { patch: { global: true, handler: "change" } }),
      fatal(/Action User\.patch: rest cannot apply/)
    );
    // Without a record, it is closed as any action
    await this.withOlderModule(class {}, { patch: { global: true } }, {}, async logs => {
      this.setupBehaviorDispatcher();
      assert.strictEqual(listFullOperations()["User.Patch"].hidden, true);
      assert.deepStrictEqual(
        logs.filter(line => line.includes("Rebuild the module")),
        [
          "WARN User: its module does not have the access options of its actions: only the system can call patch. " +
            "Rebuild the module"
        ]
      );
    });
    await start(Domain, { get: { global: true } });
    class Query {
      @Operation({ permissionQuery: "userId = 'admin'" })
      static run() {}
      /** Hydrate the behavior as the compiler does */
      __hydrateBehaviors() {
        (this as any).mfa = new QueryBehavior();
      }
    }
    class QueryBehavior {
      @Operation({ permissionQuery: "userId = 'admin'", permission: "TRUE" })
      run() {}
    }
    await assert.rejects(
      () => start(Query, { run: { global: true } }),
      fatal(/^Action User\.run: permissionQuery is not supported, use permission$/)
    );
    await assert.rejects(
      () => start(Query, {}, { run: {} }),
      fatal(/^Action User\.mfa\.run: permissionQuery is not supported, use permission$/)
    );
  }

  @test
  async modelsExposedUnderOneName() {
    const ops = useInstanceStorage().operations!;
    for (const k of Object.keys(ops)) delete ops[k];
    const models: Record<string, any> = useApplication<Application>().getModels();
    const { Metadata } = models["WebdaDemo/Brand"];
    const added = {
      // By the plural and by the identifier
      "WebdaDemo/ZFirm": { ...Metadata, Identifier: "WebdaDemo/ZFirm", Plural: "Brands" },
      "WebdaDemo/ZOther": { ...Metadata, Identifier: "WebdaDemo/Brand", Plural: "ZOthers" },
      "WebdaDemo/ZAlone": { ...Metadata, Identifier: "WebdaDemo/ZAlone", Plural: "ZAlone" }
    };
    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    const warnings: string[] = [];
    service.log = (level: string, ...args: any[]) => {
      if (level === "WARN" && args.join(" ").includes("both exposed")) warnings.push(args.join(" "));
    };
    try {
      service.initOperations();
      assert.deepStrictEqual(warnings, []);
      for (const [name, metadata] of Object.entries(added)) {
        const model = class extends models["WebdaDemo/Brand"] {};
        Object.defineProperty(model, "Metadata", { value: metadata });
        models[name] = model;
      }
      // The same class under a second name is not another model
      models["WebdaDemo/ZSame"] = models["WebdaDemo/ZAlone"];
      service.initOperations();
      const reason =
        "one replaces the operations and the routes of the other, change the Identifier or the Plural of one of them";
      assert.deepStrictEqual(warnings, [
        `Models WebdaDemo/Brand and WebdaDemo/ZFirm are both exposed as 'Brands': ${reason}`,
        `Models WebdaDemo/Brand and WebdaDemo/ZOther are both exposed as 'Brand': ${reason}`
      ]);
    } finally {
      Object.keys(added).forEach(name => delete models[name]);
      delete models["WebdaDemo/ZSame"];
    }
  }

  @test
  async skipsModelsWithoutBehaviorRelation() {
    // Build a fresh DomainService without patching User. Brand has no
    // behaviors, so no User.*.Verify-style entry should appear, and the
    // registry must not error out on models that omit `Relations.behaviors`.
    const ops = useInstanceStorage().operations!;
    for (const k of Object.keys(ops)) delete ops[k];

    const service = new DomainService("DomainService", new DomainServiceParameters().load({}));
    useInstanceStorage().core!.getServices()["DomainService"] = service;
    service.initOperations();

    const all = listFullOperations();
    // Sanity: standard CRUD still wires up — we didn't break the loop.
    assert.ok(all["Brand.Get"], "expected base CRUD to still register");
    // Only the real behaviors (User MFA Verify, Note sealed content Set) register; models without behaviors must not
    // gain Verify or Set.
    const behaviorIds = Object.keys(all).filter(k => k.endsWith(".Verify") || k.endsWith(".Set"));
    assert.deepStrictEqual(
      behaviorIds.sort(),
      ["Note.Content.Set", "User.Mfa.Verify"],
      `unexpected behavior ops: ${behaviorIds.join(",")}`
    );
  }

  /**
   * Happy path: load the parent, run canAct (returns true), invoke
   * `mfa.verify(totp)` and check that the operation context output matches the
   * Behavior method's return value. Uses an input schema so resolveArguments
   * passes both `uuid` and `totp` through to the dispatcher.
   */
  @test
  async modelBehaviorActionInvokesBehaviorMethod() {
    const calls: any[] = [];
    class FakeMFA {
      async verify(totp: string) {
        calls.push(["verify", totp]);
        return { verified: true, totp };
      }
      async set() {
        calls.push(["set"]);
      }
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    const app = useApplication<Application>() as any;
    // Register an input schema for verify in BOTH the AJV registry (so
    // `addBehaviorOperations` picks `Test/MFA.verify.input` over the
    // `uuidRequest` fallback) AND the application's cachedModules.schemas (so
    // `resolveArguments` can read its property names at call time).
    const schemaName = "Test/MFA.verify.input";
    const schema = {
      type: "object",
      properties: {
        uuid: { type: "string" },
        totp: { type: "string" }
      },
      required: ["uuid", "totp"],
      "x-webda-arguments": ["uuid", "totp"]
    };
    const wasRegistered = hasSchema(schemaName);
    if (!wasRegistered) registerSchema(schemaName, schema);
    const schemas = app.getSchemas();
    const previousVerifySchema = schemas[schemaName];
    schemas[schemaName] = schema;
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const canActSpy = sinon.spy(async (_ctx: any, action: string) => action === "mfa.verify");
      const fakeUser: any = { isDeleted: () => false, canAct: canActSpy, mfa: new FakeMFA() };
      refStub = this.stubModelRef(User, fakeUser);

      const uuid = "user-mfa-1";
      const ctx = new (class extends OperationContext {
        body = JSON.stringify({ uuid, totp: "123456" });
        async getRawInputAsString() {
          return this.body;
        }
        async getRawInput() {
          return Buffer.from(this.body);
        }
      })();
      await ctx.init();
      ctx.setParameters({ uuid });

      await callOperation(ctx, "User.Mfa.Verify");
      const output = ctx.getOutput();
      assert.ok(output, "expected verify return value to be written to output");
      const parsed = JSON.parse(output);
      assert.strictEqual(parsed.verified, true);
      assert.strictEqual(parsed.totp, "123456");
      assert.deepStrictEqual(calls, [["verify", "123456"]]);
      // canAct must have been called with the dotted "<attribute>.<action>" form.
      assert.strictEqual(canActSpy.callCount, 1);
      assert.strictEqual(canActSpy.firstCall.args[1], "mfa.verify");
      // Dispatcher passed the URL uuid to ref(...) — args.slice(1) means the
      // behavior method gets the body field, not the uuid.
      assert.ok(refStub.calledWith(uuid));
    } finally {
      if (previousVerifySchema === undefined) {
        delete schemas[schemaName];
      } else {
        schemas[schemaName] = previousVerifySchema;
      }
      refStub?.restore();
      restore();
    }
  }

  /**
   * Denial path: canAct returns a non-true value; the dispatcher must reject
   * with Forbidden and must NOT invoke the Behavior method.
   */
  @test
  async modelBehaviorActionRespectsCanActDenial() {
    const calls: any[] = [];
    class FakeMFA {
      async verify() {
        calls.push("verify");
      }
      async set() {
        calls.push("set");
      }
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = {
        isDeleted: () => false,
        // Canonical "string-as-denial" canAct return — anything but `true`
        // (or the instance itself) must be treated as a refusal.
        // The parent is readable ("get"), so the refusal is a Forbidden (an unreadable parent answers NotFound)
        canAct: async (_ctx: any, action: string) => (action === "mfa.verify" || action === "get" ? true : "denied"),
        mfa: new FakeMFA()
      };
      refStub = this.stubModelRef(User, fakeUser);

      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "user-mfa-2" });

      await assert.rejects(() => callOperation(ctx, "User.Mfa.Set"), WebdaError.Forbidden);
      assert.deepStrictEqual(calls, [], "behavior method must not run when canAct denies");

      // A dry call answers the same, and never runs the method
      const dry = async (operation: string) => {
        const context = new OperationContext();
        await context.init();
        context.setParameters({ uuid: "user-mfa-2" });
        await runDryRun(() => callOperation(context, operation));
      };
      await assert.rejects(() => dry("User.Mfa.Set"), WebdaError.Forbidden);
      await dry("User.Mfa.Verify");
      assert.deepStrictEqual(calls, []);
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * The uuid comes from the input when the transport has no URL parameters (gRPC, MCP)
   */
  @test
  async modelBehaviorActionTakesTheUuidFromTheInput() {
    const calls: any[] = [];
    class FakeMFA {
      async verify(totp: string) {
        calls.push(["verify", totp]);
        return "ok";
      }
      async set() {}
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = {
        isDeleted: () => false,
        canAct: async (_ctx: any, action: string) => action === "mfa.verify",
        mfa: new FakeMFA()
      };
      refStub = this.stubModelRef(User, fakeUser);
      const ctx = new SimpleOperationContext();
      await ctx.init();
      ctx.setInput(Buffer.from(JSON.stringify({ uuid: "user-from-input", totp: "654321" })));
      await callOperation(ctx, "User.Mfa.Verify");
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0][0], "verify");
      assert.ok(refStub.calledWith("user-from-input"));
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * A model without `canAct` is refused (deny by default): the dispatcher answers like a missing object
   */
  @test
  async modelBehaviorActionWithoutCanAct() {
    const calls: any[] = [];
    class FakeMFA {
      async verify() {
        calls.push("verify");
        return "ok";
      }
      async set() {}
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = { isDeleted: () => false, mfa: new FakeMFA() };
      refStub = this.stubModelRef(User, fakeUser);

      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "user-mfa-nocanact" });

      await assert.rejects(() => callOperation(ctx, "User.Mfa.Verify"), WebdaError.NotFound);
      assert.deepStrictEqual(calls, []);
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * A canAct returning the instance (a v3 convention) is not an allowance: only `true` is
   */
  @test
  async modelBehaviorActionRefusesInstanceTruthyCanAct() {
    const calls: any[] = [];
    class FakeMFA {
      async verify() {
        calls.push("verify");
        return "ok";
      }
      async set() {}
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = { isDeleted: () => false, mfa: new FakeMFA() };
      // canAct returns the instance: not `true`, so refused
      fakeUser.canAct = async function canAct() {
        return fakeUser;
      };
      refStub = this.stubModelRef(User, fakeUser);

      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "user-mfa-instance" });

      await assert.rejects(() => callOperation(ctx, "User.Mfa.Verify"), WebdaError.NotFound);
      assert.deepStrictEqual(calls, []);
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * Missing parent: ref(uuid).get() throws/returns nothing — the dispatcher
   * must reject with NotFound, mirroring `modelAction`'s contract.
   */
  @test
  async modelBehaviorActionThrowsWhenParentMissing() {
    const restore = this.patchUserWithMfaBehavior();
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      // Mode "reject" makes get() throw, like a real repo on a missing pk.
      refStub = this.stubModelRef(User, undefined, "reject");
      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "does-not-exist" });
      await assert.rejects(() => callOperation(ctx, "User.Mfa.Verify"), WebdaError.NotFound);
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * Soft-deleted parent: `isDeleted()` returns true — the dispatcher must
   * treat that the same as a missing parent.
   */
  @test
  async modelBehaviorActionThrowsWhenParentSoftDeleted() {
    const restore = this.patchUserWithMfaBehavior();
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = { isDeleted: () => true, canAct: async () => true, mfa: {} };
      refStub = this.stubModelRef(User, fakeUser);
      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "soft-deleted" });
      await assert.rejects(() => callOperation(ctx, "User.Mfa.Verify"), WebdaError.NotFound);
    } finally {
      refStub?.restore();
      restore();
    }
  }

  /**
   * Defensive path: a Behavior that's hydrated but happens to be missing the
   * registered method should surface as NotFound rather than `TypeError: ...
   * is not a function`. Guard against drift between the registry and the
   * runtime class shape.
   */
  @test
  async modelBehaviorActionThrowsWhenMethodMissing() {
    class FakeMFA {
      // verify intentionally missing — only `set` is implemented.
      async set() {}
    }
    const restore = this.patchUserWithMfaBehavior(FakeMFA);
    let refStub: sinon.SinonStub | undefined;
    try {
      const { User } = this.setupBehaviorDispatcher();
      const fakeUser: any = {
        isDeleted: () => false,
        canAct: async () => true,
        mfa: new FakeMFA() // no `verify`
      };
      refStub = this.stubModelRef(User, fakeUser);

      const ctx = new OperationContext();
      await ctx.init();
      ctx.setParameters({ uuid: "user-mfa-3" });
      await assert.rejects(
        () => callOperation(ctx, "User.Mfa.Verify"),
        (err: any) => err instanceof WebdaError.NotFound && /mfa\.verify/.test(err.message)
      );
    } finally {
      refStub?.restore();
      restore();
    }
  }
}
