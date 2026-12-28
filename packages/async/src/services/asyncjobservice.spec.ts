import {
  callOperation,
  Cron,
  CronDefinition,
  CronService,
  HttpContext,
  listFullOperations,
  Operation,
  OperationContext,
  Queue,
  registerOperation,
  registerOperationFeatureFlag,
  runWithContext,
  Service,
  registerOperationAuthorizer,
  unregisterOperationFeatureFlag,
  ServiceParameters,
  SimpleOperationContext,
  toOperationOutput,
  unregisterOperationAuthorizer,
  useApplication,
  useContext,
  useCore,
  useDynamicService,
  useInstanceStorage,
  useParameters,
  useSystem,
  useRouter,
  WebContext,
  WebdaError
} from "@webda/core";
import { CancelablePromise } from "@webda/utils";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import axios from "axios";
import * as crypto from "node:crypto";
import { Readable } from "node:stream";
import * as sinon from "sinon";
import { stub } from "sinon";
import { AsyncTest, jobHeaders } from "../../test/fixture.js";
import { AsyncAction, AsyncOperationAction, AsyncWebdaAction } from "../asyncaction.model.js";
import { AsyncJobService, AsyncJobServiceParameters } from "./asyncjobservice.service.js";
import { Runner } from "./runner.service.js";
import { getActionOperationContext } from "../asyncaction.model.js";

/**
 * Service with crons
 */
class FakeService extends Service {
  @Operation()
  @Cron("0 4 * * *")
  async cron1() {}

  @Operation()
  @Cron("0 8 * * *", "", { full: true })
  async cron2() {
    this.callers.push(useContext().getCurrentUserId());
  }

  callers: string[] = [];

  scheduled() {}
}

@suite
class AsyncJobServiceTest extends AsyncTest {
  service: AsyncJobService;

  /**
   * Create an AsyncJobService
   * @param params - the service parameters
   * @returns the service
   */
  newService(params: any = {}): AsyncJobService {
    return new AsyncJobService(
      "async",
      new AsyncJobServiceParameters().load({ type: "Webda/AsyncJobService", ...params })
    );
  }

  /**
   * Remove all stored actions
   */
  async beforeEach() {
    await super.beforeEach();
    for (const action of (await AsyncAction.query("")).results) {
      await action.delete();
    }
  }

  @test
  async rejectsUnconfiguredOperationsAndUnsupportedHooks() {
    const service = this.getValidService();
    service.operationModel = undefined;
    await assert.rejects(() => service.callOperation(new OperationContext()), /Operation model is not configured/);
    const check = sinon.stub(service, "checkOperation").resolves();
    try {
      const context = await this.newContext({});
      context.getParameters().operationId = "Test.Operation";
      context.getParameters().schedule = Date.now() + 60000;
      await assert.rejects(() => service.launchOperation(context), /Operation model is not configured/);
    } finally {
      check.restore();
    }
    await assert.rejects(() => service.postHook({ JOB_HOOK: "ftp://unsupported" } as any, {}), /Unsupported job hook/);
  }

  @test
  async worker() {
    const service = this.getValidService();
    // @ts-ignore
    service.queue = {
      // @ts-ignore
      consume: async callback => {}
    };
    await service.worker();
    service.getParameters().includeSchedulerInWorker = true;
    // @ts-ignore
    service.queue = {
      // @ts-ignore
      consume: async callback => {
        return new CancelablePromise();
      }
    };
    const worker = service.worker();
    worker.catch(() => {});
    await worker.cancel();
    // @ts-ignore
    service.runners = [];
    assert.throws(() => service.worker(), /AsyncJobService.worker requires runners/);
  }
  /**
   * Return a good initialized service
   * @returns
   */
  getValidService(): AsyncJobService {
    const service = this.newService({
      queue: "AsyncQueue",
      runners: ["LocalRunner"]
    });
    service.resolve();
    return service;
  }

  @test
  async resolve() {
    this.service = this.newService({ queue: "" });
    assert.throws(() => this.service.resolve(), /requires a valid queue/);
    this.service = this.newService({ queue: "AsyncQueue" });
    this.service.resolve();
    // @ts-ignore
    assert.strictEqual(this.service.runners.length, 0);
    this.service = this.newService({
      queue: "AsyncQueue",
      runners: ["unknown"],
      url: "/cov"
    });
    this.service.resolve();

    // Just for COV
    const stubAction = stub(this.service, "launchAction").callsFake(async () => new AsyncAction());
    await this.service.launchAsAsyncAction("myService", "myMethod", 2);
    const launched = <AsyncWebdaAction>stubAction.getCall(0).args[0];
    assert.ok(launched instanceof AsyncWebdaAction);
    assert.strictEqual(launched.serviceName, "myService");
    assert.strictEqual(launched.method, "myMethod");
    assert.deepStrictEqual(launched.arguments, [2]);

    assert.strictEqual(new AsyncAction().isInternal(), false);
    assert.strictEqual(new AsyncWebdaAction().isInternal(), true);
    assert.strictEqual(new AsyncOperationAction("ope.id", new OperationContext()).isInternal(), true);
    stubAction.restore();

    const myService = this.registerService(<any>{ myMethod: async () => {}, getName: () => "myService" }, "myService");
    await this.service.executeAsAsyncAction("myService", "myMethod", 2);
    // Create a temporary runner if none exists
    const services = useCore().getServices();
    const runner = services["WebdaRunner"];
    delete services["WebdaRunner"];
    try {
      await this.service.executeAsAsyncAction("myService", "myMethod", 2);
    } finally {
      services["WebdaRunner"] = runner;
      delete services["myService"];
    }
    assert.ok(myService);
  }

  @test
  async checkRequest() {
    this.service = this.getValidService();
    // @ts-ignore
    const action = await AsyncAction.create(<any>{ uuid: "plop", __secretKey: "plop" });
    const jobTime = Date.now().toString();
    const jobHash = jobHeaders(action, undefined, "status", jobTime)["X-Job-Hash"];
    const context = await this.newContext();
    context.setHttpContext(new HttpContext("test.webda.io", "GET", "/", "https", 443, {}));
    assert.strictEqual(await this.service.checkRequest(context), false);
    context.setHttpContext(
      new HttpContext("test.webda.io", "GET", "/", "https", 443, {
        "X-Job-Id": "plop"
      })
    );
    assert.strictEqual(await this.service.checkRequest(context), false);
    context.setHttpContext(
      new HttpContext("test.webda.io", "GET", "/", "https", 443, {
        "X-Job-Id": "plop",
        "X-Job-Time": jobTime
      })
    );
    assert.strictEqual(await this.service.checkRequest(context), false);
    context.setHttpContext(
      new HttpContext("test.webda.io", "GET", "/", "https", 443, {
        "X-Job-Id": "plop",
        "X-Job-Time": jobTime,
        "X-Job-Hash": jobHash
      })
    );
    assert.strictEqual(await this.service.checkRequest(context), false);
    context.setHttpContext(
      new HttpContext("test.webda.io", "GET", "/status", "https", 443, {
        "X-Job-Id": "plop",
        "X-Job-Time": jobTime,
        "X-Job-Hash": jobHash
      })
    );
    assert.strictEqual(await this.service.checkRequest(context), false);
    context.setHttpContext(
      new HttpContext("test.webda.io", "GET", "/async/status", "https", 443, {
        "X-Job-Id": "plop",
        "X-Job-Time": jobTime,
        "X-Job-Hash": jobHash
      })
    );
    assert.strictEqual(await this.service.checkRequest(context), true);
  }

