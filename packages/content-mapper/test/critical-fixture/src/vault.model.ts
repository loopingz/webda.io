import { Model } from "../models/index.js";

/**
 * A credential held by a model
 * @WebdaBehavior
 */
export class Credential {
  /**
   * Its hash
   * @critical
   */
  __hash?: string;
  /** @serverOnly */
  __revision?: number;
  changedAt?: number;
}

/**
 * Declares the attribute again, without the tag
 * @WebdaBehavior
 */
export class StrongCredential extends Credential {
  __hash?: string;
  cost: number;
}

/**
 * Declares nothing again
 * @WebdaBehavior
 */
export class DatedCredential extends Credential {
  expiresAt?: number;
}

/**
 * A model with a secret of its own
 * @WebdaModel
 */
export class Vault extends Model {
  name: string;
  /** @critical */
  public __token!: string;
  /** @critical */
  readonly __seal?: string;
  credential: Credential;
}

/** Neither a model nor a behavior */
export class Settings {
  /** @critical */
  apiKey: string;
}

/** Not an attribute of a class */
export interface Options {
  /** @critical */
  secret: string;
}
