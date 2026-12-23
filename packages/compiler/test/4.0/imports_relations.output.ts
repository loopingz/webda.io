import { CoreModel } from "@webda/core";
import { UuidModel as BaseModel, ModelRelated, ModelLink, ModelParent, type ModelRefWithCreate } from "@webda/models";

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
