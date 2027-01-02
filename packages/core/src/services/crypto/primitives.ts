import { createDecipheriv, createHmac, createPublicKey, timingSafeEqual } from "crypto";
// @ts-expect-error — untyped package (no @types/jsonwebtoken)
import jwt from "jsonwebtoken";
import { JSONUtils } from "@webda/utils";
import { ServiceUnavailable } from "../../errors/errors.js";
import { AuthenticatedEncryption } from "../authenticatedencryption.js";
import type { JWTOptions } from "../icryptoservice.js";
import {
  ENCRYPTED_PREFIX,
  ENCRYPTION_MIN_DELAY,
  ENCRYPTION_REFRESHES,
  type JsonWebKey,
  SecretString
} from "./types.js";

/**
 * Associated data of an encrypted value: its key and what it is bound to
 * @param id - the key id
 * @param context - what the value is bound to
 * @returns the associated data
 */
export function getAssociatedData(id: string, context?: string): Uint8Array {
  return new Uint8Array(Buffer.from(`webda:encrypt:${id}:${typeof context === "string" ? context : ""}`));
}

/**
 * Public signing keys as a JSON Web Key Set (RFC 7517)
 *
 * Only the asymmetric public keys are published, the symmetric keys never leave the service. The `kid` matches the
 * one {@link jwtSign} writes for asymmetric tokens (`A<keyId>`), so any JOSE library can verify them. Keys of an
 * old rotation stay published until their lifespan ends: tokens they signed remain verifiable.
 * @returns the key set
 */
export function getJWKS(this: any): { keys: JsonWebKey[] } {
  const algorithm = this.parameters.jwt?.algorithm;
  return {
    keys: Object.keys(this.keys || {})
      .filter(k => !this.isKeyExpired(k))
      .map(k => {
        if (this.jwks[k] === undefined) {
          try {
            this.jwks[k] = createPublicKey(this.keys[k].publicKey).export({ format: "jwk" }) as JsonWebKey;
          } catch {
            // dh, x25519, ... keys have no JWK representation
            this.jwks[k] = null;
          }
        }
        if (!this.jwks[k]) {
          return undefined;
        }
        const jwk: JsonWebKey = { ...this.jwks[k], kid: "A" + k, use: "sig" };
        // Advertise the algorithm only when the default one is asymmetric: the same key can sign RS* and PS*
        if (algorithm && !algorithm.startsWith("HS")) {
          jwk.alg = algorithm;
        }
        return jwk;
      })
      .filter(k => k !== undefined)
  };
}

/**
 * Cache duration of the JWKS in seconds
 *
 * A tenth of the key active lifespan, between one minute and one hour: verifiers see a new key well before the
 * previous one stops signing, and unknown `kid` refetches remain rare.
 * @returns the max-age
 */
export function getJWKSMaxAge(this: any): number {
  const lifespan = this.parameters.keyActiveLifespan;
  if (!lifespan) {
    return 600;
  }
  return Math.max(60, Math.min(3600, Math.floor(lifespan * 360)));
}

/**
 * Retrieve a HMAC for a string
 *
 * It is computed with a key derived for this use: it is never the signature of a token.
 * @param data - the data to process
 * @param keyId to use
 * @returns the result string
 */
export async function hmac(this: any, data: string | any, keyId?: string): Promise<string> {
  if (typeof data !== "string") {
    data = JSONUtils.stringify(data);
  }
  if (keyId && !(await this.checkKey(keyId))) {
    throw new Error("Unknown key");
  }
  const id = keyId ?? (await this.getCurrentKeys()).id;
  return id + "." + createHmac("sha256", this.deriveKey(id, "hmac")).update(data).digest("hex");
}

/**
 * Verify a HMAC for a string
 * @param data - the data to process
 * @param hmac - the HMAC instance
 * @returns true if the condition is met
 */
export async function hmacVerify(this: any, data: string | any, hmac: string): Promise<boolean> {
  if (typeof data !== "string") {
    data = JSONUtils.stringify(data);
  }
  // A key of a previous version can have a dot in its id
  const separator = hmac.lastIndexOf(".");
  const keyId = hmac.substring(0, separator);
  const mac = hmac.substring(separator + 1);
  if (!mac || !(await this.checkKey(keyId))) {
    return false;
  }
  const provided = Buffer.from(mac);
  const matches = (key: Uint8Array | string) => {
    const expected = Buffer.from(createHmac("sha256", key).update(data).digest("hex"));
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  };
  // The previous versions used the symmetric key itself
  return matches(this.deriveKey(keyId, "hmac")) || (this.acceptsLegacy(keyId) && matches(this.keys[keyId].symetric));
}

