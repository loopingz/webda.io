import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

/**
 * Denylist entry for access tokens and cookie sessions: `fam:<family>`, `sid:<session>` or `user:<userId>` (with
 * `notBefore`)
 * @WebdaModel
 */
export class RevokedAccess extends Model {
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
