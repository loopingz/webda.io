import { ServiceParameters } from "./serviceparameters.js";

/** Parameters for the CryptoService including key lifecycle, rotation, and algorithm settings */
export class CryptoServiceParameters extends ServiceParameters {
  /**
   * Number of hours a key signs and encrypts before a new one replaces it
   *
   * Takes precedence over `autoRotate` when set, for a rotation period shorter than a day.
   */
  keyActiveLifespan?: number;
  /**
   * Number of hours a key still verifies and decrypts after another key replaced it
   *
   * Past this delay the key verifies no token and no HMAC, and it is removed from the registry once the data
   * encrypted with it has been re-encrypted (`webda crypto reencrypt`), see `retireWithoutReencryption`.
   * It must be longer than the longest lifetime of a token or a session. `0` keeps the replaced keys for ever.
   *
   * @default 720
   */
  keyLifespan?: number;
  /**
   * Number of days a key signs and encrypts before a new one replaces it, `0` to never rotate
   *
   * @default 30
   */
  autoRotate?: number;
  /**
   * Number of seconds between two reads of the stored keys, to learn the rotations of the other instances
   *
   * A removed key is still accepted by an instance for this long at most.
   *
   * @default 60
   */
  keysRefresh?: number;
  /**
   * Remove a key past `keyLifespan` even if `webda crypto reencrypt` did not report that the data encrypted with
   * it was re-encrypted
   *
   * Only for an application that stores nothing encrypted with the CryptoService: a value encrypted with a
   * removed key cannot be read anymore.
   *
   * @default false
   */
  retireWithoutReencryption?: boolean;
  /**
   * Create first set of key if does not exist
   *
   * @default true
   */
  autoCreate?: boolean;
  /**
   * Name of the configuration encrypter that wraps the private and symmetric keys stored in the registry
   *
   * Any registered encrypter that holds a secret outside of the store: `pki`, or the one of a key management
   * service, not `self`, `local` nor `none`. Without it, the keys are wrapped with the environment variable
   * `WEBDA_KEYS_SECRET` when it is set, and stored in clear otherwise. With a wrapper, the keys stored in clear are
   * refused, unless `keysMigration` is on.
   */
  keysEncrypter?: string;
  /**
   * Accept the keys stored in clear, or wrapped by another encrypter, and wrap them at start
   *
   * For the one start that enables or changes `keysEncrypter`: turn it off after. `true` accepts the keys found by the
   * first start only, and records them. A key added later is refused, unless its id is given here: `"<id>,<id>"`.
   * The environment variable `WEBDA_KEYS_MIGRATION` takes the same values.
   */
  keysMigration?: boolean | string;
  /**
   * Accept the tokens and HMACs in the format of the previous versions, for the keys created by them
   *
   * They are accepted until those keys end their lifespan. `false` refuses them now.
   *
   * @default true
   */
  legacyTokens?: boolean;
  /**
   * Decrypt the values in the format of the previous versions, which are bound to no record
   *
   * Set it to `false` once no instance of a previous version runs and `webda crypto reencrypt` completed.
   *
   * @default true
   */
  legacyEncryption?: boolean;
  /**
   * JSON file holding the keys, typically a mounted Kubernetes secret, instead of the registry
   *
   * Same shape as the registry entry: `{ "current": "<id>", "key_<id>": { publicKey, privateKey, symetric } }`.
   * A relative path is resolved against the application path. Generate one with `webda crypto generate-keys`.
   *
   * When set, the registry is never read nor written and `autoCreate` is ignored. The service never writes the
   * file on its own: it warns when the current key is older than `autoRotate`, and `webda crypto rotate` adds a
   * key and switches `current` where the file can be written. Keep the previous keys as long as data encrypted
   * with them must stay readable. The file is reloaded when it changes, no restart needed.
   */
  keysFile?: string;
  /**
   * To expose JWKS
   *
   * @see https://datatracker.ietf.org/doc/html/rfc7517
   */
  declare url?: string;

