import { CoreModel, User } from "@webda/core";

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
  /** @createdAt */
  _creationDate: Date;
  /** @updatedAt */
  _lastUpdate: Date;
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

/**
 * A behavior written for Webda 3: its `__` attributes are stored with the model holding it
 * @WebdaBehavior Demo/Credential
 */
export class Credential {
  /** Hash */
  __hash?: string;
  _changedAt?: number;
  /** @serverOnly */
  __stated?: string;
  /** @critical */
  __key?: string;
}

export class NotAModel {
  _field: string;
  __field: string;
}

/** Extends a model of the framework whose name does not end with Model */
export class Admin extends User {
  _groups: string[];
}

/** Extends a model of the application, itself tagged */
export class SuperAdmin extends Tagged {
  __token: string;
}
