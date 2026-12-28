import {
  callOperation,
  canCallOperation,
  Command,
  isOperationEnabled,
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
  WebContext,
  WebdaError,
  whenLeader
} from "@webda/core";
import type { ModelClass } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { CancelableLoopPromise, CancelablePromise, Duration, FileUtils, getUuid, JSONUtils, sleep } from "@webda/utils";
import { WorkerLogLevel } from "@webda/workout";
import axios, { AxiosResponse } from "axios";
import { JSONSchema7 } from "json-schema";
import { schedule as crontabSchedule } from "node-cron";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  getStoredContext,
  AsyncAction,
  AsyncActionQueueItem,
  AsyncOperationAction,
  AsyncWebdaAction,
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

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.url ??= "/async";
    this.queue ??= "AsyncActionsQueue";
    this.runners ??= [];
    this.schedulerResolution ??= 60000;
    this.onlyHttpHook ??= false;
    this.includeCron ??= true;
    this.logsLimit ??= 500;
    this.asyncActionModel ??= "Webda/AsyncWebdaAction";
    this.asyncOperationModel ??= "Webda/AsyncOperationAction";
    return this;
  }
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
    this.model = useModelInPlaceOf<any>(this.parameters.asyncActionModel, AsyncWebdaAction);
    this.queue = this.parameters.queue
      ? useDynamicService<Queue<AsyncActionQueueItem>>(this.parameters.queue)
      : undefined;
    if (!this.queue && !this.parameters.localLaunch) {
      throw new Error(`AsyncService requires a valid queue. '${this.parameters.queue}' is invalid`);
    }
    // Get all runners
    this.runners = this.parameters.runners
      .map(n => {
        const res = useDynamicService<Runner>(n);
        if (res === undefined) {
          this.log("WARN", `Runner ${n} does not exist`);
        }
        return res;
      })
      .filter((r): r is Runner => r !== undefined);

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
   * @param event - the queue item
   * @returns the job promise if any
   */
  protected async handleEvent(event: AsyncActionQueueItem): Promise<void> {
    // Acknowledge events of deleted actions, throwing would leave the message in the queue forever
    const job = await this.findJob(event.uuid);
    if (!job) {
      this.log("ERROR", `Action ${event.uuid} not found, skipping event`);
      return;
    }
    let selectedRunner;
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
    if (selectedRunner === undefined) {
      this.log("ERROR", `Cannot find a runner for action ${event.uuid}`);
      await job.patch({
        status: "ERROR",
        errorMessage: `No runner found for the job`
      });
      return;
    }
    this.log("INFO", `Starting action ${event.uuid}`);
    await job.patch({
      status: "STARTING"
    });
    const action = await job.get();
    const launched = await selectedRunner.launchAction(action, this.getJobInfo(action));
    await action.patch({ job: launched });
    return launched.promise || Promise.resolve();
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
   * @param context - the operation context
   * @param operationId - the operation id
   */
  async checkOperation(context: OperationContext, operationId: string): Promise<void> {
    const operation = this.getLaunchable(operationId);
    if (!operation) {
      throw new WebdaError.NotFound(`${operationId} Unknown`);
    }
    // A disabled operation cannot be told apart from an unknown one
    if (!(await isOperationEnabled(context, operationId, operation))) {
      throw new WebdaError.NotFound(`${operationId} Unknown`);
    }
    // Authorize first so a forbidden operation answers Forbidden before its input is read
    if (!(await canCallOperation(context, operationId, { step: "access" }))) {
      throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
    }
    let input: any;
    if (operation.input && operation.input !== "void") {
      input = await context.getInput();
      // The job would run as if nothing was sent
      checkInputRead(context, operation);
      try {
        validateSchema(operation.input, input);
      } catch (err) {
        if (err instanceof ValidationError) {
          throw new WebdaError.BadRequest(`${operationId} InvalidInput ${err.message}`);
        }
        throw err;
      }
    }
    // Exact check on the validated input
    if (!(await canCallOperation(context, operationId, { input, step: "input" }))) {
      throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
    }
  }

  /**
   * Launch an operation through this service
   * @param context - the web context
   */
  async launchOperation(context: WebContext) {
    const { operationId, schedule } = context.getParameters();
    await this.checkOperation(context, operationId);
    let action;
    if (schedule) {
      if (!this.operationModel) throw new WebdaError.BadRequest("Operation model is not configured");
      action = await this.scheduleAction(
        new this.operationModel(operationId, await SimpleOperationContext.fromContext(context)),
        schedule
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
    await action.save();
    const item = { uuid: action.uuid, __secretKey: action.__secretKey, type: action.type };
    if (this.parameters.localLaunch) {
      // Directly call the handler but not wait for its result
      this.handleEvent(item);
    } else {
      await this.queue!.sendMessage(item);
    }
    return action;
  }

  /**
   * Schedule action for later execution
   *
   * @param action - the action
   * @param timestamp - when to launch it
   * @returns the action
   */
  async scheduleAction<A extends AsyncAction>(action: A, timestamp: number): Promise<A> {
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
    // The hashes have the same length, whatever the secret received
    const hash = (secret: string) => createHash("sha256").update(secret).digest();
    if (!action?.__secretKey || !timingSafeEqual(hash(action.__secretKey), hash(jobInfo.JOB_SECRET_KEY))) {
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
      jobInfo = <JobInfo>{};
      Object.keys(process.env)
        .filter(k => k.startsWith("JOB_"))
        // @ts-ignore
        .forEach((k: string) => (jobInfo[k] = process.env[k]));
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
      // @ts-ignore
      if (!service[action.method]) {
        throw new Error(
          `WebdaAsyncAction Method '${action.method}' not found in service ${action.serviceName}: mismatch app version`
        );
      }
      // @ts-ignore
      results = await service[action.method](...(action.arguments || []));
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
   * Each tick launches the cron operation as an AsyncOperationAction, called as the system with the cron input
   * @param cron - the cron definition
   * @returns the cron callback
   */
  getCronExecutor(cron: CronDefinition) {
    return async () => {
      try {
        this.log("INFO", `Execute cron ${cron.toString()} as an AsyncOperationAction`);
        const model = this.operationModel ?? this.getOperationModel();
        await this.launchAction(new model(cron.operationId, useSystem(cron.input)));
      } catch (err) {
        this.log("ERROR", `Execution error cron ${cron.toString()} - ${err}`);
      }
    };
  }

  /**
   * Manage scheduled actions and crontab actions
   *
   * The crons are scheduled on the cluster leader only: each tick launches one action across the replicas
   * @returns a cancelable loop promise
   */
  @Command("async scheduler", { description: "Launch the async actions scheduler" })
  scheduler(): CancelableLoopPromise {
    // Map cron to an AsyncOperationAction
    // It allows you to keep a trace of the cron execution in the AsyncAction
    let unregister: (() => void) | undefined;
    if (this.parameters.includeCron) {
      const crons = CronService.resolveCrons();
      const tasks: { stop: () => any }[] = [];
      unregister = whenLeader(
        () => {
          crons.forEach(cron => {
            this.log("INFO", `Schedule cron ${cron.toString()}`);
            tasks.push(crontabSchedule(cron.cron, this.getCronExecutor(cron)));
          });
        },
        () => {
          tasks.splice(0).forEach(task => task.stop());
        }
      );
    }
    // Every schedulerResolution will check for scheduled task
    return new CancelableLoopPromise(
      async () => {
        let time = Date.now();
        time -= time % this.parameters.schedulerResolution;
        // Queue all actions
        await Promise.all(
          (await this.model.query(`status = 'SCHEDULED' AND scheduled < ${time + 1}`)).results.map(a =>
            this.launchAction(a)
          )
        );
        time += this.parameters.schedulerResolution;
        // Wait for next scheduler resolution
        if (time > Date.now()) {
          await sleep(time - Date.now());
          /* c8 ignore next */
        }
      },
      async () => unregister?.()
    );
  }
}

export { AsyncJobService };
