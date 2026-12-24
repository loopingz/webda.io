import { Action, CoreModel, Restrict, ModelParent, User } from "@webda/core";
import { helper } from "./helper";

/**
 * Exposed
 */
export class City extends CoreModel {
  name: string;
}

export class Street extends CoreModel {}

export class Square extends CoreModel {}

export class Bridge extends CoreModel {}

export class Tunnel extends CoreModel {}

/** Create and delete only */
@Restrict("create", "delete")
export class Task extends CoreModel {
  title: string;
}

// `update` was PUT and PATCH
@Restrict("create", "update", "patch", "delete")
export class Report extends CoreModel {}

@Restrict("delete")
export class Note extends CoreModel {}

/** The actions were never restricted: the list stays explicit */
@Restrict("create", "update", "patch", "query", "get", "delete")
export class Order extends CoreModel {
  @Action()
  async ship() {}
}

/**
 * Never exposed
 */
@Restrict
export class Vault extends CoreModel {
  code: string;
}

/** Extends a model of the framework that is not named so */
@Restrict
export class Member extends User {}

/** Hidden with its parent */
export class SmallVault extends Vault {}

/** Inherits the exposure of its parent */
export class SubTask extends Task {}

/** More restricted than its parent */
@Restrict("create", "delete", "query")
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
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}
