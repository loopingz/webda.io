import { useContext } from "@webda/core";
import { createHash } from "node:crypto";
import { BUILTINS } from "../graph.js";
import { WorkflowInstance } from "../models/workflowinstance.model.js";
import { WorkflowTask, type WorkflowTaskStatus } from "../models/workflowtask.model.js";
import { type StoredWorkflowSession } from "../models/workflow.model.js";

/**
 * Output schema of every flow launch operation
 */
export const LAUNCH_OUTPUT_SCHEMA = "Webda/WorkflowLaunch.output";

/**
 * Status of a task error that is never retried: the same call would fail the same way
 */
export const NOT_RETRYABLE_STATUS: Record<number, string> = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound"
};

/**
 * An error of a task, as the engine reports it in the flow
 */
export class TaskError extends Error {
  /**
   * Create a new TaskError instance
   * @param code - error code
   * @param message - error message
   * @param retryable - whether another attempt may succeed
   */
  constructor(
    public code: string,
    message: string,
    public retryable: boolean = true
  ) {
    super(message);
  }
}

/**
 * Statuses of a task row that will still produce an outcome
 */
export const LIVE_TASK: WorkflowTaskStatus[] = ["PENDING", "RUNNING", "WAITING_EVENT", "WAITING_CHILD"];

/**
 * `runAt` of a wait without timeout (JSON has no Infinity)
 */
export const NO_TIMEOUT = Number.MAX_SAFE_INTEGER;

/**
 * Built-ins an instance waits on: when all its pending tasks are of these, it is WAITING
 */
export const WAITING_OPERATIONS: string[] = [BUILTINS.Sleep, BUILTINS.WaitForEvent];

/**
 * Query of the waits on an event and a key
 */
export const WAITS = "status = 'WAITING_EVENT' AND event = ? AND eventKey = ?";

/**
 * Statement kinds of a flow graph, with their expression fields
 */
export const STATEMENT_EXPRESSIONS: Record<string, string[]> = {
  task: ["input"],
  assign: ["value"],
  if: ["cond"],
  forOf: ["items"],
  while: ["cond"],
  try: [],
  parallel: [],
  map: ["items"],
  return: ["value"],
  throw: ["value"]
};

/**
 * Operation id syntax
 */
export const OPERATION_ID = /^([A-Z][A-Za-z0-9]*\.)*([A-Z][a-zA-Z0-9]*)$/;

/**
 * A stored workflow registered on this replica
 */
export interface RegisteredStoredFlow {
  /**
   * Flow ID
   */
  flowId: string;
  /**
   * Version
   */
  version: string;
  /**
   * Updated by
   */
  updatedBy?: string;
  /**
   * Limits of the session of the last save
   */
  updatedAs?: StoredWorkflowSession;
  /**
   * Whether anybody may launch it
   */
  public: boolean;
  /**
   * Whether that user has an object
   */
  updatedByHadUser?: boolean;
  /**
   * JSON of its crons, to notice a change
   */
  crons: string;
  /**
   * Export ids of the crons registered for it: only those are removed
   */
  cronIds: string[];
}

/**
 * Whether an object is an instance of a class with this name, its own or an ancestor
 * @param object - the object
 * @param className - the class name
 * @returns true when a constructor of its prototype chain has this name
 */
export function isInstanceOfClass(object: any, className: string): boolean {
  for (let proto = object ? Object.getPrototypeOf(object) : null; proto; proto = Object.getPrototypeOf(proto)) {
    if (proto.constructor?.name === className) return true;
  }
  return false;
}

/**
 * Abort reason of an attempt whose outcome must not be written: its lease was lost, or the service stopped
 */
export const DROPPED = "WorkflowAttemptDropped";

/**
 * Abort signal of the current workflow task attempt
 *
 * It is aborted on timeout, when the worker loses the task lease, and when the service stops. An operation run by a
 * workflow should observe it to stop early: an attempt that keeps running is ignored, and the task may run again
 * (operations are assumed idempotent).
 * @returns the signal, undefined outside a workflow task
 */
export function useAbortSignal(): AbortSignal | undefined {
  try {
    return useContext()?.getExtension?.<AbortSignal>("abortSignal");
  } catch {
    // A context without extensions (the global context)
    return undefined;
  }
}

/**
 * An attempt running on this replica
 */
export interface RunningAttempt {
  /**
   * Task
   */
  task: WorkflowTask;
  /**
   * Controller
   */
  controller: AbortController;
}

/**
 * Whether an instance still runs
 * @param instance - the instance
 * @returns true when RUNNING or WAITING
 */
export function isActive(instance?: WorkflowInstance): boolean {
  return instance?.status === "RUNNING" || instance?.status === "WAITING";
}

/**
 * Size of a value once stored
 * @param value - the value
 * @returns its bytes of JSON
 */
export function jsonSize(value: any): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

/**
 * Place of a child flow in the tree of its first launch
 */
export interface TreePlace {
  /**
   * Uuid of the first instance
   */
  root: string;
  /**
   * Number of instances that wait for this one, one through the other
   */
  depth: number;
}

/**
 * What a signal is for, as its sender named it
 */
export interface SignalTarget {
  /**
   * Uuid of the only instance it is for
   */
  instance?: string;
  /**
   * User id of the only launcher it is for
   */
  launcher?: string;
}

/**
 * Whether an instance is one a signal is for
 * @param instance - the instance
 * @param target - what the sender named
 * @returns false when the sender named another instance or launcher
 */
export function isTarget(instance: WorkflowInstance, target: SignalTarget): boolean {
  return (
    (target.instance ?? instance.uuid) === instance.uuid &&
    (target.launcher ?? instance.launcher?.userId) === instance.launcher?.userId
  );
}

/**
 * Whether a signal is for an instance
 *
 * A user chooses the input of the flow, so the key it waits for: the wait of a user only takes the signals that name it,
 * and those the user sends.
 * @param instance - the instance waiting
 * @param target - what the sender named
 * @param sender - user id of the sender, undefined for the system
 * @returns true when the signal is for it
 */
export function isReached(instance: WorkflowInstance, target: SignalTarget, sender?: string): boolean {
  if (isNamed(target)) return isTarget(instance, target);
  return !!instance.launcher?.system || (!!sender && sender === instance.launcher?.userId);
}

/**
 * Whether the sender of a signal named somebody
 * @param target - what the sender named
 * @returns true when it named an instance or a launcher
 */
export function isNamed(target: SignalTarget): boolean {
  return (target.instance ?? target.launcher ?? undefined) !== undefined;
}

/**
 * Uuid of the n-th row of a task key: the same for every worker, so two advances cannot create it twice
 * @param instance - instance uuid
 * @param key - task key
 * @param index - row index of the key, from 1
 * @returns a uuid
 */
export function taskUuid(instance: string, key: string, index: number): string {
  const h = createHash("sha256").update(`${instance}\n${key}\n${index}`).digest("hex");
  return `${h.substring(0, 8)}-${h.substring(8, 12)}-5${h.substring(13, 16)}-a${h.substring(17, 20)}-${h.substring(20, 32)}`;
}
