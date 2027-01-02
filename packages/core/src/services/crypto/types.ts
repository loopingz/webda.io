import { createDecipheriv, createHash } from "crypto";
import * as util from "util";
import { isConfigurationObject } from "../../application/configurationobject.js";
import type { ConfigurationEncryption } from "../../application/iconfiguration.js";
import { useApplication } from "../../application/hooks.js";
import { getMachineId, useCore } from "../../core/hooks.js";
import { CodeError } from "../../errors/errors.js";
import { useLog } from "../../loggers/hooks.js";
import { AuthenticatedEncryption } from "../authenticatedencryption.js";
import type { KeysDefinition } from "../icryptoservice.js";
import { pkiEncrypter } from "../pki.encrypter.js";
import { MASKED_SECRET, OPT_OUT_ENCRYPTER, type SecretFinding } from "../secretscheck.js";

/**
 * A secret value decrypted from a `crypt:<encrypter>:<data>` configuration string
 *
 * The plain value is only available through {@link SecretString.getValue}: string
 * conversion, `JSON.stringify` and `util.inspect` all return a mask, so the secret
 * does not leak into logs, configuration dumps or serialized services.
 *
 * In a service parameters class, type a secret field as `string | SecretString`
 * and read it with {@link SecretString.from}.
 *
 * `@secret` marks every property typed with this class as a secret in the generated
 * schema (`x-webda-secret`), so `webda config encrypt` encrypts it and `--check` reports it when it is not encrypted.
 *
 * @type string
 * @secret
 */
export class SecretString {
  /**
   * Plain value, kept out of the enumerable properties
   */
  readonly #value: string;
  /**
   * Name of the encrypter that decrypted the value
   */
  readonly encrypter: string;

  /** Create a new SecretString
   * @param str - the secret value
   * @param encrypter - the encrypter name
   */
  constructor(str: string, encrypter: string) {
    this.#value = str;
    this.encrypter = encrypter;
  }

  /**
   * Extract the plain string value, warning if the string is not encrypted
   *
   * The warning never contains the value itself, only the optional path.
   *
   * @param value - the secret, or a plain string
   * @param path - the configuration path of the value, used in the warning
   * @returns the plain value
   */
  static from(value: string | SecretString, path?: string): string {
    if (value instanceof SecretString) {
      return value.getValue();
    }
    if (value !== undefined && value !== null && value !== "") {
      useLog("WARN", `A secret is not encrypted${path ? ` (${path})` : ""}, use 'webda config encrypt'`);
    }
    return value;
  }

  /**
   * Replace every SecretString in a structure by its plain value
   *
   * Use it to pass a configuration object holding secrets to a third-party client
   * that expects plain strings. The structure is copied, not modified.
   *
   * @param value - the structure to unwrap
   * @returns a copy with plain values
   */
  static unwrap<T = any>(value: T): T {
    if (value instanceof SecretString) {
      return value.getValue() as T;
    }
    if (Array.isArray(value)) {
      return value.map(v => SecretString.unwrap(v)) as T;
    }
    if (isConfigurationObject(value)) {
      const res: any = {};
      for (const [key, v] of Object.entries(value)) {
        res[key] = SecretString.unwrap(v);
      }
      return res;
    }
    return value;
  }

  /**
   * Get the underlying secret value
   * @returns the result string
   */
  getValue(): string {
    return this.#value;
  }
  /**
   * Return a masked representation to prevent secret leakage
   * @returns the result string
   */
  toString(): string {
    return MASKED_SECRET;
  }
  /**
   * Return a masked representation to prevent secret leakage through JSON
   * @returns the result string
   */
  toJSON(): string {
    return MASKED_SECRET;
  }
  /**
   * Custom inspect handler to mask the secret in Node.js util.inspect
   * @param depth - the depth level
   * @param options - the options
   * @param inspect - the inspect function
   * @returns the result
   */
  [util.inspect.custom](depth: number, options: util.InspectOptions, inspect: typeof util.inspect): string {
    return MASKED_SECRET;
  }
}

