import type { IOperationContext } from "@webda/core";
import { BelongTo, UuidModel } from "@webda/models";
import type { Project } from "./Project.model.js";

/**
 * A task to do in a project
 */
export class Task extends UuidModel {
  /**
   * What needs to be done
   * @minLength 1
   * @maxLength 200
   */
  title!: string;

  /**
   * Whether the task is finished
   */
  done!: boolean;

  /**
   * Project the task belongs to
   */
  project!: BelongTo<Project>;

  /**
   * Starter permission hook so the generated API works out of the box.
   * Webda is deny-by-default: replace this with real authorization rules before deploying to production.
   * @param _context - caller context
   * @param _action - operation action ("create", "get", "update", "delete", ...)
   * @returns true while developing locally
   */
  async canAct(_context: IOperationContext, _action: string): Promise<boolean | string> {
    return true;
  }
}
