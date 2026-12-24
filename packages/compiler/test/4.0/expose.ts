import { Action, CoreModel, Expose, ModelParent, User } from "@webda/core";
import { helper } from "./helper";

/**
 * Exposed
 */
@Expose()
export class City extends CoreModel {
  name: string;
}

@Expose
export class Street extends CoreModel {}

@Expose({})
export class Square extends CoreModel {}

@Expose({ restrict: {} })
export class Bridge extends CoreModel {}

@Expose({ restrict: { create: false } })
export class Tunnel extends CoreModel {}

/** Create and delete only */
@Expose({ restrict: { create: true, delete: true } })
export class Task extends CoreModel {
  title: string;
}

// `update` was PUT and PATCH
@Expose({
  restrict: {
    create: true,
    update: true,
    delete: true
  }
})
export class Report extends CoreModel {}

@Expose({ restrict: { "delete": true, get: false } })
export class Note extends CoreModel {}

/** The actions were never restricted: the list stays explicit */
@Expose({ restrict: { create: true, update: true, query: true, get: true, delete: true } })
export class Order extends CoreModel {
  @Action()
  async ship() {}
}

/**
 * Never exposed
 */
export class Vault extends CoreModel {
  code: string;
}

/** Extends a model of the framework that is not named so */
export class Member extends User {}

/** Hidden with its parent */
export class SmallVault extends Vault {}

/** Inherits the exposure of its parent */
export class SubTask extends Task {}

/** More restricted than its parent */
@Expose({ restrict: { create: true, delete: true, query: true } })
export class PrivateTask extends Task {}

/** Not a model */
export class Service {
  helper = helper;
}

/** Not registered */
class Internal extends CoreModel {}

/**
 * Left out of the module
 * @WebdaIgnore
 */
export class Ignored extends CoreModel {}

/** Its parent had no route */
@Expose()
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
