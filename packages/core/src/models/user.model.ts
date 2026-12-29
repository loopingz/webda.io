import { IOperationContext } from "../contexts/icontext.js";
import { bind } from "@webda/ql";
import { Password, V3_PASSWORD_MAPPED } from "./password.model.js";
import { MFA } from "./mfa.model.js";
import { markUndefinedRoles } from "../contexts/sessionroles.js";
import { UserKeys } from "./userkeys.model.js";
import { assignAll, type ModelClass, type ModelEvents, type Settable, UuidModel, WEBDA_EVENTS } from "@webda/models";

/**
 * User events type definition
 */
export type UserEvents<T> = ModelEvents<T> & {
  Login: { user: T };
  Logout: { user: T };
};
/**
 * First basic model for User
 * @class
 * @WebdaModel
 */
export class User extends UuidModel {
  /** Default policy of the inherited login MFA attribute. */
  static BehaviorParameters: Record<string, Record<string, unknown>> = { mfa: { purpose: "login" } };
  /**
   * What the save of a profile must not undo: the credentials and the counts of their attempts, and the main email,
   * written by the authentication service from an address the user proved
   */
  static WriteProtectedAttributes: readonly string[] = [
    "password",
    "__credentialChangedAt",
    "_passwordAttempts",
    "_lastPasswordAttemptAt",
    "__knownSources",
    "mfa",
    "_mfaAttempts",
    "_lastMfaAttemptAt",
    "_mfaVerifiedAttempts",
    "_lastMfaVerifiedAttemptAt",
    "keys",
    "_escrowAttempts",
    "_lastEscrowAttemptAt",
    "email"
  ];
  /**
   * [webda events]
   */
  [WEBDA_EVENTS]: UserEvents<this>;
  /** Create a new User
   * @param data - initial data
   */
  constructor(data?: Settable<User>) {
    super();
    const mapped = User.mapV3(data);
    assignAll(this, mapped);
    if (mapped !== data) User.flagV3(this);
    // Raw password data (v3 mapping or plain JSON) must become a Password behavior
    if (!(this.password instanceof Password)) {
      (this as any).__hydrateBehaviors?.({ password: mapped?.password ?? {} });
    }
    if (!(this.mfa instanceof MFA)) {
      (this as any).__hydrateBehaviors?.({ mfa: mapped?.mfa ?? {} });
    }
    if (!(this.keys instanceof UserKeys)) {
      (this as any).__hydrateBehaviors?.({ keys: mapped?.keys ?? {} });
    }
  }

  /**
   * Password credential
   */
  password?: Password;

  /**
   * Multi-Factor Authentication credentials
   */
  mfa?: MFA;

  /**
   * MFA attempts of the sessions that already verified a second factor, counted since their last success
   * @readOnly
   */
  _mfaVerifiedAttempts: number = 0;

  /**
   * Timestamp (ms) of the last MFA attempt counted in `_mfaVerifiedAttempts`
   * @readOnly
   */
  _lastMfaVerifiedAttemptAt?: number;

  /**
   * MFA attempts counted since last success
   * @readOnly
   */
  _mfaAttempts: number = 0;

  /**
   * Timestamp (ms) of the last counted MFA attempt
   * @readOnly
   */
  _lastMfaAttemptAt?: number;

  /**
   * Checks of the current password counted since the last successful password change
   * @readOnly
   */
  _passwordAttempts: number = 0;

  /**
   * Timestamp (ms) of the last counted check of the current password
   * @readOnly
   */
  _lastPasswordAttemptAt?: number;

  /**
   * Keyed digests of the last sources (client addresses) that logged in to this account: a failed login from one of
   * them is not counted with those of the sources that never did
   * @serverOnly
   */
  __knownSources?: string[];

  /**
   * `password.changedAt`, at the top level where a write can be conditioned on it: a hash computed from the previous
   * password never replaces a new one
   * @serverOnly
   */
  __credentialChangedAt?: number;

  /**
   * End-to-end encryption keys: public keys, encrypted keyring and its escrows, devices
   */
  keys?: UserKeys;

