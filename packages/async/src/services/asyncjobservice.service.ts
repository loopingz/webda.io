import {
  callOperation,
  canCallOperation,
  Command,
  getOperationRefusal,
  isOperationCallEnabled,
  CronDefinition,
  CronService,
  excerpt,
  listFullOperations,
  OperationContext,
  OperationDefinition,
  Queue,
  registerOperation,
  registerSchema,
  RequestFilter,
  Service,
  ServiceParameters,
  SimpleOperationContext,
  checkInputRead,
  useApplication,
  useCore,
  useDynamicService,
  useModelInPlaceOf,
  useParameters,
  useSystem,
  validateSchema,
  ValidationError,
  waitCoreEvent,
  WebContext,
  WebdaError
} from "@webda/core";
import type { ModelClass } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import {
  CancelableLoopPromise,
  CancelablePromise,
  settledWithin,
  Duration,
  FileUtils,
  getUuid,
  JSONUtils,
  sleep,
  Throttler
} from "@webda/utils";
import { WorkerLogLevel } from "@webda/workout";
import axios, { AxiosResponse } from "axios";
import { JSONSchema7 } from "json-schema";
import { schedule as crontabSchedule } from "node-cron";
import {
  getStoredContext,
  AsyncAction,
  AsyncActionQueueItem,
  AsyncOperationAction,
  AsyncWebdaAction,
  checkActionUser,
  getActionOperationContext,
  getJobSignature
} from "../asyncaction.model.js";
import { Runner } from "./runner.service.js";
import { ServiceRunner, ServiceRunnerParameters } from "./servicerunner.service.js";

/**
 * Version of the operations file whose entries have the access rules of their operation
 *
 * `OPERATIONS_FORMAT` of `@webda/compiler`, change both.
 */
const OPERATIONS_FORMAT = 2;

/**
 * Whether an access rule of an operations file has a value the checks of an operation understand, by rule
 *
 * A wrong value is not a detail: the checks take an empty permission for no permission at all.
 */
const ACCESS_RULES: { [rule: string]: (value: any) => boolean } = {
  permission: value => typeof value === "string" && value.trim() !== "" && !!new WebdaQL.QueryValidator(value),
  hidden: value => typeof value === "boolean",
  maxMfaAge: value => ["string", "number"].includes(typeof value) && new Duration(value).toSeconds() >= 0,
  featureFlag: value => value === true || (typeof value === "string" && value.trim() !== ""),
  rest: isTransportHint,
  graphql: isTransportHint,
  grpc: isTransportHint,
  mcp: isTransportHint
};

/**
 * Whether a value is a transport option of an operation
 * @param value - the value
 * @returns true for `false`, or the hints of the transport
 */
function isTransportHint(value: any): boolean {
  return value === false || (typeof value === "object" && value !== null && !Array.isArray(value));
}

/**
 * What a proxy takes from its entry in the operations file, with the {@link ACCESS_RULES}
 *
 * The rest of an operation definition is set by the application that loads the file, or computed by the core.
 */
const PROXY_KEYS = ["input", "output", "summary", "description", "tags", "deprecated", ...Object.keys(ACCESS_RULES)];

/**
 * Whether an object has a key of its own: every object has a `constructor`
 * @param object - the object
 * @param key - the key
 * @returns true when the key is not inherited
 */
