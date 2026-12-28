import { callOperation, OperationContext, useApplication, useDynamicService } from "@webda/core";
import {
  ConsoleLogger,
  MemoryLogger,
  useWorkerOutput,
  WorkerLogLevel,
  WorkerMessage,
  WorkerOutput
} from "@webda/workout";
import {
  AsyncAction,
  AsyncOperationAction,
  AsyncWebdaAction,
  checkActionUser,
  getActionOperationContext
} from "../asyncaction.model.js";
import type { AsyncJobService, JobInfo } from "./asyncjobservice.service.js";
import { AgentInfo, Runner, RunnerParameters } from "./runner.service.js";

/**
 * Type of action returned by LocalRunner
 */
export interface ServiceAction {
  /**
   * Info on the server running it
   */
  agent: AgentInfo;
  /**
   * Promise of the implementation
   *
   * Useful for unit test
   */
  promise: Promise<void>;
}

/**
 * Object receiving the captured logs
 */
export type ActionLogTarget = { patch(data: { logs: string[] }): Promise<any> };

/**
 * Keep log in memory and save it to the action object every 5s
 */
export class ActionMemoryLogger extends MemoryLogger {
  /**
   * Timeout
   */
  protected timeout?: NodeJS.Timeout;

  /**
   * Create a new ActionMemoryLogger instance
   * @param output - the worker output to listen to
   * @param level - the log level
   * @param limit - the maximum number of logs
   * @param action - the action to save logs to
   * @param logSaveDelay - delay before saving logs
   * @param format - the log format
   */
  constructor(
    output: WorkerOutput,
    level: WorkerLogLevel,
    limit: number,
    protected action: ActionLogTarget,
    public logSaveDelay: number,
    public format?: string
  ) {
    super(output, level, limit);
  }

  /**
   * Schedule a save on each message
   * @param msg - the message
   */
  onMessage(msg: WorkerMessage) {
    super.onMessage(msg);
    if (!this.timeout) {
      this.timeout = setTimeout(() => {
        // The end of the job saves them again
        this.save().catch(() => {});
      }, this.logSaveDelay);
    }
  }

  /**
   * Save the logs to the action
   */
  async save(): Promise<void> {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
    await this.action.patch({ logs: this.getLogs().map(msg => ConsoleLogger.format(msg, this.format)) });
  }

  /**
   * Close the logger and save the logs
   * @returns the save promise
   */
  async saveAndClose() {
    this.close();
    return this.save();
  }
}

/**
 * Add the log format to capture
 */
export class ServiceRunnerParameters extends RunnerParameters {
  /**
   * Define the log format (defaults to `ConsoleLoggerDefaultFormat`)
   */
  logFormat?: string;
  /**
   * How long before saving logs (in ms)
   *
   * @default 5000
   */
  logSaveDelay!: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.logSaveDelay ??= 5000;
    return this;
  }
}

/**
 * Run a Job locally on the server by spawning a child process
 *
 * @WebdaModda
 */
export default class ServiceRunner<T extends ServiceRunnerParameters = ServiceRunnerParameters> extends Runner<T> {
  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "logFormat", "logSaveDelay"];
  }

  /**
   * Rebuild an operation context if the action was loaded from a store
   * @param context - the stored context
   * @param system - the action runs as the system
   * @returns an operation context
   */
  protected getOperationContext(context: any, system: boolean = false): OperationContext {
    return getActionOperationContext(context, system);
  }

  /**
   * @override
   */
  runsInWorker(): boolean {
    return true;
  }

  /**
   * Save the progress of a job, unless it was launched again since
   * @param action - the action
   * @param data - what to save
   */
  protected async report(action: AsyncAction, data: Partial<AsyncAction>): Promise<void> {
    action.load({ ...data, _lastJobUpdate: Date.now() } as any);
    await action
      .getRepository()
      .patch(
        action.uuid,
        { ...data, _lastJobUpdate: action._lastJobUpdate } as any,
        action.__launch ? ("__launch" as any) : undefined,
        action.__launch as any
      );
  }

  /**
   * Return the service action
   * @inheritdoc
   * @param action - the action to launch
   * @param info - the job information
   * @returns the service action
   */
  async launchAction(action: AsyncAction, info: JobInfo): Promise<ServiceAction> {
    if (!(action instanceof AsyncWebdaAction || action instanceof AsyncOperationAction)) {
      this.log("ERROR", "Can only handle AsyncWebdaAction or AsyncOperationAction got", action.constructor.name);
      throw new Error("Can only handle AsyncWebdaAction or AsyncOperationAction got " + action.constructor.name);
    }

    // Launch within current process
    const promise = (async (action: AsyncWebdaAction | AsyncOperationAction) => {
      let logger;
      // The job does not run when this fails: it is not its error, the worker launches it again
      await this.report(<any>action, { status: "RUNNING" });
      try {
        this.log("INFO", "Job", action.uuid, "started");
        // Inject a MemoryLogger to capture and report any logs
        logger = new ActionMemoryLogger(
          useApplication()?.getWorkerOutput() || useWorkerOutput(),
          action.logLevel,
          useDynamicService<AsyncJobService>(info.JOB_ORCHESTRATOR)?.getParameters().logsLimit || 5000,
          { patch: data => this.report(<any>action, data) },
          this.parameters.logSaveDelay,
          this.parameters.logFormat
        );
        let results: any;
        if (action instanceof AsyncWebdaAction) {
          if (!action.serviceName || !action.method) throw new Error("Action service and method are required");
          const service = useDynamicService(action.serviceName);
          if (!service) throw new Error(`Service ${action.serviceName} was not found`);
          results = await (service as any)[action.method](...(action.arguments || []));
        } else {
          if (!action.operationId) throw new Error("Operation id is required");
          const ctx = this.getOperationContext(action.context, action.system);
          await checkActionUser(ctx);
          await callOperation(ctx, action.operationId);
          results = ctx.getOutput();
        }
        await logger.saveAndClose();

        await this.report(<any>action, { status: "SUCCESS", ...(results !== undefined ? { results } : {}) });
        this.log("INFO", "Job", action.uuid, "finished");
      } catch (err: unknown) {
        await logger?.saveAndClose();
        await this.report(<any>action, {
          status: "ERROR",
          errorMessage: (err as Error).message,
          errorName: (err as Error).name
        });
        this.log("ERROR", "Job", action.uuid, "errored", err);
      }
    })(action);

    return {
      agent: Runner.getAgentInfo(),
      promise
    };
  }
}

export { ServiceRunner };