/**
 * An encrypted configuration value
 *
 * - `encrypt:[<encrypter>:]<plain>` and `sencrypt:[<encrypter>:]<plain>` mark a value to encrypt
 * - `crypt:<encrypter>:<data>` decrypts to a {@link SecretString}
 * - `scrypt:<encrypter>:<data>` decrypts to a plain string
 */
const CONFIGURATION_VALUE = /^(s?)(encrypt|crypt):([\s\S]+)$/;
/**
 * The `<encrypter>:<data>` part of a configuration value
 */
const ENCRYPTER_SEGMENT = /^([A-Za-z0-9_.-]+):([\s\S]*)$/;

/**
 * A parsed encrypted or to-encrypt configuration value
 */
export interface EncryptedValue {
  /**
   * Mode
   */
  mode: "encrypt" | "crypt";
  /**
   * `sencrypt:` or `scrypt:`: decrypted to a plain string instead of a SecretString
   */
  plain: boolean;
  /**
   * Encrypter name, undefined for `encrypt:<value>` when no default encrypter is set
   */
  encrypter: string | undefined;
  /**
   * Data
   */
  data: string;
  /**
   * The encrypter is written in the value, false when the default encrypter is used
   */
  explicit: boolean;
}

/**
 * Parse an encrypted or to-encrypt configuration value
 *
 * `crypt:` and `scrypt:` values always name their encrypter. For `encrypt:` and `sencrypt:`, the
 * first segment is the encrypter when it is a registered encrypter name: otherwise the whole
 * remainder is the plain value, encrypted by the default encrypter.
 *
 * @param value - the configuration value
 * @param defaultEncrypter - the encrypter of `encrypt:<value>`
 * @returns undefined if the value is not an encryption string
 */
export function parseEncryptedValue(value: string, defaultEncrypter?: string): EncryptedValue | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = CONFIGURATION_VALUE.exec(value);
  if (!match) {
    return undefined;
  }
  const plain = match[1] === "s";
  const mode = match[2] as "encrypt" | "crypt";
  const segment = ENCRYPTER_SEGMENT.exec(match[3]);
  if (mode === "crypt") {
    return segment ? { plain, mode, encrypter: segment[1], data: segment[2], explicit: true } : undefined;
  }
  if (segment && (getEncrypter(segment[1]) || !defaultEncrypter)) {
    // A registered encrypter, or an unknown one reported as such when there is no default
    return { plain, mode, encrypter: segment[1], data: segment[2], explicit: true };
  }
  return { plain, mode, encrypter: defaultEncrypter, data: match[3], explicit: false };
}

/**
 * A value of a loaded configuration file
 */
export interface WrittenValue {
  /**
   * Where it is written
   */
  readonly path: readonly (string | number)[];
  /**
   * The value, a change goes to the file
   */
  value: any;
  /**
   * Whether it is also the name of a key, so it cannot change
   */
  readonly isKey?: boolean;
}

/**
 * An unencrypted secret with the values to change
 */
export type WrittenSecret = SecretFinding & {
  /**
   * The values
   */
  values: WrittenValue[];
};

/**
 * Options of the configuration encryption and decryption
 */
export interface ConfigurationEncryptionOptions {
  /**
   * The encryption settings, `parameters.configurationEncryption`
   *
   * Read from `data.parameters.configurationEncryption` when not given
   */
  settings?: ConfigurationEncryption;
  /**
   * The application path, relative paths of the encrypters resolve against it
   */
  appPath?: string;
}

/**
 * State of one encryption or decryption pass
 */
export interface EncryptionPass {
  /**
   * Settings
   */
  settings: ConfigurationEncryption;
  /**
   * Context
   */
  context: EncrypterContext;
  /**
   * Encrypters already configured in this pass
   */
  configured: Set<string>;
  /**
   * Encrypter to re-encrypt the encrypted values with
   */
  migrate?: string;
  /**
   * Whether upgrade is enabled
   */
  upgrade?: boolean;
}

