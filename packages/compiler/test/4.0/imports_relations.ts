import { CoreModel, ModelLink, ModelParent, ModelRelated, UuidModel as BaseModel } from "@webda/core";
import type { ModelRefWithCreate } from "@webda/core";

export class Project extends BaseModel {
  tasks: ModelRelated<Task, "project">;
}

export class Task extends CoreModel {
  project: ModelParent<Project>;
  blockedBy: ModelLink<Task>;
}

export function getTask(uuid: string): ModelRefWithCreate<Task> {
  return Task.ref(uuid);
}
