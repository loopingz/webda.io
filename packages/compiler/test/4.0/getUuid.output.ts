import { CoreModel } from "@webda/core";
import { ModelLink } from "@webda/models";

export class Project extends CoreModel {
  name: string;
}

export class Country extends CoreModel {
  code: string;

  getUuid(): string {
    return this.code;
  }
}

export class Task extends CoreModel {
  project: ModelLink<Project>;
  country?: Country;

  describe(parent?: Project) {
    return `${this.getUUID()} in ${parent?.getUUID()}`;
  }

  location() {
    return [this.country.getUuid(), this.project.getUuid()];
  }
}

export const ids = (tasks: Task[]) => tasks.map(task => task.getUUID());
