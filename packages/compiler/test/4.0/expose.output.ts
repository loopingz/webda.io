import { CoreModel, Expose } from "@webda/core";

/**
 * A project
 */
export class Project extends CoreModel {
  name: string;
}

@Expose({ restrict: { create: true, delete: true } })
export class Task extends CoreModel {
  title: string;
}