  /**
   * Escrow fetches counted since the last device registration (see {@link UserKeys.getEscrow})
   * @readOnly
   */
  _escrowAttempts: number = 0;

  /**
   * Timestamp (ms) of the last counted escrow fetch
   * @readOnly
   */
  _lastEscrowAttemptAt?: number;

  /**
   * Attributes of the v3 records that {@link User.deserialize} maps: read from a store, never taken from a client
   * @returns the attribute names
   */
  static getLegacyAttributes(): string[] {
    return ["__password", "_lastPasswordRecovery"];
  }

  /**
   * Map v3 records (`__password` string) onto the Password behavior shape
   * @param data - raw data
   * @returns the mapped data
   */
  private static mapV3(data: any): any {
    if (data && typeof data.__password === "string") {
      data = { ...data, password: data.password ?? { __hash: data.__password } };
      delete data.__password;
      delete data._lastPasswordRecovery;
    }
    return data;
  }

  /**
   * Flag an instance whose data went through the v3 mapping (see {@link V3_PASSWORD_MAPPED})
   * @param instance - the user
   */
  private static flagV3(instance: any): void {
    Object.defineProperty(instance, V3_PASSWORD_MAPPED, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true
    });
  }

  /**
   * Map v3 records onto the Password behavior before hydration
   * @param data - raw data
   * @param instance - instance to populate
   * @returns the populated instance
   */
  static deserialize<T extends ModelClass, K extends object = InstanceType<T>>(this: T, data: any, instance?: K): K {
    const mapped = User.mapV3(data);
    const result = super.deserialize.call(this, mapped, instance) as K;
    if (mapped !== data) User.flagV3(result);
    return result;
  }
  /**
   * Display name for this user
   * @optional
   * @Frontend
   */
  displayName: string;
  /**
   * Define the user avatar if exists
   * @readOnly
   */
  _avatar?: string;
  /**
   * Contains the locale of the user if known
   */
  locale?: string;
  /**
   * Main email of the user if any: written by the authentication service from an address the user proved, never by
   * the user
   * @readOnly
   */
  email?: string;

  /**
   * Return displayable public entry
   * @returns the result
   * @Frontend
   */
  toPublicEntry(): any {
    return {
      displayName: this.displayName,
      uuid: this.getUUID(),
      avatar: this._avatar,
      email: this.getEmail()
    };
  }

  /**
   * Get email
   * @returns the result
   */
  getEmail(): string | undefined {
    return this.email;
  }

  /**
   * Get user groups
   * @returns the list of results
   */
  getGroups(): string[] {
    return [];
  }

  /**
   * Get roles: none by default, and the roles the application writes in the session are then kept. A model that
   * overrides it decides the roles of the sessions of its users
   * @returns the list of results
   */
  getRoles(): string[] {
    return [];
  }

  /**
   * Get display name
   * @returns the result string
   */
  getDisplayName(): string {
    return this.displayName;
  }

  /**
   * Store filter matching {@link User.canAct}: a caller only finds its own user, so users cannot be enumerated
   *
   * Subclasses inherit this filter even when they override `canAct` (it fails closed: it can only hide rows). A
   * subclass whose `canAct` is more permissive overrides this method (returning `null` disables the store filter).
   * @param context - the caller context
   * @returns the permission query
   */
  static getPermissionQuery(context?: IOperationContext): null | { partial: boolean; query: string } {
    if (!context) {
      return null;
    }
    const userId = context.getCurrentUserId();
    return { query: userId ? bind("uuid = ?", [userId]) : "FALSE", partial: false };
  }

  /**
   * Only the user themselves can act on their own object
   * @param ctx - the operation context
   * @param action - the action to check
   * @returns the result
   */
  async canAct(ctx: IOperationContext, action: string): Promise<string | boolean> {
    if (!ctx.getCurrentUserId() || ctx.getCurrentUserId() !== this.getUUID()) {
      return "You can't act on this user";
    }
    return true;
  }

  /**
   * String representation of the user
   * @returns the result
   */
  toString() {
    return `User[${this.getUUID()}]`;
  }
}
markUndefinedRoles(User.prototype.getRoles);