/**
 * Path of the encryption settings in a configuration
 */
export const SETTINGS_PATH = "parameters.configurationEncryption";

/**
 * Check that the encryption settings hold no encrypted value
 * @param settings - the settings
 * @param path - the path, for messages
 * @returns the settings
 */
export function checkEncryptionSettings(settings: any, path: string = SETTINGS_PATH): ConfigurationEncryption {
  if (settings instanceof SecretString || /^s?crypt:/.test(typeof settings === "string" ? settings : "")) {
    throw new CodeError("CONFIGURATION_ENCRYPTION_INVALID", `${path} cannot be encrypted`);
  }
  if (settings !== null && typeof settings === "object") {
    for (const [key, value] of Object.entries(settings)) {
      checkEncryptionSettings(value, `${path}.${key}`);
    }
  }
  return settings;
}

/**
 * Get the application path, the current directory without application
 * @returns the path
 */
export function getAppPath(): string {
  try {
    return useApplication().getPath();
  } catch {
    return process.cwd();
  }
}

/**
 * Format a configuration path for messages
 * @param path - the path segments
 * @returns the dotted path
 */
export function formatPath(path: (string | number)[]): string {
  return path.length ? path.join(".") : "<root>";
}

/**
 * Public JSON Web Key (RFC 7517) published in the JWKS
 */
export interface JsonWebKey {
  /**
   * Kty
   */
  kty?: string;
  /**
   * Kid
   */
  kid?: string;
  /**
   * Use
   */
  use?: string;
  /**
   * Alg
   */
  alg?: string;
  [key: string]: unknown;
}

/**
 * Milliseconds between two reads of the stored keys caused by key ids the service does not know
 */
export const UNKNOWN_KEY_RELOAD_INTERVAL = 5000;
/**
 * Seconds the id of a key created by another instance can be ahead of the local clock
 */
export const MAX_CLOCK_SKEW = 3600;
/**
 * Format of the keys created by this version, see {@link KeysDefinition.v}
 */
export const KEY_FORMAT = 2;
/**
 * Prefix of the values returned by {@link CryptoService.encrypt}: `v2.<key id>.<AES-256-GCM output>`
 */
export const ENCRYPTED_PREFIX = "v2.";
/**
 * Environment variable holding the secret that wraps the stored keys
 */
export const KEYS_SECRET_ENV = "WEBDA_KEYS_SECRET";
/**
 * Environment variable holding another secret that unwraps the stored keys, while {@link KEYS_SECRET_ENV} changes
 */
export const KEYS_PREVIOUS_SECRET_ENV = "WEBDA_KEYS_SECRET_PREVIOUS";
/**
 * Environment variable holding `keysMigration` for one run
 */
export const KEYS_MIGRATION_ENV = "WEBDA_KEYS_MIGRATION";
/**
 * What {@link KeysRegistry.migration} is bound to, never the id of a key
 */
export const MIGRATION_RECORD = "migration record";
/**
 * Periods of `keysRefresh` an instance keeps encrypting without reading the stored keys, one failed read included
 */
export const ENCRYPTION_REFRESHES = 2;
/**
 * Shortest time an instance keeps encrypting without reading the stored keys, in seconds
 */
export const ENCRYPTION_MIN_DELAY = 10;
/**
 * Name of the wrapping by {@link KEYS_SECRET_ENV} in a stored key
 */
export const ENV_WRAPPER = "env";
/**
 * Encrypters that never wrap the keys: they hold no secret kept outside of the store and shared by the instances
 */
export const REFUSED_WRAPPERS = ["self", "local", OPT_OUT_ENCRYPTER];
/**
 * Ids of the keys that encrypt and sign. The other keys of a previous version can still have another id
 */
export const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/**
 * Ids that `keysMigration` can name
 */
export const NAMED_KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * Ignored keys described in the logs
 */