  @test
  async launchAction() {
    const service = this.getValidService();
    // @ts-ignore protected field
    const stub = sinon.stub(service, "handleEvent");
    await service.launchAction(new AsyncAction());
    const actions = (await AsyncAction.query("")).results;
    assert.strictEqual(actions.length, 1);
    assert.strictEqual(await useDynamicService<Queue>("AsyncQueue").size(), 1);
    assert.strictEqual(actions[0].status, "QUEUED");
    assert.strictEqual(actions[0].type, "AsyncAction");
    assert.notStrictEqual(actions[0].__secretKey, undefined);
    // @ts-ignore
    const msg: any = (await useDynamicService<Queue<any>>("AsyncQueue").receiveMessage()).shift().Message;
    assert.strictEqual(msg.type, actions[0].type);
    assert.strictEqual(msg.uuid, actions[0].uuid);
    assert.strictEqual(msg.__secretKey, actions[0].__secretKey);

    assert.strictEqual(stub.callCount, 0);
    service.getParameters().localLaunch = true;
    await service.launchAction(new AsyncAction());
    assert.strictEqual(stub.callCount, 1);

    // Try to launch an existing action
    const action = await AsyncAction.create(<any>{ uuid: "existing" });
    await service.launchAction(action);
  }

  @test
  async hookUrlReachesStatusHook() {
    const service = this.getValidService();
    this.registerService(service);
    service.getParameters().onlyHttpHook = true;
    const action = await AsyncAction.create(<any>{ uuid: "hooked", __secretKey: "secret", status: "STARTING" });
    const jobInfo = service.getJobInfo(action);
    const hook = new URL(jobInfo.JOB_HOOK);
    assert.strictEqual(`${hook.protocol}//${hook.host}`, "http://localhost:18080");
    // POST the status report exactly as a remote runner would
    const post = async (headers: Record<string, string>, body: string) => {
      const httpContext = new HttpContext(hook.hostname, "POST", hook.pathname, "http", 80, {
        ...headers,
        "content-type": "application/json"
      });
      httpContext.setBody(body);
      const context = new WebContext(httpContext);
      await runWithContext(context, () => useRouter().execute(context));
      return context;
    };
    const body = JSON.stringify({ status: "RUNNING", logs: ["from runner"] });
    const headers = service.getHeaders(jobInfo, body);
    const context = await post(headers, body);
    assert.notStrictEqual(context.statusCode, 404, `${hook.pathname} is not a route`);
    assert.notStrictEqual(context.statusCode, 403, `${hook.pathname} is refused by the request filters`);
    const answer = <string>context.getResponseBody();
    assert.strictEqual(JSON.parse(answer).uuid, "hooked");
    assert.ok(!answer.includes("secret"), answer);
    const updated = await AsyncAction.ref("hooked").get();
    assert.strictEqual(updated.status, "RUNNING");
    assert.deepStrictEqual(updated.logs, ["from runner"]);

    // The headers of that report sign nothing else: not another report, not the same one again
    const forged = JSON.stringify({ status: "SUCCESS", results: { forged: true }, logs: ["forged"] });
    await assert.rejects(post(headers, forged), WebdaError.Forbidden);
    await assert.rejects(post(headers, body), WebdaError.Forbidden);
    // Signed for a report, the headers of a new request do not sign another one
    await assert.rejects(post(service.getHeaders(jobInfo, body), forged), WebdaError.Forbidden);
    // A job that does not exist answers like a wrong signature
    const unknown = { ...service.getHeaders(jobInfo, body), "X-Job-Id": "unknown" };
    await assert.rejects(
      post(unknown, body),
      (err: any) => err instanceof WebdaError.Forbidden && err.message === "Invalid Job HMAC"
    );
    const after = await AsyncAction.ref("hooked").get();
    assert.strictEqual(after.status, "RUNNING");
    assert.strictEqual(after.results, undefined);
    assert.deepStrictEqual(after.logs, ["from runner"]);

    // The times of the requests of a process always increase
    const times = Array.from({ length: 50 }, () => Number(service.getHeaders(jobInfo)["X-Job-Time"]));
    assert.ok(times.every((time, i) => i === 0 || time > times[i - 1]));
    // The next report of the runner is accepted
    const done = JSON.stringify({ status: "SUCCESS" });
    await post(service.getHeaders(jobInfo, done), done);
    assert.strictEqual((await AsyncAction.ref("hooked").get()).status, "SUCCESS");
  }

  @test
  async hookUrlWithoutApiUrl() {
    const service = this.getValidService();
    const apiUrl = useParameters().apiUrl;
    delete useParameters().apiUrl;
    try {
      assert.strictEqual(service.getHookUrl(), `${service.getParameters().url}/status`);
    } finally {
      useParameters().apiUrl = apiUrl;
    }
  }

  @test
  async statusHook() {
    const service = this.getValidService();
    service.getParameters().logsLimit = 100;
    const context = await this.newContext();
    // @ts-ignore
    const hook = service.statusHook.bind(service);
    const send = async (headers: Record<string, string>, body?: any) => {
      context.setHttpContext(new HttpContext("test.webda.io", "GET", "/", "https", 443, headers));
      context.getHttpContext().setBody(body);
      await hook(context);
    };
    const now = Date.now().toString();
    await assert.rejects(() => send({ "X-Job-Time": now, "X-Job-Hash": "myhash" }), WebdaError.Forbidden);
    await assert.rejects(
      () => send({ "X-Job-Time": now, "X-Job-Hash": "myhash", "X-Job-Id": "plop" }),
      WebdaError.Forbidden
    );
    const action = await AsyncAction.create(<any>{
      uuid: "plop",
      __secretKey: "mine",
      logs: ["prev1"],
      job: {
        param1: "plop"
      }
    });
    await assert.rejects(
      () => send({ "X-Job-Time": now, "X-Job-Hash": "myhash", "X-Job-Id": "plop" }),
      WebdaError.Forbidden
    );
    // Hash present but invalid: another secret, or the time alone
    let report: any = { logs: ["line 1", "line 2"], status: "RUNNING" };
    await assert.rejects(
      () => send(jobHeaders({ uuid: "plop", __secretKey: "mine2" }, report), report),
      WebdaError.Forbidden
    );
    await assert.rejects(
      () =>
        send(
          {
            "X-Job-Time": now,
            "X-Job-Hash": crypto.createHmac("sha256", "mine").update(now).digest("hex"),
            "X-Job-Id": "plop"
          },
          report
        ),
      WebdaError.Forbidden
    );
    await send(jobHeaders(action, report), report);
    report = { statusDetails: { progress: 100 } };
    await send(jobHeaders(action, report), report);
    const res = JSON.parse(<string>context.getResponseBody());
    assert.strictEqual(res.job.param1, "plop");
    assert.strictEqual(res.__secretKey, undefined);
    const logs = [];
    for (let i = 1; i < 1100; i++) {
      logs.push(`newline ${i}`);
    }
    // A time that is not a timestamp is refused
    await assert.rejects(() => send(jobHeaders(action, { logs }, "status", "bouzouf"), { logs }), WebdaError.Forbidden);
    await send(jobHeaders(action, { logs }), { logs });
    assert.strictEqual(JSON.parse(<string>context.getResponseBody())._lastJobUpdate >= res._lastJobUpdate, true);
    assert.strictEqual((await AsyncAction.ref("plop").get()).logs.length, 1000);
  }

