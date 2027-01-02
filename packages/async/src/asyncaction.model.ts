import {
  Action,
  Context,
  CoreModel,
  assignAll,
  GlobalOperationContext,
  IOperationContext,
  isUserGone,
  OperationContext,
  Session,
  SimpleOperationContext,
  WebContext,
  WebdaError,
  runAsSystem,
  useContext,
  useLog,
  useParameters,
  useRouter,
  useService
} from "@webda/core";
import { WorkerLogLevel } from "@webda/workout";
import * as crypto from "node:crypto";

/**
 * Represent an item for processing queue
 */
export interface AsyncActionQueueItem {
  /**
   * Item to launch
   */
  uuid: string;
  /**
   * Secret key for status hook
   */
  __secretKey: string;
  /**
   * Type of action
   */
  type: string;
  /**
   * Times the scheduler had sent the message of the action again when it sent this one, absent for the first message
   */
  relaunch?: number;
}

/**
 * Headers sent by a job runner to authenticate against the status hook
 */
const JOB_HEADERS = ["X-Job-Hash", "X-Job-Time"];

/**
 * Milliseconds around the time of the orchestrator within which the time of a job request is accepted
 */
export const JOB_SIGNATURE_WINDOW = 120_000;

/**
 * Sign a request of a job
 *
 * The signature covers the job, what the request is for, when it was made and its body: it is
 * valid for that request only.
 *
 * @param secretKey - the secret of the job
 * @param jobId - the identifier of the job
 * @param purpose - what the request does: `status`, or the name of the model action
 * @param time - the `X-Job-Time` header, a timestamp in milliseconds
 * @param body - the body of the request
 * @returns the `X-Job-Hash` header
 */
export function getJobSignature(
  secretKey: string,
  jobId: string,
  purpose: string,
  time: string,
  body: string | Uint8Array = ""
): string {
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  return crypto
    .createHmac("sha256", secretKey)
    .update(["webda-job-v2", jobId, purpose, time, digest].join("\n"))
    .digest("hex");
}

/**
 * What a job already signed, by HTTP request: the signature of a request is verified once even when
 * its permission is asked several times
 */
const verifiedRequests = new WeakMap<object, Set<string>>();

/**
 * Check if the context carries the job runner headers
 * @param context - the context to check
 * @returns true if both job headers are present
 */
function hasJobHeaders(context: IOperationContext): context is WebContext {
  return (
    context instanceof WebContext && JOB_HEADERS.every(h => context.getHttpContext()?.getUniqueHeader(h) !== undefined)
  );
}

/**
 * Define here a model that can be used along with Store service
 * @WebdaModel
 * @WebdaPlural AsyncActions
 */
export default class AsyncAction extends CoreModel {
  /**
   * Create a new action
   * @param data - initial data
   */
  constructor(data?: Partial<AsyncAction>) {
    super(data);
    if (data) {
      assignAll(this, data);
    }
    this.type ??= this.constructor.name;
    this.__lastJobTime ??= 0;
  }

  /**
   * By default AsyncAction are not considered internal
   *
   * Internal: That execute a method or operation of Webda application framework
   * @returns false
   */
  isInternal(): boolean {
    return false;
  }
  /**
   * Current status
   */
  public status!: "RUNNING" | "SUCCESS" | "ERROR" | "QUEUED" | "STARTING" | "TIMEOUT" | "SCHEDULED";

  /**
   * Timestamp when the action was scheduled
   */
  public scheduled?: number;

  /**
   * If an error occured it should contain the message
   */
  public errorMessage?: string;
  /**
   * If an error occured it should contain the name
   */
  public errorName?: string;
  /**
   * Job information
   */
  public job: any;

  /**
   * Last time the job was updated
   * @readOnly
   */
  public _lastJobUpdate!: number;
  /**
   * Results from the job
   */
  public results: any;

  /**
   * Job current status
   */
  public statusDetails: any;

  /**
   * Type of action
   */
  public type: string;

