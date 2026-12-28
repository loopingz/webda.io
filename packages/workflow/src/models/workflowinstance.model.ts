import { Action, CoreModel, type IOperationContext, type MfaState } from "@webda/core";
import { useWorkflowControls } from "../hooks.js";
import { sameError, type FlowDefinitionData, type FlowError, type Journal, type TaskOptions } from "../graph.js";
import { statementIdOf, statementsOf } from "../interpreter.js";

/**
 * Status of a workflow instance
 */
export type WorkflowInstanceStatus = "RUNNING" | "WAITING" | "SUCCESS" | "ERROR" | "CANCELLED";

/**
 * Who launched a workflow: the steps run as this identity
 */
export interface WorkflowLauncher {
  /**
   * User id of the launcher
   */
  userId?: string;
  /**
   * Ident used by the launcher to log in
   */
  identId?: string;
  /**
   * Whether the launcher has a user object: the flow then stops running as them once it is deleted
   */
  hadUser?: boolean;
  /**
   * Granted scopes of the launcher session, when restricted
   */
  scopes?: string[];
  /**
   * OAuth client id of the launcher session, when applicable
   */
  clientId?: string;
  /**
   * MFA state of the launcher session
   */
  mfa?: MfaState;
  /**
   * MFA verification timestamp of the launcher session
   */
  mfaAt?: number;
  /**
   * Principal of the application that launched it, when no user did: the steps run without identity
   */
  application?: string;
  /**
   * Launched by the system
   */
  system?: boolean;
}

/**
 * Actions allowed to the launcher of a workflow: reads, signals and the controls
 */
const LAUNCHER_ACTIONS = ["get", "query", "signal", "cancel", "retry", "migrate"];

/**
 * Whether a caller may read or control an object launched by `launcherId`
 * @param context - the caller
 * @param action - the action
 * @param launcherId - user id of the launcher
 * @returns true when allowed, the reason otherwise
 */
export function canReadWorkflow(context: IOperationContext, action: string, launcherId?: string): string | boolean {
  if (context.isGlobalContext()) {
    return true;
  }
  if (!LAUNCHER_ACTIONS.includes(action)) {
    return "Workflows are written through the WorkflowService only";
  }
  const userId = context.getCurrentUserId();
  if (!userId || userId !== launcherId) {
    return "Only the launcher can read a workflow";
  }
  return true;
}

/**
 * An error, as the launcher sees it. Its message is in `errorMessage`
 */
export interface WorkflowPublicError {
  /**
   * Code
   */
  code: string;
  /**
   * Operation
   */
  operation: string;
}

/**
 * Public form of an error
 * @param error - the error
 * @param system - whether a step run as the system raised it
 * @returns its code and operation, and its message unless the system raised it
 */
export function publicError(
  error: FlowError | undefined,
  system: boolean
): { error?: WorkflowPublicError; errorMessage?: string } {
  if (!error) return {};
  return {
    error: { code: error.code, operation: error.operation },
    ...(system ? {} : { errorMessage: error.message })
  };
}

/**
 * Whether the error of a step may come from the system
 *
 * The errors stored before they were marked are told by the step: run as the system, or a child flow whose own step
 * failed, that nothing tells the identity of.
 * @param error - the error
 * @param operation - the operation of the step
 * @param options - the options of the step, with the defaults of the flow
 * @returns true when it does, or when nothing tells
 */
export function isSystemStepError(error: FlowError, operation: string, options?: TaskOptions): boolean {
  return error.system ?? (!!options?.useSystem || error.operation !== operation);
}

/**
 * Whether the error of an instance may come from the system
 * @param instance - the instance
 * @returns true when the step that raised it ran as the system, or when nothing tells
 */
export function isSystemError(
  instance: Pick<WorkflowInstance, "definition" | "journal"> & { error?: FlowError }
): boolean {
  const { error, definition, journal } = instance;
  if (!error) return false;
  if (error.system !== undefined) return error.system;
  const statements = statementsOf(definition);
  return Object.entries(journal).some(([key, entry]) => {
    if (!("error" in entry) || !sameError(entry.error, error)) return false;
    const stmt = statements.get(statementIdOf(key));
    return isSystemStepError(entry.error, stmt?.operation, { ...definition.options, ...stmt?.options });
  });
}

/**
 * A finished step of an instance, without its input nor its result
 */
export interface WorkflowStep {
  /**
   * Task key
   */
  key: string;
  /**
   * Operation, missing when the step is not in the graph any more
   */
  operation?: string;
  /**
   * How it ended
   */
  status: "SUCCESS" | "ERROR";
  /**
   * When it ended (ms)
   */
  at?: number;
}

/**
 * What a client reads of an instance: its state, its output and its steps, without the graph, the input nor the
 * results of the steps
 */
