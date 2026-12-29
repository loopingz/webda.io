import { CoreModel, User } from "@webda/core";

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
  /** @serverOnly */
  __secret: string;
}

/**
 * A behavior written for Webda 3: its `__` attributes are stored with the model holding it
 * @WebdaBehavior Demo/Credential
 */
export class Credential {
  /**
   * Hash
   * @serverOnly
   */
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
  /** @readOnly */
  _groups: string[];
}

/** Extends a model of the application, itself tagged */
export class SuperAdmin extends Tagged {
  /** @serverOnly */
  __token: string;
}