  /**
   * Type of asymetric key
   *
   * https://nodejs.org/api/crypto.html#cryptogeneratekeypairsynctype-options
   * https://nodejs.org/docs/latest-v14.x/api/crypto.html#crypto_crypto_generatekeypairsync_type_options
   */
  asymetricType: "rsa" | "dsa" | "ec" | "ed25519" | "ed448" | "x25519" | "x448" | "dh";
  /**
   * Options for asymetric generation
   */
  asymetricOptions?: {
    /**
     * Modulus length
     * @default 2048
     */
    modulusLength?: number;
    /**
     * Only if asymetricType "ec"
     */
    namedCurve?: string;
    publicKeyEncoding?: {
      /**
       * Type
       * @default spki
       */
      type?: "spki" | "pkcs1";
      format?: "pem";
    };
    privateKeyEncoding?: {
      /**
       * https://nodejs.org/docs/latest-v14.x/api/crypto.html#crypto_keyobject_export_options
       * @default pkcs8
       */
      type?: "pkcs1" | "pkcs8" | "sec1";
      format?: "pem";
      cipher?: string;
      /**
       * Passphrase used to encrypt the private key
       *
       * Can be encrypted with `webda config encrypt`
       * @secret
       */
      passphrase?: string;
    };
  };
  /**
   * Symetric key length
   * @default 256
   */
  symetricKeyLength?: number;
  /**
   * Cipher of the values encrypted by the previous versions, only used to read them
   *
   * Values are encrypted with AES-256-GCM.
   * @default "aes-256-ctr"
   * @deprecated
   */
  symetricCipher?: string;
  /**
   * Default JWT options
   *
   * `secretOrPublicKey` can be encrypted with `webda config encrypt`
   */
  jwt?: JWTOptions;

  /**
   * Load parameters with defaults for key lengths, ciphers, and JWT options
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.autoRotate ??= 30;
    this.keyLifespan ??= 720;
    this.keysRefresh ??= 60;
    this.symetricKeyLength ??= 256;
    if (!(this.symetricKeyLength >= 128)) {
      throw new Error("symetricKeyLength must be 128 bits at least");
    }
    this.symetricCipher ??= "aes-256-ctr";
    this.asymetricType ??= "rsa";
    this.asymetricOptions ??= {};
    this.asymetricOptions.modulusLength ??= 2048;
    this.asymetricOptions.privateKeyEncoding ??= {};
    this.asymetricOptions.privateKeyEncoding.format ??= "pem";
    this.asymetricOptions.privateKeyEncoding.type ??= "pkcs8";
    this.asymetricOptions.publicKeyEncoding ??= {};
    this.asymetricOptions.publicKeyEncoding.format ??= "pem";
    this.asymetricOptions.publicKeyEncoding.type ??= "spki";
    this.jwt ??= {};
    this.jwt.algorithm ??= "HS256";
    return this;
  }
}

/**
 * Keys definition interface
 */
export interface KeysDefinition {
  /**
   * Public key
   */
  publicKey: string;
  /**
   * Private key
   */
  privateKey: string;
  /**
   * Symetric
   */
  symetric: string;
  /**
   * Creation time in seconds since the epoch, for a key whose id is not the creation time
   */
  created?: number;
  /**
   * Format of what the key signs and encrypts: 2 for a key that never produced the formats of the previous versions
   */
  v?: number;
}
/**
 * JWT Options
 */
export interface JWTOptions {
  /**
   * Secret to use with JWT
   *
   * Can be encrypted with `webda config encrypt`
   * @secret
   */
  secretOrPublicKey?: string | Buffer | { key: string; passphrase: string };
  /**
   * Algorithm for JWT token
   *
   * @see https://www.npmjs.com/package/jsonwebtoken
   * @default "HS256"
   */
  algorithm?:
    | "HS256"
    | "HS384"
    | "HS512"
    | "RS256"
    | "RS384"
    | "RS512"
    | "PS256"
    | "PS384"
    | "PS512"
    | "ES256"
    | "ES384"
    | "ES512";

  /**
   * expressed in seconds or a string describing a time span zeit/ms.
   *
   * Eg: 60, "2 days", "10h", "7d". A numeric value is interpreted as a seconds count. If you use a string be sure you provide the time units (days, hours, etc), otherwise milliseconds unit is used by default ("120" is equal to "120ms").
   */
  expiresIn?: number | string;
  /**
   * Audience for the jwt
   */
  audience?: string | string[];
  /**
   * Issuer of the token
   */
  issuer?: string;
  /**
   * Subject for JWT
   */
  subject?: string;
  /**
   * Keyid
   */
  keyid?: any;
  /**
   * What the token is for, set by the code: not a configuration
   *
   * A token signed for a purpose is only verified by a caller asking for the same purpose.
   * @SchemaIgnore
   */
  purpose?: string;
  /**
   * Extra protected header parameters (`typ`, ...), set by the code: not a configuration
   * @SchemaIgnore
   */
  header?: { typ?: string };
}