export const IGNORED_KEYS_LOGGED = 10;
/**
 * Bytes of the shortest symmetric key accepted
 */
export const MIN_SYMMETRIC_BYTES = 16;
/**
 * Times a change of the stored keys is computed again when another instance changed them meanwhile
 */
export const KEYS_PATCH_ATTEMPTS = 5;
/**
 * Passes over the stores of one re-encryption before it gives up on values still written with a previous key
 */
export const REENCRYPTION_PASSES = 5;
/**
 * Parameters that checking, loading, creating, rotating and retiring the keys read
 */
export const KEYS_PARAMETERS = [
  "asymetricOptions",
  "asymetricType",
  "autoCreate",
  "autoRotate",
  "keyActiveLifespan",
  "keyLifespan",
  "keysEncrypter",
  "keysFile",
  "keysMigration",
  "keysRefresh",
  "retireWithoutReencryption",
  "symetricKeyLength"
] as const;
/**
 * Times a value changed by another write is read again
 */
export const REENCRYPTION_ATTEMPTS = 3;
/**
 * Failures listed in a {@link ReencryptionReport}: they are all counted and logged
 */
export const REENCRYPTION_FAILURES = 100;

/**
 * Read the creation time out of a key id created by a rotation
 * @param id - the key id
 * @returns the seconds since the epoch, undefined when the id is not a time in base 36
 */
export function parseKeyTime(id: string): number | undefined {
  if (!/^[0-9a-z]{1,11}$/.test(id)) {
    return undefined;
  }
  const time = parseInt(id, 36);
  return time.toString(36) === id ? time : undefined;
}

/**
 * An encrypted value that was not read, not understood or not saved
 */
export interface ReencryptionFailure {
  /**
   * Model of the record, or table of a stored row that no model reaches
   */
  model: string;
  /**
   * Key of the record, undefined when the records of the model cannot be read
   */
  key?: string;
  /**
   * Path of the value in the record
   */
  path?: string;
  /**
   * What happened, never the value
   */
  reason: string;
}

/**
 * Result of {@link CryptoService.reencryptStores}
 */
export interface ReencryptionReport {
  /**
   * Id of the key the values are encrypted with after the run
   */
  key: string;
  /**
   * Nothing was written
   */
  dryRun: boolean;
  /**
   * Number of records read
   */
  scanned: number;
  /**
   * Number of values encrypted again with the current key, to encrypt again with `dryRun`
   */
  reencrypted: number;
  /**
   * Number of values that could not be read, decrypted or saved: their key must be kept
   */
  failed: number;
  /**
   * The first {@link failed} ones
   */
  failures: ReencryptionFailure[];
  /**
   * Number of values found before the run, by id of the key they were encrypted with (`unknown` without such a key)
   */
  keys: Record<string, number>;
  /**
   * Every record was read, and every value found is encrypted with the current key
   */
  complete: boolean;
}

/**
 * A key as stored: its secrets in clear, or wrapped as `<encrypter>:<data>`
 */
export type StoredKey = Omit<KeysDefinition, "privateKey" | "symetric"> & {
  privateKey?: string;
  symetric?: string;
  wrapped?: string;
};

/**
 * What decides whether a stored key is trusted
 */
export interface KeysTrust {
  /**
   * Ids of the keys this application did not wrap
   */
  foreign: string[];
  /**
   * Ids named by `keysMigration`, undefined when it is off
   */
  named?: string[];
  /**
   * Digests of the keys already migrated
   */
  digests: Record<string, string>;
  /**
   * First run of the migration: it accepts every key
   */
  first: boolean;
}

/**
 * A stored key is not trusted, or none is
 */
export class UntrustedKeyError extends Error {
  /**
   * Create a new UntrustedKeyError
   * @param message - the reason
   * @param acceptable - the operator can accept the key by naming it
   */
  constructor(
    message: string,
    readonly acceptable: boolean = false
  ) {
    super(message);
  }
}

