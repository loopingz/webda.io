import { CoreModel } from "@webda/core";

/**
 * A model written for Webda 3
 */
export class Account extends CoreModel {
  login: string;
  /**
   * Last login
   */
  _lastLogin: Date;
  _noDoc: number;
  /** Password hash */
  __password: string;
  __noDoc: string;
  /**
   * Already stated
   * @readOnly
   */
  _stated: string;
  /** @readonly */
  _lowercase: string;
  readonly _modifier: string;
  /** @serverOnly */
  __stated: string;
  /** @SchemaIgnore */
  __ignored: string;
  protected _protected: string;
  private __private: string;
  static _static: string;
  _method() {}
}

/**
 * @WebdaModel
 */
export class Tagged {
  __secret: string;
}

export class NotAModel {
  _field: string;
  __field: string;
}
