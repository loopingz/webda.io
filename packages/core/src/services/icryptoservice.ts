import { ServiceParameters } from "./serviceparameters.js";

/** Parameters for the CryptoService including key lifecycle, rotation, and algorithm settings */
export class CryptoServiceParameters extends ServiceParameters {
  /**
   * Number of hours a key should be used for encryption
   *
   * if auto-rotate is not set this
   */
  keyActiveLifespan: number;
  /**
   * Number of hours allowed to decrypt data encrypted with this key
   */
  keyLifespan: number;
  /**
   * Try to rotate keys when they expire in days
   *
   * @default 30
   */
  autoRotate?: number;
  /**
   * Create first set of key if does not exist
   *
   * @default true
   */
  autoCreate?: boolean;
  /**
   * JSON file holding the keys, typically a mounted Kubernetes secret, instead of the registry
   *
   * Same shape as the registry entry: `{ "current": "<id>", "key_<id>": { publicKey, privateKey, symetric } }`.
   * A relative path is resolved against the application path. Generate one with `webda crypto generate-keys`.
   *
   * When set, the registry is never read nor written: `autoCreate` and `autoRotate` are ignored and
   * {@link CryptoService.rotate} fails. Rotate by adding a `key_<id>` to the file and switching `current`, keep
   * the previous keys as long as data encrypted with them must stay readable. The file is reloaded when it
   * changes, no restart needed.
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
   * Symetric cipher
   * @default "aes-256-ctr"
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
    this.autoCreate ??= true;
    this.autoRotate ??= 30;
    this.symetricKeyLength ??= 256;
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
   * Extra protected header parameters (`typ`, ...), set by the code: not a configuration
   * @SchemaIgnore
   */
  header?: { typ?: string };
}