/**
 * Add the purpose of a token to its claims, for the tokens whose key cannot be derived from the purpose
 * @param data - the claims
 * @param purpose - the purpose
 * @returns the claims to sign
 */
export function withPurpose(this: any, data: any, purpose?: string): any {
  const claims = data !== null && typeof data === "object" && !Buffer.isBuffer(data);
  if (claims && data.pur !== undefined && data.pur !== purpose) {
    throw new Error("The 'pur' claim is reserved for the purpose of the token");
  }
  if (purpose === undefined || (!claims && !purpose)) {
    return data;
  }
  if (!claims) {
    throw new Error("A token with a purpose must be signed from claims");
  }
  return { ...data, pur: purpose };
}

/**
 * JWT token generation
 *
 * A symmetric token is signed with a key derived from its `purpose`; an asymmetric one carries it as the `pur`
 * claim, empty without purpose. {@link jwtVerify} only accepts a token for the purpose it asks.
 * @param data - the data to process
 * @param options - the options
 * @returns the result string
 */
export async function jwtSign(this: any, data: any, options?: JWTOptions): Promise<string> {
  // Encrypted configuration values (secretOrPublicKey) are unwrapped to plain strings
  const { purpose, ...res } = SecretString.unwrap({ ...this.parameters.jwt, ...options });
  let key = res.secretOrPublicKey;
  // Default to our current private key
  if (!res.secretOrPublicKey) {
    const keyInfo = await this.getCurrentKeys();
    // Depending on the algo fallback to the right key
    if (res.algorithm!.startsWith("HS")) {
      key = Buffer.from(this.deriveKey(keyInfo.id, `jwt:${purpose ?? ""}`));
      res.keyid = "H" + keyInfo.id;
    } else {
      const id = this.getAsymmetricSigner(keyInfo.id);
      key = this.keys[id].privateKey;
      res.keyid = "A" + id;
      data = this.withPurpose(data, purpose ?? "");
    }
  } else {
    // A token signed with the key of a caller can be for someone else: no claim is added without purpose
    data = this.withPurpose(data, purpose ?? (options?.secretOrPublicKey ? undefined : ""));
  }
  delete res.secretOrPublicKey;
  return jwt.sign(data, key, res);
}

/**
 * Key that signs the asymmetric tokens
 *
 * Their verifiers read the JWKS: a new key only signs once every instance publishes it and every cached JWKS
 * expired. The previous key signs until then.
 * @param current - id of the current key
 * @returns the key id
 */
export function getAsymmetricSigner(this: any, current: string): string {
  const now = this.now() / 1000;
  const overlap = this.parameters.keysRefresh! + this.getJWKSMaxAge();
  const created = this.getKeyCreation(current);
  if (created === undefined || created + overlap <= now) {
    return current;
  }
  const type = (id: string) => createPublicKey(this.keys[id].publicKey).asymmetricKeyType;
  const others = Object.keys(this.keys)
    .map(id => ({ id, created: this.getKeyCreation(id) }))
    .filter(
      (entry): entry is { id: string; created: number } =>
        entry.created !== undefined && entry.created < created && !this.isKeyExpired(entry.id)
    )
    .sort((a, b) => b.created - a.created);
  const previous = (others.find(entry => entry.created + overlap <= now) ?? others.pop())?.id;
  return previous !== undefined && type(previous) === type(current) ? previous : current;
}

/**
 * Get JWT key based on kid
 *
 * The first letter of the kid is the kind of key: `H` a key derived from the symmetric key for the purpose of
 * the token, `A` the public key, `S` the symmetric key itself as the previous versions used it.
 * @param header - the JWT header
 * @param callback - the callback function
 * @param purpose - the purpose the token must have been signed for
 * @param found - filled with the kind of key found and whether it accepts the previous formats
 * @param found.kind - first letter of the kid
 * @param found.legacy - the key accepts the formats of the previous versions
 */
export async function getJWTKey(
  this: any,
  header: { kid?: string; alg?: string } | undefined,
  callback: (err: Error | null, key?: string | Buffer) => void,
  purpose?: string,
  found: { kind?: string; legacy?: boolean } = {}
) {
  const kid = header && typeof header.kid === "string" ? header.kid : "";
  const keyId = kid.substring(1);
  const symmetric = typeof header?.alg === "string" && header.alg.startsWith("HS");
  // An asymmetric key never verifies a symmetric algorithm, nor the reverse
  if (kid.length < 2 || symmetric === (kid[0] === "A") || !(await this.checkKey(keyId))) {
    callback(new Error("Unknown key"));
    return;
  }
  found.kind = kid[0];
  found.legacy = this.acceptsLegacy(keyId);
  if (kid[0] === "H") {
    callback(null, Buffer.from(this.deriveKey(keyId, `jwt:${purpose ?? ""}`)));
  } else if (kid[0] === "A") {
    callback(null, this.keys[keyId].publicKey);
  } else if (kid[0] === "S" && found.legacy) {
    callback(null, this.keys[keyId].symetric);
  } else {
    callback(new Error("Unknown key"));
  }
}

