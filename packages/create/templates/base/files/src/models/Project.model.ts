import type { IOperationContext } from "@webda/core";
import { OneToMany, UuidModel } from "@webda/models";
import type { Task } from "./Task.model.js";

/**
 * A project groups tasks
 */
export class Project extends UuidModel {
  /**
   * Project name
   * @minLength 1
   * @maxLength 100
   */
  name!: string;

  /**
   * Tasks of the project
   */
  tasks!: OneToMany<Task, Project, "project">;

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
