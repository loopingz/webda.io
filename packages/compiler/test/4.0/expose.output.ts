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
@Restrict
export class Drawer extends CoreModel {
  vault: ModelParent<Vault>;
}

/** Nor has it, at any depth */
@Restrict
export class Folder extends CoreModel {
  drawer?: ModelParent<Drawer>;
}

@Restrict
export class Sheet extends CoreModel {
  folder: ModelParent<Folder>;
}

/** Inherits the parent it is nested under */
export class SmallDrawer extends Drawer {}

/** Inherits its exposure, not its parent */
@Restrict
export class Annex extends City {
  vault: ModelParent<Vault>;
}

/** No model of the framework was exposed */
@Restrict
export class Badge extends CoreModel {
  user: ModelParent<User>;
}

/** Nested under each other, none is a root */
@Restrict
export class Chicken extends CoreModel {
  egg: ModelParent<Egg>;
}

@Restrict
export class Egg extends CoreModel {
  chicken: ModelParent<Chicken>;
}

/** Its parent had a route */
export class District extends CoreModel {
  city: ModelParent<City>;
}

@Restrict("delete")
export class House extends CoreModel {
  district: ModelParent<District>;
}

/** Extends a nested model: not listed under the parent it inherits */
@Restrict
export class SubDistrict extends District {}

/** Neither is it without its own decorator */
@Restrict
export class PlainDistrict extends District {}

/** Nested under a model without route */
@Restrict
export class Alley extends CoreModel {
  district: ModelParent<SubDistrict>;
}

/** The class it extends is not registered: it is the first nested one */
class BaseLane extends CoreModel {
  city: ModelParent<City>;
}

export class Lane extends BaseLane {}
