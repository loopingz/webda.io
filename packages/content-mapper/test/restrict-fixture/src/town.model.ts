import { Model } from "../models/index.js";
import { Action, Restrict } from "./decorators.js";

const NAME = "create";

/** @WebdaBehavior */
export class Lock {
  @Action()
  open() {}

  @Action()
  close() {}
}

/** @WebdaModel */
export class City extends Model {
  name: string;
}

/** @WebdaModel */
@Restrict
export class Vault extends Model {
  name: string;
}

/**
 * A list does not reopen what the parent restricts
 * @WebdaModel
 */
@Restrict("delete")
export class SmallVault extends Vault {}

/** @WebdaModel */
@Restrict()
export class Safe extends Model {
  name: string;
}

/** @WebdaModel */
@Restrict("create", "delete", "archive", "lock.open")
export class Order extends Model {
  lock: Lock;

  @Action()
  archive() {}
}

/** @WebdaModel */
export class PlainOrder extends Order {}

/** @WebdaModel */
@Restrict("query", "create")
export class SubOrder extends Order {}

/** @WebdaModel */
@Restrict("creat", "lock.brake", "Delete")
export class Typo extends Model {
  lock: Lock;
}

/** @WebdaModel */
@Restrict(NAME, ...[NAME])
export class Computed extends Model {}

@Restrict()
export class NotAModel {}
