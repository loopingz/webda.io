import { CoreModel, Restrict, useCrypto } from "@webda/core";
import { createHash } from "node:crypto";

/**
 * Strikes counted in a store, when `banStorage` is `store`. Internal
 *
 * The number of records is fixed: a counter lives in one of the slots, chosen by its digest, and is counted in memory
 * while another one is there.
 *
 * The fields are only declared: the test transformer does not initialize those of a decorated class in the right order
 * @WebdaModel
 */
@Restrict()
export class Fail2BanCounter extends CoreModel {
  /** Slot */
  declare uuid: string;
  /** Digest of the counted key */
  declare owner: string;
  /** Changed for each counting window: a strike is only added to the window that was read */
  declare period: string;
  /** Strikes */
  declare strikes: number;
  /** End of the window (ms) */
  declare expiresAt: number;

  /**
   * The counters are never reachable by clients through the model
   * @returns the refusal reason
   */
  static canAct(): string {
    return "Fail2BanCounter is internal";
  }

  /**
   * Digest of a counted key, with the keys of the application: nobody else can find keys that share a slot
   * @param key - counter key
   * @returns the digest
   */
  static async ownerOf(key: string): Promise<string> {
    const secret = await useCrypto().hmac(`fail2ban-counter\n${key}`);
    return createHash("sha256").update(secret).digest("hex");
  }
}