  @test
  async handleEventMissingAction() {
    const service = this.getValidService();
    let launched = false;
    // @ts-ignore
    service.runners = [
      // @ts-ignore
      {
        handleType: () => true,
        launchAction: async () => {
          launched = true;
          return { mocked: true };
        }
      }
    ];
    // Must resolve so the queue deletes the message instead of redelivering it forever
    // @ts-ignore
    await service.handleEvent({ uuid: "missing", type: "Async", isInternal: () => false });
    assert.strictEqual(launched, false);
    assert.strictEqual(await AsyncAction.ref("missing").exists(), false);
    // Same without any runner able to handle it
    // @ts-ignore
    service.runners = [];
    // @ts-ignore
    await service.handleEvent({ uuid: "missing", type: "Async", isInternal: () => false });
    assert.strictEqual(await AsyncAction.ref("missing").exists(), false);
  }

  @test
  async handleEvent() {
    const service = this.getValidService();
    // @ts-ignore
    const handler = service.handleEvent.bind(service, { uuid: "plop", type: "Async", isInternal: () => false });
    const action = new AsyncAction();
    assert.strictEqual(action.type, "AsyncAction");
    action.uuid = "plop";
    await AsyncAction.create(<any>action);
    // @ts-ignore
    service.runners = [
      // @ts-ignore
      {
        handleType: () => true,
        launchAction: async () => ({ mocked: true })
      }
    ];
    await handler();
    assert.strictEqual((await AsyncAction.ref("plop").get()).status, "STARTING");
    // @ts-ignore
    service.runners = [
      // @ts-ignore
      {
        handleType: () => false,
        launchAction: async () => ({ mocked: true })
      }
    ];
    await handler();
    assert.strictEqual((await AsyncAction.ref("plop").get()).status, "ERROR");
    service.getParameters().fallbackOnFirst = true;
    await handler();
    assert.strictEqual((await AsyncAction.ref("plop").get()).status, "STARTING");
  }

  @test
  async findsJobsOfEveryModel() {
    const service: any = this.getValidService();
    await AsyncAction.create(<any>{ uuid: "job-plain", __secretKey: "secret" });
    await AsyncWebdaAction.create(<any>{ uuid: "job-method", __secretKey: "secret" });
    await AsyncOperationAction.create(<any>{ uuid: "job-operation", __secretKey: "secret" });
    for (const uuid of ["job-plain", "job-method", "job-operation"]) {
      assert.strictEqual((await (await service.findJob(uuid)).get()).uuid, uuid);
      const info = { JOB_HOOK: "store", JOB_ID: uuid, JOB_SECRET_KEY: "secret" };
      await assert.rejects(() => service.postHook({ ...info, JOB_SECRET_KEY: "other" }, {}), /Invalid job/);
      await service.postHook(info, { status: "SUCCESS" });
      assert.strictEqual((await (await service.findJob(uuid)).get()).status, "SUCCESS");
    }
    assert.strictEqual(await service.findJob("job-none"), undefined);
    await assert.rejects(
      () => service.postHook({ JOB_HOOK: "store", JOB_ID: "job-none", JOB_SECRET_KEY: "secret" }, {}),
      /Invalid job/
    );
  }

  @test
  async postHook() {
    const service = this.getValidService();
    const action = await AsyncAction.create(<any>{ uuid: "posthook", __secretKey: "plop" });
    const stub = sinon.stub(axios, "post").callsFake(async () => ({
      data: {}
    }));
    const jobInfo = {
      JOB_ORCHESTRATOR: "mine",
      JOB_ID: action.uuid,
      JOB_SECRET_KEY: action.__secretKey,
      JOB_HOOK: "http://plop"
    };
    await service.postHook(jobInfo, { status: "RUNNING", logs: ["axios"] });
    assert.strictEqual(stub.callCount, 1);
    assert.deepStrictEqual(stub.getCall(0).args[0], "http://plop");
    // The report is serialized once: the signature is the one of the bytes sent
    const sent = <string>stub.getCall(0).args[1];
    assert.deepStrictEqual(JSON.parse(sent), { status: "RUNNING", logs: ["axios"] });
    const headers = (stub.getCall(0).args[2] || {}).headers || {};
    assert.strictEqual(headers["X-Job-Id"], action.uuid);
    assert.strictEqual(headers["Content-Type"], "application/json");
    assert.strictEqual(headers["X-Job-Hash"], jobHeaders(action, sent, "status", headers["X-Job-Time"])["X-Job-Hash"]);
    await service.postHook(
      {
        JOB_ORCHESTRATOR: "mine",
        JOB_ID: action.uuid,
        JOB_SECRET_KEY: action.__secretKey,
        JOB_HOOK: "store"
      },
      { status: "RUNNING", logs: ["store"] }
    );
    await action.refresh();
    assert.deepStrictEqual(action.logs, ["store"]);
    stub.restore();
  }

