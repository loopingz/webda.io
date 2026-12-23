import { Service } from "@webda/core";
import type { Project } from "../models/project";
import { Status } from "../models/status";
import { Task } from '../models/task.js';

export * from "../models/project";
export { Task as RenamedTask } from "../models/task";

export type LazyTask = import("../models/task.js").Task;

export class MyService extends Service {
  async build(project: Project) {
    const { Task: Lazy } = await import("../models/task.js");
    return [new Task(), new Lazy(), project, Status.OPEN];
  }
}