/**
 * Keys registry type definition
 */
export type KeysRegistry = {
  /**
   * Contains the instanceId of the last
   * service who rotated
   */
  rotationInstance: string;
  /**
   * Key storage
   */
  [keys: `key_${string}`]: StoredKey;
  /**
   * Changes with each removal or wrapping of a key, the condition of the next one
   */
  revision?: string;
  /**
   * Creation time of the key that was current when `webda crypto reencrypt` last found every value encrypted with
   * it: the data encrypted with an older key was re-encrypted
   */
  reencrypted?: number;
  /**
   * Digests of the keys that `keysMigration` accepted, by id, wrapped as the keys are
   */
  migration?: string;
  /**
   * The key the stores are being encrypted again with, by its creation time, and since when: from then on no instance
   * encrypts data at rest with an older one
   */
  replacing?: { created: number; at: number };
  /**
   * Current key
   */
  current: string;
};

/**
 * Context given to {@link StringEncrypter.configure}
 */
export interface EncrypterContext {
  /**
   * Absolute application path, so relative key paths resolve against it
   */
  appPath: string;
  /**
   * "encrypt" when called from `webda config encrypt`, "decrypt" at runtime
   */
  mode: "encrypt" | "decrypt";
}

/**
 * Encrypt/Decrypt string
 *
 * The encrypted output is stored after `crypt:<encrypter>:` in a configuration file:
 * it must be a single-line string.
 */
export interface StringEncrypter {
  /**
   * Optional: receive `parameters.configurationEncryption.encrypters[<name>]`
   * before the first encrypt or decrypt of a configuration
   *
   * It can be called again when the configuration changes.
   *
   * @param options - the encrypter options, an empty object if not set
   * @param context - the application path and the mode
   */
  configure?(options: any, context: EncrypterContext): void | Promise<void>;
  /**
   * Optional: tell if an encrypted value must be re-encrypted by `webda config encrypt --upgrade`
   *
   * Every value is re-encrypted when it is not implemented.
   *
   * @param data - the encrypted value
   * @returns true to re-encrypt it
   */
  needsUpgrade?(data: string): boolean;
  /**
   * Encrypt a string
   * @param data - the plain value
   * @param options - encrypter specific options
   * @returns the encrypted value
   */
  encrypt(data: string, options?: any): Promise<string>;
  /**
   * Decrypt a string
   *
   * It must throw if the data cannot be decrypted, never return garbage.
   *
   * @param data - the encrypted value
   * @param options - encrypter specific options
   * @returns the plain value
   */
  decrypt(data: string, options?: any): Promise<string>;
}

/** Registered configuration encrypters */
export const encrypters: { [key: string]: StringEncrypter } = Object.create(null);

/**
 * Register an encrypter for configuration
 * @param name - the name to use, letters, digits, `_`, `-` and `.` only
 * @param encrypter - the encrypter implementation
 */
export function registerEncrypter(name: string, encrypter: StringEncrypter) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error(`Invalid encrypter name '${name}'`);
  }
  if (encrypters[name] && encrypters[name] !== encrypter) {
    useLog("WARN", `Encrypter '${name}' already registered, replacing it`);
  }
  encrypters[name] = encrypter;
}

/**
 * Get a registered encrypter
 * @param name - the encrypter name
 * @returns the encrypter or undefined
 */
export function getEncrypter(name: string): StringEncrypter | undefined {
  return encrypters[name];
}

/**
 * Get the encrypter for a value, with a helpful error if missing
 * @param name - the encrypter name
 * @param path - the configuration path, for the error message
 * @returns the encrypter
 */
export function requireEncrypter(name: string, path: (string | number)[]): StringEncrypter {
  const encrypter = encrypters[name];
  if (!encrypter) {
    const hint =
      name === "self"
        ? " ('self' is only available once a CryptoService is initialized, it cannot be used in the configuration)"
        : ` (registered: ${Object.keys(encrypters).join(", ")})`;
    throw new Error(`Unknown encrypter '${name}' at ${formatPath(path)}${hint}`);
  }
  return encrypter;
}

