import {
  callOperation,
  Cron,
  CronDefinition,
  CronService,
  HttpContext,
  MemoryQueue,
  MemoryQueueParameters,
  listFullOperations,
  Operation,
  OperationContext,
  Queue,
  registerOperation,
  registerOperationFeatureFlag,
  registerUserResolver,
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
  useWorkerOutput,
  useRouter,
  WebContext,
  WebdaError,
  forUpdate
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
import { getActionOperationContext } from "../asyncaction.model.js";
import { Runner, RunnerParameters } from "./runner.service.js";
import { ServiceRunner, ServiceRunnerParameters } from "./servicerunner.service.js";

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
    const stub = sinon.stub(service, "handleEvent").resolves();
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

  /**
   * Create a queued job and its message
   * @param fields - other fields of the job
   * @returns the message
   */
  async newQueuedJob(fields: any = {}) {
    const action = await AsyncAction.create(<any>{ status: "QUEUED", __secretKey: "secret", ...fields });
    return { uuid: action.uuid, type: "AsyncAction", __secretKey: "secret" };
  }

  /**
   * Get a service with its own queue and a runner that records its launches
   * @param launch - the answer of the runner
   * @param expire - seconds before a message is delivered again
   * @returns the service, its handler and the launched jobs
   */
  getServiceWithRunner(launch: (count: number) => any = () => undefined, expire: number = 30) {
    const service = this.getValidService();
    // The consumers have to stop waiting for a message to be cancelled
    const parameters = new MemoryQueueParameters().load({ expire, timeout: 0.05 });
    // @ts-ignore
    service.queue = new MemoryQueue("jobs", parameters).resolve();
    const launches: string[] = [];
    // @ts-ignore
    service.runners = [
      // @ts-ignore
      {
        handleType: type => type !== "Unknown",
        runsInWorker: () => false,
        launchAction: async action => {
          launches.push(action.uuid);
          return launch(launches.length);
        }
      }
    ];
    // @ts-ignore
    return { service, launches, handle: (event: any): Promise<void> => service.handleEvent(event) };
  }

  /**
   * Run the worker until its queue is empty
   * @param service - the service
   */
  async consumeAll(service: AsyncJobService) {
    // @ts-ignore
    const queue = <Queue>service.queue;
    const worker = service.worker();
    worker.catch(() => {});
    try {
      for (let i = 0; i < 400 && (await queue.size()) > 0; i++) await this.sleep(25);
      assert.strictEqual(await queue.size(), 0, "a message was not acknowledged");
    } finally {
      await worker.cancel();
    }
  }

  @test
  async handleEvent() {
    const { service, launches, handle } = this.getServiceWithRunner(() => ({ mocked: true }));
    const event = await this.newQueuedJob();
    await handle(event);
    const action = await AsyncAction.ref(event.uuid).get();
    assert.strictEqual(action.status, "STARTING");
    assert.deepStrictEqual(action.job, { mocked: true });

    const unknown = { ...(await this.newQueuedJob()), type: "Unknown" };
    await handle(unknown);
    assert.strictEqual((await AsyncAction.ref(unknown.uuid).get()).status, "ERROR");
    service.getParameters().fallbackOnFirst = true;
    const fallback = { ...(await this.newQueuedJob()), type: "Unknown" };
    await handle(fallback);
    assert.strictEqual((await AsyncAction.ref(fallback.uuid).get()).status, "STARTING");
    assert.deepStrictEqual(launches, [event.uuid, fallback.uuid]);
  }

  @test
  async queuedJobsAreAcknowledgedOnce() {
    const { service, launches } = this.getServiceWithRunner();
    for (let i = 0; i < 4; i++) await service.launchAction(new AsyncAction());
    await this.consumeAll(service);
    assert.strictEqual(launches.length, 4);
    assert.strictEqual(new Set(launches).size, 4);
  }

  @test
  async failedLaunchIsRetried() {
    const retried = this.getServiceWithRunner(count => {
      if (count < 3) throw new Error("unavailable");
    }, 0.01);
    const action = await retried.service.launchAction(new AsyncAction());
    await this.consumeAll(retried.service);
    assert.strictEqual(retried.launches.length, 3);
    await action.refresh();
    assert.strictEqual(action.status, "STARTING");
    assert.strictEqual(action.errorMessage, undefined);

    const refused = this.getServiceWithRunner(() => {
      throw new Error("internal address");
    }, 0.01);
    const failed = await refused.service.launchAction(new AsyncAction());
    await this.consumeAll(refused.service);
    assert.strictEqual(refused.launches.length, 5);
    await failed.refresh();
    assert.strictEqual(failed.status, "ERROR");
    assert.strictEqual(failed.errorMessage, "The job could not be launched");

    // Launched again, nothing of the first launch is left
    await failed.patch(<any>{ errorName: "Error", job: { old: true } });
    await retried.service.launchAction(failed);
    const again = await AsyncAction.ref(failed.uuid).get();
    assert.strictEqual(again.status, "QUEUED");
    assert.strictEqual(again.errorMessage, undefined);
    assert.strictEqual(again.errorName, undefined);
    assert.ok(!again.job);
    await this.consumeAll(retried.service);
    assert.strictEqual(retried.launches.length, 4);
  }

  @test
  async failedLocalLaunchEndsInError() {
    const { service, launches, handle } = this.getServiceWithRunner(() => {
      throw new Error("unavailable");
    });
    service.getParameters().localLaunch = true;
    const event = await this.newQueuedJob();
    await handle(event);
    assert.strictEqual(launches.length, 1);
    assert.strictEqual((await AsyncAction.ref(event.uuid).get()).status, "ERROR");
    // An error of the handler itself has no caller to go to
    const log = sinon.stub(service, "log");
    // @ts-ignore
    sinon.stub(service, "handleEvent").rejects(new Error("store unavailable"));
    await service.launchAction(new AsyncAction());
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(log.getCalls().some(c => c.args[0] === "ERROR" && /Cannot handle the action/.test(c.args[1])));
  }

  @test
  async messageWithoutTheSecretIsSkipped() {
    const { launches, handle } = this.getServiceWithRunner();
    const event = await this.newQueuedJob();
    for (const __secretKey of [undefined, "", "other", { toString: () => "secret" }]) {
      await handle({ ...event, __secretKey });
    }
    const noSecret = await this.newQueuedJob({ __secretKey: undefined });
    await handle({ ...noSecret, __secretKey: undefined });
    assert.deepStrictEqual(launches, []);
    assert.strictEqual((await AsyncAction.ref(event.uuid).get()).status, "QUEUED");
    await handle(event);
    assert.deepStrictEqual(launches, [event.uuid]);
  }

  @test
  async messageDeliveredTwice() {
    const { launches, handle } = this.getServiceWithRunner();
    for (const status of ["RUNNING", "SUCCESS", "ERROR", "TIMEOUT", "SCHEDULED"]) {
      const event = await this.newQueuedJob({ status });
      await handle(event);
      assert.strictEqual((await AsyncAction.ref(event.uuid).get()).status, status);
    }
    assert.deepStrictEqual(launches, []);
    // Handed over, not running yet
    const event = await this.newQueuedJob();
    await handle(event);
    await handle(event);
    assert.strictEqual(launches.length, 1);
    // By two workers at the same time: the message is only acknowledged by the one that launches the job
    const concurrent = await this.newQueuedJob();
    const results = await Promise.allSettled([handle(concurrent), handle(concurrent)]);
    assert.deepStrictEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    assert.strictEqual(launches.length, 2);
  }

  @test
  async workerLostDuringTheLaunch() {
    const { launches, handle } = this.getServiceWithRunner();
    const recent = await this.newQueuedJob({ status: "STARTING", _lastJobUpdate: Date.now(), __attempts: 1 });
    await assert.rejects(() => handle(recent), /in progress in another worker/);
    const lost = await this.newQueuedJob({ status: "STARTING", _lastJobUpdate: Date.now() - 3600000, __attempts: 1 });
    const results = await Promise.allSettled([handle(lost), handle(lost)]);
    assert.deepStrictEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    assert.deepStrictEqual(launches, [lost.uuid]);
    // Stored by a version that did not count the attempts: nothing tells two launches apart, it is queued again first
    const old = await this.newQueuedJob({ status: "STARTING" });
    const olds = await Promise.allSettled(Array.from({ length: 10 }, () => handle(old)));
    assert.ok(olds.every(r => r.status === "rejected"));
    assert.strictEqual((await AsyncAction.ref(old.uuid).get()).status, "QUEUED");
    await Promise.allSettled(Array.from({ length: 10 }, () => handle(old)));
    assert.deepStrictEqual(launches, [lost.uuid, old.uuid]);
    // Each launch lost its worker
    const last = await this.newQueuedJob({ status: "STARTING", __attempts: 5 });
    await handle(last);
    assert.strictEqual(launches.length, 2);
    assert.strictEqual((await AsyncAction.ref(last.uuid).get()).status, "ERROR");
  }

  /**
   * Get a service whose jobs run in the worker, with a clock under control
   * @param callback - the test, `run` is the method the jobs call
   */
  async withInWorkerJobs(
    callback: (args: {
      service: AsyncJobService;
      handle: (event: any) => Promise<void>;
      run: sinon.SinonStub;
      clock: sinon.SinonFakeTimers;
      newJob: (fields?: any) => Promise<any>;
      get: (event: any) => Promise<AsyncAction>;
    }) => Promise<void>
  ) {
    const target = new FakeService("inWorker", new ServiceParameters().load({}));
    this.registerService(target);
    const run = sinon.stub(target, "scheduled");
    const { service, handle } = this.getServiceWithRunner();
    // @ts-ignore
    service.runners = [new ServiceRunner("runner", new ServiceRunnerParameters().load({ actions: ["AsyncAction"] }))];
    const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      await callback({
        service,
        handle,
        run,
        clock,
        newJob: async (fields = {}) => {
          const action = await AsyncWebdaAction.create(<any>{
            status: "QUEUED",
            __secretKey: "secret",
            serviceName: "inWorker",
            method: "scheduled",
            logs: [],
            ...fields
          });
          return { uuid: action.uuid, type: "AsyncAction", __secretKey: "secret" };
        },
        get: event => <any>AsyncWebdaAction.ref(event.uuid).get()
      });
    } finally {
      clock.restore();
    }
  }

  /**
   * Let a job reach a state, whatever the number of turns of the event loop it takes
   * @param condition - the state
   */
  async until(condition: () => any) {
    for (let i = 0; i < 1000 && !(await condition()); i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(await condition());
  }

  @test
  async heartbeatOfALongJob() {
    await this.withInWorkerJobs(async ({ service, handle, run, clock, newJob, get }) => {
      let end;
      run.returns(new Promise<void>(resolve => (end = resolve)));
      const event = await newJob();
      const running = handle(event);
      await this.until(() => run.callCount === 1);
      for (let i = 0; i < 20; i++) {
        await clock.tickAsync(60000);
        await this.until(async () => (await get(event))._lastJobUpdate === Date.now());
        await assert.rejects(() => handle(event), /in progress in another worker/);
      }
      // A heartbeat that is slow, then fails, does not stop the job nor pile up
      const repository = (await get(event)).getRepository();
      const log = sinon.stub(service, "log");
      let fail;
      const patch = sinon.stub(repository, "patch").returns(new Promise((_, reject) => (fail = reject)));
      await clock.tickAsync(180000);
      assert.strictEqual(patch.callCount, 1);
      patch.restore();
      fail(new Error("store unavailable"));
      await this.until(() => log.getCalls().some(c => /Cannot save the heartbeat/.test(c.args[1])));
      await clock.tickAsync(60000);
      await this.until(async () => (await get(event))._lastJobUpdate === Date.now());
      end();
      await running;
      const { status, _lastJobUpdate } = await get(event);
      assert.strictEqual(status, "SUCCESS");
      await clock.tickAsync(600000);
      assert.strictEqual((await get(event))._lastJobUpdate, _lastJobUpdate);
      await handle(event);
      assert.strictEqual(run.callCount, 1);
    });
  }

  @test
  async jobOfALostWorkerEndsInError() {
    await this.withInWorkerJobs(async ({ handle, run, clock, newJob, get }) => {
      const event = await newJob({ status: "RUNNING", __inWorker: true, __attempts: 1, _lastJobUpdate: Date.now() });
      await clock.tickAsync(299999);
      await assert.rejects(() => handle(event), /in progress in another worker/);
      assert.strictEqual((await get(event)).status, "RUNNING");
      await clock.tickAsync(1);
      // The heartbeat comes back while the message is handled
      const repository = (await get(event)).getRepository();
      const patch = repository.patch.bind(repository);
      const stub = sinon.stub(repository, "patch").callsFake(async (...args: any[]) => {
        stub.restore();
        await patch(event.uuid, <any>{ _lastJobUpdate: Date.now() });
        return (<any>patch)(...args);
      });
      await assert.rejects(() => handle(event));
      assert.strictEqual((await get(event)).status, "RUNNING");
      await clock.tickAsync(300000);
      await handle(event);
      const lost = await get(event);
      assert.strictEqual(lost.status, "ERROR");
      assert.strictEqual(lost.errorMessage, "The worker stopped before the end of the job");
      // Its next message is acknowledged
      await handle(event);
      // From a version without heartbeat
      const former = await newJob({ status: "RUNNING" });
      await handle(former);
      assert.strictEqual((await get(former)).status, "ERROR");
      // The other runners do not stop with the worker
      const remote = await newJob({ status: "RUNNING", __inWorker: false });
      await handle(remote);
      assert.strictEqual((await get(remote)).status, "RUNNING");
      const unknown = { ...(await newJob({ status: "RUNNING" })), type: "Unknown" };
      await handle(unknown);
      assert.strictEqual((await get(unknown)).status, "RUNNING");
      assert.strictEqual(run.callCount, 0);
    });
  }

  @test
  async aMessageSentAgainIsAcknowledgedWhileTheJobRuns() {
    await this.withInWorkerJobs(async ({ service, handle, run, newJob, get }) => {
      let end;
      run.returns(new Promise<void>(resolve => (end = resolve)));
      // The action waited in the queue for longer than relaunchDelay: the scheduler sent a second message
      const first = await newJob();
      const second = { ...first, relaunch: 1 };
      const log = sinon.stub(service, "log");
      const running = handle(first);
      await this.until(() => run.callCount === 1);
      assert.strictEqual((await get(first)).__message, 0);
      // Thrown, it would be delivered until the job ends, or moved to the dead-letter queue of the queue
      await handle(second);
      assert.ok(
        log.calledWith("INFO", `Action ${first.uuid} is in progress, launched by another message: skipping event`)
      );
      // The message that launched the job stays in the queue: it is what ends the job if its worker stops
      await assert.rejects(() => handle(first), /in progress in another worker/);
      log.restore();
      end();
      await running;
      assert.strictEqual(run.callCount, 1);

      // The second message is the one that launched the job: the first one is the duplicate
      run.resetHistory();
      run.returns(new Promise<void>(resolve => (end = resolve)));
      const late = await newJob();
      const again = { ...late, relaunch: 2 };
      const launched = handle(again);
      await this.until(() => run.callCount === 1);
      assert.strictEqual((await get(late)).__message, 2);
      await handle(late);
      await assert.rejects(() => handle(again), /in progress in another worker/);
      end();
      await launched;
    });
  }

  @test
  async jobThatCouldNotStartComesBack() {
    await this.withInWorkerJobs(async ({ handle, run, clock, newJob, get }) => {
      const event = await newJob();
      const repository = (await get(event)).getRepository();
      const patch = repository.patch.bind(repository);
      let refused = ["RUNNING"];
      const stub = sinon.stub(repository, "patch").callsFake(async (...args: any[]) => {
        if (refused.includes(args[1].status)) throw new Error("store unavailable");
        return (<any>patch)(...args);
      });
      try {
        await assert.rejects(() => handle(event), /store unavailable/);
        assert.strictEqual((await get(event)).status, "QUEUED");
        refused = ["RUNNING", "QUEUED", "ERROR"];
        await assert.rejects(() => handle(event), /store unavailable/);
        assert.strictEqual((await get(event)).status, "STARTING");
        refused = [];
        await assert.rejects(() => handle(event), /in progress in another worker/);
        assert.strictEqual(run.callCount, 0);
        await clock.tickAsync(300000);
        await handle(event);
        assert.strictEqual((await get(event)).status, "SUCCESS");
        assert.strictEqual(run.callCount, 1);
        // The end of the job cannot be saved: the message stays until the job is seen as lost
        const unsaved = await newJob();
        refused = ["SUCCESS", "ERROR"];
        await assert.rejects(() => handle(unsaved), /store unavailable/);
        assert.strictEqual((await get(unsaved)).status, "RUNNING");
        refused = [];
        await clock.tickAsync(300000);
        await handle(unsaved);
        assert.strictEqual((await get(unsaved)).status, "ERROR");
        assert.strictEqual(run.callCount, 2);
      } finally {
        stub.restore();
      }
    });
  }

  @test
  async lateWorker() {
    await this.withInWorkerJobs(async ({ service, handle, run, clock, newJob, get }) => {
      let end;
      run.callsFake(() => new Promise<void>(resolve => (end = resolve)));
      // Seen as lost, then it succeeds
      const late = await newJob();
      let running = handle(late);
      await this.until(() => run.callCount === 1);
      clock.setSystemTime(Date.now() + 300000);
      await handle(late);
      assert.strictEqual((await get(late)).status, "ERROR");
      end();
      await running;
      assert.strictEqual((await get(late)).status, "SUCCESS");
      assert.strictEqual((await get(late)).errorMessage, undefined);
      // Seen as lost, then launched again by the application: the first launch does not report anymore
      const again = await newJob();
      running = handle(again);
      await this.until(() => run.callCount === 2);
      useWorkerOutput().log("INFO", "log of the first launch");
      await service.launchAction(forUpdate(await get(again)));
      await AsyncWebdaAction.ref(again.uuid).patch(<any>{ logs: ["log of the second launch"], _lastJobUpdate: 1 });
      const log2 = sinon.stub(service, "log");
      await clock.tickAsync(60000);
      await this.until(() => log2.getCalls().some(c => /Cannot save the heartbeat/.test(c.args[1])));
      log2.restore();
      end();
      await assert.rejects(() => running);
      const second = await get(again);
      assert.strictEqual(second.status, "QUEUED");
      assert.strictEqual(second._lastJobUpdate, 1);
      assert.deepStrictEqual(second.logs, ["log of the second launch"]);
      // A job in error keeps its message
      run.callsFake(async () => {
        throw new Error("failed");
      });
      const failed = await newJob();
      await handle(failed);
      assert.strictEqual((await get(failed)).status, "ERROR");
      assert.strictEqual((await get(failed)).errorMessage, "failed");
      // What remains of the error is not worth a new delivery
      const log = sinon.stub(service, "log");
      await (service as any).clearLostError("missing");
      assert.strictEqual(log.callCount, 0);
      const find = sinon.stub(service as any, "findJob").rejects(new Error("The store is down"));
      await (service as any).clearLostError(failed.uuid);
      find.restore();
      assert.ok(log.calledWith("WARN", `Cannot remove the error of the action ${failed.uuid}`));
    });
  }

  @test
  async runnerWithoutRunsInWorker() {
    let end;
    const promise = new Promise<void>(resolve => (end = resolve));
    class CustomRunner extends Runner {
      /**
       * @returns a job that runs in the worker
       */
      async launchAction() {
        return { promise };
      }
    }
    const runner = new CustomRunner("customRunner", new RunnerParameters().load({ actions: ["AsyncAction"] }));
    this.registerService(runner);
    const service = this.newService({ queue: "AsyncQueue", runners: ["LocalRunner", "WebdaRunner", "customRunner"] });
    const log = sinon.stub(service, "log");
    service.resolve();
    const warnings = log.getCalls().filter(c => /does not define runsInWorker/.test(c.args[1]));
    assert.deepStrictEqual(
      warnings.map(c => [c.args[0], c.args[1].split(" ")[2]]),
      [["WARN", "customRunner"]]
    );
    // Its answer tells it too: the job is not lost in silence
    const event = await this.newQueuedJob();
    // @ts-ignore
    const running = service.handleEvent(event);
    await this.until(async () => (await AsyncAction.ref(event.uuid).get()).__inWorker);
    // @ts-ignore
    await assert.rejects(() => service.handleEvent(event), /in progress in another worker/);
    await AsyncAction.ref(event.uuid).patch(<any>{ status: "RUNNING", _lastJobUpdate: 1 });
    // @ts-ignore
    await service.handleEvent(event);
    assert.strictEqual((await AsyncAction.ref(event.uuid).get()).status, "ERROR");
    end();
    await running;
  }

  @test
  async heartbeatParameters() {
    for (const params of [
      { heartbeatInterval: 60000, heartbeatTimeout: 179999 },
      { heartbeatInterval: 0 },
      { heartbeatInterval: "often" }
    ]) {
      assert.throws(() => this.newService({ queue: "AsyncQueue", ...params }).resolve(), /at least 3 times/);
    }
    this.newService({ queue: "AsyncQueue", heartbeatInterval: 1000, heartbeatTimeout: 3000 }).resolve();
  }

  @test
  async launchedJobIsNotLaunchedAgain() {
    // The job runs, but the runner did not get the answer
    let event;
    const lostAnswer = this.getServiceWithRunner(async () => {
      await AsyncAction.ref(event.uuid).patch({ status: "RUNNING" });
      throw new Error("timeout");
    });
    event = await this.newQueuedJob();
    await lostAnswer.handle(event);
    assert.strictEqual((await AsyncAction.ref(event.uuid).get()).status, "RUNNING");

    const repository = AsyncAction.ref("any").getRepository?.() ?? new AsyncAction().getRepository();
    const patch = repository.patch.bind(repository);
    // The result of a failed launch cannot be saved: the queue delivers the message again
    const failing = this.getServiceWithRunner(() => {
      throw new Error("unavailable");
    });
    let stub = sinon.stub(repository, "patch").callsFake((...args: any[]) => {
      if (args[1].status === "QUEUED") throw new Error("store unavailable");
      return (<any>patch)(...args);
    });
    try {
      event = await this.newQueuedJob();
      await assert.rejects(() => failing.handle(event), /store unavailable/);
      stub.restore();
      // The job was handed over, its reference cannot be saved
      const handed = this.getServiceWithRunner();
      stub = sinon.stub(repository, "patch").callsFake((...args: any[]) => {
        if ("job" in args[1]) throw new Error("store unavailable");
        return (<any>patch)(...args);
      });
      event = await this.newQueuedJob();
      await handed.handle(event);
      assert.strictEqual(handed.launches.length, 1);
    } finally {
      stub.restore();
    }
  }

  @test
  async successAfterAnErrorHasNoMessage() {
    const action = await AsyncAction.create(<any>{ __secretKey: "secret", status: "STARTING" });
    await action.update({ status: "ERROR", errorMessage: "Refused" });
    await action.patch({ errorName: "Error" });
    // Logs alone keep it
    await action.update({ logs: ["log"] });
    assert.strictEqual(action.errorMessage, "Refused");
    await action.update({ status: "RUNNING" });
    await action.update({ status: "SUCCESS", results: { ok: true } });
    // The statuses of the service are not the ones of a job, and a success is final
    await assert.rejects(() => action.update({ status: "RUNNING" }), WebdaError.Conflict);
    await assert.rejects(() => action.update({ results: { ok: false } }), WebdaError.Conflict);
    assert.deepStrictEqual((await action.ref().get()).results, { ok: true });
    for (const status of ["QUEUED", "SCHEDULED", "STARTING", "TIMEOUT", "success", 1, null, ["RUNNING"]]) {
      const other = await new AsyncAction().save();
      await assert.rejects(() => other.update({ status }), WebdaError.BadRequest);
      assert.notStrictEqual((await other.ref().get()).status, status);
    }
    const stored = await AsyncAction.ref(action.uuid).get();
    assert.strictEqual(stored.status, "SUCCESS");
    assert.strictEqual(stored.errorMessage, undefined);
    assert.strictEqual(stored.errorName, undefined);
    assert.deepStrictEqual(stored.logs, ["log"]);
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
      // A job that succeeded reports nothing more: it does not run again
      stub.resetHistory();
      await assert.rejects(() => service.runAsyncOperationAction(), WebdaError.Conflict);
      assert.strictEqual((await action.ref().get()).status, "SUCCESS");
      for (const error of [new Error("execution failed"), "non-error failure"]) {
        await action.patch({ status: "RUNNING" });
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
      // Launched by a user deleted since
      registerUserResolver({ resolve: async () => undefined } as any);
      stored.context.session = { userId: "admin", hadUser: true };
      reports.length = 0;
      await service.runAsyncOperationAction({
        JOB_ORCHESTRATOR: "async",
        JOB_ID: "job",
        JOB_SECRET_KEY: "secret",
        JOB_HOOK: "store"
      });
      assert.match(reports[1].errorMessage, /does not exist anymore/);
      assert.deepStrictEqual(fakeService.callers, ["system"]);
    } finally {
      registerUserResolver(undefined);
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
    await service.getCronExecutor(cron)({ date: new Date(60000) });
    stubLaunch.callsFake(() => {
      throw new Error("");
    });
    // Should not fail if it cannot launch but log ERROR
    await service.getCronExecutor(cron)({ date: new Date(120000) });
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
  async theCancelOfTheSchedulerWaitsForWhatItLaunches() {
    const service = this.getValidService();
    const parameters = service.getParameters();
    const core: any = useCore().getParameters();
    const { includeCron } = parameters;
    const { stopTimeout } = core;
    const releases: (() => void)[] = [];
    const pending = () => new Promise<void>(resolve => releases.push(resolve));
    const due = stub(service as any, "launchDue").callsFake(pending);
    const crons = stub(CronService, "resolveCrons").returns([
      new CronDefinition("* * * * * *", {}, "fake", "cron1", "", "Fake.Cron1")
    ]);
    const executor = stub(service, "getCronExecutor").returns(pending as any);
    const logs: string[] = [];
    const log = stub(service, "log").callsFake((level: any, ...args: any[]) => {
      if (level === "ERROR") logs.push(args[0]);
    });
    try {
      parameters.includeCron = true;
      let p = service.scheduler();
      // The read of the actions that are due, and a tick of the cron, are in progress
      for (let i = 0; i < 150 && releases.length < 2; i++) await this.sleep(10);
      assert.strictEqual(releases.length, 2);
      let cancelled = false;
      const cancel = p.cancel().then(() => (cancelled = true));
      await this.sleep(30);
      assert.strictEqual(cancelled, false);
      releases.shift()!();
      await this.sleep(10);
      assert.strictEqual(cancelled, false);
      releases.shift()!();
      await cancel;
      assert.deepStrictEqual(logs, []);
      // For the stopTimeout of the application at most
      core.stopTimeout = 20;
      parameters.includeCron = false;
      p = service.scheduler();
      await p.cancel();
      assert.deepStrictEqual(logs, [
        "The scheduler still launches actions 20ms after it was cancelled (stopTimeout): it ends without them"
      ]);
      releases.splice(0).forEach(release => release());
    } finally {
      parameters.includeCron = includeCron;
      core.stopTimeout = stopTimeout;
      log.restore();
      executor.restore();
      crons.restore();
      due.restore();
    }
  }

  @test
  async schedulerLateTick() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const action = new AsyncWebdaAction("fake", "schedule");
    await service.scheduleAction(action, Date.now() - 60000);
    // Launching takes longer than the resolution: the next tick starts at once
    const stubLaunch = stub(service, "launchAction").callsFake(async (launched: any) => {
      await this.sleep(30);
      // Scheduled again
      await launched.getRepository().patch(launched.uuid, { status: "SCHEDULED" });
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
  async schedulerSurvivesFailures() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const action = new AsyncWebdaAction("fake", "schedule");
    await service.scheduleAction(action, Date.now() - 60000);
    // The queue refuses the message once the action is saved as queued
    const stubLaunch = stub(service, "launchAction").callsFake(async (launched: any) => {
      launched.status = "QUEUED";
      await launched.save();
      throw new Error("queue down");
    });
    const { includeCron, schedulerResolution } = service.getParameters();
    service.getParameters().includeCron = false;
    service.getParameters().schedulerResolution = 10;
    const run = async () => {
      const p = service.scheduler();
      await this.sleep(60);
      await p.cancel();
    };
    try {
      await run();
      // Tried at each tick, and still scheduled
      assert.ok(stubLaunch.callCount >= 2, `${stubLaunch.callCount} launches`);
      assert.strictEqual((await AsyncWebdaAction.ref(action.uuid).get()).status, "SCHEDULED");
      // A store that cannot be read does not end the loop
      const query = stub(service as any, "launchDue").rejects(new Error("store down"));
      try {
        await run();
        assert.ok(query.callCount >= 2, `${query.callCount} reads`);
      } finally {
        query.restore();
      }
      // The queue took the message before it failed, and a worker started the action: it is not scheduled again
      stubLaunch.callsFake(async (launched: any) => {
        launched.status = "RUNNING";
        await launched.save();
        throw new Error("queue timeout");
      });
      await run();
      assert.strictEqual((await AsyncWebdaAction.ref(action.uuid).get()).status, "RUNNING");
    } finally {
      service.getParameters().includeCron = includeCron;
      service.getParameters().schedulerResolution = schedulerResolution;
      stubLaunch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async severalSchedulersLaunchAnActionOnce() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const launched: string[] = [];
    const stubLaunch = stub(service, "launchAction").callsFake(async (action: any) => {
      launched.push(action.uuid);
      action.status = "QUEUED";
      await action.save();
      return action;
    });
    try {
      const action = new AsyncWebdaAction("fake", "schedule");
      await service.scheduleAction(action, Date.now() - 60000);
      // Each scheduler read the action while it was scheduled
      const read = async () => (await AsyncWebdaAction.ref(action.uuid).get()).forUpdate();
      const seen = await Promise.all([read(), read(), read()]);
      await Promise.all(seen.map(copy => service["launchScheduled"](copy)));
      assert.deepStrictEqual(launched, [action.uuid]);
      assert.strictEqual((await AsyncWebdaAction.ref(action.uuid).get()).status, "QUEUED");

      // The same for a cron tick: every scheduler runs the crons
      launched.length = 0;
      const cron = new CronDefinition("* * * * *", { full: true }, "fake", "cron2", "", "Fake.Cron2");
      const tick = { date: new Date("2026-01-01T00:01:00Z") };
      await Promise.all([1, 2, 3].map(() => service.getCronExecutor(cron)(tick)));
      assert.strictEqual(launched.length, 1);
      assert.match(launched[0], /^cron-[0-9a-f]{8}-1767225660$/);
      // The next tick is another action
      await service.getCronExecutor(cron)({ date: new Date("2026-01-01T00:02:00Z") });
      assert.strictEqual(launched.length, 2);

      // A store that fails is not a scheduler that was faster
      const again = new AsyncWebdaAction("fake", "schedule");
      await service.scheduleAction(again, Date.now() - 60000);
      const repository = again.getRepository();
      const patch = stub(repository, "patch").rejects(new Error("store down"));
      const logs: string[] = [];
      const log = stub(service, "log").callsFake((level: any, ...args: any[]) => {
        logs.push(`${level} ${args[0]}`);
      });
      try {
        await service["launchScheduled"](await AsyncWebdaAction.ref(again.uuid).getForUpdate());
        assert.deepStrictEqual(logs, [`ERROR Cannot launch the scheduled action ${again.uuid}: it stays scheduled`]);
        const operations = ((service as any).operationModel ?? service.getOperationModel()).getRepository();
        const create = stub(operations, "create").rejects(new Error("store down"));
        try {
          await service.getCronExecutor(cron)({ date: new Date("2026-01-01T00:03:00Z") });
        } finally {
          create.restore();
        }
        assert.match(logs[1], /^ERROR Execution error cron .* - Error: store down$/);
      } finally {
        patch.restore();
        log.restore();
      }
      assert.strictEqual(launched.length, 2);
      // Deleted meanwhile: nothing to launch
      const deleted = await AsyncWebdaAction.ref(again.uuid).getForUpdate();
      await repository.delete(again.uuid);
      await service["launchScheduled"](deleted);
      assert.strictEqual(launched.length, 2);
    } finally {
      stubLaunch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async aQueuedActionWhoseMessageIsLostIsSentAgain() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const { service, launches } = this.getServiceWithRunner(() => ({ mocked: true }));
    // @ts-ignore
    const queue: MemoryQueue = service.queue;
    queue.initMetrics();
    const parameters = service.getParameters();
    const { relaunchDelay } = parameters;
    parameters.relaunchDelay = 100;
    const logs: string[] = [];
    const log = stub(service, "log").callsFake((level: any, ...args: any[]) => {
      if (level !== "INFO") logs.push(`${level} ${args[0]}`);
    });
    const send = stub(queue, "sendMessage").rejects(new Error("queue down"));
    const sweep = () => service["launchDue"](Date.now());
    const stored = async (uuid: string) => (await service["findJob"](uuid)).get();
    const sent = () => send.getCalls().map(call => call.args[0]);
    try {
      // The launcher stopped before the message was sent
      const action = new AsyncWebdaAction("fake", "scheduled");
      await assert.rejects(() => service.launchAction(action), /queue down/);
      send.resetHistory();
      send.callThrough();
      // Not before its delay
      await sweep();
      assert.deepStrictEqual(sent(), []);
      await this.sleep(130);
      await sweep();
      const lost = await stored(action.uuid);
      assert.deepStrictEqual(sent(), [
        { uuid: action.uuid, type: "AsyncWebdaAction", __secretKey: lost.__secretKey, relaunch: 1 }
      ]);
      assert.strictEqual(lost.__secretKey, action.__secretKey, "the secret of a launch does not change");
      assert.strictEqual(lost.status, "QUEUED");
      assert.strictEqual(lost.__relaunches, 1);
      assert.deepStrictEqual(logs.splice(0), [
        `WARN The action ${action.uuid} is still queued: its message is sent again (1)`
      ]);
      // The delay doubles: 200ms after the first time
      await this.sleep(60);
      await sweep();
      assert.strictEqual(send.callCount, 1);
      await this.sleep(180);
      // Two schedulers find it: one sends the message
      const read = async () => (await stored(action.uuid)).forUpdate();
      await Promise.all((await Promise.all([read(), read(), read()])).map(copy => service["relaunchQueued"](copy)));
      assert.strictEqual(send.callCount, 2);
      assert.strictEqual((await stored(action.uuid)).__relaunches, 2);
      assert.deepStrictEqual(logs.splice(0), [
        `WARN The action ${action.uuid} is still queued: its message is sent again (2)`
      ]);
      // The two messages launch it once
      await this.consumeAll(service);
      assert.deepStrictEqual(launches, [action.uuid]);
      assert.strictEqual((await stored(action.uuid)).__relaunchAt, 0);
      send.resetHistory();

      // A scheduler stopped after it took a scheduled action: the action has no secret yet
      const scheduled = new AsyncWebdaAction("fake", "scheduled");
      await service.scheduleAction(scheduled, Date.now() - 60000);
      assert.strictEqual(await service["claimScheduled"](scheduled), true);
      // The same for a cron tick whose action was created
      const launch = stub(service, "launchAction").rejects(new Error("stopped"));
      const cron = new CronDefinition("* * * * *", {}, "fake", "cron1", "", "Fake.Cron1");
      await service.getCronExecutor(cron)({ date: new Date(60000) });
      launch.restore();
      logs.length = 0;
      await sweep();
      assert.deepStrictEqual(sent(), []);
      await this.sleep(130);
      await sweep();
      const messages = sent().sort((a, b) => a.type.localeCompare(b.type));
      assert.deepStrictEqual(
        messages.map(({ uuid, type }) => ({ uuid, type })),
        [
          { uuid: `cron-${CronService.getExportId(cron)}-60`, type: "AsyncOperationAction" },
          { uuid: scheduled.uuid, type: "AsyncWebdaAction" }
        ]
      );
      for (const message of messages) {
        const job = await stored(message.uuid);
        assert.strictEqual(job.isJobSecret(message.__secretKey), true);
        assert.strictEqual(job.type, message.type);
        assert.strictEqual(job.__attempts, 0);
        assert.strictEqual(job.__lastJobTime, 0);
        assert.ok(job.__launch);
      }
      await this.consumeAll(service);
      assert.strictEqual(launches.length, 3);
      send.resetHistory();
      logs.length = 0;

      // A worker started the action since the scheduler read it, or it was deleted: no message
      const started = new AsyncWebdaAction("fake", "scheduled");
      await service.launchAction(started);
      const deleted = new AsyncWebdaAction("fake", "scheduled");
      await service.launchAction(deleted);
      send.resetHistory();
      const copies = [(await stored(started.uuid)).forUpdate(), (await stored(deleted.uuid)).forUpdate()];
      await this.consumeAll(service);
      await deleted.getRepository().delete(deleted.uuid);
      await Promise.all(copies.map(copy => service["relaunchQueued"](copy)));
      assert.deepStrictEqual(sent(), []);
      assert.deepStrictEqual(logs, []);

      // A store or a queue that fails is reported, and the next delay tries again
      const failing = new AsyncWebdaAction("fake", "scheduled");
      await service.launchAction(failing);
      send.resetHistory();
      const repository = failing.getRepository();
      const patch = stub(repository, "patch").rejects(new Error("store down"));
      try {
        await service["relaunchQueued"]((await stored(failing.uuid)).forUpdate());
      } finally {
        patch.restore();
      }
      send.rejects(new Error("queue down"));
      await service["relaunchQueued"]((await stored(failing.uuid)).forUpdate());
      assert.deepStrictEqual(logs.splice(0), [
        `ERROR Cannot send again the message of the queued action ${failing.uuid}`,
        `WARN The action ${failing.uuid} is still queued: its message is sent again (1)`,
        `ERROR Cannot send again the message of the queued action ${failing.uuid}`
      ]);
      assert.strictEqual((await stored(failing.uuid)).__relaunches, 1);

      // Disabled
      send.resetHistory();
      send.callThrough();
      parameters.relaunchDelay = 0;
      await repository.patch(failing.uuid, { __relaunchAt: 1 } as any);
      await sweep();
      assert.deepStrictEqual(sent(), []);
      // A day at most between two messages
      parameters.relaunchDelay = 3600000;
      const next = service["queuedFields"](30).__relaunchAt - Date.now();
      assert.ok(next > 86399000 && next <= 86400000, `${next}ms`);
    } finally {
      parameters.relaunchDelay = relaunchDelay;
      send.restore();
      log.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async theSchedulerLaunchesEveryDueActionAFewAtATime() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    let running = 0;
    let most = 0;
    const launched = new Set<string>();
    const launch = stub(service as any, "launchScheduled").callsFake(async (action: any) => {
      most = Math.max(most, ++running);
      await this.sleep(1);
      launched.add(action.uuid);
      running--;
    });
    try {
      // More than a page of the store
      const actions = Array.from({ length: 1005 }, () => new AsyncWebdaAction("fake", "scheduled"));
      for (const action of actions) await service.scheduleAction(action, Date.now() - 60000);
      // A scheduled operation has another model
      const operation = new AsyncOperationAction("Fake.Cron1", new OperationContext());
      await service.scheduleAction(operation, Date.now() - 60000);
      const later = new AsyncWebdaAction("fake", "scheduled");
      await service.scheduleAction(later, Date.now() + 3600000);
      await service["launchDue"](Date.now());
      assert.strictEqual(launched.size, 1006);
      assert.ok(launched.has(operation.uuid));
      assert.ok(!launched.has(later.uuid));
      assert.strictEqual(launch.callCount, 1006);
      assert.strictEqual(most, 10);
    } finally {
      launch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async theSchedulerLaunchesAPageBeforeItReadsTheNext() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const launched = new Set<string>();
    let attempts = 0;
    let down = false;
    const launch = stub(service, "launchAction").callsFake(async (action: any) => {
      attempts++;
      if (down) throw new Error("queue down");
      launched.add(action.uuid);
      return action;
    });
    const logs: string[] = [];
    const log = stub(service, "log").callsFake((level: any, ...args: any[]) => {
      if (level === "ERROR") logs.push(args[0]);
    });
    // Actions read and not launched yet
    let read = 0;
    let held = 0;
    const iterate = AsyncWebdaAction.iterate;
    const query = stub(AsyncWebdaAction, "iterate").callsFake(async function* counted(...args: any[]) {
      for await (const action of iterate.apply(AsyncWebdaAction, args as any)) {
        read++;
        held = Math.max(held, read - attempts);
        yield action;
      }
    } as any);
    try {
      // The test before leaves more actions than beforeEach reads
      for await (const action of AsyncAction.iterate("")) await action.delete();
      const actions = Array.from({ length: 350 }, () => new AsyncWebdaAction("fake", "scheduled"));
      for (const action of actions) await service.scheduleAction(action, Date.now() - 60000);
      await service["launchDue"](Date.now());
      // Every action in one tick, although a launch takes its action out of the pages that are left to read
      assert.strictEqual(launched.size, 350);
      assert.strictEqual(attempts, 350);
      assert.strictEqual((await AsyncWebdaAction.query("status = 'SCHEDULED'")).results.length, 0);
      // A page is launched before the next one is read: a tick does not hold every due action
      assert.strictEqual(held, 100);

      // Actions that cannot be launched stay scheduled, and are not tried again and again in the same tick
      down = true;
      attempts = 0;
      const failing = Array.from({ length: 120 }, () => new AsyncWebdaAction("fake", "scheduled"));
      for (const action of failing) await service.scheduleAction(action, Date.now() - 60000);
      await service["launchDue"](Date.now());
      assert.strictEqual(attempts, 120);
      assert.strictEqual(logs.length, 120);
      assert.strictEqual((await AsyncWebdaAction.query("status = 'SCHEDULED' LIMIT 1000")).results.length, 120);
    } finally {
      query.restore();
      log.restore();
      launch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async theSchedulerLaunchesTheActionsOfTheApplication() {
    const fakeService = new FakeService("fake", new ServiceParameters());
    this.registerService(fakeService).resolve();
    const service = this.getValidService();
    const attempts: string[] = [];
    let down = true;
    const launch = stub(service, "launchAction").callsFake(async (action: any) => {
      attempts.push(action.uuid);
      if (down) throw new Error("queue down");
      return action;
    });
    const log = stub(service, "log");
    try {
      // An action of the application: neither a service method nor an operation
      const custom = new AsyncAction();
      await service.scheduleAction(custom, Date.now() - 60000);
      const method = new AsyncWebdaAction("fake", "scheduled");
      await service.scheduleAction(method, Date.now() - 60000);
      await service["launchDue"](Date.now());
      // The store of AsyncAction also returns the actions of the models read before: they are tried once
      assert.deepStrictEqual(attempts.sort(), [custom.uuid, method.uuid].sort());
      down = false;
      attempts.length = 0;
      await service["launchDue"](Date.now());
      assert.deepStrictEqual(attempts.sort(), [custom.uuid, method.uuid].sort());
      assert.strictEqual((await AsyncAction.ref(custom.uuid).get()).status, "QUEUED");
    } finally {
      log.restore();
      launch.restore();
      delete useCore().getServices()["fake"];
    }
  }

  @test
  async theSchedulerDeletesTheEndedActionsAfterTheirRetention() {
    const service = this.getValidService();
    const parameters = service.getParameters();
    const { retention, relaunchDelay } = parameters;
    const logs: string[] = [];
    const log = stub(service, "log").callsFake((level: any, ...args: any[]) => {
      logs.push(`${level} ${args[0]}`);
    });
    const create = async (status: string, age: number, model: any = AsyncWebdaAction) => {
      const action = model === AsyncWebdaAction ? new model("fake", "scheduled") : new model();
      action.status = status;
      action._lastJobUpdate = Date.now() - age;
      await action.save();
      return action.uuid as string;
    };
    const left = async () => (await AsyncAction.query("LIMIT 1000")).results.map(action => action.uuid).sort();
    try {
      parameters.relaunchDelay = 0;
      const old = [
        await create("SUCCESS", 7200000),
        await create("ERROR", 7200000),
        await create("TIMEOUT", 7200000),
        await create("SUCCESS", 7200000, AsyncAction)
      ];
      const kept = [
        // Ended within the retention, or not ended
        await create("SUCCESS", 60000),
        await create("RUNNING", 7200000),
        await create("QUEUED", 7200000)
      ].sort();
      // Kept forever by default
      assert.strictEqual(parameters.retention, 0);
      await service["launchDue"](Date.now());
      assert.deepStrictEqual(await left(), [...old, ...kept].sort());

      parameters.retention = 3600000;
      // A store that fails is reported, and the next tick tries again
      const failing = stub(AsyncWebdaAction.prototype, "delete").rejects(new Error("store down"));
      try {
        await service["launchDue"](Date.now());
      } finally {
        failing.restore();
      }
      assert.deepStrictEqual(
        logs.sort(),
        old
          .slice(0, 3)
          .map(uuid => `ERROR Cannot delete the ended action ${uuid}`)
          .sort()
      );
      assert.deepStrictEqual(await left(), [...old.slice(0, 3), ...kept].sort());
      await service["launchDue"](Date.now());
      assert.deepStrictEqual(await left(), kept);

      // Ended without any update of its job (no runner for it, or by the application): from the time it was queued
      logs.length = 0;
      const never = new AsyncWebdaAction("fake", "scheduled");
      never.status = "ERROR";
      (never as any).__relaunchAt = Date.now() - 7200000;
      await never.save();
      const recent = new AsyncWebdaAction("fake", "scheduled");
      recent.status = "ERROR";
      (recent as any).__relaunchAt = Date.now() - 60000;
      await recent.save();
      // Queued long ago and ended within the retention
      const long = new AsyncWebdaAction("fake", "scheduled");
      long.status = "SUCCESS";
      (long as any).__relaunchAt = Date.now() - 7200000;
      long._lastJobUpdate = Date.now() - 60000;
      await long.save();
      // Started, so without a time to send its message again, and ended within the retention: not even read
      const started = new AsyncWebdaAction("fake", "scheduled");
      started.status = "SUCCESS";
      (started as any).__relaunchAt = 0;
      started._lastJobUpdate = Date.now() - 60000;
      await started.save();
      const purged = sinon.spy(service as any, "purgeEnded");
      try {
        await service["launchDue"](Date.now());
        assert.deepStrictEqual(purged.args.map(([action]) => action.uuid).sort(), [never.uuid, long.uuid].sort());
      } finally {
        purged.restore();
      }
      await started.delete();
      assert.deepStrictEqual(await left(), [...kept, recent.uuid, long.uuid].sort());

      // Deleted by another scheduler meanwhile: nothing to report
      const gone = await AsyncWebdaAction.ref(await create("SUCCESS", 7200000)).get();
      await gone.delete();
      const missing = stub(gone, "delete").rejects(new Error("not found"));
      assert.strictEqual(await service["purgeEnded"](gone), true);
      assert.deepStrictEqual(logs, []);
      // Unless the store cannot tell
      const exists = stub(gone.getRepository(), "exists").rejects(new Error("store down"));
      try {
        assert.strictEqual(await service["purgeEnded"](gone), false);
      } finally {
        exists.restore();
        missing.restore();
      }
      assert.deepStrictEqual(logs, [`ERROR Cannot delete the ended action ${gone.uuid}`]);
    } finally {
      parameters.retention = retention;
      parameters.relaunchDelay = relaunchDelay;
      log.restore();
    }
  }

  @test
  async theActionsOfAModelAreSweptWhenAnAncestorWasSweptBefore() {
    const service = this.getValidService();
    const operation = new AsyncOperationAction("Fake.Op", {} as any);
    operation.status = "SCHEDULED";
    await operation.save();
    const method = new AsyncWebdaAction("fake", "scheduled");
    method.status = "SCHEDULED";
    await method.save();
    const sweep = async (model: any, skip: any[]) => {
      const handled: string[] = [];
      await service["sweep"](model, "status = 'SCHEDULED'", skip, async action => {
        handled.push(action.uuid);
        return false;
      });
      return handled.sort();
    };
    // `asyncActionModel` set to an ancestor of the model of the operations: its store may not hold them
    assert.deepStrictEqual(await sweep(AsyncOperationAction, [AsyncAction]), [operation.uuid]);
    assert.deepStrictEqual(await sweep(AsyncOperationAction, [AsyncOperationAction]), [operation.uuid]);
    // The actions of the models read before are still skipped in the store of an ancestor
    assert.deepStrictEqual(await sweep(AsyncAction, [AsyncWebdaAction]), [operation.uuid]);
    assert.deepStrictEqual(await sweep(AsyncAction, [AsyncWebdaAction, AsyncOperationAction]), []);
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
    // As the route gives it
    context.getParameters().schedule = String(Date.now() + 86400000);
    await service.launchOperation(context);
    // Without a value the operation is launched now
    const queued = await this.newContext({ id: "my-id" });
    await queued.newSession();
    queued.getSession<any>().role = "hr";
    queued.setParameters({ operationId: "User.Revoke", schedule: "" });
    await service.launchOperation(queued);
    assert.strictEqual(JSON.parse(queued.getOutput()).status, "QUEUED");
    // Not a timestamp: it would be stored as is and never launched
    for (const schedule of ["tomorrow", "1e400", "-5", "12.5", NaN, -1, Infinity, {}]) {
      context.getParameters().schedule = schedule;
      await assert.rejects(() => service.launchOperation(context), /schedule must be a timestamp/);
    }
    // Not further than the session of the caller is remembered
    context.getParameters().schedule = Date.now() + 31 * 86400000;
    await assert.rejects(() => service.launchOperation(context), /schedule must be within 2592000000ms/);
    // A service created without the defaults of its schema has the same limit
    service.getParameters().maxScheduleDelay = undefined;
    await assert.rejects(() => service.launchOperation(context), /schedule must be within 2592000000ms/);
    service.getParameters().maxScheduleDelay = 3600000;
    context.getParameters().schedule = Date.now() + 86400000;
    await assert.rejects(() => service.launchOperation(context), /schedule must be within 3600000ms/);
    context.getParameters().schedule = Date.now() + 60000;
    await service.launchOperation(context);
    await assert.rejects(
      () => service.scheduleAction(new AsyncWebdaAction("fake", "schedule"), NaN),
      /scheduled at a timestamp/
    );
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
      // The freshness is the one of `maxMfaAge`: refused as a call of the operation is
      await assert.rejects(() => launch("Remote.Extra"), WebdaError.Unauthorized);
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
