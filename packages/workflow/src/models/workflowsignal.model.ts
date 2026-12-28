import { CoreModel, type IOperationContext } from "@webda/core";

/**
 * A signal sent before any instance waited for it, kept until `expiresAt`
 *
 * The first wait on the same `(event, key)` whose instance accepts the sender consumes it, among the instances the
 * sender named if any.
 *
 * @WebdaModel
 * @WebdaPlural WorkflowSignals
 */
export default class WorkflowSignal extends CoreModel {
  /**
   * Event name
   */
  event: string;
  /**
   * Business key
   */
  key: string;
  /**
   * Payload, the result of the wait
   */
  payload?: any;
  /**
   * User id of the sender
   */
  senderId?: string;
  /**
   * Ident used by the sender
   */
  senderIdent?: string;
  /**
   * Whether the sender has a user object: the signal is then ignored once that user is deleted
   */
  senderHadUser?: boolean;
  /**
   * Sent by the system
   */
  system?: boolean;
  /**
   * The only instance it is for, when the sender named one
   */
  targetInstance?: string;
  /**
   * User id of the only launcher it is for, when the sender named one
   */
  targetLauncher?: string;
  /**
   * When it was sent (ms)
   */
  createdAt: number;
  /**
   * When it can no longer be consumed (ms)
   */
  expiresAt: number;

  /**
   * Only the system: signals are written and consumed by the WorkflowService
   * @param context - the caller
   * @returns true for the system
   */
  canAct(context: IOperationContext): string | boolean {
    return context.isGlobalContext() || "Signals are handled by the WorkflowService only";
  }
}

export { WorkflowSignal };