function hasOwn(object: object | undefined, key: string): boolean {
  return object !== undefined && Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * The access rules of an operations file entry that cannot be applied
 * @param entry - the entry
 * @returns the names of the rules
 */
function invalidRules(entry: any): string[] {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return ["entry"];
  // Nothing checks it: who wrote it meant `permission`
  if ("permissionQuery" in entry) return ["permissionQuery"];
  return Object.keys(ACCESS_RULES).filter(rule => {
    if (!(rule in entry)) return false;
    try {
      return !ACCESS_RULES[rule](entry[rule]);
    } catch {
      return true;
    }
  });
}

/**
 * Tells whether a value has all the information of a job
 * @param info - what was received
 * @returns true when it does
 */
function isJobInfo(info: any): info is JobInfo {
  return ["JOB_ORCHESTRATOR", "JOB_ID", "JOB_SECRET_KEY", "JOB_HOOK"].every(
    key => typeof info?.[key] === "string" && info[key] !== ""
  );
}

/**
 * Times a job is handed over to its runner before it ends in error
 */
const MAX_LAUNCH_ATTEMPTS = 5;

/**
 * Milliseconds after which a worker that did not finish to hand a job over is considered lost
 */
const HANDOVER_TIMEOUT = 300_000;

/**
 * Actions that a scheduler launches at the same time
 */
const SCHEDULER_CONCURRENCY = 10;
/**
 * Actions the scheduler reads before it launches them: what a tick keeps in memory
 */
const SCHEDULER_PAGE = 100;
/**
 * Status of an action that will not change anymore
 */
const ENDED_STATUS = ["SUCCESS", "ERROR", "TIMEOUT"];

/**
 * Longest delay (ms) between two messages of an action that stays queued: a day
 */
const MAX_RELAUNCH_DELAY = 86400 * 1000;

/**
 * Heartbeats that can be missed, or lost in the difference between the clocks of two machines
 */
const MIN_HEARTBEATS = 3;

/**
 * Error of a job that stopped with its worker
 */
const WORKER_LOST_ERROR = "The worker stopped before the end of the job";

/**
 * Error of a job no runner could launch, the cause is in the logs of the worker
 */
const LAUNCH_ERROR = "The job could not be launched";

/**
 * How far ahead (ms) a caller schedules an operation when `maxScheduleDelay` is not set: 30 days
 */
const DEFAULT_MAX_SCHEDULE_DELAY = 30 * 86400 * 1000;

/**
 * Represent a Job information as you will find in env
 */
export interface JobInfo {
  /**
   * Job ID
   */
  JOB_ID: string;
  /**
   * Job secret key
   */
  JOB_SECRET_KEY: string;
  /**
   * Job hook
   */
  JOB_HOOK: string;
  /**
   * Job orchestrator
   */
  JOB_ORCHESTRATOR: string;
}

/**
 * The job information read from the environment of the process: who started it chose the hook, not a caller
 */
const processJobs = new WeakSet<JobInfo>();

/**
 * Configuration parameters for AsyncJobService
 * @inheritdoc
 */
export class AsyncJobServiceParameters extends ServiceParameters {
  /**
   * If set runner will be called without queue
   *
   * @default false
   */
  localLaunch?: boolean;
  /**
   * Queue to post execution to
   * @default "AsyncActionsQueue"
   */
  queue!: string;
  /**
   * URL to expose job status report hook
   *
   * @default "/async"
   */
  url!: string;
  /**
   * Fallback on first runner if none match
   * @default false
   */
  fallbackOnFirst!: boolean;
  /**
   * Runners to use
   * @default []
   */
  runners!: string[];
  /**
   * Limit the maximum number of jobs running in //
   */
  concurrencyLimit?: number;
  /**
   * Define if we should only use an http hook and not rely on store for AsyncOperation
   *
   * @default false
   */
  onlyHttpHook!: boolean;
  /**
   * Status hook of another application whose jobs this one runs when it is called with them, as a Lambda function is:
   * `https://api.example.com/async/status`
   *
   * The jobs that report to the store or to the hook of this service do not need it, any other hook is refused
   */
  remoteHook?: string;
  /**
   * Include Cron annotation to launch them as AsyncOperationAction
   *
   * @default true
   */
  includeCron!: boolean;
  /**
   * Include the scheduler system in the worker
   */
  includeSchedulerInWorker?: boolean;

  /**
   * Schedule action resolution
   *
   * If set to 1000ms, you can schedule action per second
   * by default it resolve per minute
   *
   * @default 60000
   */
  schedulerResolution!: number;

  /**
   * Milliseconds after which the scheduler sends again the message of an action that is still `QUEUED`
   *
   * The message of a queued action is lost when its launcher stops before it sends it, or when the queue drops it:
   * nothing else would launch the action. A worker launches an action once whatever the number of its messages,
   * so a message that was only waiting in the queue is not launched twice: keep the delay above the time a message
   * usually waits, or the queue gets messages for nothing. The delay doubles each time for an action, up to a day.
   * 0 to never send a message again.
   *
   * @default 600000
   */
  relaunchDelay!: number;

  /**
   * Milliseconds the scheduler keeps an action that ended (`SUCCESS`, `ERROR` or `TIMEOUT`), counted from its last
   * status report, before it deletes it
   *
   * Each cron tick and each launch writes an action, and nothing else removes them. 0 keeps them forever: delete
   * them yourself, or with an expiration of your store.
   *
   * @default 0
   */
  retention?: number;

  /**
   * How far ahead (ms) a caller may schedule an operation with `?schedule=`
   *
   * A scheduled operation runs with the session of its caller, checked again when it runs: keep it under the time
   * the session manager remembers a session that was ended (its `maxLifetime`, 30 days by default).
   *
   * @default 2592000000
   */
  maxScheduleDelay?: number;

  /**
   * Milliseconds between two heartbeats of a job that runs in the worker, as with the `ServiceRunner`
   *
   * @default 60000
   */
  heartbeatInterval!: number;

  /**
   * Milliseconds without a heartbeat after which the worker of a job is considered lost
   *
   * At least 3 times the `heartbeatInterval`. What is above the interval is the difference accepted between the clocks of
   * the workers.
   *
   * @default 300000
   */
  heartbeatTimeout!: number;

  /**
   * Limit the number of lines of logs available for an async action
   *
   * If you need to store large amount of logs then you should use the CloudWatchLogger or similar logger
   *
   * @default 500
   */
  logsLimit!: number;

  /**
   * Model to use when launching async action
   *
   * @default "Webda/AsyncWebdaAction"
   */
  asyncActionModel!: string;

  /**
   * Model to use when launching async operation
   *
   * @default "Webda/AsyncOperationAction"
   */
  asyncOperationModel!: string;
  /**
   * JSON file of the operations that can be launched as jobs
   *
   * `.webda/operations.json`, generated by `webdac build`, of this application or of the one running the jobs
   */
  asyncOperationDefinition?: string;
}

/**
 * AsyncService allows you to launch jobs and report status
 *
 * Whoever can write in its queue is trusted: a message runs a stored action again, with the rights of this action
 *
 * @WebdaModda
 */
export default class AsyncJobService<T extends AsyncJobServiceParameters = AsyncJobServiceParameters>
  extends Service<T>
  implements RequestFilter<WebContext>
{
  /**
   * Queue for execution
   */
  protected queue?: Queue<AsyncActionQueueItem>;

  /**
   * Runner to use
   */
  protected runners!: Runner[];
  /**
   * `X-Job-Time` of the last request signed by this process
   */
  protected lastJobTime: number = 0;
  /**
   * Model to use when launching action
   */
  model!: (new (serviceName?: string, method?: string, ...args: any[]) => AsyncWebdaAction) &
    ModelClass<AsyncWebdaAction>;
  /**
   * Model to use when launching operation
   */
  operationModel?: new (
    operationId: string,
    context: OperationContext,
    logLevel?: WorkerLogLevel
  ) => AsyncOperationAction;
  /**
   * Operations definition
   */
  protected operations!: {
    format?: number;
    application: { name: string; version: string };
    operations: { [key: string]: { id: string; input: string; output?: string; permission?: string } };
    schemas: { [key: string]: JSONSchema7 };
  };
  /**
   * Validator of sessions
   */
  protected operationsQueries: { [key: string]: WebdaQL.QueryValidator } = {};

  /**
   * Get the configured model of the actions running an operation
   * @returns the model
   */
  protected getOperationModel(): any {
    return useModelInPlaceOf<any>(this.parameters.asyncOperationModel, AsyncOperationAction);
  }

  /**
   * Find a job by id, whatever its model: a service method, an operation or an action of the application
   * @param uuid - the job id
   * @returns the reference of the job, undefined when there is none
   */
  protected async findJob(uuid: string): Promise<any> {
    // The configured models first: they may have a store of their own
    for (const model of [this.model, this.operationModel as any, AsyncAction]) {
      const ref = model?.ref(uuid);
      if (await ref?.exists()) return ref;
    }
    return undefined;
  }

  /**
   * Resolve operation
   * @inheritdoc
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ heartbeatInterval, heartbeatTimeout }) => {
      if (!(heartbeatInterval > 0 && heartbeatTimeout >= MIN_HEARTBEATS * heartbeatInterval)) {
        throw new Error(`"heartbeatTimeout" must be at least ${MIN_HEARTBEATS} times "heartbeatInterval"`);
      }
    });
    this.model = useModelInPlaceOf<any>(this.parameters.asyncActionModel, AsyncWebdaAction);
    const queue = this.parameters.queue;
    this.queue = queue ? useDynamicService<Queue<AsyncActionQueueItem>>(queue) : undefined;
    this.parameters.with(({ localLaunch }) => {
      if (!this.queue && !localLaunch) {
        throw new Error(`AsyncService requires a valid queue. '${queue}' is invalid`);
      }
    });
    this.parameters.with(({ runners }) => {
      this.runners = runners
        .map(n => {
          const res = useDynamicService<Runner>(n);
          if (res === undefined) {
            this.log("WARN", `Runner ${n} does not exist`);
          }
          return res;
        })
        .filter((r): r is Runner => r !== undefined);
      for (const runner of this.runners) {
        if (runner.runsInWorker === Runner.prototype.runsInWorker) {
          this.log(
            "WARN",
            `The runner ${runner.getName()} does not define runsInWorker(): its jobs are considered to outlive the worker`
          );
        }
      }
    });

    // Add route for operations launch
    if (this.parameters.asyncOperationDefinition) {
      this.log("INFO", "Loading operations", this.parameters.asyncOperationDefinition);
      this.addRoute(`${this.parameters.url}{?full?}`, ["GET"], this.listOperations);
      this.addRoute(`${this.parameters.url}/{operationId}{?schedule?}`, ["PUT"], this.launchOperation);
      this.operationModel = this.getOperationModel();
      this.registerOperations(FileUtils.load(this.parameters.asyncOperationDefinition));
    }

    // This is internal job reporting so no need to document the api
    this.addRoute(`${this.parameters.url}/status`, ["POST"], this.statusHook, {
      hidden: true
    });
    return this;
  }

  /**
   * The entry of an operation another application implements, closed when its access rules are not known
   *
   * The rules of the entry are all there is to check a caller with. Without them only the system may call the operation.
   * @param id - the operation id
   * @param entry - the entry of the operations file
   * @param format - the version of the file
   * @returns the entry to register
   */
  protected getProxyDefinition(id: string, entry: any, format: number | undefined): any {
    const invalid = invalidRules(entry);
    const definition = Object.fromEntries(
      Object.entries(entry ?? {}).filter(([key, value]) => PROXY_KEYS.includes(key) && value !== undefined)
    );
    if (format === OPERATIONS_FORMAT && !invalid.length) return definition;
    this.log(
      "WARN",
      `Operation ${id} is only available to the system:`,
      invalid.length
        ? `invalid ${invalid.join(", ")} in the operations file`
        : `the operations file does not have "format": ${OPERATIONS_FORMAT}, it may miss the access rules. ` +
            "Build the application that exports it again"
    );
    return { ...definition, hidden: true, permission: "FALSE" };
  }

  /**
   * Register new operations
   * @param operations - the operations definition
   */
  registerOperations(operations: typeof this.operations) {
    this.operations ??= {
      application: operations.application || { name: "Unknown", version: "0.0.0" },
      operations: {},
      schemas: {}
    };
    // Register all schemas
    const app = useApplication();
    Object.keys(operations?.schemas || {}).forEach(key => {
      this.operations.schemas[key] = operations.schemas[key];
      // A schema the application already has is kept
      if (!app.getSchema(key)) {
        app.getSchemas()[key] = operations.schemas[key];
        registerSchema(key, operations.schemas[key]);
      }
    });
    // Register all operations now
    const existing = listFullOperations();
    Object.keys(operations?.operations || {}).forEach(key => {
      // An operation the application implements keeps its implementation: it is the one a runner calls.
      // It is still launched asynchronously through the launch route
      if (hasOwn(existing, key) && existing[key].service !== this.getName()) {
        this.operations.operations[key] = operations.operations[key];
        return;
      }
      const definition = this.getProxyDefinition(key, operations.operations[key], operations.format);
      registerOperation(key, {
        ...definition,
        method: "callOperation",
        service: this.getName()
      });
      this.operations.operations[key] = { id: key, ...definition };
    });
  }

  /**
   * Allow job status report url
   * @param context - the web context
   * @returns true if the request is a job status report
   */
  async checkRequest(context: WebContext): Promise<boolean> {
    const url = context.getHttpContext().getRelativeUri();
    // Only for status endpoint - operations endpoint should still be authorized by something else
    if (url === `${this.parameters.url}/status`) {
      // Allow status url to be called without other mechanism
      const httpContext = context.getHttpContext();
      return ["X-Job-Id", "X-Job-Time", "X-Job-Hash"].every(v => httpContext.getUniqueHeader(v) !== undefined);
    }
    return false;
  }

  /**
   * Status hook for job report
   *
   * Only updates specific fields: status, errorMessage, statusDetails, results, logs (appending)
   * @param context - the web context
   */
  protected async statusHook(context: WebContext) {
    const jobId = context.getHttpContext().getUniqueHeader("X-Job-Id");
    // An unknown job answers like a wrong signature: the route does not tell which jobs exist
    const job = jobId ? await this.findJob(jobId) : undefined;
    if (!job) {
      throw new WebdaError.Forbidden("Invalid Job HMAC");
    }
    await (await job.get()).statusAction(context);
  }

  /**
   * Worker
   *
   * This will launch actions based on defined runners
   * @returns a cancelable promise
   */
  @Command("async worker", { description: "Launch the async actions worker" })
  worker(): CancelablePromise<void> {
    if (this.runners.length === 0) {
      throw new Error(`AsyncJobService.worker requires runners`);
    }
    const p: CancelablePromise[] = [this.queue!.consume(this.handleEvent.bind(this))];
    if (this.parameters.includeSchedulerInWorker) {
      p.push(this.scheduler());
    }
    // Return a cancelable promise for both worker and scheduler
    return new CancelablePromise(
      (resolve, reject) => {
        Promise.all(p).then(() => resolve(), reject);
      },
      async () => {
        this.log("INFO", "Worker stopped");
        await Promise.all(p.map(pi => (pi.cancel ? pi.cancel() : "")));
      }
    );
  }

  /**
   * Handle one event from the queue and launch the job
   *
   * The message is acknowledged once the job was handed over to its runner, or will never be: the queue can deliver it
   * twice, the job is only launched once.
   * @param event - the queue item
   * @returns the job promise if any
   * @throws when the queue has to deliver the message again
   */
  protected async handleEvent(event: AsyncActionQueueItem): Promise<void> {
    // Acknowledge events of deleted actions, throwing would leave the message in the queue forever
    const action: AsyncAction | undefined = await (await this.findJob(event.uuid))?.get();
    if (!action) {
      this.log("ERROR", `Action ${event.uuid} not found, skipping event`);
      return;
    }
    // eslint-disable-next-line webda/no-critical-read -- the secret a queue message carries, to prove it comes from the launch
    if (!action.isJobSecret(event.__secretKey)) {
      this.log("ERROR", `The message of the action ${event.uuid} does not have its secret, skipping event`);
      return;
    }
    let selectedRunner: Runner | undefined;
    // Take first to acknowledge the job
    for (const runner of this.runners) {
      if (runner.handleType(event.type)) {
        selectedRunner = runner;
        break;
      }
    }
    // Fallback if needed
    if (selectedRunner === undefined && this.parameters.fallbackOnFirst) {
      selectedRunner = this.runners[0];
    }
    const message = event.relaunch ?? 0;
    if (action.status !== "QUEUED" && !(await this.canLaunchAgain(action, selectedRunner, message))) {
      return;
    }
    if (selectedRunner === undefined) {
      this.log("ERROR", `Cannot find a runner for action ${event.uuid}`);
      await action.patch({
        status: "ERROR",
        errorMessage: `No runner found for the job`
      });
      return;
    }
    const attempts = (action.__attempts ?? 0) + 1;
    if (attempts > MAX_LAUNCH_ATTEMPTS) {
      await action.patch({ status: "ERROR", errorMessage: LAUNCH_ERROR });
      return;
    }
    this.log("INFO", `Starting action ${event.uuid}`);
    // Only one of the workers that received the message passes: the launch changes the field
    const field = action.status === "STARTING" ? "__attempts" : "status";
    const repository = action.getRepository();
    const expected = action[field];
    const claim = {
      status: "STARTING",
      _lastJobUpdate: Date.now(),
      __attempts: attempts,
      __launch: getUuid(),
      __inWorker: selectedRunner.runsInWorker(),
      __message: message,
      // A scheduler that was about to send the message again does not
      __relaunchAt: 0
    };
    action.load(claim as any);
    await repository.patch(action.uuid, claim as any, field as any, expected as any);
    let job: any;
    try {
      job = await selectedRunner.launchAction(action, this.getJobInfo(action));
    } catch (err) {
      return this.failLaunch(action, err);
    }
    const stopHeartbeat = job?.promise ? this.startHeartbeat(action) : undefined;
    // It can fail before it is awaited
    job?.promise?.catch(() => {});
    try {
      // Some runners have nothing to say of the job, a LambdaCaller for example
      await repository.patch(
        action.uuid,
        { job: job ?? {}, ...(job?.promise ? { __inWorker: true } : {}) } as any,
        "__launch" as any,
        action.__launch as any
      );
    } catch (err) {
      this.log("WARN", `Cannot save the job of the action ${event.uuid}`, err);
    }
    try {
      await job?.promise;
    } catch (err) {
      return await this.failLaunch(action, err);
    } finally {
      await stopHeartbeat?.();
    }
    if (job?.promise) {
      await this.clearLostError(action.uuid);
    }
  }

  /**
   * Remove the error another worker set on a job that was only late, and has succeeded since
   * @param uuid - the job
   */
  protected async clearLostError(uuid: string): Promise<void> {
    try {
      const ended = await (await this.findJob(uuid))?.get();
      if (ended?.status === "SUCCESS") await ended.clearError();
    } catch (err) {
      this.log("WARN", `Cannot remove the error of the action ${uuid}`, err);
    }
  }

  /**
   * Decide what to do with the message of a job that was already launched
   *
   * A job that runs in its worker stops with it, and its message is all that is left to end it. The other jobs outlive the
   * worker: they are left alone. The message the scheduler sent again for an action that was only waiting is another
   * message than the one that launched the job: it is acknowledged while the job is in progress, as the first one is
   * still there to end it.
   * @param action - the job
   * @param runner - the runner of this type of job
   * @param message - `relaunch` of the message
   * @returns true to launch the job, false to acknowledge the message
   * @throws when the queue has to deliver the message again
   */
  protected async canLaunchAgain(action: AsyncAction, runner?: Runner, message: number = 0): Promise<boolean> {
    // A former version did not store it
    const inWorker = action.__inWorker ?? runner?.runsInWorker() ?? false;
    const starting = action.status === "STARTING" && (inWorker || !action.job);
    if (!starting && !(action.status === "RUNNING" && inWorker)) {
      this.log("INFO", `Action ${action.uuid} was already launched, skipping event`);
      return false;
    }
    const timeout = inWorker ? this.parameters.heartbeatTimeout : HANDOVER_TIMEOUT;
    if (Date.now() - (action._lastJobUpdate || 0) < timeout) {
      if ((action.__message ?? 0) !== message) {
        this.log("INFO", `Action ${action.uuid} is in progress, launched by another message: skipping event`);
        return false;
      }
      throw new WebdaError.Conflict(`Action ${action.uuid} is in progress in another worker`);
    }
    const repository = action.getRepository();
    if (!starting) {
      // A heartbeat, or the end of the job, in the meantime makes it fail
      const field = action._lastJobUpdate ? "_lastJobUpdate" : "status";
      await repository.patch(
        action.uuid,
        { status: "ERROR", errorMessage: WORKER_LOST_ERROR, _lastJobUpdate: Date.now() } as any,
        field as any,
        action[field] as any
      );
      this.log("ERROR", `Action ${action.uuid} has no heartbeat anymore, its worker stopped`);
      return false;
    }
    if (action.__attempts === undefined) {
      // Launched by a former version: without a field that each launch changes, several workers could launch it now
      await repository.patch(
        action.uuid,
        { status: "QUEUED", ...this.queuedFields() } as any,
        "status" as any,
        "STARTING" as any
      );
      throw new WebdaError.Conflict(`Action ${action.uuid} is queued again`);
    }
    return true;
  }

  /**
   * Queue again a job that did not start, or end it in error after the last attempt
   * @param action - the job, as it was launched
   * @param err - why it did not start
   * @throws when the queue has to deliver the message again
   */
  protected async failLaunch(action: AsyncAction, err: unknown): Promise<void> {
    const attempts = action.__attempts!;
    this.log("ERROR", `Cannot launch the action ${action.uuid}, attempt ${attempts} of ${MAX_LAUNCH_ATTEMPTS}`, err);
    const current = await (await this.findJob(action.uuid))?.get();
    if (current?.status !== "STARTING" || current.__launch !== action.__launch) {
      // The answer of the runner was lost, but the job has started
      if (!action.__inWorker && current?.__launch === action.__launch) return;
      throw err;
    }
    const retry = attempts < MAX_LAUNCH_ATTEMPTS && !this.parameters.localLaunch;
    const update = retry
      ? { status: "QUEUED", ...this.queuedFields() }
      : { status: "ERROR", errorMessage: LAUNCH_ERROR };
    await action.getRepository().patch(action.uuid, update as any, "status" as any, "STARTING" as any);
    if (retry) throw err;
  }

  /**
   * Tell the other workers that a job still runs in this one
   * @param action - the job
   * @returns a function to call at the end of the job
   */
  protected startHeartbeat(action: AsyncAction): () => Promise<void> {
    const repository = action.getRepository();
    let beat: Promise<void> | undefined;
    const timer = setInterval(() => {
      // The store is slower than the interval
      if (beat) return;
      beat = repository
        .patch(action.uuid, { _lastJobUpdate: Date.now() } as any, "__launch" as any, action.__launch as any)
        .catch(err => this.log("WARN", `Cannot save the heartbeat of the action ${action.uuid}`, err))
        .finally(() => (beat = undefined));
    }, this.parameters.heartbeatInterval);
    return async () => {
      clearInterval(timer);
      await beat;
    };
  }

  /**
   * Absolute url of the status hook remote runners POST their reports to
   *
   * It is this service status route: its request filter lets the job headers through
   * and the HMAC is then verified by the action
   * @returns the hook url
   */
  getHookUrl(): string {
    return `${useParameters()?.apiUrl ?? ""}${this.parameters.url}/status`;
  }

  /**
   * Get the job info
   * @param action - the action
   * @returns the job information
   */
  getJobInfo(action: AsyncAction): JobInfo {
    return {
      // eslint-disable-next-line webda/no-critical-read -- the runner signs its reports with the secret of its job
      JOB_SECRET_KEY: action.__secretKey,
      JOB_ID: action.uuid,
      JOB_HOOK: this.parameters.onlyHttpHook || !action.isInternal() ? this.getHookUrl() : "store",
      JOB_ORCHESTRATOR: this.getName()
    };
  }

  /**
   * List available operations through this service
   * @param context - the web context
   */
  async listOperations(context: WebContext<void, { full?: boolean }>): Promise<void> {
    const filtered: typeof this.operations = JSONUtils.duplicate(this.operations);
    // Filter operations the caller may not call (session permission and authorizers, in probe mode)
    const keys = Object.keys(filtered.operations);
    const allowed = await Promise.all(
      keys.map(async key => this.getLaunchable(key) !== undefined && (await canCallOperation(context, key)))
    );
    keys.filter((_key, i) => !allowed[i]).forEach(key => delete filtered.operations[key]);

    // Remove permission definition
    Object.values(filtered.operations)
      .filter(def => def.permission)
      .forEach(def => delete def.permission);
    if (!context.getParameters().full) {
      context.write(Object.keys(filtered.operations));
      return;
    }
    const schemas: string[] = [];
    Object.values(filtered.operations).forEach((operation: any) => {
      if (operation.input && operation.input !== "void") {
        schemas.push(operation.input);
      }
      if (operation.output && operation.output !== "void") {
        schemas.push(operation.output);
      }
    });
    // Filter schemas
    Object.keys(filtered.schemas)
      .filter(key => !schemas.includes(key))
      .forEach(key => {
        delete filtered.schemas[key];
      });
    context.write(filtered);
  }

  /**
   * Call an operation for an external system
   * @param context - the operation context
   * @returns the launched action
   */
  async callOperation(context: OperationContext) {
    if (!this.operationModel) throw new WebdaError.BadRequest("Operation model is not configured");
    // The body of a request is read here: it is gone when the job runs
    const input = await context.getRawInput();
    const action = new this.operationModel(context.getExtension("operation"), context);
    action.context = getStoredContext(context, input.length ? input : undefined);
    return await this.launchAction(action);
  }

  /**
   * Get an operation the launch route serves: in the definition file and not hidden, as for every transport
   *
   * The code and the crons launch a hidden operation without this route.
   * @param operationId - the operation id
   * @returns the operation, undefined when the route does not serve it
   */
  protected getLaunchable(operationId: string): OperationDefinition | undefined {
    const operations = listFullOperations();
    if (!hasOwn(this.operations?.operations, operationId) || !hasOwn(operations, operationId)) return undefined;
    return operations[operationId].hidden ? undefined : operations[operationId];
  }

  /**
   * Check the operation exists, is allowed and its input is valid
   *
   * The launch is answered here, before the job exists: a refusal is reported as the one of a call of the operation,
   * `Webda.OperationRefused` then `Webda.OperationFailure`, an input that cannot be read or is invalid as
   * `Webda.OperationFailure`, and a disabled operation as `Webda.OperationDisabled`.
   * @param context - the operation context
   * @param operationId - the operation id
   * @throws NotFound for an operation the route does not serve or a feature flag turns off
   * @throws the error of the refusal: Forbidden, the one of the second factor, or what an authorizer threw (429)
   * @throws BadRequest for an invalid input
   */
  async checkOperation(context: OperationContext, operationId: string): Promise<void> {
    const operation = this.getLaunchable(operationId);
    if (!operation) {
      throw new WebdaError.NotFound(`${operationId} Unknown`);
    }
    // A disabled operation cannot be told apart from an unknown one
    if (!(await isOperationCallEnabled(context, operationId, operation))) {
      throw new WebdaError.NotFound(`${operationId} Unknown`);
    }
    const fail = async (error: Error): Promise<never> => {
      await waitCoreEvent("Webda.OperationFailure", { context, operationId, error, duration: 0 });
      throw error;
    };
    const authorize = async (options: { step: "access" | "input"; input?: any }) => {
      const error = await getOperationRefusal(context, operationId, options);
      if (error) await fail(error);
    };
    // Authorize first so a forbidden operation answers Forbidden before its input is read
    await authorize({ step: "access" });
    let input: any;
    if (operation.input && operation.input !== "void") {
      try {
        input = await context.getInput();
        // The job would run as if nothing was sent
        checkInputRead(context, operation);
        validateSchema(operation.input, input);
      } catch (err) {
        await fail(
          err instanceof ValidationError
            ? new WebdaError.BadRequest(`${operationId} InvalidInput ${err.message}`)
            : (err as Error)
        );
      }
    }
    // Exact check on the validated input
    await authorize({ input, step: "input" });
  }

  /**
   * Launch an operation through this service
   * @param context - the web context
   */
  async launchOperation(context: WebContext) {
    const { operationId, schedule } = context.getParameters();
    await this.checkOperation(context, operationId);
    let action;
    if (schedule !== undefined && schedule !== "") {
      if (!this.operationModel) throw new WebdaError.BadRequest("Operation model is not configured");
      const timestamp = typeof schedule === "number" ? schedule : /^\d{1,16}$/.test(schedule) ? Number(schedule) : NaN;
      const horizon = this.parameters.maxScheduleDelay ?? DEFAULT_MAX_SCHEDULE_DELAY;
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
        throw new WebdaError.BadRequest("schedule must be a timestamp in milliseconds");
      }
      if (timestamp - Date.now() > horizon) {
        throw new WebdaError.BadRequest(`schedule must be within ${horizon}ms`);
      }
      action = await this.scheduleAction(
        new this.operationModel(operationId, await SimpleOperationContext.fromContext(context)),
        timestamp
      );
    } else {
      action = await this.callOperation(
        (await SimpleOperationContext.fromContext(context)).setExtension("operation", operationId)
      );
    }
    // Public form only: the stored context carries the caller session
    context.write(action.toDTO());
  }

  /**
   * Launch the action asynchronously
   * @param action - the action
   * @returns the action
   */
  async launchAction<A extends AsyncAction>(action: A): Promise<A> {
    action.status = "QUEUED";
    action.type = action.constructor.name;
    action.__secretKey = getUuid();
    action.__lastJobTime = 0;
    action.__attempts = 0;
    action.__launch = getUuid();
    Object.assign(action, this.queuedFields());
    // The one of a previous launch
    if (action.job) action.job = null;
    await action.save();
    await action.clearError();
    await this.enqueue(action);
    return action;
  }

  /**
   * Send the message that makes a worker launch a queued action
   * @param action - the action, with its secret
   */
  protected async enqueue(action: Pick<AsyncAction, "uuid" | "__secretKey" | "type" | "__relaunches">): Promise<void> {
    const item: AsyncActionQueueItem = {
      uuid: action.uuid,
      // eslint-disable-next-line webda/no-critical-read -- the queue message proves it comes from this launch
      __secretKey: action.__secretKey,
      type: action.type,
      // Tells the message the scheduler sends again from the one that launched the job
      ...(action.__relaunches ? { relaunch: action.__relaunches } : {})
    };
    if (this.parameters.localLaunch) {
      // Directly call the handler but not wait for its result
      this.handleEvent(item).catch(err => this.log("ERROR", `Cannot handle the action ${action.uuid}`, err));
    } else {
      await this.queue!.sendMessage(item);
    }
  }

  /**
   * What an action stores when it becomes `QUEUED`, for the scheduler to send its message again if it is lost
   * @param relaunches - times its message was already sent again
   * @returns the time of the next message, `relaunchDelay` doubled each time, and the count
   */
  protected queuedFields(relaunches: number = 0): { __relaunchAt: number; __relaunches: number } {
    const delay = Math.min(this.parameters.relaunchDelay * 2 ** relaunches, MAX_RELAUNCH_DELAY);
    return { __relaunchAt: Date.now() + delay, __relaunches: relaunches };
  }

  /**
   * Schedule action for later execution
   *
   * @param action - the action
   * @param timestamp - when to launch it (ms)
   * @returns the action
   * @throws BadRequest when the timestamp is not a number
   */
  async scheduleAction<A extends AsyncAction>(action: A, timestamp: number): Promise<A> {
    if (!Number.isFinite(timestamp)) {
      // Stored as is, the action would stay scheduled forever
      throw new WebdaError.BadRequest("An action is scheduled at a timestamp in milliseconds");
    }
    action.status = "SCHEDULED";
    action.type = action.constructor.name;
    // Schedule based on the scheduler resolution
    const resolution = this.parameters.schedulerResolution;
    action.scheduled = timestamp - (timestamp % resolution);
    await action.save();
    return action;
  }

  /**
   * Return headers to request status hook
   *
   * The signature covers the job, the purpose, the time and the body: the headers are valid for
   * this request only, and the reports of a job must be sent one after the other.
   *
   * @param jobInfo - the job information
   * @param body - the body of the request, as it is sent
   * @param purpose - what the request does: `status`, or the name of the model action
   * @returns the headers
   */
  getHeaders(jobInfo: JobInfo, body: string | Uint8Array = "", purpose: string = "status") {
    // Strictly increasing: two reports of the same millisecond are two requests
    this.lastJobTime = Math.max(Date.now(), this.lastJobTime + 1);
    const time = this.lastJobTime.toString();
    return {
      "X-Job-Id": jobInfo.JOB_ID,
      "X-Job-Time": time,
      "X-Job-Hash": getJobSignature(jobInfo.JOB_SECRET_KEY, jobInfo.JOB_ID, purpose, time, body)
    };
  }

  /**
   * Post hook to a remote url or use local store to update status
   * @param jobInfo - the job information
   * @param message - the status report
   * @returns the updated action
   */
  async postHook(jobInfo: JobInfo, message: any): Promise<AsyncWebdaAction | AsyncOperationAction> {
    // Http allow to break paradigm between the executor and the orchestrator
    if (jobInfo.JOB_HOOK.startsWith("http")) {
      // Serialized here: the signature is the one of the bytes that are sent
      const body = JSON.stringify(message);
      return (
        await axios.post<any, AxiosResponse<AsyncWebdaAction>>(jobInfo.JOB_HOOK, body, {
          headers: { ...this.getHeaders(jobInfo, body), "Content-Type": "application/json" }
        })
      ).data;
    } else if (jobInfo.JOB_HOOK === "store") {
      // If executor and orchestrator runs within same privilege it simplify the infrastructure
      return <Promise<AsyncWebdaAction>>(await this.getStoredJob(jobInfo)).update(message);
    }
    throw new WebdaError.BadRequest(`Unsupported job hook: ${jobInfo.JOB_HOOK}`);
  }

  /**
   * Read a job from the store
   * @param jobInfo - the job information
   * @returns the action
   * @throws WebdaError.Forbidden when the job does not exist, or has another secret
   */
  protected async getStoredJob(jobInfo: JobInfo): Promise<AsyncAction> {
    const action = await (await this.findJob(jobInfo.JOB_ID))?.get();
    if (!action || !action.isJobSecret(jobInfo.JOB_SECRET_KEY)) {
      throw new WebdaError.Forbidden("Invalid job");
    }
    return action;
  }

  /**
   * Tells whether the hook of a job is one this service is configured with
   * @param hook - the hook of the job information
   * @returns true for the store, the hook of this service and the `remoteHook`
   */
  protected isKnownHook(hook: string): boolean {
    return ["store", this.getHookUrl(), this.parameters.remoteHook].includes(hook);
  }

  /**
   * Report the error of a job that is refused before it runs, it would stay in `STARTING`
   *
   * Nothing is reported without the secret of the job. A hook this service does not know is not called: the job is then
   * only reported when it is in the store.
   * @param jobInfo - the job information
   * @param errorMessage - why it is refused
   */
  async refuseJob(jobInfo: JobInfo, errorMessage: string): Promise<void> {
    if (!isJobInfo(jobInfo)) return;
    const JOB_HOOK = this.isKnownHook(jobInfo.JOB_HOOK) ? jobInfo.JOB_HOOK : "store";
    try {
      await this.postHook({ ...jobInfo, JOB_HOOK }, { status: "ERROR", errorMessage });
    } catch (err) {
      this.log("WARN", `Cannot report the refusal of the job ${excerpt(jobInfo.JOB_ID)}:`, (err as Error).message);
    }
  }

  /**
   * Launch a service.method as an AsyncAction
   * @param serviceName - the service
   * @param method - the method
   * @param args - the arguments
   * @returns the action
   */
  async launchAsAsyncAction(serviceName: string, method: string, ...args: any[]) {
    return this.launchAction(new this.model(serviceName, method, ...args));
  }

  /**
   * Execute a service.method as an AsyncAction
   *
   * Useful for crontab execution
   * @param serviceName - the service
   * @param method - the method
   * @param args - the arguments
   * @returns the execution promise
   */
  async executeAsAsyncAction(serviceName: string, method: string, ...args: any[]): Promise<void> {
    let runner = <ServiceRunner>Object.values(useCore().getServices()).find(s => s instanceof ServiceRunner);
    // Create a temporary one if needed
    runner ??= await new ServiceRunner(
      this.getName() + "_temprunner",
      new ServiceRunnerParameters().load({ type: "Webda/ServiceRunner" })
    )
      .resolve()
      .init();
    // Save action
    const action = await new this.model(serviceName, method, ...args).save();
    // Run it
    return (await runner.launchAction(action, this.getJobInfo(action))).promise;
  }

  /**
   * Run the AsyncAction described by the JOB_* environment variables
   * @returns the execution promise
   */
  @Command("async run", { description: "Run the async action described by the JOB_* environment variables" })
  async runAction(): Promise<void> {
    return this.runAsyncOperationAction();
  }

  /**
   * Wrap async job and call the job status hook
   *
   * What to run comes from the hook. When the job information is given, by a `launch` event for example, the hook must be
   * one this service is configured with, and the secret must be the one of the job.
   * @param jobInfo - the job information, from environment if not provided
   * @returns a promise resolved once the job is reported
   * @throws WebdaError.Forbidden when the job is refused
   */
  async runAsyncOperationAction(jobInfo?: JobInfo): Promise<void> {
    // Get it from environment
    if (jobInfo === undefined) {
      const envJob: Record<string, string | undefined> = {};
      Object.keys(process.env)
        .filter(k => k.startsWith("JOB_"))
        .forEach(k => {
          envJob[k] = process.env[k];
        });
      jobInfo = envJob as unknown as JobInfo;
      processJobs.add(jobInfo);
    }
    // Ensure correct context
    if (!isJobInfo(jobInfo)) {
      this.log("ERROR", "Cannot run AsyncAction without context");
      throw new Error("Cannot run AsyncAction without context");
    }
    // If we are not the target redirect to the right one
    if (jobInfo.JOB_ORCHESTRATOR !== this.getName()) {
      const target = useDynamicService<AsyncJobService>(jobInfo.JOB_ORCHESTRATOR);
      if (!processJobs.has(jobInfo) && !(target instanceof AsyncJobService)) {
        throw new WebdaError.Forbidden("Invalid job");
      }
      this.log("DEBUG", `Passing the job ${jobInfo.JOB_ID} to ${jobInfo.JOB_ORCHESTRATOR}`);
      return target.runAsyncOperationAction(jobInfo);
    }
    if (!processJobs.has(jobInfo) && !this.isKnownHook(jobInfo.JOB_HOOK)) {
      this.log(
        "ERROR",
        `The job ${excerpt(jobInfo.JOB_ID)} is refused: its hook ${excerpt(jobInfo.JOB_HOOK)} is neither ${this.getHookUrl()} nor the "remoteHook" of "${this.getName()}"`
      );
      const reason = "The hook of the job is not one of the application that runs it";
      await this.refuseJob(jobInfo, reason);
      throw new WebdaError.Forbidden(reason);
    }
    this.log("DEBUG", "Getting action to execute from hook", jobInfo.JOB_HOOK, jobInfo.JOB_ID);
    // Get action info by calling the hook
    const action = (await this.postHook(jobInfo, {
      agent: {
        ...Runner.getAgentInfo(),
        nodeVersion: process.version
      },
      status: "RUNNING"
    })) as AsyncWebdaAction & Pick<AsyncOperationAction, "operationId" | "context" | "system">;
    this.log("DEBUG", "Action received", action.operationId ?? action.serviceName, action.method, action.arguments);
    let results;
    try {
      if (action.operationId) {
        // AsyncOperationAction: call the operation, as the system when a cron launched it
        const context = getActionOperationContext(action.context, action.system);
        await checkActionUser(context);
        await callOperation(context, action.operationId);
        results = context.getOutput();
        await this.postHook(jobInfo, { results, status: "SUCCESS" });
        return;
      }
      // Check it contains the right info
      if (!action.method || !action.serviceName) {
        throw new Error("WebdaAsyncAction must have method and serviceName defined at least");
      }
      // Call the service[method](...args)
      const service = useDynamicService(action.serviceName);
      if (!service) {
        throw new Error(`WebdaAsyncAction Service '${action.serviceName}' not found: mismatch app version`);
      }
      const method = Reflect.get(service as object, action.method);
      if (typeof method !== "function") {
        throw new Error(
          `WebdaAsyncAction Method '${action.method}' not found in service ${action.serviceName}: mismatch app version`
        );
      }
      results = await method.apply(service, action.arguments || []);
    } catch (err) {
      // Job is in error
      await this.postHook(jobInfo, {
        errorMessage: err instanceof Error ? err.message : String(err),
        status: "ERROR"
      });
      return;
    }
    // Update status
    await this.postHook(jobInfo, {
      results,
      status: "SUCCESS"
    });
  }

  /**
   * Get the cron callback function
   *
   * Each tick launches the cron operation as an AsyncOperationAction, called as the system with the cron input.
   * The action of a tick has an identifier made from the cron and the time of the tick: every scheduler runs the
   * crons, and the one that creates the action is the one that launches it. A tick is launched once, whatever the
   * number of schedulers, with or without a cluster service.
   * @param cron - the cron definition
   * @returns the cron callback, called with the date of the tick
   */
  getCronExecutor(cron: CronDefinition) {
    return async (tick?: { date?: Date }) => {
      try {
        const model = this.operationModel ?? this.getOperationModel();
        const action = new model(cron.operationId, useSystem(cron.input));
        const time = Math.floor((tick?.date ?? new Date()).getTime() / 1000);
        action.uuid = `cron-${CronService.getExportId(cron)}-${time}`;
        action.status = "QUEUED";
        Object.assign(action, this.queuedFields());
        const repository = model.getRepository();
        let created: AsyncAction;
        try {
          created = await repository.create(action);
        } catch (err) {
          // Another scheduler created the action of this tick first: it launches it
          if (await repository.exists(action.uuid)) return;
          throw err;
        }
        this.log("INFO", `Execute cron ${cron.toString()} as an AsyncOperationAction`);
        await this.launchAction(created.forUpdate());
      } catch (err) {
        this.log("ERROR", `Execution error cron ${cron.toString()} - ${err}`);
      }
    };
  }

  /**
   * Take a scheduled action for this scheduler
   *
   * The status is written on the condition that it is still `SCHEDULED`: when several schedulers find the same
   * action, one of them takes it.
   * @param action - the action, read as scheduled
   * @returns true when this scheduler is the one that launches the action
   */
  protected async claimScheduled(action: AsyncAction): Promise<boolean> {
    const repository = action.getRepository();
    try {
      await repository.patch(action.uuid, { status: "QUEUED", ...this.queuedFields() }, "status", "SCHEDULED");
      return true;
    } catch (err) {
      // The stores do not all raise the same error for a condition that does not hold
      const current = await repository.get(action.uuid).catch(() => undefined);
      if (current?.status === "SCHEDULED") throw err;
      // Taken by another scheduler, or deleted
      return false;
    }
  }

  /**
   * Launch an action whose time has come, once it is taken with {@link claimScheduled}; one that cannot be
   * launched (its queue refuses the message) goes back to scheduled, so the next tick launches it
   * @param action - the action, obtained for update
   * @returns false when the action stays scheduled
   */
  protected async launchScheduled(action: AsyncAction): Promise<boolean> {
    let claimed = false;
    try {
      claimed = await this.claimScheduled(action);
      if (claimed) await this.launchAction(action);
      return true;
    } catch (err) {
      this.log("ERROR", `Cannot launch the scheduled action ${action.uuid}: it stays scheduled`, err);
      if (!claimed) return false;
      // Unless a worker started it: the queue can take a message and still report a failure
      await action
        .getRepository()
        .patch(action.uuid, { status: "SCHEDULED" }, "status", "QUEUED")
        .catch(failure => this.log("WARN", `The action ${action.uuid} is not scheduled again`, failure));
      return false;
    }
  }

  /**
   * Send again the message of an action that is still queued after its delay, see `relaunchDelay`
   *
   * Its launcher stopped between the write of the action and the message, or the queue lost the message. The
   * action is taken with a conditional write, so one scheduler sends the message, and not when a worker started the
   * action meanwhile. The launcher of a cron tick or of a scheduled action can have stopped before the action had
   * its secret: it gets one in the same write.
   * @param action - the action, read as queued
   * @returns false when the action is still due: its delay could not be written
   */
  protected async relaunchQueued(action: AsyncAction): Promise<boolean> {
    const repository = action.getRepository();
    // Written with the time that made the query return the action
    const update: Partial<AsyncAction> = this.queuedFields(action.__relaunches! + 1);
    // eslint-disable-next-line webda/no-critical-read -- an action without a secret was never sent to the queue
    if (!action.__secretKey) {
      Object.assign(update, {
        type: action.constructor.name,
        __secretKey: getUuid(),
        __lastJobTime: 0,
        __attempts: 0,
        __launch: getUuid()
      });
    }
    try {
      await repository.patch(action.uuid, update as any, "__relaunchAt" as any, action.__relaunchAt as any);
    } catch (err) {
      const current = await repository.get(action.uuid).catch(() => undefined);
      // Otherwise taken by another scheduler, started by a worker or deleted
      if (current?.status === "QUEUED" && current.__relaunchAt === action.__relaunchAt) {
        this.log("ERROR", `Cannot send again the message of the queued action ${action.uuid}`, err);
        return false;
      }
      return true;
    }
    this.log("WARN", `The action ${action.uuid} is still queued: its message is sent again (${update.__relaunches})`);
    try {
      await this.enqueue(action.load(update as any));
    } catch (err) {
      this.log("ERROR", `Cannot send again the message of the queued action ${action.uuid}`, err);
    }
    return true;
  }

  /**
   * Delete an action that ended longer ago than `retention`
   * @param action - the action, read as ended
   * @returns false when the action is kept: ended within `retention`, or it could not be deleted
   */
  protected async purgeEnded(action: AsyncAction): Promise<boolean> {
    // An action that ended without any update of its job has the time it was queued
    if ((action._lastJobUpdate || action.__relaunchAt)! >= Date.now() - this.parameters.retention!) {
      return false;
    }
    try {
      await action.delete();
      return true;
    } catch (err) {
      // Several schedulers read the same actions: the one another deleted is not a failure
      const left = await action
        .getRepository()
        .exists(action.uuid)
        .catch(() => true);
      if (left) {
        this.log("ERROR", `Cannot delete the ended action ${action.uuid}`, err);
      }
      return !left;
    }
  }

  /**
   * Handle the actions a query returns, a page at a time: a tick keeps `SCHEDULER_PAGE` actions in memory, whatever
   * the number of actions that are due
   *
   * Handling an action takes it out of the query. A store that pages by position then skips as many actions as were
   * handled before the next page: the query is read again while it returned more than a page and some actions left it.
   * @param model - the model of the actions
   * @param query - the query
   * @param skip - models whose actions were handled already
   * @param handle - handles an action obtained for update, false when the action still matches the query
   */
  protected async sweep(
    model: ModelClass<AsyncAction>,
    query: string,
    skip: ModelClass<AsyncAction>[],
    handle: (action: AsyncAction) => Promise<boolean>
  ): Promise<void> {
    // A store shared with the models read before returns their actions again. Not the ones of this model: the
    // store of an ancestor read before it may not hold them
    const handledBefore = skip.filter(other => model !== other && !(model.prototype instanceof other));
    let read: number;
    let handled: number;
    const flush = async (page: (() => Promise<boolean>)[]) => {
      await Throttler.run(
        page.splice(0).map(task => async () => {
          if (await task()) handled++;
        }),
        SCHEDULER_CONCURRENCY
      );
    };
    do {
      read = 0;
      handled = 0;
      const page: (() => Promise<boolean>)[] = [];
      for await (const action of model.iterate(query)) {
        read++;
        if (handledBefore.some(other => action instanceof other)) continue;
        page.push(() => handle(action.forUpdate()));
        if (page.length === SCHEDULER_PAGE) await flush(page);
      }
      await flush(page);
    } while (read > SCHEDULER_PAGE && handled > 0);
  }

  /**
   * Launch the scheduled actions whose time has come and the actions that are queued for too long, and delete the
   * actions that ended longer ago than `retention`
   *
   * The actions are read and launched a page at a time, a bounded number of them at the same time. The models read
   * are the ones {@link findJob} looks into: the model of the service methods, the one of the operations (crons and
   * scheduled operations), then `AsyncAction` for the actions of the application that are in its store.
   * @param time - the time (ms) of the tick
   */
  protected async launchDue(time: number): Promise<void> {
    const swept: ModelClass<AsyncAction>[] = [];
    for (const model of new Set<ModelClass<AsyncAction>>([
      this.model,
      this.operationModel ?? this.getOperationModel(),
      AsyncAction
    ])) {
      await this.sweep(model, `status = 'SCHEDULED' AND scheduled < ${time + 1}`, swept, action =>
        this.launchScheduled(action)
      );
      if (this.parameters.relaunchDelay > 0) {
        await this.sweep(model, `status = 'QUEUED' AND __relaunchAt < ${Date.now()}`, swept, action =>
          this.relaunchQueued(action)
        );
      }
      if (this.parameters.retention! > 0) {
        const status = ENDED_STATUS.map(value => `'${value}'`).join(", ");
        const cutoff = Date.now() - this.parameters.retention!;
        await this.sweep(
          model,
          // A started action has a `__relaunchAt` of 0: it only matches by its last update
          `status IN [${status}] AND (_lastJobUpdate < ${cutoff} OR (__relaunchAt > 0 AND __relaunchAt < ${cutoff}))`,
          swept,
          action => this.purgeEnded(action)
        );
      }
      swept.push(model);
    }
  }

  /**
   * Manage scheduled actions and crontab actions
   *
   * Several schedulers can run, with or without a cluster service: each scheduled action and each cron tick is
   * taken by one of them with a conditional write in the store of the actions, so it is launched once. A failure to
   * read or to launch them is logged and the loop goes on. An action that stays queued, because its launcher
   * stopped before it sent its message, has its message sent again after `relaunchDelay`.
   *
   * Its cancel waits for the launches in progress, the ticks of the crons and the actions that are due, for the
   * `stopTimeout` of the application at most.
   * @returns a cancelable loop promise
   */
  @Command("async scheduler", { description: "Launch the async actions scheduler" })
  scheduler(): CancelableLoopPromise {
    // Map cron to an AsyncOperationAction
    // It allows you to keep a trace of the cron execution in the AsyncAction
    const tasks: { stop: () => any }[] = [];
    // What the cancel waits for: the ticks of the crons and the launch of the due actions in progress
    const launching = new Set<Promise<unknown>>();
    const track = <T>(work: Promise<T>): Promise<T> => {
      const done = () => launching.delete(work);
      launching.add(work);
      work.then(done, done);
      return work;
    };
    if (this.parameters.includeCron) {
      CronService.resolveCrons().forEach(cron => {
        this.log("INFO", `Schedule cron ${cron.toString()}`);
        const executor = this.getCronExecutor(cron);
        tasks.push(crontabSchedule(cron.cron, tick => track(executor(tick))));
      });
    }
    // Every schedulerResolution will check for scheduled task
    return new CancelableLoopPromise(
      async () => {
        let time = Date.now();
        time -= time % this.parameters.schedulerResolution;
        try {
          await track(this.launchDue(time));
        } catch (err) {
          // The next tick tries again
          this.log("ERROR", "Cannot launch the scheduled actions", err);
        }
        time += this.parameters.schedulerResolution;
        // Wait for next scheduler resolution
        if (time > Date.now()) {
          await sleep(time - Date.now());
          /* c8 ignore next */
        }
      },
      async () => {
        tasks.splice(0).forEach(task => task.stop());
        const stopTimeout = useCore()!.getParameters()!.stopTimeout ?? 30000;
        if (!(await settledWithin([...launching], stopTimeout))) {
          this.log(
            "ERROR",
            `The scheduler still launches actions ${stopTimeout}ms after it was cancelled (stopTimeout): it ends ` +
              "without them"
          );
        }
      }
    );
  }
}

export { AsyncJobService };