export interface WorkflowInstanceDTO {
  /**
   * Uuid
   */
  uuid: string;
  /**
   * Flow id
   */
  flowId: string;
  /**
   * Version of the flow
   */
  version: string;
  /**
   * Current status
   */
  status: WorkflowInstanceStatus;
  /**
   * Identity the steps run as
   */
  launcher: WorkflowLauncher;
  /**
   * Flow output, once SUCCESS
   */
  output?: any;
  /**
   * Uncaught error, once ERROR
   */
  error?: WorkflowPublicError;
  /**
   * Message of the uncaught error, unless a step run as the system raised it
   */
  errorMessage?: string;
  /**
   * Finished steps, in order
   */
  steps: WorkflowStep[];
  /**
   * Revision of the instance
   */
  revision: number;
  /**
   * Parent instance and task key of a child flow
   */
  parent?: { instance: string; key: string };
  /**
   * First instance of the tree of a child flow
   */
  root?: string;
  /**
   * Number of instances that wait for this one, one through the other
   */
  depth?: number;
  /**
   * Creation time (ms)
   */
  createdAt: number;
  /**
   * Last update time (ms)
   */
  updatedAt: number;
}

/**
 * A running (or finished) flow: its pinned definition, input and journal of task outcomes
 *
 * The clients read a {@link WorkflowInstanceDTO}.
 *
 * @WebdaModel
 * @WebdaPlural WorkflowInstances
 */
export default class WorkflowInstance extends CoreModel {
  /**
   * Flow id: the operation id launching the flow
   */
  flowId: string;
  /**
   * Version of the pinned definition
   */
  version: string;
  /**
   * The definition the instance runs, pinned at launch
   */
  definition: FlowDefinitionData;
  /**
   * Flow input, by parameter name
   */
  input: Record<string, any>;
  /**
   * Outcomes of the finished tasks, by task key
   */
  journal: Journal;
  /**
   * Current status
   */
  status: WorkflowInstanceStatus;
  /**
   * Identity the steps run as
   */
  launcher: WorkflowLauncher;
  /**
   * Flow output, once SUCCESS
   */
  output?: any;
  /**
   * Uncaught error, once ERROR
   */
  error?: FlowError;
  /**
   * Revision of the instance, incremented by every write (compare-and-set)
   */
  revision: number;
  /**
   * Parent instance and task key of a child flow
   */
  parent?: { instance: string; key: string };
  /**
   * First instance of the tree of a child flow, awaited or started
   */
  root?: string;
  /**
   * Number of instances that wait for this one, one through the other
   */
  depth?: number;
  /**
   * Number of child flows its tree has tried to launch, on the first instance: at least those not finished
   */
  descendants?: number;
  /**
   * Creation time (ms)
   */
  createdAt: number;
  /**
   * Last update time (ms)
   */
  updatedAt: number;

  /**
   * Launcher and system may read, writes go through the service only
   * @param context - the caller
   * @param action - the action
   * @returns true when allowed, the reason otherwise
   */
  canAct(context: IOperationContext, action: string): string | boolean {
    return canReadWorkflow(context, action, this.launcher?.userId);
  }

  /**
   * Public form: the graph, the input and the results of the steps can hold what the system passed from a step to
   * another, the server code reads them on the object
   * @returns the state, the output and the steps
   */
  toDTO(): WorkflowInstanceDTO;
  toDTO(): any;
  toDTO(): any {
    const { definition, input, journal, error, descendants, ...dto } = super.toDTO() as any;
    const statements = statementsOf(this.definition ?? { body: [] });
    return {
      ...dto,
      ...publicError(error, isSystemError(this)),
      steps: Object.entries(this.journal ?? {})
        .sort(([, a], [, b]) => (a.seq ?? a.at ?? 0) - (b.seq ?? b.at ?? 0))
        .map(([key, entry]) => ({
          key,
          operation: statements.get(statementIdOf(key))?.operation,
          status: "error" in entry ? "ERROR" : "SUCCESS",
          at: entry.at
        }))
    };
  }

  /**
   * Cancel the instance, its live tasks and the children it waits on
   */
  @Action({ rest: { method: "POST" } })
  async cancel(): Promise<void> {
    await useWorkflowControls().cancelInstance(this.uuid);
  }

  /**
   * Restart a failed instance from its failed task, keeping the outcomes before it
   */
  @Action({ rest: { method: "POST" } })
  async retry(): Promise<void> {
    await useWorkflowControls().retryInstance(this.uuid);
  }

  /**
   * Move a running instance to the current version of its flow
   * @param version - another version, for the system only
   */
  @Action({ rest: { method: "POST" } })
  async migrate(version?: string): Promise<void> {
    await useWorkflowControls().migrateInstance(this.uuid, version);
  }
}

export { WorkflowInstance };
