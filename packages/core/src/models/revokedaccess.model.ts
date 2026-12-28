import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

/**
 * Denylist entry for access tokens and cookie sessions: `fam:<family>`, `sid:<session>` or `user:<userId>` (with
 * `notBefore`)
 * @WebdaModel
 */
export class RevokedAccess extends Model {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "RevokedAccess";
  /**
   * [webda primary key]
   */
  [WEBDA_PRIMARY_KEY] = ["key"] as const;
  /** `fam:<family>`, `sid:<session>` or `user:<userId>` */
  key: string;
  /** For `user:` entries: tokens and sessions issued before (ms) are rejected */
  notBefore?: number;
  /** Removal time (ms): revocation time + the longer of the access token and session lifetimes */
  expiresAt: number;
}
