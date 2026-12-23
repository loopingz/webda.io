import { Service } from "@webda/core";
import type { Project } from "../models/project.model";
import { Status } from "../models/status";
import { Task } from '../models/task.model.js';

export * from "../models/project.model";
export { Task as RenamedTask } from "../models/task.model";

export type LazyTask = import("../models/task.model.js").Task;

export class MyService extends Service {
  async build(project: Project) {
    const { Task: Lazy } = await import("../models/task.model.js");
    return [new Task(), new Lazy(), project, Status.OPEN];
  }
}