  @test
  async runAsyncOperationAction(hook = "http://...", service = this.getValidService()) {
    // @ts-ignore
    await assert.rejects(() => service.runAsyncOperationAction({}), /Cannot run AsyncAction/);
    await assert.rejects(
      () =>
        // @ts-ignore
        service.runAsyncOperationAction({
          JOB_ORCHESTRATOR: "a"
        }),
      /Cannot run AsyncAction/
    );
    await assert.rejects(
      () =>
        // @ts-ignore
        service.runAsyncOperationAction({
          JOB_ORCHESTRATOR: "a",
          JOB_ID: "a"
        }),
      /Cannot run AsyncAction/
    );

    await assert.rejects(
      () =>
        // @ts-ignore
        service.runAsyncOperationAction({
          JOB_ORCHESTRATOR: "a",
          JOB_ID: "a",
          JOB_SECRET_KEY: "p"
        }),
      /Cannot run AsyncAction/
    );
    let calledInfo;
    this.registerService(
      <any>{
        runAsyncOperationAction: async info => {
          calledInfo = info;
        },
        myMethod: async (...args: any[]) => {
          return {
            myMethod: "async",
            success: true,
            args
          };
        }
      },
      "mine"
    );
    process.env = {
      ...process.env,
      JOB_ORCHESTRATOR: "mine",
      JOB_ID: "a",
      JOB_SECRET_KEY: "a",
      JOB_HOOK: hook
    };
    // Check redirection to good service
    await service.runAsyncOperationAction();
    await service.runAction();
    assert.deepStrictEqual(calledInfo, {
      JOB_ORCHESTRATOR: "mine",
      JOB_ID: "a",
      JOB_SECRET_KEY: "a",
      JOB_HOOK: hook
    });

    // Now test hook
    try {
      this.registerService(service);

      // Set a true action
      const action = await new AsyncWebdaAction("mine", "myMethod").save();
      service.getParameters().onlyHttpHook = true;
      // @ts-ignore
      sinon.stub(service.queue, "sendMessage").resolves();
      await service.launchAction(action);

      process.env.JOB_ORCHESTRATOR = "async";
      process.env.JOB_ID = action.uuid;
      process.env.JOB_SECRET_KEY = action.__secretKey;
      process.env.JOB_HOOK = hook;

      const stub = sinon.stub(service, "postHook").callsFake(async (...args) => {
        const ctx = await this.newContext(args[1]);
        const headers = ctx.getHttpContext()?.headers || {};
        const signed = jobHeaders(action, (await ctx.getHttpContext()?.getRawBody()) ?? "");
        headers["x-job-id"] = signed["X-Job-Id"];
        headers["x-job-time"] = signed["X-Job-Time"];
        headers["x-job-hash"] = signed["X-Job-Hash"];
        // @ts-ignore
        await service.statusHook(ctx);
        return JSON.parse(<string>ctx.getResponseBody());
      });

      // First run call with no method
      stub.onCall(0).returns({
        // @ts-ignore
        serviceName: "plop"
      });

      await service.runAsyncOperationAction();

      const args: any[] = stub.getCall(0).args;
      assert.deepStrictEqual(args[1], {
        agent: { ...Runner.getAgentInfo(), nodeVersion: process.version },
        status: "RUNNING"
      });

      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      assert.strictEqual(action.errorMessage, "WebdaAsyncAction must have method and serviceName defined at least");

      // Run without serviceName
      await action.patch({
        status: "RUNNING",
        errorMessage: ""
      });
      stub.resetHistory();
      stub.onCall(0).returns({
        // @ts-ignore
        method: "plop"
      });
      await service.runAsyncOperationAction();
      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      assert.strictEqual(action.errorMessage, "WebdaAsyncAction must have method and serviceName defined at least");

      // Run with unknown service
      await action.patch({
        status: "RUNNING",
        errorMessage: ""
      });
      stub.resetHistory();
      stub.onCall(0).returns({
        // @ts-ignore
        serviceName: "plop",
        method: "plop"
      });
      await service.runAsyncOperationAction();
      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      assert.strictEqual(action.errorMessage, "WebdaAsyncAction Service 'plop' not found: mismatch app version");

      // Run with known service but incorrect method
      await action.patch({
        uuid: action.uuid,
        status: "RUNNING",
        errorMessage: ""
      });
      stub.resetHistory();

      stub.onCall(0).returns({
        // @ts-ignore
        serviceName: "mine",
        method: "plop"
      });

      await service.runAsyncOperationAction();
      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      assert.strictEqual(
        action.errorMessage,
        "WebdaAsyncAction Method 'plop' not found in service mine: mismatch app version"
      );

      // Run with known service but incorrect method
      await action.patch({
        uuid: action.uuid,
        status: "RUNNING",
        errorMessage: ""
      });
      stub.resetHistory();

      stub.onCall(0).returns({
        // @ts-ignore
        serviceName: "mine",
        method: "myMethod",
        arguments: ["plop", 666]
      });

      await service.runAsyncOperationAction();
      await action.refresh();
      assert.strictEqual(action.status, "SUCCESS");
      assert.deepStrictEqual(action.results, { myMethod: "async", success: true, args: ["plop", 666] });
      // An action stored without arguments calls the method without any
      await action.patch({
        uuid: action.uuid,
        status: "RUNNING",
        errorMessage: ""
      });
      stub.resetHistory();
      stub.onCall(0).returns({
        // @ts-ignore
        serviceName: "mine",
        method: "myMethod"
      });
      await service.runAsyncOperationAction();
      await action.refresh();
      assert.strictEqual(action.status, "SUCCESS");
      assert.deepStrictEqual(action.results, { myMethod: "async", success: true, args: [] });
      const fail = sinon.stub(useCore().getServices()["mine"] as any, "myMethod");
      for (const error of [new Error("execution failed"), "non-error failure"]) {
        stub.resetHistory();
        fail.callsFake(async () => {
          throw error;
        });
        await service.runAsyncOperationAction();
        await action.refresh();
        assert.strictEqual(action.status, "ERROR");
        assert.strictEqual(action.errorMessage, error instanceof Error ? error.message : error);
      }
      fail.restore();
    } finally {
      sinon.restore();
      delete useCore().getServices()["mine"];
      delete useCore().getServices()["async"];
    }
  }

  @test
  async aJobGivenByACallerIsTheStoredOne() {
    const service = this.getValidService();
    this.registerService(service);
    const calls: any[] = [];
    this.registerService(
      <any>{
        run: async (...args: any[]) => calls.push(args),
        runAsyncOperationAction: async () => calls.push("other")
      },
      "target"
    );
    const action = await new AsyncWebdaAction("target", "run", "stored").save();
    await action.patch({ __secretKey: "secret", status: "STARTING" });
    const post = sinon.stub(axios, "post").rejects(new Error("not reachable"));
    const info = service.getJobInfo(action);
    const status = async () => {
      await action.refresh();
      return [action.status, action.errorMessage];
    };
    try {
      assert.strictEqual(info.JOB_HOOK, "store");
      // Another job, another secret, or a job without secret
      const other = await new AsyncWebdaAction("target", "run", "other").save();
      for (const wrong of [{ JOB_SECRET_KEY: "wrong" }, { JOB_ID: "unknown" }, { JOB_ID: other.uuid }]) {
        await assert.rejects(() => service.runAsyncOperationAction({ ...info, ...wrong }), WebdaError.Forbidden);
        await service.refuseJob({ ...info, ...wrong }, "refused");
      }
      for (const wrong of [null, {}, { ...info, JOB_ID: ["a"] }, { ...info, JOB_SECRET_KEY: {} }] as any[]) {
        await assert.rejects(() => service.runAsyncOperationAction(wrong), /without context/);
        await service.refuseJob(wrong, "refused");
      }
      // Not the way to call the method of another service
      await assert.rejects(
        () => service.runAsyncOperationAction({ ...info, JOB_ORCHESTRATOR: "target" }),
        WebdaError.Forbidden
      );
      assert.deepStrictEqual(await status(), ["STARTING", undefined]);
      // A hook chosen by the caller is not called, and the job ends
      await assert.rejects(
        () => service.runAsyncOperationAction({ ...info, JOB_HOOK: "http://caller.test/hook" }),
        WebdaError.Forbidden
      );
      assert.deepStrictEqual(await status(), [
        "ERROR",
        "The hook of the job is not one of the application that runs it"
      ]);
      assert.strictEqual(post.callCount, 0);
      assert.deepStrictEqual(calls, []);
      await service.refuseJob(info, "refused");
      assert.deepStrictEqual(await status(), ["ERROR", "refused"]);
      // What runs is the stored job
      await service.runAsyncOperationAction({ ...info, serviceName: "target", method: "drop" } as any);
      assert.deepStrictEqual(calls, [["stored"]]);
      assert.strictEqual((await status())[0], "SUCCESS");
    } finally {
      post.restore();
      delete useCore().getServices()["target"];
      delete useCore().getServices()["async"];
    }
  }

