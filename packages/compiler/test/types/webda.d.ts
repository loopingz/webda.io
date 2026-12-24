/**
 * Minimal Webda 4 typings for the fixtures: the compiler does not depend on the packages it migrates applications to
 */
declare module "@webda/models" {
  export class Model {
    getUUID(): string;
  }
  export class UuidModel extends Model {
    uuid: string;
  }
  export class ModelLink<T extends Model> {
    get(): Promise<T>;
    toString(): string;
  }
}
declare module "@webda/core" {
  import { UuidModel } from "@webda/models";
  export class CoreModel extends UuidModel {}
}
