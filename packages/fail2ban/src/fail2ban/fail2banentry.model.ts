import { CoreModel, Restrict } from "@webda/core";
import { createHash } from "node:crypto";
import type { Fail2BanAction } from "./types.js";

/**
 * Ban kept in a store, when `banStorage` is `store`. Internal: operators use the
 * operations of the service, see `operatorPermission`
 *
 * The fields are only declared: the test transformer does not initialize those of a decorated class in the right order
 * @WebdaModel
 */
@Restrict()
export class Fail2BanEntry extends CoreModel {
  /** Digest of `key`: a key holds characters that some stores do not take in an identifier */
  declare uuid: string;
  /** Penalized key (e.g. `"ip:203.0.113.5"`, `"user:alice"`) */
  declare key: string;
  /** Rule ID or custom reason that triggered the ban */
  declare reason: string;
  /** Action required */
  declare action: Fail2BanAction;
  /** Creation time (ms) */
  declare bannedAt: number;
  /** Expiration time (ms), `0` for a permanent ban */
  declare expiresAt: number;
  /** Total strikes recorded when banned */
  declare strikes: number;

  /**
   * The bans are never reachable by clients through the model
   * @returns the refusal reason
   */
  static canAct(): string {
    return "Fail2BanEntry is internal";
  }

  /**
   * Identifier of the entry of a key
   * @param key - tracking key
   * @returns the identifier
   */
  static idOf(key: string): string {
    return createHash("sha256").update(key).digest("hex");
  }
}
