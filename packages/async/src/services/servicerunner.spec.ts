import {
  CoreModel,
  Operation,
  OperationContext,
  registerOperation,
  registerUserResolver,
  Session,
  SimpleOperationContext,
  useApplication,
  useContext,
  useService,
  useSystem,
  useWorkerOutput
} from "@webda/core";
import { suite, test } from "@webda/test";
import assert from "assert";
import { stub } from "sinon";
import { AsyncTest } from "../../test/fixture.js";
import { AsyncOperationAction, AsyncWebdaAction } from "../asyncaction.model.js";
import { Runner, RunnerParameters } from "./runner.service.js";
import { ActionMemoryLogger, ServiceRunner, ServiceRunnerParameters } from "./servicerunner.service.js";

/**
 * Runner used as the target of the actions
 */
class FakeRunner extends Runner {
  /**
   * @returns never
   */
  launchAction(): Promise<any> {
    throw new Error("Method not implemented.");
  }

  /**
   * Log and fail on 666
   * @param arg - the argument
   */
  test(arg) {
    this.log("INFO", "FakeRunner test", arg);
    if (arg === 666) {
      throw new Error("Error");
    }
  }

  /** Callers of {@link guarded} */
  guardedCalls: { user: string; full: boolean }[] = [];

  /**
   * Operation restricted by a permission query
   * @param full - the input
   */
  guarded(full: boolean) {
    this.guardedCalls.push({ user: useContext().getCurrentUserId(), full });
  }

  /**
   * Operation logging
   */
  @Operation()
  operation() {
    this.log("INFO", "Logging test");
    return { done: true };
  }
}

@suite
class ServiceRunnerTest extends AsyncTest {
  runner: ServiceRunner;

  /**
   * Register the called runner and its operation
   */
  async beforeEach() {
    await super.beforeEach();
    this.registerService(new FakeRunner("calledRunner", new RunnerParameters().load({})));
    registerOperation("CalledRunner.Operation", { service: "calledRunner", method: "operation" });
    registerOperation("CalledRunner.Guarded", {
      service: "calledRunner",
      method: "guarded",
      permission: "userId = 'admin'"
    });
    this.runner = new ServiceRunner("runner", new ServiceRunnerParameters().load({ actions: ["plop"] }));
  }

  @test
  async rejectsIncompleteActions() {
    const cases = [
      [new AsyncWebdaAction(), "Action service and method are required"],
      [new AsyncWebdaAction("calledRunner"), "Action service and method are required"],
      [new AsyncWebdaAction("missing", "test"), "Service missing was not found"],
      [new AsyncOperationAction(), "Operation id is required"]
    ] as const;
    for (const [action, message] of cases) {
      await action.save();
      const launched = await this.runner.launchAction(action, {
        JOB_HOOK: "",
        JOB_ID: action.uuid,
        JOB_ORCHESTRATOR: "test",
        JOB_SECRET_KEY: ""
      });
      await launched.promise;
      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      assert.strictEqual(action.errorMessage, message);
    }
  }

  @test
  async logsThatCannotBeSaved() {
    const output = useWorkerOutput();
    const target = { patch: stub().rejects(new Error("store unavailable")) };
    const logger = new ActionMemoryLogger(output, "INFO", 10, target, 1);
    for (let count = 1; count < 3; count++) {
      output.log("INFO", "message");
      for (let i = 0; i < 500 && target.patch.callCount < count; i++) await this.sleep(10);
      assert.strictEqual(target.patch.callCount, count);
    }
    await assert.rejects(() => logger.saveAndClose(), /store unavailable/);
  }

