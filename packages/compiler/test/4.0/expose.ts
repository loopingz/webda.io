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

/** Nor has it, at any depth */
@Expose({ restrict: { create: true } })
export class Folder extends CoreModel {
  drawer?: ModelParent<Drawer>;
}

@Expose()
export class Sheet extends CoreModel {
  folder: ModelParent<Folder>;
}

/** Inherits the parent it is nested under */
export class SmallDrawer extends Drawer {}

/** Inherits its exposure, not its parent */
export class Annex extends City {
  vault: ModelParent<Vault>;
}

/** No model of the framework was exposed */
@Expose()
export class Badge extends CoreModel {
  user: ModelParent<User>;
}

/** Nested under each other, none is a root */
@Expose()
export class Chicken extends CoreModel {
  egg: ModelParent<Egg>;
}

@Expose()
export class Egg extends CoreModel {
  chicken: ModelParent<Chicken>;
}

/** Its parent had a route */
@Expose()
export class District extends CoreModel {
  city: ModelParent<City>;
}

@Expose({ restrict: { delete: true } })
export class House extends CoreModel {
  district: ModelParent<District>;
}

/** Extends a nested model: not listed under the parent it inherits */
@Expose()
export class SubDistrict extends District {}

/** Neither is it without its own decorator */
export class PlainDistrict extends District {}

/** Nested under a model without route */
@Expose({ restrict: { delete: true } })
export class Alley extends CoreModel {
  district: ModelParent<SubDistrict>;
}

/** The class it extends is not registered: it is the first nested one */
class BaseLane extends CoreModel {
  city: ModelParent<City>;
}

@Expose()
export class Lane extends BaseLane {}