  @test
  async theJobsOfAConfiguredHookRun() {
    const calls: any[] = [];
    this.registerService(<any>{ run: async (...args: any[]) => calls.push(args) }, "target");
    const post = sinon.stub(axios, "post").resolves({ data: { serviceName: "target", method: "run", arguments: [1] } });
    const remoteHook = "https://api.test/async/status";
    const { apiUrl } = useParameters();
    try {
      const service = this.newService({ queue: "AsyncQueue", runners: [], remoteHook }).resolve();
      const run = (JOB_HOOK: string) =>
        service.runAsyncOperationAction({
          JOB_ORCHESTRATOR: "async",
          JOB_ID: "job",
          JOB_SECRET_KEY: "secret",
          JOB_HOOK
        });
      await run(remoteHook);
      useParameters().apiUrl = "https://own.test";
      await run("https://own.test/async/status");
      assert.deepStrictEqual(
        post.getCalls().map(call => call.args[0]),
        [remoteHook, remoteHook, "https://own.test/async/status", "https://own.test/async/status"]
      );
      assert.deepStrictEqual(calls, [[1], [1]]);
      await assert.rejects(() => run(`${remoteHook}/`), WebdaError.Forbidden);
      assert.strictEqual(post.callCount, 4);
    } finally {
      useParameters().apiUrl = apiUrl;
      post.restore();
      delete useCore().getServices()["target"];
    }
  }

  @test
  async asyncRunOperationAction() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    registerOperation("Fake.Guarded", { service: "fake", method: "cron2", permission: "userId = 'admin'" });
    const service = this.getValidService();
    const reports: any[] = [];
    // The hook answers the stored action as JSON, as the HTTP status hook does
    const stored = JSON.parse(
      JSON.stringify({
        ...new AsyncOperationAction("Fake.Guarded", useSystem({ full: true })),
        context: { input: Buffer.from(JSON.stringify({ full: true })) }
      })
    );
    const hook = stub(service, "postHook").callsFake(async (_info, message) => {
      reports.push(message);
      return stored;
    });
    try {
      await service.runAsyncOperationAction({
        JOB_ORCHESTRATOR: "async",
        JOB_ID: "job",
        JOB_SECRET_KEY: "secret",
        JOB_HOOK: "store"
      });
      assert.deepStrictEqual(
        reports.map(r => r.status),
        ["RUNNING", "SUCCESS"]
      );
      assert.deepStrictEqual(fakeService.callers, ["system"]);
      // Without the system marker the guarded operation is refused
      stored.system = false;
      reports.length = 0;
      await service.runAsyncOperationAction({
        JOB_ORCHESTRATOR: "async",
        JOB_ID: "job",
        JOB_SECRET_KEY: "secret",
        JOB_HOOK: "store"
      });
      assert.deepStrictEqual(
        reports.map(r => r.status),
        ["RUNNING", "ERROR"]
      );
      assert.match(reports[1].errorMessage, /PermissionDenied/);
    } finally {
      hook.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async scheduledAction() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const action = new AsyncWebdaAction("fake", "schedule");
    const time = Date.now() + 1;
    await service.scheduleAction(action, time);
    await action.refresh();
    // It should be rounded to the prior minute
    assert.strictEqual(action.scheduled, time - (time % 60000));
    assert.strictEqual(action.status, "SCHEDULED");
    service.getParameters().includeCron = false;
    let p = service.scheduler();
    await this.sleep(100);
    await p.cancel();
    // Scheduled action should have been launched
    assert.strictEqual((await AsyncWebdaAction.ref(action.uuid).get()).status, "QUEUED");
    const stubLaunch = stub(service, "launchAction").callsFake(async () => new AsyncAction());
    const cron = new CronDefinition("* * * * *", {}, "fake", "cron1", "", "Fake.Cron1");
    await service.getCronExecutor(cron)();
    stubLaunch.callsFake(() => {
      throw new Error("");
    });
    // Should not fail if it cannot launch but log ERROR
    await service.getCronExecutor(cron)();
    assert.strictEqual(stubLaunch.getCalls().length, 2);

    const stubExec = stub(service, "getCronExecutor").callsFake(() => {
      return async () => {};
    });
    service.getParameters().includeCron = true;
    p = service.scheduler();
    await this.sleep(100);
    await p.cancel();
    assert.strictEqual(stubExec.getCalls().length, 2);
    stubExec.restore();
    stubLaunch.restore();
    delete useCore().getServices()["fake"];
  }

