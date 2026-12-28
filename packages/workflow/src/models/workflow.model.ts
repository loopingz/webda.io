import { CoreModel, type IOperationContext } from "@webda/core";
import type { TaskOptions } from "../graph.js";
import { useWorkflowControls } from "../hooks.js";

/**
 * A cron launching a stored workflow
 */
export interface StoredWorkflowCron {
  /**
   * Cron expression
   */
  cron: string;
  /**
   * Description
   */
  description?: string;
  /**
   * Flow input, by parameter name
   */
  input?: Record<string, any>;
}

/**
 * Limits of the session that saved a stored workflow
 */
export interface StoredWorkflowSession {
  /**
   * User the limits are for: they are ignored when it is not the last saver
   */
  userId: string;
  /**
   * Granted scopes, when restricted
   */
  scopes?: string[];
  /**
   * OAuth client id, when applicable
   */
  clientId?: string;
}

/**
 * A workflow defined at runtime: the same graph as a `.flow.ts` flow, stored as data
 *
 * Saving validates the graph (expressions, statement kinds, operations, `useSystem`); the WorkflowService registers
 * it as the operation `name` and its crons, which run as the user who saved it last, within the scopes of the session that saved it.
 *
 * @WebdaModel
 * @WebdaPlural Workflows
 */
export default class Workflow extends CoreModel {
  /**
   * Flow id: the operation launching it
   */
  name: string;
  /**
   * Names of the flow parameters, in order
   */
  params: string[];
  /**
   * JSON schema of the input
   */
  input: object;
  /**
   * The statements ({@link Stmt}[])
   */
  body: any[];
  /**
   * Default options of every task
   */
  options?: TaskOptions;
  /**
   * Crons launching the flow
   */
  crons?: StoredWorkflowCron[];
  /**
   * {@link flowVersion} of the graph, computed on save
   */
  version: string;
  /**
   * User id of the last save: the identity of its crons
   */
  updatedBy?: string;
  /**
   * Whether that user has an object: the crons then end with it
   */
  updatedByHadUser?: boolean;
  /**
   * Limits of the session of the last save: its crons keep them. Missing when it was saved before they were recorded
   */
  updatedAs?: StoredWorkflowSession;
  /**
   * Whether a caller who is not signed in may launch the flow
   * @default false
   */
  public?: boolean;

  /**
   * The system, and the users with the stored workflow role: the graph is not shown to the users who launch it
   * @param context - the caller
   * @param _action - the action
   * @returns true when allowed, the reason otherwise
   */
  async canAct(context: IOperationContext, _action: string): Promise<string | boolean> {
    if (context.isGlobalContext()) return true;
    if (!context.getCurrentUserId()) return "Authentication required";
    let role = "workflow-admin";
    try {
      role = useWorkflowControls().getStoredWorkflowRole();
    } catch {
      // No WorkflowService: the default role
    }
    const roles: string[] =
      context.getSession()?.roles ?? ((await context.getCurrentUser()) as any)?.getRoles?.() ?? [];
    return roles.includes(role) || `Role ${role} required`;
  }
}

export { Workflow };
