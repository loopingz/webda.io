import { Operation, Service, useLog } from "@webda/core";
import { Task } from "../models/Task.model.js";

/**
 * Parameters of TaskService, set in webda.config.json
 */
export class TaskServiceParameters extends Service.Parameters {}

/**
 * Behaviour spanning several tasks
 *
 * @WebdaModda
 */
export class TaskService<T extends TaskServiceParameters = TaskServiceParameters> extends Service<T> {
  /**
   * Parameters
   */
  static Parameters = TaskServiceParameters;

  /**
   * Count the open and finished tasks of a project
   * @param project - project uuid
   * @returns task counts
   */
  @Operation()
  async summary(project: string): Promise<{ open: number; done: number }> {
    let open = 0;
    let done = 0;
    // query() returns one page, iterate() follows them all
    for await (const task of Task.iterate("project = ?", [project])) {
      if (task.done) done++;
      else open++;
    }
    useLog("INFO", "Summary of project", project);
    return { open, done };
  }
}