export const ENCRYPTION_FORMAT_V2 = "v2:";

/**
 * Whether the process runs in debug mode
 * @returns true in debug mode, false otherwise or without Core
 */
function isDebugRun(): boolean {
  try {
    return useCore().isDebug();
  } catch {
    return false;
  }
}

/**
 * Get the key of the local encrypter
 * @param machineId - machine identifier (defaults to {@link getMachineId})
 * @returns the key derived from the machine id
 */
export function getLocalKey(machineId: string | undefined = getMachineId()): Uint8Array {
  if (!machineId) {
    throw new CodeError(
      "MACHINE_ID_MISSING",
      "Cannot determine machine id for 'local' encrypter: set WEBDA_MACHINE_ID"
    );
  }
  return new Uint8Array(createHash("sha256").update(machineId).digest());
}

/**
 * Whether the local encrypter decrypts its legacy format
 */
let localAllowLegacy = false;
/**
 * Obfuscate data with the local machine id
 *
 * The machine id is `WEBDA_MACHINE_ID` if defined, the OS machine id otherwise, the host name in a container.
 * It is not a secret: any user or process of the machine reads it. A value encrypted this way is hidden from
 * someone who only reads the configuration file, and from nobody else. For development only: use `pki` or the
 * encrypter of a key management service wherever the secrets matter.
 *
 * The legacy format (AES-256-CTR) is not authenticated: it is only decrypted by `webda config encrypt`, to
 * upgrade it, or with `parameters.configurationEncryption.encrypters.local.allowLegacy`.
 */
registerEncrypter("local", {
  configure: (options: { allowLegacy?: boolean }, context: EncrypterContext) => {
    localAllowLegacy = options?.allowLegacy === true || context.mode === "encrypt";
    if (context.mode === "decrypt" && !isDebugRun()) {
      useLog(
        "WARN",
        "The 'local' configuration encrypter only hides a value from a reader of the file: its key is the machine id. " +
          "Use 'pki' or a key management service outside of development"
      );
    }
  },
  needsUpgrade: (data: string) => !data.startsWith(ENCRYPTION_FORMAT_V2),
  encrypt: async (data: string) => {
    return ENCRYPTION_FORMAT_V2 + AuthenticatedEncryption.encrypt(getLocalKey(), data);
  },
  decrypt: async (data: string) => {
    if (data.startsWith(ENCRYPTION_FORMAT_V2)) {
      return AuthenticatedEncryption.decrypt(getLocalKey(), data.substring(ENCRYPTION_FORMAT_V2.length));
    }
    if (!localAllowLegacy) {
      throw new Error(
        "the value has the legacy format, which is not authenticated: upgrade it with 'webda config encrypt --upgrade' " +
          `or set ${SETTINGS_PATH}.encrypters.local.allowLegacy`
      );
    }
    const input = Buffer.from(data, "base64");
    const iv = input.subarray(0, 16);
    const decipher = createDecipheriv("aes-256-ctr", getLocalKey(), new Uint8Array(iv));
    return decipher.update(new Uint8Array(input.subarray(16))).toString() + decipher.final().toString();
  }
});

/**
 * Asymmetric encrypter: public keys in the repository, private keys in the runtime
 */
registerEncrypter("pki", pkiEncrypter);

/**
 * Opt-out: `crypt:none:<value>` keeps a value of a secret field in clear text on purpose
 *
 * `webda config encrypt` does not encrypt it, even with `--migrate`, and `--check` reports it as a warning.
 */
registerEncrypter(OPT_OUT_ENCRYPTER, {
  encrypt: async (data: string) => {
    if (/[\r\n]/.test(data)) {
      throw new Error("A multi-line value cannot be kept in clear text with crypt:none:");
    }
    return data;
  },
  decrypt: async (data: string) => data,
  needsUpgrade: () => false
});