  /**
   * Arguments of the action
   */
  public arguments?: any[];

  /**
   * Current logs
   */
  public logs!: string[];

  /**
   * Secret key to post feedback
   * @critical
   */
  public __secretKey!: string;

  /**
   * Time of the last request the job signed: a signature is accepted once, with a later time
   * @serverOnly
   */
  public __lastJobTime!: number;

  /**
   * Times the job was handed over to a runner since it was queued
   * @serverOnly
   */
  public __attempts?: number;

  /**
   * Changes each time the job is queued or launched, an earlier launch cannot save anything anymore
   * @serverOnly
   */
  public __launch?: string;

  /**
   * The job runs in the worker that launched it, and stops with it
   * @serverOnly
   */
  public __inWorker?: boolean;

  /**
   * Time (ms) after which the scheduler sends the message of the action again, while it is still queued
   * @serverOnly
   */
  public __relaunchAt?: number;

  /**
   * Times the scheduler sent the message of the action again since it was queued
   * @serverOnly
   */
  public __relaunches?: number;

  /**
   * `relaunch` of the message that launched the job: another message of the action is a duplicate of it
   * @serverOnly
   */
  public __message?: number;

  /**
   * Expected action for the job
   *
   * It should be a verb
   */
  public action?: "STOP" | string;

  /**
   * Maximum number of log lines kept
   * @returns the limit
   */
  getLogsLimit() {
    return 1000;
  }

