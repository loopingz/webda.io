import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

/** Failed logins of one source, network or browser on an email */
export interface LoginAttemptsEntry {
  /** Keyed digest of the email and of what is counted */
  id: string;
  /** Attempts counted */
  count: number;
  /** Timestamp (ms) of the last one */
  at: number;
  /** Attempts added to the count shared by all the unknown sources */
  share: number;
}

/**
 * Failed logins on an email, whether it has an account or not
 *
 * The number of records is fixed: an email is counted in one of the slots, chosen by its digest, and shares it with
 * the other emails that fall there. A record without a recent attempt is removed.
 * @WebdaModel
 */
export class LoginAttempts extends Model {
  /**
   * [webda primary key]
   */
  [WEBDA_PRIMARY_KEY] = ["uuid"] as const;
  /** Slot */
  uuid: string;
  /** Changed by each write, which is conditional on it */
  rev: number;
  /** Attempts of all the sources that never logged in to the account */
  attempts: number;
  /** Timestamp (ms) of the last one, 0 without any */
  lastAt: number;
  /** Attempts per source, network and browser */
  entries: LoginAttemptsEntry[];
  /** Removal time (ms) */
  expiresAt: number;
}
