import { CoreModel, type IOperationContext } from "@webda/core";
import type { FlowError, TaskOptions } from "../graph.js";
import { canReadWorkflow, isSystemStepError, publicError, type WorkflowPublicError } from "./workflowinstance.model.js";

/**
 * Status of a task attempt
 */
export type WorkflowTaskStatus =
  "PENDING" | "RUNNING" | "WAITING_EVENT" | "WAITING_CHILD" | "SUCCESS" | "ERROR" | "CANCELLED";

/**
 * What a client reads of a task attempt: its state, without its input nor its result
 */
export interface WorkflowTaskDTO {
  /**
   * Uuid
   */
  uuid: string;
  /**
   * Uuid of the workflow instance
   */
  instance: string;
  /**
   * Task key
   */
  key: string;
  /**
   * Operation id or built-in
   */
  operation: string;
  /**
   * Attempt number, starting at 1
   */
  attempt: number;
  /**
   * Current status
   */
  status: WorkflowTaskStatus;
  /**
   * When the task becomes runnable (ms)
   */
  runAt: number;
  /**
   * Start of the attempt (ms)
   */
  startedAt?: number;
  /**
   * End of the attempt (ms)
   */
  endedAt?: number;
  /**
   * Error of the attempt
   */
  error?: WorkflowPublicError;
  /**
   * Message of the error, unless the attempt ran as the system
   */
  errorMessage?: string;
  /**
   * User id of the instance launcher
   */
  launcherId?: string;
  /**
   * Event a `Wait.ForEvent` waits for
   */
  event?: string;
  /**
   * Business key a `Wait.ForEvent` waits for
   */
  eventKey?: string;
  /**
   * The only users allowed to signal the wait
   */
  allow?: string[];
  /**
   * Child instance
   */
  child?: string;
}

/**
 * One attempt of a task of a workflow instance
 *
 * The clients read a {@link WorkflowTaskDTO}.
 *
 * @WebdaModel
 * @WebdaPlural WorkflowTasks
 */
export default class WorkflowTask extends CoreModel {
  /**
   * Uuid of the workflow instance
   */
  instance: string;
  /**
   * Task key in the instance journal
   */
  key: string;
  /**
   * Operation id or built-in
   */
  operation: string;
  /**
   * Operation input
   */
  input: any;
  /**
   * Task options, flow defaults included
   */
  options: TaskOptions;
  /**
   * Attempt number, starting at 1
   */
  attempt: number;
  /**
   * Current status
   */
  status: WorkflowTaskStatus;
  /**
   * When the task becomes runnable (ms)
   */
  runAt: number;
  /**
   * Worker holding the lease
   */
  owner?: string;
  /**
   * End of the lease (ms), 0 when free
   */
  leaseUntil: number;
  /**
   * Result of the attempt
   */
  output?: any;
  /**
   * Error of the attempt
   */
  error?: FlowError;
  /**
   * Start of the attempt (ms)
   */
  startedAt?: number;
  /**
   * End of the attempt (ms)
   */
  endedAt?: number;
  /**
   * User id of the instance launcher, for canAct
   */
  launcherId?: string;
  /**
   * Event a `Wait.ForEvent` waits for
   */
  event?: string;
  /**
   * Business key a `Wait.ForEvent` waits for
   */
  eventKey?: string;
  /**
   * The only users allowed to signal the wait, besides the system. Without it, the launcher is
   */
  allow?: string[];
  /**
   * The wait was resolved by a signal: `output` holds its payload
   */
  signaled?: boolean;
  /**
   * Child instance of a `WAITING_CHILD` task
   */
  child?: string;

  /**
   * Launcher and system may read, writes go through the service only
   * @param context - the caller
   * @param action - the action
   * @returns true when allowed, the reason otherwise
   */
  canAct(context: IOperationContext, action: string): string | boolean {
    if (!context.isGlobalContext() && action !== "get" && action !== "query") {
      return "Workflow tasks are written through the WorkflowService only";
    }
    return canReadWorkflow(context, action, this.launcherId);
  }

  /**
   * Public form: the input and the result can hold what the system passed from a step to another
   * @returns the state of the attempt
   */
  toDTO(): WorkflowTaskDTO;
  toDTO(): any;
  toDTO(): any {
    const { input, output, options, error, owner, leaseUntil, signaled, ...dto } = super.toDTO() as any;
    return { ...dto, ...publicError(error, !!error && isSystemStepError(error, this.operation, options)) };
  }
}

export { WorkflowTask };