  /**
   * Allow to report status for a job
   *
   * Only a job runner with a valid HMAC can call it
   * @param context - the web context of the job runner
   */
  @Action({ name: "status", openapi: { hidden: true } })
  public async statusAction(context: OperationContext = useContext()): Promise<void> {
    if (!(context instanceof WebContext)) {
      throw new Error("Only WebContext can call this action");
    }
    await this.requireAct(context, "status");
    const body = await context.getRequestBody();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new WebdaError.BadRequest("A status report is an object");
    }
    await this.update(body, context.getHttpContext().getUniqueHeader("X-Job-Time"));
    context.write(this.getJobDefinition(body.status === "RUNNING"));
  }

  /**
   * What a job runner receives in answer to a status report
   *
   * The secret of the job is never part of it. What the job has to run with (the stored context of an
   * operation: the session and the input of its launcher) is only given to the report that starts it.
   *
   * @param starting - the report starts the job
   * @returns the action, without its secret, logs and status details
   */
  getJobDefinition(starting: boolean): any {
    // A copy does not have the secret of a compiled class: it is named for a class that is not compiled by Webda
    const { __secretKey, __lastJobTime, logs, statusDetails, context, ...definition } = { ...this } as any;
    return starting && context !== undefined ? { ...definition, context } : definition;
  }

  /**
   * Return the absolute url of this action status route ({uuid}/status)
   *
   * Remote runners report to AsyncJobService.getHookUrl() instead, as this route
   * still has to be authorized by the application request filters
   * @returns the absolute url of the status action
   */
  public getHookUrl(): string {
    const uuid = this.uuid;
    if (!uuid) throw new WebdaError.BadRequest("Async action has no identifier");
    const route = useRouter().getModelUrl(this);
    if (!route) throw new WebdaError.BadRequest("Async action route is unavailable");
    return `${useParameters()?.apiUrl ?? ""}${route}/${uuid}/status`;
  }

  /**
   * Remove the error of a previous attempt, a patch cannot remove a field
   */
  public async clearError(): Promise<void> {
    for (const field of ["errorMessage", "errorName"] as const) {
      if (!this[field]) continue;
      await this.getRepository().removeAttribute(this.uuid as any, field as any);
      delete this[field];
    }
  }

  /**
   * Update the action with a status report
   *
   * The other statuses belong to the service that launches the jobs: a job cannot queue itself again, and once it
   * succeeded its results are not replaced.
   * @param body - the status report
   * @param time - the job time header
   * @returns this
   * @throws BadRequest for a status a job does not report
   * @throws Conflict once the job succeeded
   */
  public async update(body: any, time?: string) {
    if (body.status !== undefined && !REPORTED_STATUS.includes(body.status)) {
      throw new WebdaError.BadRequest("A job reports that it is RUNNING, a SUCCESS or an ERROR");
    }
    if (this.status === "SUCCESS") {
      throw new WebdaError.Conflict("The job has succeeded: it reports nothing more");
    }
    if (body.logs && Array.isArray(body.logs)) {
      this.logs ??= [];
      this.logs.push(...body.logs);
      // Prevent having too much logs
      if (this.logs.length > this.getLogsLimit()) {
        this.logs = this.logs.slice(-1 * this.getLogsLimit());
      }
    }
    this._lastJobUpdate = Number.parseInt(time || "0") || 0;
    if (Date.now() - this._lastJobUpdate > 60) {
      this._lastJobUpdate = Date.now();
    }
    if (!body.errorMessage && ["RUNNING", "SUCCESS"].includes(body.status)) {
      await this.clearError();
    }
    await this.patch(<any>{
      _lastJobUpdate: this._lastJobUpdate,
      logs: this.logs,
      status: body.status || this.status,
      errorMessage: body.errorMessage || this.errorMessage,
      statusDetails: body.statusDetails || this.statusDetails,
      results: body.results || this.results
    });
    return this;
  }

  /**
   * Verify the job HMAC headers
   *
   * The signature must be the one of this job, this purpose, this body and the time of the request
   * (see {@link getJobSignature}); the time must be within
   * {@link JOB_SIGNATURE_WINDOW} of now and later than the time of the last request
   * accepted for the job, so a signature is accepted once.
   *
   * @param context - the web context
   * @param purpose - what the request does: `status`, or the name of the model action
   */
  protected async verifyJobRequest(context: WebContext, purpose: string = "status"): Promise<void> {
    const http = context.getHttpContext();
    const verified = verifiedRequests.get(http) ?? new Set<string>();
    const request = `${this.uuid}\n${purpose}`;
    if (verified.has(request)) {
      return;
    }
    const refuse = (reason: string) => {
      useLog("TRACE", reason);
      return new WebdaError.Forbidden("Invalid Job HMAC");
    };
    const jobTime = http.getUniqueHeader("X-Job-Time");
    const jobHash = http.getUniqueHeader("X-Job-Hash");
    const lastJobTime = this.__lastJobTime;

    if (!jobTime || !jobHash || !this.__secretKey || typeof lastJobTime !== "number") {
      throw refuse("Invalid Job HMAC");
    }
    const time = /^\d{13}$/.test(jobTime) ? Number.parseInt(jobTime, 10) : Number.NaN;
    if (!(Math.abs(Date.now() - time) <= JOB_SIGNATURE_WINDOW)) {
      throw refuse("Expired Job HMAC timestamp");
    }
    if (time <= lastJobTime) {
      throw refuse("Job HMAC already used");
    }
    const body = (await http.getRawBody()) ?? "";
    const expected = Buffer.from(this.getHmac(jobTime, purpose, body), "utf8");
    const provided = Buffer.from(jobHash, "utf8");
    // Ensure hash mac is correct using constant-time comparison
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      throw refuse("Invalid Job HMAC");
    }
    try {
      // Compare-and-set: of two requests with the same signature, one is accepted
      await this.getRepository().patch(
        this.getPrimaryKey(),
        <any>{ __lastJobTime: time },
        <any>"__lastJobTime",
        <any>lastJobTime
      );
    } catch (err) {
      throw refuse(`Job HMAC already used: ${err}`);
    }
    this.__lastJobTime = time;
    verified.add(request);
    verifiedRequests.set(http, verified);
    // Set the context extension
    context.setExtension("asyncJob", this);
  }

  /**
   * Tells whether a secret is the one of the job
   * @param secret - what was received
   * @returns true when it is, false for a job without a secret
   */
  isJobSecret(secret: unknown): boolean {
    if (!this.__secretKey || typeof secret !== "string") return false;
    // The hashes have the same length, whatever the secret received
    const hash = (value: string) => crypto.createHash("sha256").update(value).digest();
    return crypto.timingSafeEqual(hash(this.__secretKey), hash(secret));
  }

  /**
   * Get the hmac for the job
   * @param jobTime - the job time header
   * @param purpose - what the request does: `status`, or the name of the model action
   * @param body - the body of the request
   * @returns the hex hmac
   */
  getHmac(jobTime: string, purpose: string = "status", body: string | Uint8Array = "") {
    return getJobSignature(this.__secretKey, this.uuid, purpose, jobTime, body);
  }

  /**
   * Only job runners with a valid HMAC can report status or use binaries
   * @param context - the operation context
   * @param action - the action
   * @returns true or the reason of refusal
   */
  async canAct(context: IOperationContext, action: string): Promise<string | boolean> {
    if ("status" === action || ["get_binary", "attach_binary", "update_binary_metadata"].includes(action)) {
      if (!hasJobHeaders(context)) {
        return "Only Job runner can call this action";
      }
      try {
        await this.verifyJobRequest(context, action);
        return true;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return "This model does not support any action: override canAct";
  }

  /**
   * Throw a Forbidden error if the action is not allowed
   * @param context - the operation context
   * @param action - the action
   */
  async requireAct(context: IOperationContext, action: string): Promise<void> {
    const result = await this.canAct(context, action);
    if (result !== true) {
      throw new WebdaError.Forbidden(typeof result === "string" ? result : "Forbidden");
    }
  }
}

/**
 * Define a Webda Async Action
 *
 * @WebdaModel
 * @WebdaPlural AsyncWebdaActions
 */
export class AsyncWebdaAction extends AsyncAction {
  /**
   * Log level to capture
   */
  public logLevel: WorkerLogLevel;
  /**
   * Service to call
   */
  public serviceName?: string;
  /**
   * Method to call
   */
  public method?: string;

  /**
   * Create a new AsyncWebdaAction instance
   * @param serviceName service to call or initial data
   * @param method method to call
   * @param args to call with the method
   */
  constructor(serviceName?: string | Partial<AsyncWebdaAction>, method?: string, ...args: any[]) {
    super(typeof serviceName === "object" ? <any>serviceName : undefined);
    if (typeof serviceName !== "object") {
      this.serviceName = serviceName;
      this.method = method;
      this.arguments = args;
    }
    this.logLevel ??= "INFO";
  }

  /**
   * Execute a serviceName.method(...args) so this is internal
   * @returns true
   */
  isInternal() {
    return true;
  }
}

/**
 * Operation called asynchronously
 *
 * @WebdaModel
 * @WebdaPlural AsyncOperationActions
 */
export class AsyncOperationAction extends AsyncAction {
  /**
   * Operation to call
   */
  public operationId?: string;
  /**
   * What the operation is called with: the session of the caller and the input, see {@link getStoredContext}
   */
  public context: any;
  /**
   * Log level to capture
   */
  public logLevel: WorkerLogLevel;
  /**
   * The operation is called as the system (`useSystem`), a cron for example
   *
   * The context is stored as data: the runner rebuilds a system context from this flag
   */
  public system?: boolean;

  /**
   * Create a new AsyncOperationAction instance
   * @param operationId operation to call or initial data
   * @param context context to use: only its session and its input are kept
   * @param logLevel log level to capture
   */
  constructor(
    operationId?: string | Partial<AsyncOperationAction>,
    context?: OperationContext,
    logLevel: WorkerLogLevel = "INFO"
  ) {
    super(typeof operationId === "object" ? <any>operationId : undefined);
    if (typeof operationId !== "object") {
      this.operationId = typeof operationId === "string" ? operationId : undefined;
      this.context = context;
      this.logLevel = logLevel;
      this.system = context?.isGlobalContext?.() === true;
    }
    this.logLevel ??= "INFO";
    if (this.context instanceof Context) {
      this.system ??= this.context.isGlobalContext();
      this.context = getStoredContext(this.context);
    }
  }

  /**
   * Execute a webda.callOperation(context ,id) so this is internal
   * @returns true
   */
  isInternal() {
    return true;
  }

  /**
   * Public form of the action, the one launch responses and operation transports serialize
   *
   * The stored context carries the caller session and the operation input: it is
   * server-only, read by the runner from the store or from the HMAC-authenticated status hook
   * @returns the action without its context
   */
  toDTO(): Omit<AsyncOperationAction, "context">;
  toDTO(): any;
  toDTO(): any {
    const { context, ...dto } = super.toDTO() as any;
    return dto;
  }
}

/**
 * The statuses a job reports about itself
 */
const REPORTED_STATUS = ["RUNNING", "SUCCESS", "ERROR"];

/**
 * What is stored of a context: a request also holds headers and cookies, which never leave the process
 */
export interface StoredContext {
  /**
   * Data of the session of the caller
   */
  session?: Record<string, any>;
  /**
   * Input of the operation
   */
  input?: Buffer;
}

/**
 * Get what a job or an event needs of a context: who the caller is, and the input of the operation
 * @param context - the context
 * @param input - the input, by default the one the context already holds
 * @returns the data to store, without the request it comes from
 */
export function getStoredContext(
  context: Context,
  input: any = context instanceof WebContext
    ? context.getHttpContext()?.body
    : (context as SimpleOperationContext).input
): StoredContext {
  const stored: StoredContext = {};
  const session = context.getSession();
  if (session) {
    stored.session = JSON.parse(JSON.stringify(session));
    // Not enumerable: without it, what was verified for the request only would pass for persistent
    if (session.transientAmr?.length) {
      stored.session!.transientAmr = [...session.transientAmr];
    }
  }
  if (Buffer.isBuffer(input)) {
    stored.input = input;
  }
  return stored;
}

/**
 * Rebuild the operation context of an AsyncOperationAction loaded from a store or received from a status hook
 * @param context - the stored context, an OperationContext when the action never left the process
 * @param system - the action runs as the system (see {@link AsyncOperationAction.system})
 * @returns an operation context
 */
export function getActionOperationContext(context: any, system: boolean = false): OperationContext {
  if (context instanceof OperationContext) {
    return context;
  }
  const input = context?.input;
  // A stored system action (a cron) runs as the system again
  const ctx = system ? new GlobalOperationContext() : new SimpleOperationContext();
  ctx.setExtension("transport", "async");
  if (!system) {
    const session = new Session();
    if (context?.session && typeof context.session === "object") {
      Object.assign(session, context.session);
    }
    ctx.setSession(session);
  }
  return ctx.setInput(
    Buffer.isBuffer(input) ? input : input?.type === "Buffer" ? Buffer.from(input.data) : Buffer.from("{}")
  );
}

/**
 * Refuse to run an action as a user deleted since it was launched, or with a session that ended since: a logout, a
 * revocation of the session or of its user, a password change
 *
 * The session of an action is the one of the request that launched it, as it was then. It is asked to the session
 * manager as for a connection that stays open: an action does not outlive what a new request of its caller would
 * be refused. The roles are read again from the user when the operation is called.
 * @param context - context of the action
 * @throws Forbidden when the user is gone or the session is over
 * @throws any error when the session manager cannot tell
 */
export async function checkActionUser(context: OperationContext): Promise<void> {
  const session = context.getSession();
  if (!session || session.userId === undefined) {
    return;
  }
  if (await isUserGone(session)) {
    throw new WebdaError.Forbidden("The user who launched the action does not exist anymore");
  }
  if (!(await runAsSystem(() => useService("SessionManager").isActive(session)))) {
    throw new WebdaError.Forbidden("The session that launched the action is over");
  }
}

export { AsyncAction };
