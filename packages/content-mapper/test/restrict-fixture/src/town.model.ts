import type { Alarm } from "../models/alarm.js";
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
@Restrict.replace("delete", "archive")
export class OpenOrder extends Order {}

/** @WebdaModel */
export class PlainOpenOrder extends OpenOrder {}

/** @WebdaModel */
@Restrict("query")
export class SubOpenOrder extends OpenOrder {}

/** @WebdaModel */
@Restrict.replace("get")
export class LastOrder extends SubOpenOrder {}

/** @WebdaModel */
@Restrict.replace("delete")
export class OpenVault extends Vault {}

/** @WebdaModel */
@Restrict.replace()
export class EmptyReplace extends Order {}

/** @WebdaModel */
@Restrict.replace
export class BareReplace extends Order {}

/** @WebdaModel */
@Restrict("query")
@Restrict.replace("delete")
export class BothOrder extends Order {}

/** @WebdaModel */
@Restrict.replace("delete", "drop")
export class TypoReplace extends Order {}

/** @WebdaModel */
@Restrict.replace(NAME)
export class ComputedReplace extends Order {}

/** @WebdaModel */
@Restrict("creat", "lock.brake", "Delete")
export class Typo extends Model {
  lock: Lock;
}

/**
 * The behavior of a dependency: its actions are not known here
 * @WebdaModel
 */
@Restrict("alarm.arm", "alarms.arm")
export class House extends Model {
  alarm: Alarm;
}

/** @WebdaModel */
@Restrict(NAME, ...[NAME])
export class Computed extends Model {}

@Restrict()
export class NotAModel {}

@Restrict.replace("delete")
export class NotAModelEither {}