/**
 * JWT token verification
 *
 * The algorithm, audience and issuer the service is configured to sign with are required, unless the options
 * give others: a token is verified as it is signed. A token carrying an audience is refused when none is asked.
 * @param token - the token
 * @param options - the options
 * @returns the result
 */
export async function jwtVerify(this: any, token: string, options?: JWTOptions): Promise<string | any> {
  // Encrypted configuration values (secretOrPublicKey) are unwrapped to plain strings
  const { purpose, algorithm, secretOrPublicKey, expiresIn, keyid, header, ...verify } = SecretString.unwrap({
    ...this.parameters.jwt,
    ...options
  });
  const found: { kind?: string; legacy?: boolean } = {};
  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      secretOrPublicKey ||
        ((
          tokenHeader: { kid?: string; alg?: string } | undefined,
          callback: (err: Error | null, key?: string | Buffer) => void
        ) => this.getJWTKey(tokenHeader, callback, purpose, found)),
      { ...verify, algorithms: [algorithm] },
      (err: Error | null, result: any) => {
        const claims = result !== null && typeof result === "object" ? result : {};
        // A derived key already binds the purpose; a token of a previous version has none
        const legacy = found.legacy || (secretOrPublicKey && this.parameters.legacyTokens === true);
        const purposeChecked = found.kind === "H" || found.kind === "S" || (legacy && claims.pur === undefined);
        if (err) {
          reject(err);
        } else if (verify.audience === undefined && claims.aud !== undefined) {
          reject(new jwt.JsonWebTokenError("jwt audience not expected"));
        } else if (!purposeChecked && (claims.pur ?? "") !== (purpose ?? "")) {
          reject(new jwt.JsonWebTokenError("jwt purpose invalid"));
        } else {
          resolve(result);
        }
      }
    );
  });
}

/**
 * Encrypt data
 *
 * AES-256-GCM with a key derived from the current symmetric key. With a context, the value only decrypts with
 * the same context: bind a stored value to its record and attribute so it means nothing anywhere else.
 *
 * It fails with a `ServiceUnavailable` once the stored keys could not be read for too long: another instance may
 * have removed the loaded key, and nobody could read the value. A value that only lives for minutes, as a cookie or
 * a continuation token, is not lost data: say so with `shortLived` and it is encrypted with the loaded key.
 * @param data - the data to process
 * @param context - what the value is bound to
 * @param options - the options
 * @param options.shortLived - the value is not stored, and losing it is harmless
 * @returns `v2.<key id>.<encrypted value>`
 */
export async function encrypt(
  this: any,
  data: any,
  context?: string,
  options?: { shortLived?: boolean }
): Promise<string> {
  const id = options?.shortLived ? (await this.getCurrentKeys()).id : await this.getStorageKey();
  const encrypted = AuthenticatedEncryption.encrypt(
    this.deriveKey(id, "encrypt"),
    JSON.stringify(data),
    getAssociatedData(id, context)
  );
  return `${ENCRYPTED_PREFIX}${id}.${Buffer.from(encrypted, "base64").toString("base64url")}`;
}

/**
 * Seconds an instance keeps encrypting without reading the stored keys
 * @returns the delay
 */
export function getEncryptionDelay(this: any): number {
  return Math.max(ENCRYPTION_REFRESHES * this.parameters.keysRefresh!, ENCRYPTION_MIN_DELAY);
}

/**
 * Get the key to encrypt stored data with: known to be stored recently, and not being replaced
 * @returns the id of the current key
 */
export async function getStorageKey(this: any): Promise<string> {
  await this.getCurrentKeys();
  const isStale = () => this.now() - this.keysRead > this.getEncryptionDelay() * 1000;
  if (isStale()) {
    // Read by another call
    await this.refreshing;
  }
  const id = this.current!;
  if (isStale()) {
    throw new ServiceUnavailable(
      `Cannot encrypt: the stored keys could not be read for ${this.getEncryptionDelay()}s, key ${id} may have been removed`
    );
  }
  const created = this.getKeyCreation(id);
  if (created !== undefined && created < Math.max(this.replacing ?? 0, this.reencrypted ?? 0)) {
    throw new ServiceUnavailable(
      `Cannot encrypt: key ${id} was replaced by a newer key that this instance does not accept, and can be removed. The CryptoService logs why it ignores the newer key: give this instance the secret of the other ones or, if the stored key is damaged, run 'webda crypto rotate'`
    );
  }
  return id;
}