  @test
  async queuedSystemAction() {
    // A cron launches its operation as the system: the action goes through the store (and a queue) before running
    const created = new AsyncOperationAction("CalledRunner.Guarded", useSystem({ full: true }));
    assert.strictEqual(created.system, true);
    await created.save();
    const action = await AsyncOperationAction.ref(created.uuid).get();
    assert.ok(!(action.context instanceof OperationContext));
    const launched = await this.runner.launchAction(action, {
      JOB_HOOK: "",
      JOB_ID: action.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await launched.promise;
    await action.refresh();
    assert.strictEqual(action.status, "SUCCESS", action.errorMessage);
    const called = <FakeRunner>this.webda.getServices()["calledRunner"];
    // No input schema registered: the operation receives the raw input
    assert.deepStrictEqual(
      called.guardedCalls.map(c => c.user),
      ["system"]
    );
    // An anonymous action of the same operation is refused
    const anonymous = new AsyncOperationAction("CalledRunner.Guarded", new SimpleOperationContext());
    assert.strictEqual(anonymous.system, false);
    await anonymous.save();
    const reloaded = await AsyncOperationAction.ref(anonymous.uuid).get();
    await (
      await this.runner.launchAction(reloaded, {
        JOB_HOOK: "",
        JOB_ID: reloaded.uuid,
        JOB_ORCHESTRATOR: "test",
        JOB_SECRET_KEY: ""
      })
    ).promise;
    await reloaded.refresh();
    assert.strictEqual(reloaded.status, "ERROR");
  }

  @test
  async actionOfADeletedUser() {
    const users = new Set(["alice"]);
    registerUserResolver({ resolve: async (id: string) => (users.has(id) ? { id } : undefined) } as any);
    try {
      for (const [status, message] of [
        ["SUCCESS", undefined],
        ["ERROR", "The user who launched the action does not exist anymore"]
      ]) {
        const context = new SimpleOperationContext();
        const session = new Session();
        session.login("alice", "alice-ident");
        session.hadUser = true;
        context.setSession(session);
        const created = new AsyncOperationAction("CalledRunner.Operation", context);
        await created.save();
        const action = await AsyncOperationAction.ref(created.uuid).get();
        const launched = await this.runner.launchAction(action, {
          JOB_HOOK: "",
          JOB_ID: action.uuid,
          JOB_ORCHESTRATOR: "test",
          JOB_SECRET_KEY: ""
        });
        await launched.promise;
        await action.refresh();
        assert.deepStrictEqual([action.status, action.errorMessage], [status, message]);
        users.clear();
      }
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async actionOfASessionEndedSince() {
    const manager = useService("SessionManager");
    const asked: (string | undefined)[] = [];
    let active = true;
    const isActive = stub(manager, "isActive").callsFake(async (session: Session) => {
      asked.push(session.userId);
      return active;
    });
    try {
      for (const [status, message] of [
        ["SUCCESS", undefined],
        ["ERROR", "The session that launched the action is over"]
      ]) {
        const context = new SimpleOperationContext();
        const session = new Session();
        session.login("alice", "alice-ident");
        context.setSession(session);
        const created = new AsyncOperationAction("CalledRunner.Operation", context);
        await created.save();
        const action = await AsyncOperationAction.ref(created.uuid).get();
        const launched = await this.runner.launchAction(action, {
          JOB_HOOK: "",
          JOB_ID: action.uuid,
          JOB_ORCHESTRATOR: "test",
          JOB_SECRET_KEY: ""
        });
        await launched.promise;
        await action.refresh();
        assert.deepStrictEqual([action.status, action.errorMessage], [status, message]);
        // Logged out, revoked, or the password changed since the action was launched
        active = false;
      }
      assert.deepStrictEqual(asked, ["alice", "alice"]);
    } finally {
      isActive.restore();
    }
  }

  @test
  async actionOfASessionReallyEndedSince() {
    // Nothing is replaced: the session manager and the token service of the application tell
    const tokens = useService("TokenService");
    const ends: [string, (session: Session) => Promise<unknown>][] = [
      // What a logout does to a cookie session
      ["logout", session => tokens.revokeSession(session.sid!, 3600)],
      // What a logout does to the tokens the session was given
      ["family", session => tokens.revokeFamily(session.refreshFamily!)],
      // A logout everywhere, or an administrator ending the sessions of the user
      ["revocation", session => tokens.revokeUser(session.userId!)]
    ];
    for (const [name, end] of ends) {
      const launch = async (userId: string) => {
        const context = new SimpleOperationContext();
        const session = new Session();
        session.login(userId, `${userId}-ident`);
        session.refreshFamily = `family-of-${userId}`;
        context.setSession(session);
        const created = new AsyncOperationAction("CalledRunner.Operation", context);
        await created.save();
        return { session, uuid: created.uuid };
      };
      const run = async (uuid: string) => {
        const action = await AsyncOperationAction.ref(uuid).get();
        const launched = await this.runner.launchAction(action, {
          JOB_HOOK: "",
          JOB_ID: action.uuid,
          JOB_ORCHESTRATOR: "test",
          JOB_SECRET_KEY: ""
        });
        await launched.promise;
        await action.refresh();
        return [action.status, action.errorMessage];
      };
      const ended = await launch(`${name}-user`);
      const other = await launch(`${name}-other`);
      const later = await launch(`${name}-user`);
      // Stored with a session that is still the one of its caller: it runs
      assert.deepStrictEqual(await run(later.uuid), ["SUCCESS", undefined], name);
      await end(ended.session);
      assert.deepStrictEqual(await run(ended.uuid), ["ERROR", "The session that launched the action is over"], name);
      // The session of another user goes on
      assert.deepStrictEqual(await run(other.uuid), ["SUCCESS", undefined], name);
    }
  }

  @test
  async operationAction() {
    const runner = this.runner;
    const ctx = new OperationContext();
    const action = new AsyncOperationAction("calledRunner.testOp", ctx);
    await action.save();
    const res = await runner.launchAction(action, {
      JOB_HOOK: "",
      JOB_ID: action.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await res.promise;
    await action.refresh();
    // Unknown operation
    assert.strictEqual(action.status, "ERROR");

    // Method return value is persisted on action.results (#1155)
    const methodAction = new AsyncWebdaAction("calledRunner", "operation");
    await methodAction.save();
    const launched = await runner.launchAction(methodAction, {
      JOB_HOOK: "",
      JOB_ID: methodAction.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await launched.promise;
    await methodAction.refresh();
    assert.strictEqual(methodAction.status, "SUCCESS");
    assert.deepStrictEqual(methodAction.results, { done: true });
  }

  @test
  async cov() {
    const runner = this.runner;
    const action = new AsyncWebdaAction();
    action.serviceName = "calledRunner";
    action.method = "test";
    await action.save();
    action.arguments = undefined;
    let serviceAction = await runner.launchAction(action, {
      JOB_HOOK: "",
      JOB_ID: action.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await serviceAction.promise;
    await action.refresh();
    assert.strictEqual(action.logs?.length, 1);
    assert.ok(action.logs[0].endsWith(" [ INFO] [calledRunner] FakeRunner test undefined"));
    const action2 = new AsyncWebdaAction();
    action2.serviceName = "calledRunner";
    action2.method = "test";
    action2.arguments = [666];
    await action2.save();
    serviceAction = await runner.launchAction(action2, {
      JOB_HOOK: "",
      JOB_ID: action2.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await serviceAction.promise;
    await action2.refresh();
    assert.strictEqual(action2.status, "ERROR");
    assert.strictEqual(action2.logs?.length, 1);
    assert.ok(action2.logs[0].endsWith(" [ INFO] [calledRunner] FakeRunner test 666"));
    action.type = "plop";
    await assert.rejects(
      () =>
        runner.launchAction(<any>new CoreModel(), {
          JOB_HOOK: "",
          JOB_ID: action2.uuid,
          JOB_ORCHESTRATOR: "test",
          JOB_SECRET_KEY: ""
        }),
      /Can only handle AsyncWebdaAction or AsyncOperationAction got CoreModel/
    );

    const opAction = new AsyncOperationAction(
      "CalledRunner.Operation",
      new SimpleOperationContext().setInput(Buffer.from("{}"))
    );
    await opAction.save();
    serviceAction = await runner.launchAction(opAction, {
      JOB_HOOK: "",
      JOB_ID: opAction.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: ""
    });
    await serviceAction.promise;
    await opAction.refresh();
    assert.strictEqual(opAction.status, "SUCCESS");
    assert.strictEqual(opAction.logs?.length, 1);
    assert.ok(opAction.logs[0].endsWith(" [ INFO] [calledRunner] Logging test"));
  }

  @test
  async fallsBackToTheGlobalWorkerOutput() {
    const app = useApplication();
    const output = app.getWorkerOutput();
    const getWorkerOutput = stub(app, "getWorkerOutput").returns(undefined);
    try {
      const action = new AsyncWebdaAction("calledRunner", "test", "fallback");
      await action.save();
      const launched = await this.runner.launchAction(action, {
        JOB_HOOK: "",
        JOB_ID: action.uuid,
        JOB_ORCHESTRATOR: "test",
        JOB_SECRET_KEY: ""
      });
      await launched.promise;
      await action.refresh();
      assert.strictEqual(action.status, "SUCCESS", action.errorMessage);
      assert.ok(getWorkerOutput.called);
      assert.strictEqual(action.logs?.length, 1);
      assert.ok(action.logs[0].endsWith(" [ INFO] [calledRunner] FakeRunner test fallback"));
    } finally {
      getWorkerOutput.restore();
      assert.strictEqual(app.getWorkerOutput(), output);
    }
  }
}

/** Only its owner may delete a note */
class Note extends CoreModel {
  owner: string;

  /**
   * Check the caller
   * @param context - the operation context
   * @returns true for the owner
   */
  async canAct(context: any): Promise<boolean> {
    return context.getCurrentUserId() === this.owner;
  }
}

/** The application running the jobs: an operations file has the rules of the operations, not the `canAct` of a model */
@suite
class ModelJobTest extends AsyncTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: { DomainService: { type: "Webda/DomainService" }, AuditStore: { type: "Webda/MemoryStore" } }
    };
  }

  /**
   * Register the model
   * @param app - the test application
   */
  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    const schema = { type: "object", properties: { uuid: { type: "string" }, owner: { type: "string" } } };
    app.addModel("WebdaDemo/Note", Note, {
      Identifier: "WebdaDemo/Note",
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["uuid"],
      Events: [],
      Schemas: { Input: schema, Output: schema },
      Actions: {},
      Import: "",
      Plural: "Notes",
      Reflection: {}
    });
    Note.registerSerializer(true, "WebdaDemo/Note");
  }

  @test
  async theWorkerChecksThePermissionOfTheModel() {
    const runner = new ServiceRunner("runner", new ServiceRunnerParameters().load({}));
    await Note.create(<any>{ uuid: "n1", owner: "alice" });
    /**
     * Run a job deleting the note
     * @param user - the user who launched the job
     * @returns the action once run
     */
    const run = async (user: string) => {
      const session = new Session();
      session.userId = user;
      const context = new SimpleOperationContext().setSession(session);
      context.setInput(Buffer.from(JSON.stringify({ uuid: "n1" })));
      const created = new AsyncOperationAction("Note.Delete", context);
      await created.save();
      // As a worker, from the store
      const action = await AsyncOperationAction.ref(created.uuid).get();
      const job = { JOB_HOOK: "", JOB_ID: action.uuid, JOB_ORCHESTRATOR: "test", JOB_SECRET_KEY: "" };
      await (
        await runner.launchAction(action, job)
      ).promise;
      await action.refresh();
      return action;
    };
    const refused = await run("bob");
    assert.strictEqual(refused.status, "ERROR");
    assert.match(refused.errorMessage, /not allowed|not found/i);
    assert.ok(await Note.ref("n1").exists());
    const done = await run("alice");
    assert.strictEqual(done.status, "SUCCESS", done.errorMessage);
    assert.ok(!(await Note.ref("n1").exists()));
  }
}
