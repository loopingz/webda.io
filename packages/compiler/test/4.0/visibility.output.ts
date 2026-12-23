import { CoreModel } from "@webda/core";

/**
 * A model written for Webda 3
 */
export class Account extends CoreModel {
  login: string;
  /**
   * Last login
   * @readOnly
   */
  _lastLogin: Date;
  /** @readOnly */
  _noDoc: number;
  /**
   * Password hash
   * @serverOnly
   */
  __password: string;
  /** @serverOnly */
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
  /** @serverOnly */
  __secret: string;
}

export class NotAModel {
  _field: string;
  __field: string;
}
