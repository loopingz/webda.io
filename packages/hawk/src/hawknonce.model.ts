import { UuidModel } from "@webda/core";

/**
 * Nonce of a verified Hawk request, stored to reject a replay on every instance of the application. Its `uuid` is a
 * digest of the credentials, the nonce and the timestamp of the request
 * @WebdaModel
 */
export class HawkNonce extends UuidModel {
  /** Removal time (ms): the timestamp of the request is refused before */
  expiresAt: number;
}
