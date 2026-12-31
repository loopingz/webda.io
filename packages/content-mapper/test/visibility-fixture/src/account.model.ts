import { Model } from "../models/index.js";
import { Packaged } from "../packaged/index.js";

/**
 * A credential held by a model
 * @WebdaBehavior
 */
export class Credential {
  /** Written for Webda 3: reported */
  __hash?: string;
  /**
   * Stated
   * @serverOnly
   */
  __salt?: string;
  /** A client never writes the state of a behavior: not reported */
  _changedAt?: number;
}

/**
 * A model written for Webda 3
 * @WebdaModel
 */
export class Account extends Model {
  login: string;
  /** Reported: accepted from clients */
  _lastLogin: string;
  /** Reported: sent to clients */
  __password: string;
  /**
   * Stated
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
  credential: Credential;
  _method() {}
}

/**
 * A model that extends the one of a package
 * @WebdaModel
 */
export class Vault extends Packaged {
  label: string;
}
