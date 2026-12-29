import {
  assignAll,
  Model,
  ModelLink,
  WEBDA_PRIMARY_KEY,
  WEBDA_PRIMARY_KEY_SEPARATOR,
  type Settable
} from "@webda/models";
import * as WebdaError from "../errors/errors.js";
import type { IOperationContext } from "../contexts/icontext.js";
import { User } from "./user.model.js";
import { EncryptedField } from "./encrypted.model.js";
import { normalizeEmailAddress } from "../utils/email.js";

/** Tokens (credentials) of an identity provider, as the provider returns them */
export interface IdentTokens {
  /** Access token */
  access_token?: string;
  /** Refresh token */
  refresh_token?: string;
  /** Any other provider field */
  [key: string]: any;
}

/** Raised for malformed ident keys (400 INVALID_IDENT) */
export class InvalidIdent extends WebdaError.HttpError {
  /**
   * Create a new InvalidIdent instance
   * @param message - error message
   */
  constructor(message: string = "Invalid ident") {
    super(message, 400);
  }
}

const SEPARATOR = ":";

/**
 * An identity linked to a user: `<providerUid>:<provider>`
 * @WebdaModel
 */
export class Ident extends Model {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "Ident";
  /**
   * What the save of an identity must not undo: its user, the proof of its address, the tokens of the provider, and
   * when the links were sent and the failed logins counted
   */
  static WriteProtectedAttributes: readonly string[] = [
    "_user",
    "email",
    "verifiedAt",
    "tokens",
    "_lastSentAt",
    "_lastVerifySentAt",
    "_lastRecoverySentAt",
    "_loginAttempts",
    "_lastLoginAttemptAt"
  ];
  /** Composite primary key */
  [WEBDA_PRIMARY_KEY] = ["providerUid", "provider"] as const;
  // Must stay a string literal: the content mapper reads it textually
  /**
   * [webda primary key separator]
   */
  [WEBDA_PRIMARY_KEY_SEPARATOR] = ":";
  /** Identifier on the provider (normalised email for "email") */
  providerUid: string;
  /** Provider name */
  provider: string;
  /**
   * Owner
   * @readOnly
   */
  _user: ModelLink<User>;
  /** Email asserted for this ident */
  email?: string;
  /** When the ident was verified */
  verifiedAt?: Date;
  /** Last login with this ident */
  lastUsedAt?: Date;
  /**
   * Timestamp (ms) of the last email sent on a request anyone can make for the registration
   *
   * Top-level, like the two others, so that a write can be conditioned on it: of concurrent requests, only one sends a
   * mail
   * @readOnly
   */
  _lastSentAt?: number;
  /**
   * Timestamp (ms) of the last verification email sent on the request of a logged user
   * @readOnly
   */
  _lastVerifySentAt?: number;
  /**
   * Timestamp (ms) of the last recovery link sent: a registration link never delays it
   * @readOnly
   */
  _lastRecoverySentAt?: number;
  /**
   * Failed logins counted by an earlier version: `@webda/auth` now counts them in `Webda/LoginAttempts`, for every email
   * @readOnly
   */
  _loginAttempts: number = 0;
  /**
   * Timestamp (ms) of the last failed login counted by an earlier version
   * @readOnly
   */
  _lastLoginAttemptAt?: number;
  /**
   * Provider profile
   * @serverOnly
   */
  __profile?: any;
  /** Provider tokens, encrypted at rest (`await ident.tokens.get()`) */
  tokens: EncryptedField<IdentTokens>;

  /**
   * Create a new Ident instance
   * @param data - initial data
   */
  constructor(data?: Settable<Ident>) {
    super();
    assignAll(this, data);
    // Raw stored data (or none) must become an EncryptedField behavior
    if (!(this.tokens instanceof EncryptedField)) {
      (this as any).__hydrateBehaviors?.({ tokens: (data as any)?.tokens ?? {} });
    }
  }

  /**
   * @override
   * @returns protected attributes
   */
  static getProtectedAttributes(): string[] {
    return ["_user", "_type", "provider", "providerUid", "verifiedAt"];
  }

  /**
   * Build and validate a key
   * @param providerUid - uid on the provider
   * @param provider - provider name
   * @returns the composite key
   */
  static key(providerUid: string, provider: string): { providerUid: string; provider: string } {
    for (const [name, v] of [
      ["providerUid", providerUid],
      ["provider", provider]
    ]) {
      if (typeof v !== "string" || v.length === 0 || v.includes(SEPARATOR)) {
        throw new InvalidIdent(`${name} must be a non-empty string without '${SEPARATOR}'`);
      }
    }
    return { providerUid, provider };
  }

  /**
   * Parse a v3 storage key `"<providerUid>_<provider>"`, split on its LAST "_" (provider names never
   * contain "_", provider uids such as emails may)
   *
   * Consulted by repositories for keys that are not `"<providerUid>:<provider>"` (see `WEBDA_LEGACY_UID`),
   * so v3 records stay addressable and queryable until they are upgraded.
   * @param uid - raw storage key
   * @returns the key parts, or undefined when the key is not a v3 ident key
   */
  static parseLegacyUID(uid: string): { providerUid: string; provider: string } | undefined {
    if (typeof uid !== "string" || uid.includes(SEPARATOR)) {
      return undefined;
    }
    const i = uid.lastIndexOf("_");
    if (i <= 0 || i === uid.length - 1) {
      return undefined;
    }
    return { providerUid: uid.substring(0, i), provider: uid.substring(i + 1) };
  }

  /**
   * v3 storage key of a record stored before the composite key (v3 kept it as `uuid` in the body)
   *
   * Such an ident has no `providerUid`: it must be upgraded (`@webda/auth` `upgradeIdent`) before use.
   * @returns the v3 key, or undefined for a current ident
   */
  getLegacyUID(): string | undefined {
    const uuid = (this as any).uuid;
    if (this.providerUid || typeof uuid !== "string" || !Ident.parseLegacyUID(uuid)) {
      return undefined;
    }
    return uuid;
  }

  /**
   * Normalise an email for use as providerUid
   * @param email - raw email
   * @returns the single address it holds, trimmed, lower-cased, its domain in ASCII (IDNA) form
   * @throws InvalidEmail when the value is not exactly one email address
   */
  static normalizeEmail(email: string): string {
    return normalizeEmailAddress(email);
  }

  /**
   * Get the owner link
   * @returns the owner link
   */
  getUser(): ModelLink<User> {
    return this._user;
  }

  /**
   * Set the user
   * @param user - owner uuid or user
   */
  setUser(user: string | User): void {
    const uuid = typeof user === "string" ? user : (user.getUUID() as string);
    this._user ??= new ModelLink<User>(User as any).set(uuid);
    this._user.set(uuid);
  }

  /**
   * Get the email of this ident
   * @returns the email of this ident
   */
  getEmail(): string | undefined {
    return this.email;
  }

  /**
   * Check whether verified
   * @returns true when verified
   */
  isVerified(): boolean {
    return this.verifiedAt !== undefined && this.verifiedAt !== null;
  }

  /**
   * Only the owner may act on an ident
   * @param ctx - operation context
   * @param action - action name
   * @returns true or a refusal reason
   */
  async canAct(ctx: IOperationContext, action: string): Promise<string | boolean> {
    if (!ctx.getCurrentUserId() || this._user?.toString() !== ctx.getCurrentUserId()) {
      return "You can't act on this ident";
    }
    return true;
  }
}