/**
 * Parse the JWT header section
 * @param token - the token
 * @returns the result
 */
export function getJWTHeader(this: any, token: string) {
  return JSON.parse(Buffer.from(token.split(".")[0], "base64").toString());
}

/**
 * Decrypt data
 *
 * A key past its lifespan still decrypts while it is stored: data at rest stays readable until it is
 * re-encrypted. A value in the format of the previous versions is bound to nothing: it decrypts with any context,
 * unless `legacyEncryption` is false.
 * @param token - the token
 * @param context - what the value was bound to by {@link encrypt}
 * @returns the result
 */
export async function decrypt(this: any, token: string, context?: string): Promise<any> {
  if (typeof token === "string" && token.startsWith(ENCRYPTED_PREFIX)) {
    const separator = token.lastIndexOf(".");
    const id = token.substring(ENCRYPTED_PREFIX.length, separator);
    const encrypted = token.substring(separator + 1);
    if (!id || !encrypted || !(await this.checkKey(id, true))) {
      throw this.getUnknownKeyError(id);
    }
    return JSON.parse(
      AuthenticatedEncryption.decrypt(
        this.deriveKey(id, "encrypt"),
        Buffer.from(encrypted, "base64url").toString("base64"),
        getAssociatedData(id, context)
      )
    );
  }
  return this.decryptLegacy(token, context);
}

/**
 * Decrypt a value in the format of the previous versions: AES-CTR inside a token signed with the symmetric key
 *
 * Any stored key is accepted: during an upgrade or after a rollback, an instance of the previous version encrypts
 * with the keys this version created.
 * @param token - the value
 * @param context - what the value should be bound to, to say where it was found
 * @returns the result
 */
export async function decryptLegacy(this: any, token: string, context?: string): Promise<any> {
  const kid = jwt.decode(token, { complete: true })?.header?.kid;
  if (typeof kid !== "string" || !kid.startsWith("S")) {
    throw new Error("Invalid encrypted payload");
  }
  const id = kid.substring(1);
  if (!(await this.checkKey(id, true))) {
    throw this.getUnknownKeyError(id);
  }
  if (this.parameters.legacyEncryption !== true) {
    throw new Error("The value has the format of the previous versions, which legacyEncryption refuses");
  }
  const { symetric } = this.keys[id];
  const raw = jwt.verify(token, symetric, { algorithms: ["HS256"] });
  const input = typeof raw === "string" ? Buffer.from(raw, "base64") : Buffer.alloc(0);
  if (input.length <= 16) {
    throw new Error("Invalid encrypted payload");
  }
  const decipher = createDecipheriv(
    this.parameters.symetricCipher!,
    new Uint8Array(Buffer.from(symetric, "base64")),
    new Uint8Array(input.subarray(0, 16))
  );
  const value = JSON.parse(
    decipher.update(new Uint8Array(input.subarray(16))).toString() + decipher.final().toString()
  );
  const model = context?.startsWith("field|") ? context.split("|")[1] : undefined;
  this.warnOnce(
    `legacy:${model}`,
    `Encrypted values ${model ? `of ${model}` : "outside of a model"} have the format of the previous versions, bound to no record: run 'webda crypto reencrypt', then set legacyEncryption to false`
  );
  return value;
}

/**
 * Id of the key a value returned by {@link encrypt} is encrypted with
 * @param token - the encrypted value
 * @returns the key id, undefined when it is not such a value
 */
export function getEncryptionKey(this: any, token: string): string | undefined {
  if (token.startsWith(ENCRYPTED_PREFIX)) {
    return token.substring(ENCRYPTED_PREFIX.length, token.lastIndexOf("."));
  }
  try {
    const { kid } = this.getJWTHeader(token);
    return typeof kid === "string" ? kid.substring(1) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a value returned by {@link encrypt} must be encrypted again: its key is not the current one, or it
 * has the format of a previous version
 * @param token - the encrypted value
 * @returns true when {@link encrypt} would return something else
 */
export function needsReencryption(this: any, token: string): boolean {
  return (
    typeof token !== "string" || !token.startsWith(ENCRYPTED_PREFIX) || this.getEncryptionKey(token) !== this.current
  );
}