  @test
  async schedulerLateTick() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const action = new AsyncWebdaAction("fake", "schedule");
    await service.scheduleAction(action, Date.now() - 60000);
    // Launching takes longer than the resolution: the next tick starts at once
    const stubLaunch = stub(service, "launchAction").callsFake(async () => {
      await this.sleep(30);
      return new AsyncAction();
    });
    const { includeCron, schedulerResolution } = service.getParameters();
    service.getParameters().includeCron = false;
    service.getParameters().schedulerResolution = 10;
    try {
      const p = service.scheduler();
      await this.sleep(100);
      await p.cancel();
      assert.ok(stubLaunch.getCalls().length >= 2);
    } finally {
      service.getParameters().includeCron = includeCron;
      service.getParameters().schedulerResolution = schedulerResolution;
      stubLaunch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async asyncCronExecutorUsesOperation() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const launched: AsyncAction[] = [];
    const stubLaunch = stub(service, "launchAction").callsFake(async action => {
      launched.push(action);
      return action;
    });
    try {
      const cron = CronService.resolveCrons({ fake: fakeService }).find(c => c.method === "cron2");
      await service.getCronExecutor(cron)();
      assert.strictEqual(launched.length, 1);
      const action = <AsyncOperationAction>launched[0];
      assert.ok(action instanceof AsyncOperationAction);
      assert.strictEqual(action.operationId, "Fake.Cron2");
      // The operation runs as the system with the cron input
      const context = getActionOperationContext(action.context, action.system);
      assert.strictEqual(context.getCurrentUserId(), "system");
      assert.deepStrictEqual(await context.getInput(), { full: true });
    } finally {
      stubLaunch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async ownOperationsKeepTheirImplementation() {
    // The application's own operations file: User.Revoke is an operation the application implements
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    registerOperation("User.Revoke", { service: "fake", method: "cron2" });
    const service = await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    try {
      // The operation still runs the application code: this is what a runner calls
      assert.strictEqual(listFullOperations()["User.Revoke"].service, "fake");
      assert.strictEqual(listFullOperations()["User.Revoke"].method, "cron2");
      // An operation the application does not implement is launched through the service
      assert.strictEqual(listFullOperations()["User.Onboard"].service, "async");
      // It is listed and can still be launched asynchronously
      const context = await this.newContext({ id: "my-id" });
      await service.listOperations(context);
      assert.deepStrictEqual(JSON.parse(context.getOutput()), ["User.Revoke"]);
      const launch = await this.newContext({ id: "my-id" });
      launch.getParameters().operationId = "User.Revoke";
      await service.launchOperation(launch);
      const res = JSON.parse(launch.getOutput());
      assert.strictEqual(res.status, "QUEUED");
      assert.strictEqual((await AsyncOperationAction.ref(res.uuid).get()).operationId, "User.Revoke");
      // An operation of the application that is not in the file cannot be launched as a job
      registerOperation("Fake.NotListed", { service: "fake", method: "cron2" });
      const notListed = await this.newContext();
      notListed.getParameters().operationId = "Fake.NotListed";
      await assert.rejects(() => service.launchOperation(notListed), WebdaError.NotFound);
      // The schemas the application already has are listed too
      const full = await this.newContext();
      full.getParameters().full = true;
      await service.listOperations(full);
      assert.ok(JSON.parse(full.getOutput()).schemas["userservice.revoke.input"]);
    } finally {
      // The operations are shared by the tests of the suite
      delete useInstanceStorage().operations["User.Revoke"];
      delete useInstanceStorage().operations["Fake.NotListed"];
      delete useCore().getServices()["async"];
    }
  }

  @test
  async operationsRoutesWithoutQuery() {
    await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    const router = useRouter();
    const context = await this.newContext();
    // The query parameters of both routes are optional
    assert.ok(router.getRouteFromUrl(context, "GET", "/async"));
    assert.ok(router.getRouteFromUrl(context, "GET", "/async?full=true"));
    assert.ok(router.getRouteFromUrl(context, "PUT", "/async/User.Revoke"));
    assert.ok(router.getRouteFromUrl(context, "PUT", "/async/User.Revoke?schedule=1234"));
  }

  @test
  async operations() {
    const service = await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    // Second resolve should not register the schemas twice
    service.resolve();
    assert.ok(useApplication().getSchema("userservice.revoke.input"));
    let context = await this.newContext();
    await service.listOperations(context);
    let res = JSON.parse(context.getOutput());
    assert.deepStrictEqual(res, ["User.Revoke"]);
    context.getParameters().full = true;
    await service.listOperations(context);
    res = JSON.parse(context.getOutput());
    assert.notStrictEqual(res.schemas["userservice.revoke.input"], undefined);
    assert.notStrictEqual(res.operations["User.Revoke"], undefined);
    await context.newSession();
    context.getSession<any>().role = "hr";
    context.getParameters().full = false;
    await service.listOperations(context);
    res = JSON.parse(context.getOutput());
    assert.deepStrictEqual(res, ["User.Revoke", "User.Onboard"]);
    context.getParameters().full = true;
    await service.listOperations(context);
    context.getSession<any>().role = "no-hr";
    context.getParameters().operationId = "User.Onboard";
    await assert.rejects(() => service.launchOperation(context), WebdaError.Forbidden);
    context.getParameters().operationId = "User.Onboard2";
    await assert.rejects(() => service.launchOperation(context), WebdaError.NotFound);
    // A disabled operation is unknown: refused at schedule time and left out of the listing
    registerOperationFeatureFlag("User.Revoke", "async-off");
    try {
      context.getParameters().operationId = "User.Revoke";
      await assert.rejects(() => service.launchOperation(context), WebdaError.NotFound);
      context.getSession<any>().role = "hr";
      context.getParameters().full = false;
      await service.listOperations(context);
      assert.deepStrictEqual(JSON.parse(context.getOutput()), ["User.Onboard"]);
    } finally {
      unregisterOperationFeatureFlag("User.Revoke", "async-off");
    }
    context.getSession<any>().role = "hr";
    context.getParameters().operationId = "User.Revoke";
    await assert.rejects(() => service.launchOperation(context), WebdaError.BadRequest);
    // A body that is not JSON is not an absent one
    const invalid = await this.newContext();
    invalid.getHttpContext().setBody(Buffer.from("{"));
    await invalid.newSession();
    invalid.getSession<any>().role = "hr";
    invalid.getParameters().operationId = "User.Revoke";
    await assert.rejects(() => service.launchOperation(invalid), /Request body is not valid JSON/);
    context = await this.newContext({ id: "my-id" });
    await context.newSession();
    context.getSession<any>().role = "hr";
    context.getParameters().operationId = "User.Revoke";
    await service.launchOperation(context);
    context.getParameters().schedule = Date.now() + 86400000;
    await service.launchOperation(context);
    const check = sinon.stub(service, "checkOperation").callsFake(async () => {
      throw new Error("Plop");
    });
    await assert.rejects(() => service.launchOperation(context), /Plop/);
    check.restore();
    delete useCore().getServices()["async"];
  }

  @test
  async launchResponseDoesNotEchoTheSession() {
    const service = await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    try {
      for (const schedule of [undefined, Date.now() + 86400000]) {
        const context = await this.newContext({ id: "my-id" });
        await context.newSession();
        context.getSession<any>().role = "hr";
        context.getSession<any>().secretToken = "session-secret";
        context.getParameters().operationId = "User.Revoke";
        context.getParameters().schedule = schedule;
        await service.launchOperation(context);
        const output = context.getOutput();
        const res = JSON.parse(output);
        assert.ok(res.uuid);
        assert.strictEqual(res.status, schedule ? "SCHEDULED" : "QUEUED");
        assert.ok(!output.includes("session-secret"), "the launch response echoes the session");
        assert.strictEqual(res.context, undefined);
        assert.strictEqual(res.__secretKey, undefined);
      }
      // The operation transports serialize an operation result through its DTO: it has no context either
      const context = await this.newContext({ id: "my-id" });
      await context.newSession();
      context.getSession<any>().secretToken = "session-secret";
      const action = await service.callOperation(
        (await SimpleOperationContext.fromContext(context)).setExtension("operation", "User.Revoke")
      );
      const dto = toOperationOutput(action);
      assert.strictEqual(dto.status, "QUEUED");
      assert.strictEqual(dto.context, undefined);
      assert.ok(!JSON.stringify(dto).includes("session-secret"), "the operation output echoes the session");
      // The stored action keeps its context for the runner
      const stored = await AsyncOperationAction.ref(action.uuid).get();
      assert.strictEqual(stored.context.session.secretToken, "session-secret");
    } finally {
      delete useCore().getServices()["async"];
    }
  }

  @test
  async callOperationStoresNoRequest() {
    const service = this.getValidService();
    service.operationModel = AsyncOperationAction;
    const launch = stub(service, "launchAction").callsFake(async action => action);
    try {
      const http = new HttpContext("test.webda.io", "POST", "/x", "https", 443, { cookie: "sid=COOKIE-CANARY" });
      http.setBody(Readable.from([Buffer.from(JSON.stringify({ hello: "world" }))]));
      const web = await this.newWebContext(http);
      web.newSession().login("user-1", "ident-1");
      web.setExtension("operation", "User.Revoke");
      const action = <AsyncOperationAction>await service.callOperation(web);
      assert.strictEqual(action.operationId, "User.Revoke");
      assert.ok(!JSON.stringify(action).includes("CANARY"));
      const restored = getActionOperationContext(action.context, action.system);
      assert.strictEqual(restored.getCurrentUserId(), "user-1");
      // The body of the request is the input of the job
      assert.deepStrictEqual(await restored.getInput(), { hello: "world" });
      // A context without input
      const empty = <AsyncOperationAction>await service.callOperation(new OperationContext());
      assert.deepStrictEqual(empty.context, {});
    } finally {
      launch.restore();
    }
  }

  @test
  async operationsHonorAuthorizers() {
    const service = await this.addService(
      AsyncJobService,
      {
        type: "Webda/AsyncJobService",
        queue: "AsyncQueue",
        runners: ["LocalRunner"],
        asyncOperationDefinition: "./test/asyncOperations.json"
      },
      "async"
    );
    const seen: any[] = [];
    const authorizer = async (_ctx, operationId, _op, options) => {
      seen.push({ operationId, probe: options.probe });
      return operationId !== "User.Revoke";
    };
    registerOperationAuthorizer(authorizer as any);
    try {
      const context = await this.newContext();
      await context.newSession();
      context.getSession<any>().role = "hr";
      await service.listOperations(context);
      // User.Revoke has no `permission` but is refused by the authorizer
      assert.deepStrictEqual(JSON.parse(context.getOutput()), ["User.Onboard"]);
      assert.ok(seen.every(s => s.probe === true));
      context.getParameters().operationId = "User.Revoke";
      await assert.rejects(() => service.launchOperation(context), WebdaError.Forbidden);
      // Authorizer allows probe, allows input validation, then refuses exact input check
      const inputAuthorizer = async (_ctx: any, operationId: string, _op: any, options: any) => {
        if (operationId === "User.Revoke" && !options.probe) {
          return options.input?.id !== "blocked";
        }
        return true;
      };
      unregisterOperationAuthorizer(authorizer as any);
      registerOperationAuthorizer(inputAuthorizer as any);
      try {
        const blockedCtx = await this.newContext({ id: "blocked" });
        await blockedCtx.newSession();
        blockedCtx.getSession<any>().role = "hr";
        blockedCtx.getParameters().operationId = "User.Revoke";
        await assert.rejects(() => service.launchOperation(blockedCtx), WebdaError.Forbidden);
        const throwInputCtx = await this.newContext({ id: "ok" });
        await throwInputCtx.newSession();
        throwInputCtx.getSession<any>().role = "hr";
        throwInputCtx.getParameters().operationId = "User.Revoke";
        sinon.stub(throwInputCtx, "getInput").callsFake(async () => {
          return Object.defineProperty({}, "id", {
            get() {
              throw new Error("unexpected schema failure");
            },
            enumerable: true
          });
        });
        await assert.rejects(() => service.launchOperation(throwInputCtx), /unexpected schema failure/);
      } finally {
        unregisterOperationAuthorizer(inputAuthorizer as any);
      }
    } finally {
      unregisterOperationAuthorizer(authorizer as any);
      delete useCore().getServices()["async"];
    }
  }

  /**
   * Run a test with a service that launches the operations of another application
   * @param run - the test: the service, how to launch an operation by the route, the warnings, the ids listed
   */
  async withRemote(
    run: (
      service: AsyncJobService,
      launch: (operationId: string, role?: string) => Promise<string>,
      warnings: string[],
      list: () => Promise<string[]>
    ) => Promise<void>
  ) {
    const service = await this.addService(
      AsyncJobService,
      { type: "Webda/AsyncJobService", queue: "AsyncQueue", runners: ["LocalRunner"] },
      "async"
    );
    service.operationModel = AsyncOperationAction;
    const warnings: string[] = [];
    const log = sinon.stub(service, "log").callsFake((level, ...args) => {
      if (level === "WARN") warnings.push(args.join(" "));
    });
    const launch = async (operationId: string, role?: string) => {
      const context = await this.newContext();
      await context.newSession();
      context.getSession<any>().role = role;
      context.getParameters().operationId = operationId;
      await service.launchOperation(context);
      return JSON.parse(context.getOutput()).status;
    };
    const list = async () => {
      const context = await this.newContext();
      await service.listOperations(context);
      return JSON.parse(context.getOutput());
    };
    try {
      await run(service, launch, warnings, list);
    } finally {
      log.restore();
      for (const id of Object.keys(useInstanceStorage().operations).filter(id => id.startsWith("Remote."))) {
        delete useInstanceStorage().operations[id];
      }
      delete useCore().getServices()["async"];
    }
  }

  @test
  async exportedAccessRulesApplyToTheProxies() {
    await this.withRemote(async (service, launch, warnings, list) => {
      service.registerOperations(<any>{
        format: 2,
        operations: {
          "Remote.Open": { id: "Remote.Open" },
          "Remote.Guarded": { id: "Remote.Guarded", permission: "role = 'admin'" },
          "Remote.WebOnly": { id: "Remote.WebOnly", grpc: false, rest: { method: "get", path: "web" } },
          "Remote.Visible": { id: "Remote.Visible", hidden: false, featureFlag: true, maxMfaAge: "10m" }
        }
      });
      assert.deepStrictEqual(warnings, []);
      const registered = listFullOperations();
      assert.strictEqual(registered["Remote.WebOnly"].grpc, false);
      assert.strictEqual(registered["Remote.Visible"].maxMfaAge, "10m");
      assert.deepStrictEqual(await list(), ["Remote.Open", "Remote.WebOnly"]);
      assert.strictEqual(await launch("Remote.Open"), "QUEUED");
      await assert.rejects(() => launch("Remote.Guarded"), WebdaError.Forbidden);
      assert.strictEqual(await launch("Remote.Guarded", "admin"), "QUEUED");
      const direct = await this.newContext();
      await assert.rejects(() => callOperation(direct, "Remote.Guarded"), WebdaError.Forbidden);
    });
  }

  @test
  async operationsOfAFileWithoutAccessRulesAreClosed() {
    for (const format of [undefined, 1, 3, "2"]) {
      await this.withRemote(async (service, launch, warnings, list) => {
        service.registerOperations(<any>{
          format,
          operations: {
            "Remote.Old": { id: "Remote.Old" },
            "Remote.Guarded": { id: "Remote.Guarded", permission: "role = 'admin'" }
          }
        });
        assert.deepStrictEqual(await list(), []);
        for (const id of ["Remote.Old", "Remote.Guarded"]) {
          await assert.rejects(() => launch(id, "admin"), WebdaError.NotFound);
          assert.strictEqual(listFullOperations()[id].hidden, true, "no transport serves it");
          const direct = await this.newContext();
          await assert.rejects(() => callOperation(direct, id), WebdaError.Forbidden);
        }
        assert.strictEqual(warnings.length, 2);
        assert.match(warnings[0], /Remote\.Old is only available to the system: .*"format": 2/);
        assert.match(warnings[1], /Remote\.Guarded/);
      });
    }
  }

  @test
  async operationsWithAMalformedRuleAreClosed() {
    const malformed: [string, any][] = [
      ...[null, false, "", " ", { a: 1 }, 1, "role = "].map(value => ["permission", value] as [string, any]),
      ...[null, "true", 1].map(value => ["hidden", value] as [string, any]),
      ...[null, "", "soon", -1, {}].map(value => ["maxMfaAge", value] as [string, any]),
      ...[null, false, "", 1].map(value => ["featureFlag", value] as [string, any]),
      ...["rest", "graphql", "grpc", "mcp"].flatMap(rule =>
        [null, "false", 0, []].map(value => [rule, value] as [string, any])
      )
    ];
    await this.withRemote(async (service, launch, warnings, list) => {
      const operations = Object.fromEntries(
        malformed.map(([rule, value], i) => [`Remote.Op${i}`, { id: `Remote.Op${i}`, [rule]: value }])
      );
      service.registerOperations(<any>{
        format: 2,
        operations: {
          ...operations,
          "Remote.Nothing": null,
          "Remote.List": [],
          "Remote.Query": { permissionQuery: "role = 'admin'" }
        }
      });
      assert.deepStrictEqual(await list(), []);
      for (const [i, [rule, value]] of malformed.entries()) {
        const label = `${rule}: ${JSON.stringify(value)}`;
        await assert.rejects(() => launch(`Remote.Op${i}`, "admin"), WebdaError.NotFound, label);
        assert.strictEqual(listFullOperations()[`Remote.Op${i}`].permission, "FALSE", label);
        assert.ok(warnings[i].includes(`Remote.Op${i} is only available to the system: invalid ${rule}`), label);
      }
      for (const [id, reason, offset] of [
        ["Remote.Nothing", "entry", -3],
        ["Remote.List", "entry", -2],
        ["Remote.Query", "permissionQuery", -1]
      ] as const) {
        await assert.rejects(() => launch(id, "admin"), WebdaError.NotFound, id);
        assert.ok(warnings.at(offset).includes(`${id} is only available to the system: invalid ${reason}`));
      }
    });
  }

  @test
  async hiddenOperationsAreLaunchedByTheServerOnly() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    // An operation of the application itself, and one of another application: hidden, without permission
    registerOperation("Remote.Own", { service: "fake", method: "cron2", hidden: true });
    try {
      await this.withRemote(async (service, launch, warnings, list) => {
        service.registerOperations(<any>{
          format: 2,
          operations: {
            "Remote.Own": { id: "Remote.Own" },
            "Remote.Internal": { id: "Remote.Internal", hidden: true }
          }
        });
        assert.deepStrictEqual(warnings, []);
        assert.deepStrictEqual(await list(), []);
        const refusal = (id: string) => (err: any) =>
          err instanceof WebdaError.NotFound && err.message === `${id} Unknown`;
        for (const id of ["Remote.Own", "Remote.Internal", "Remote.Missing"]) {
          await assert.rejects(() => launch(id), refusal(id));
        }
        // From the code
        const context = new SimpleOperationContext();
        context.setExtension("operation", "Remote.Internal");
        const action = await service.callOperation(context);
        assert.strictEqual(action.status, "QUEUED");
        assert.strictEqual(action.operationId, "Remote.Internal");
        // From a cron
        const launched = sinon.spy(service, "launchAction");
        await service.getCronExecutor(new CronDefinition("* * * * *", {}, "fake", "cron2", "", "Remote.Own"))();
        const cron = <any>await launched.firstCall.returnValue;
        assert.strictEqual(cron.status, "QUEUED");
        assert.strictEqual(cron.operationId, "Remote.Own");
        assert.strictEqual(cron.system, true);
      });
    } finally {
      delete useInstanceStorage().operations["Remote.Own"];
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async aProxyOnlyTakesTheKnownKeysOfItsEntry() {
    await this.withRemote(async (service, launch, warnings) => {
      service.registerOperations(<any>{
        format: 2,
        operations: {
          "Remote.Extra": {
            id: "Remote.Other",
            summary: "Known",
            maxMfaAge: "10m",
            maxMfaAgeSeconds: 1e9,
            model: "Unknown/Model",
            service: "Unknown",
            method: "unknown",
            context: { action: "unknown" },
            other: true
          }
        }
      });
      assert.deepStrictEqual(warnings, []);
      // The core adds the defaults of the operation, the schemas and the flags it maps
      assert.deepStrictEqual(listFullOperations()["Remote.Extra"], {
        id: "Remote.Extra",
        summary: "Known",
        maxMfaAge: "10m",
        method: "callOperation",
        service: "async",
        input: "void",
        output: "void",
        dryRun: "skip",
        streaming: "none",
        featureFlags: []
      });
      // The freshness is the one of `maxMfaAge`
      await assert.rejects(() => launch("Remote.Extra"), WebdaError.Forbidden);
      assert.strictEqual((<any>listFullOperations()["Remote.Extra"]).maxMfaAgeSeconds, 600);
    });
  }

  @test
  async membersOfAnObjectAreNotOperations() {
    await this.withRemote(async (service, launch) => {
      // Without definition file, there is nothing to launch
      await assert.rejects(() => launch("Remote.Open"), WebdaError.NotFound);
      service.registerOperations(<any>{ format: 2, operations: { "Remote.Open": { id: "Remote.Open" } } });
      for (const id of ["constructor", "__proto__", "toString"]) {
        await assert.rejects(() => launch(id), WebdaError.NotFound, id);
        // Listed by the file: not taken for an operation the application implements, and not a valid id
        const operations = JSON.parse(`{ "${id}": {} }`);
        assert.throws(() => service.registerOperations(<any>{ format: 2, operations }), /must match/, id);
        await assert.rejects(() => launch(id), WebdaError.NotFound, id);
      }
    });
  }

  @test
  async operationsWithoutInputOrDefinition() {
    const service = await this.addService(
      AsyncJobService,
      { type: "Webda/AsyncJobService", queue: "AsyncQueue", runners: ["LocalRunner"] },
      "async"
    );
    try {
      // An empty definition gets a default application and registers nothing
      service.registerOperations(<any>{});
      // @ts-ignore
      assert.deepStrictEqual(service.operations, {
        application: { name: "Unknown", version: "0.0.0" },
        operations: {},
        schemas: {}
      });
      // Operations without input, or with a void one, need no schema
      service.registerOperations(<any>{
        format: 2,
        operations: {
          "Async.NoInput": { id: "Async.NoInput" },
          "Async.VoidInput": { id: "Async.VoidInput", input: "void", output: "void" }
        }
      });
      const context = await this.newContext();
      context.getParameters().full = true;
      await service.listOperations(context);
      const res = JSON.parse(context.getOutput());
      assert.deepStrictEqual(Object.keys(res.operations).sort(), ["Async.NoInput", "Async.VoidInput"]);
      assert.deepStrictEqual(res.schemas, {});
      // No input is read nor validated for them
      const getInput = sinon.stub(context, "getInput").rejects(new Error("input should not be read"));
      await service.checkOperation(context, "Async.NoInput");
      await service.checkOperation(context, "Async.VoidInput");
      assert.strictEqual(getInput.callCount, 0);
    } finally {
      sinon.restore();
      delete useCore().getServices()["async"];
    }
  }
}
