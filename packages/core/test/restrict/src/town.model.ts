import { UuidModel } from "@webda/models";
import { Action } from "../../../src/models/decorator.js";
import { Restrict } from "../../../src/models/restrict.js";

/** Restricts its own static action, by a replacement */
@Restrict.replace("rebuild")
export class Station extends UuidModel {
  /**
   * Allow everything: the restrictions alone decide
   * @returns true
   */
  static canAct(): boolean {
    return true;
  }

  /** Static action */
  @Action()
  static async rebuild(): Promise<void> {}

  /** Action on an object */
  @Action()
  async archive(): Promise<void> {}
}

/** Declares nothing */
export class Substation extends Station {}

/** Adds to what it inherits */
@Restrict("archive")
export class ClosedStation extends Substation {}

/** Restricts its own static action */
@Restrict("rebuild")
export class Yard extends UuidModel {
  /**
   * Allow everything: the restrictions alone decide
   * @returns true
   */
  static canAct(): boolean {
    return true;
  }

  /** Static action */
  @Action()
  static async rebuild(): Promise<void> {}
}

/** Declares nothing */
export class SmallYard extends Yard {}

/** Read only */
@Restrict("create", "update", "patch", "delete")
export class Depot extends UuidModel {
  /**
   * Allow everything: the restrictions alone decide
   * @returns true
   */
  static canAct(): boolean {
    return true;
  }
}

/**
 * In no module: only its decorator tells the replacement
 * @WebdaIgnore
 */
@Restrict.replace("delete")
export class Middle extends Depot {}

/** Looser than Depot, by the class between them */
export class OpenDepot extends Middle {}
