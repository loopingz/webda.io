import {
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual
} from "crypto";
// @ts-expect-error — untyped package (no @types/jsonwebtoken)
import jwt from "jsonwebtoken";
import * as util from "util";
import { FileUtils, JSONUtils, YAMLProxy } from "@webda/utils";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { CryptoServiceParameters, JWTOptions, KeysDefinition } from "./icryptoservice.js";
import { AuthenticatedEncryption } from "./authenticatedencryption.js";
import { checkKid, parsePkiValue, PKI_MIN_BITS, PkiKeyring, pkiEncrypter } from "./pki.encrypter.js";
import { mergeConfigurations } from "../application/configurationmerge.js";
import type { ConfigurationEncryption } from "../application/iconfiguration.js";
import { CodeError, FatalInitError, isNotFound, ServiceUnavailable } from "../errors/errors.js";
import { getMachineId, useCore, useService } from "../core/hooks.js";
import { useLog, useOutput } from "../loggers/hooks.js";
import { Service } from "./service.js";
import { getUuid } from "@webda/utils";
import { EncryptedField } from "../models/encrypted.model.js";
import { withStoredForm } from "@webda/models";
import { Command } from "./command.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { Route } from "../rest/irest.js";
import { useRegistry } from "../models/registry.model.js";
import { useApplication } from "../application/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { isConfigurationObject } from "../application/configurationobject.js";
import {
  classifySecret,
  findConfigurationSecrets,
  getSecretSchemas,
  MASKED_SECRET,
  OPT_OUT_ENCRYPTER,
  secretPathExcluder,
  type SecretFinding
} from "./secretscheck.js";

/**
 * Typed wrapper for Node's overloaded generateKeyPairSync across CryptoService asymmetric key types
 */
const generateAsymmetricKeyPair = generateKeyPairSync as (
  type: CryptoServiceParameters["asymetricType"],
  options: CryptoServiceParameters["asymetricOptions"]
) => { publicKey: string; privateKey: string };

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
  if (segment && (CryptoService.getEncrypter(segment[1]) || !defaultEncrypter)) {
    // A registered encrypter, or an unknown one reported as such when there is no default
    return { plain, mode, encrypter: segment[1], data: segment[2], explicit: true };
  }
  return { plain, mode, encrypter: defaultEncrypter, data: match[3], explicit: false };
}

/**
 * A value of a loaded configuration file
 */
interface WrittenValue {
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
type WrittenSecret = SecretFinding & {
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
interface EncryptionPass {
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
const SETTINGS_PATH = "parameters.configurationEncryption";

/**
 * Check that the encryption settings hold no encrypted value
 * @param settings - the settings
 * @param path - the path, for messages
 * @returns the settings
 */
function checkEncryptionSettings(settings: any, path: string = SETTINGS_PATH): ConfigurationEncryption {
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
function getAppPath(): string {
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
function formatPath(path: (string | number)[]): string {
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
const UNKNOWN_KEY_RELOAD_INTERVAL = 5000;
/**
 * Seconds the id of a key created by another instance can be ahead of the local clock
 */
const MAX_CLOCK_SKEW = 3600;
/**
 * Format of the keys created by this version, see {@link KeysDefinition.v}
 */
const KEY_FORMAT = 2;
/**
 * Prefix of the values returned by {@link CryptoService.encrypt}: `v2.<key id>.<AES-256-GCM output>`
 */
const ENCRYPTED_PREFIX = "v2.";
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
const MIGRATION_RECORD = "migration record";
/**
 * Periods of `keysRefresh` an instance keeps encrypting without reading the stored keys, one failed read included
 */
const ENCRYPTION_REFRESHES = 2;
/**
 * Shortest time an instance keeps encrypting without reading the stored keys, in seconds
 */
const ENCRYPTION_MIN_DELAY = 10;
/**
 * Name of the wrapping by {@link KEYS_SECRET_ENV} in a stored key
 */
const ENV_WRAPPER = "env";
/**
 * Encrypters that never wrap the keys: they hold no secret kept outside of the store and shared by the instances
 */
const REFUSED_WRAPPERS = ["self", "local", OPT_OUT_ENCRYPTER];
/**
 * Ids of the keys that encrypt and sign. The other keys of a previous version can still have another id
 */
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/**
 * Ids that `keysMigration` can name
 */
const NAMED_KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * Ignored keys described in the logs
 */
const IGNORED_KEYS_LOGGED = 10;
/**
 * Bytes of the shortest symmetric key accepted
 */
const MIN_SYMMETRIC_BYTES = 16;
/**
 * Times a change of the stored keys is computed again when another instance changed them meanwhile
 */
const KEYS_PATCH_ATTEMPTS = 5;
/**
 * Passes over the stores of one re-encryption before it gives up on values still written with a previous key
 */
const REENCRYPTION_PASSES = 5;
/**
 * Parameters that checking, loading, creating, rotating and retiring the keys read
 */
const KEYS_PARAMETERS = [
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
const REENCRYPTION_ATTEMPTS = 3;
/**
 * Failures listed in a {@link ReencryptionReport}: they are all counted and logged
 */
const REENCRYPTION_FAILURES = 100;

/**
 * Read the creation time out of a key id created by a rotation
 * @param id - the key id
 * @returns the seconds since the epoch, undefined when the id is not a time in base 36
 */
function parseKeyTime(id: string): number | undefined {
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
interface KeysTrust {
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
class UntrustedKeyError extends Error {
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

/**
 * Crypto service implementation
 * @WebdaModda
 */
export class CryptoService<T extends CryptoServiceParameters = CryptoServiceParameters>
  extends Service<T>
  implements StringEncrypter
{
  /**
   * Encrypters
   */
  private static encrypters: { [key: string]: StringEncrypter } = Object.create(null);

  /**
   * Register an encrypter for configuration
   *
   * Values written as `encrypt:<name>:<plain>` are then encrypted by it with `webda config encrypt`,
   * and `crypt:<name>:<data>` values are decrypted by it when the configuration is loaded.
   *
   * Register it as a side effect of a module that the application loads (a Modda file), so it is
   * available before the services are created.
   *
   * @param name - the name to use, letters, digits, `_`, `-` and `.` only
   * @param encrypter - the encrypter implementation
   */
  static registerEncrypter(name: string, encrypter: StringEncrypter) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new Error(`Invalid encrypter name '${name}'`);
    }
    if (CryptoService.encrypters[name] && CryptoService.encrypters[name] !== encrypter) {
      useLog("WARN", `Encrypter '${name}' already registered, replacing it`);
    }
    CryptoService.encrypters[name] = encrypter;
  }

  /**
   * Get a registered encrypter
   * @param name - the encrypter name
   * @returns the encrypter or undefined
   */
  static getEncrypter(name: string): StringEncrypter | undefined {
    return CryptoService.encrypters[name];
  }

  /**
   * Get the encrypter for a value, with a helpful error if missing
   * @param name - the encrypter name
   * @param path - the configuration path, for the error message
   * @returns the encrypter
   */
  protected static requireEncrypter(name: string, path: (string | number)[]): StringEncrypter {
    const encrypter = CryptoService.encrypters[name];
    if (!encrypter) {
      const hint =
        name === "self"
          ? " ('self' is only available once a CryptoService is initialized, it cannot be used in the configuration)"
          : ` (registered: ${Object.keys(CryptoService.encrypters).join(", ")})`;
      throw new Error(`Unknown encrypter '${name}' at ${formatPath(path)}${hint}`);
    }
    return encrypter;
  }
  /**
   * Current symetric key
   */
  currentSymetricKey: string;
  /**
   * Current asymetric key
   */
  currentAsymetricKey: { publicKey: string; privateKey: string };
  /**
   * Current
   */
  current?: string;
  /**
   * Age
   */
  age: number;
  /**
   * Keys
   */
  keys: {
    [key: string]: KeysDefinition;
  };
  /**
   * JWKS cache: public JWK of each key id, `null` when the key cannot be exported as a JWK
   */
  jwks: {
    [key: string]: JsonWebKey | null;
  } = {};
  /**
   * Modification time, size and inode of the keys file last read, to reload it only when it changes
   */
  protected keysFileSignature?: string;
  /**
   * Creation time of the key up to which the stored data was re-encrypted, see {@link KeysRegistry.reencrypted}
   */
  protected reencrypted?: number;
  /**
   * Time of the next read of the registry keys
   */
  protected nextRefresh: number = 0;
  /**
   * Time before which an unknown key id does not read the registry
   */
  protected unknownKeyReload: number = 0;
  /**
   * Read of the registry caused by an unknown key id, in progress
   */
  protected unknownKeyRead?: Promise<unknown>;
  /**
   * Periodic read of the registry, in progress
   */
  protected refreshing?: Promise<void>;
  /**
   * Number of reads and writes of the registry keys started
   */
  protected loadOrder: number = 0;
  /**
   * The {@link loadOrder} of the loaded keys: the answer of an older read is ignored
   */
  protected loadedOrder: number = 0;
  /**
   * The `current` field as stored, the condition of the next rotation: it also names an unfinished first creation
   */
  protected storedCurrent?: string;
  /**
   * Warnings already logged, each is logged once
   */
  protected warned: Set<string> = new Set();
  /**
   * Keys derived from the symmetric keys, by key id and use
   */
  protected derivedKeys: Map<string, Uint8Array> = new Map();
  /**
   * Keys already read, by id, with their stored form: a key is unwrapped and checked once
   */
  protected unwrapped: Map<string, { source: string; key: KeysDefinition; outdated: boolean }> = new Map();
  /**
   * Ids of the keys stored in clear, or wrapped with something else than the current wrapper
   */
  protected unprotected: string[] = [];
  /**
   * Ids of the keys whose removal was started and not finished: they are not loaded
   */
  protected removing: string[] = [];
  /**
   * Digests of the keys accepted by `keysMigration` and not wrapped yet, by id
   */
  protected migrating: Record<string, string> = {};
  /**
   * Stored keys that are not trusted, by id: they are kept in the store and never used
   */
  protected ignored: Map<string, UntrustedKeyError> = new Map();
  /**
   * Time before which the keys that are not trusted are not logged again
   */
  protected nextUntrustedLog: number = 0;
  /**
   * Creation time of the key that replaces the older ones, see {@link KeysRegistry.replacing}
   */
  protected replacing?: number;
  /**
   * The service is starting: `keysMigration` accepts keys that are not recorded yet
   */
  protected starting: boolean = false;
  /**
   * Time the stored keys were last read
   */
  protected keysRead: number = 0;
  /**
   * The keys file does not hold the loaded keys: it could not be used
   */
  protected keysFileBroken: boolean = false;

  /**
   * Whether {@link useKeysParameters} follows the parameters: `init()` can run again
   */
  protected followsKeysParameters: boolean = false;

  /**
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    CryptoService.encrypters["self"] = this;
    this.starting = true;
    try {
      if (this.followsKeysParameters) {
        await this.useKeysParameters(this.parameters);
      } else {
        this.followsKeysParameters = true;
        await this.parameters.with(params => this.useKeysParameters(params));
      }
    } finally {
      this.starting = false;
    }
    return this;
  }

  /**
   * Check the wrapper of the keys, then load, wrap, create, rotate and retire the keys
   *
   * It runs at start, where a failure is fatal, and again when one of {@link KEYS_PARAMETERS} changes: the change is
   * refused when the wrapper does not protect the keys, when no stored key can be used with it or when the keys file
   * cannot be read.
   * @param params - the parameters
   */
  protected async useKeysParameters(params: CryptoServiceParameters): Promise<void> {
    // The steps below read them on the service after an await, where a read is not seen
    KEYS_PARAMETERS.forEach(name => params[name]);
    await this.orFatal(async () => this.checkKeysWrapper());
    if (this.isKeysMigration()) {
      this.log("WARN", `keysMigration (${KEYS_MIGRATION_ENV}) is on: turn it off once the keys are wrapped`);
    }
    if (!this.starting) {
      // What was accepted or logged with the former parameters is decided again
      this.unwrapped.clear();
      this.nextUntrustedLog = 0;
      this.keysFileSignature = undefined;
    }
    if (params.keysFile) {
      const broken = this.starting || this.keysFileBroken;
      // Fail now rather than with "No keys" at first use
      await this.orFatal(() => this.refreshKeysFile());
      if (this.keysFileBroken && !broken) {
        throw new Error(`keysFile ${this.getKeysFile()} cannot be used`);
      }
      this.warnRotationDue();
      return;
    }
    this.nextRefresh = this.now() + params.keysRefresh! * 1000;
    if ((await this.orFatal(() => this.load())) && this.current) {
      await this.orFatal(() => this.wrapStoredKeys());
      await this.maintainKeys();
    } else if (params.autoCreate && (this.starting || !this.hasKey(this.current))) {
      await this.createFirstKey();
    }
    if (!this.getKeysWrapper() && !useCore().isDebug()) {
      this.log(
        "WARN",
        `The keys are stored in clear in the registry: set keysEncrypter or ${KEYS_SECRET_ENV}, or read them from a keysFile`
      );
    }
  }

  /**
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Run a step without which the application must not start
   *
   * A registry that cannot be read is not fatal: the service answers nothing until it is initialized again.
   * @param step - the step
   * @returns its result
   */
  protected async orFatal<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err: any) {
      if (err instanceof ServiceUnavailable) throw err;
      throw new FatalInitError(`${this.getName()}: ${err.message}`, { cause: err });
    }
  }

  /**
   * Name of what wraps the secrets of the stored keys
   * @returns the encrypter name, undefined when the keys are stored in clear
   */
  protected getKeysWrapper(): string | undefined {
    return this.parameters.keysEncrypter ?? (process.env[KEYS_SECRET_ENV] === undefined ? undefined : ENV_WRAPPER);
  }

  /**
   * Whether this run migrates the stored keys to the configured wrapper
   * @returns true during the migration
   */
  protected isKeysMigration(): boolean {
    return this.getKeysMigration() !== undefined;
  }

  /**
   * The keys that this run migrates
   * @returns the ids given, none for the keys found by the first run, undefined when the migration is off
   */
  protected getKeysMigration(): string[] | undefined {
    const value = `${this.parameters.keysMigration ?? process.env[KEYS_MIGRATION_ENV] ?? ""}`.trim();
    if (value === "" || value === "false") {
      return undefined;
    }
    return value === "true" ? [] : value.split(",").map(id => id.trim());
  }

  /**
   * Refuse to start with a wrapper that does not protect the keys, or that can lose them
   */
  protected checkKeysWrapper() {
    this.getKeysSecrets();
    if (this.parameters.keysEncrypter && REFUSED_WRAPPERS.includes(this.parameters.keysEncrypter)) {
      throw new Error(
        `keysEncrypter cannot be '${this.parameters.keysEncrypter}': it holds no secret kept outside of the store and shared by the instances`
      );
    }
  }

  /**
   * Secrets of the environment that unwrap the keys
   * @returns the secrets, the one that wraps first
   */
  protected getKeysSecrets(): string[] {
    const entries = [KEYS_SECRET_ENV, KEYS_PREVIOUS_SECRET_ENV]
      .map(name => [name, process.env[name]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
    if (entries[0]?.[0] === KEYS_PREVIOUS_SECRET_ENV) {
      throw new Error(`${KEYS_PREVIOUS_SECRET_ENV} needs ${KEYS_SECRET_ENV}`);
    }
    return entries.map(([name, value]) => {
      if (value.length < 32) {
        throw new Error(`${name} must hold 32 characters at least`);
      }
      return value;
    });
  }

  /**
   * Wrap the secrets of a key
   * @param name - the wrapper name
   * @param id - the key id, bound to the wrapped value
   * @param data - the value
   * @returns the wrapped value
   */
  protected async wrapSecret(name: string, id: string, data: string): Promise<string> {
    if (name === ENV_WRAPPER) {
      return AuthenticatedEncryption.encrypt(...CryptoService.getSecretKey(this.getKeysSecrets()[0], id, data));
    }
    return (await CryptoService.getWrapper(name, id, "encrypt")).encrypt(data);
  }

  /**
   * Unwrap the secrets of a key
   * @param name - the wrapper name
   * @param id - the key id
   * @param data - the wrapped value
   * @returns the value, and whether it was wrapped with the previous secret
   */
  protected async unwrapSecret(name: string, id: string, data: string): Promise<{ data: string; previous: boolean }> {
    if (name !== ENV_WRAPPER) {
      return { data: await (await CryptoService.getWrapper(name, id, "decrypt")).decrypt(data), previous: false };
    }
    let failure = new Error(`${KEYS_SECRET_ENV} must hold the secret of the keys`);
    for (const [index, secret] of this.getKeysSecrets().entries()) {
      try {
        const value = AuthenticatedEncryption.decrypt(...CryptoService.getSecretKey(secret, id, data));
        return { data: value, previous: index > 0 };
      } catch (err: any) {
        failure = new Error(`${err.message}, is ${KEYS_SECRET_ENV} the secret that wrapped it?`);
      }
    }
    throw failure;
  }

  /**
   * Parameters of the encryption of a key with a secret of the environment
   * @param secret - the secret
   * @param id - the key id
   * @param data - the value to encrypt or decrypt
   * @returns the key, the value and the associated data
   */
  protected static getSecretKey(secret: string, id: string, data: string): [Uint8Array, string, Uint8Array] {
    const key = new Uint8Array(hkdfSync("sha256", secret, new Uint8Array(0), "webda:keys", 32));
    return [key, data, new Uint8Array(Buffer.from(`webda:keys:${id}`))];
  }

  /**
   * Get an encrypter that wraps the keys, configured again as in a new process
   * @param name - the encrypter name
   * @param id - the key id, for messages
   * @param mode - encrypt to wrap, decrypt to unwrap
   * @returns the encrypter
   */
  protected static getWrapper(name: string, id: string, mode: "encrypt" | "decrypt"): Promise<StringEncrypter> {
    const pass = CryptoService.startPass({}, { settings: CryptoService.getEncryptionSettings() }, ["keys"], mode);
    return CryptoService.useEncrypter(name, pass, ["keys", id]);
  }

  /**
   * Get the stored form of a key
   *
   * It is read back before it is returned: a wrapper that does not give the key back never replaces it.
   * @param id - the key id
   * @param key - the key
   * @returns the key with its secrets wrapped when a wrapper is configured
   */
  protected async wrapKey(id: string, key: KeysDefinition): Promise<StoredKey> {
    const wrapper = this.getKeysWrapper();
    if (!wrapper) {
      return key;
    }
    const { privateKey, symetric, ...stored } = key;
    const content = JSON.stringify({ id, privateKey, symetric, created: key.created, v: key.v });
    const wrapped = `${wrapper}:${await this.wrapSecret(wrapper, id, content)}`;
    const result: StoredKey = { ...stored, wrapped };
    const read = await this.unwrapKey(id, result);
    if (wrapped.includes(symetric) || read.key.privateKey !== privateKey || read.key.symetric !== symetric) {
      throw new Error(`'${wrapper}' does not protect key ${id} or does not give it back: the key is not wrapped`);
    }
    return result;
  }

  /**
   * Get a key from its wrapped form
   *
   * What the wrapper does not hold is compared to what it holds: an altered key is refused.
   * @param id - the key id
   * @param stored - the stored key
   * @returns the key with its secrets, and whether it must be wrapped again with the current wrapper
   */
  protected async unwrapKey(id: string, stored: StoredKey): Promise<{ key: KeysDefinition; outdated: boolean }> {
    const { wrapped, publicKey, created, v } = stored;
    const separator = wrapped!.indexOf(":");
    const name = wrapped!.substring(0, separator);
    const wrapper = this.getKeysWrapper();
    // Whoever writes in the store chooses this name
    const accepted =
      !REFUSED_WRAPPERS.includes(name) &&
      (wrapper === undefined || name === wrapper || name === ENV_WRAPPER || this.isKeysMigration());
    let content: KeysDefinition & { id: string };
    let previous: boolean;
    try {
      if (!accepted) {
        throw new Error(`it is wrapped by '${name}', not by '${wrapper}'`);
      }
      const secret = await this.unwrapSecret(name, id, wrapped!.substring(separator + 1));
      previous = secret.previous;
      content = JSON.parse(secret.data);
    } catch (err: any) {
      throw new Error(
        `Cannot unwrap key ${id}: ${err instanceof SyntaxError ? "it does not hold a key" : err.message}`
      );
    }
    if (content.id !== id) {
      throw new Error(`Cannot unwrap key ${id}: it holds the secrets of another key`);
    }
    if (content.created !== created || content.v !== v) {
      throw new Error(`Cannot unwrap key ${id}: it was altered`);
    }
    const { privateKey, symetric } = content;
    return {
      key: JSON.parse(JSON.stringify({ publicKey, privateKey, symetric, created, v })),
      outdated: previous || (wrapper !== undefined && name !== wrapper)
    };
  }

  /**
   * Refuse a key whose secrets are not usable: a guessable or empty secret signs tokens anyone can forge
   * @param id - the key id
   * @param key - the key
   */
  protected checkKeyMaterial(id: string, key: KeysDefinition) {
    if (
      typeof key.symetric !== "string" ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(key.symetric) ||
      Buffer.from(key.symetric, "base64").length < MIN_SYMMETRIC_BYTES
    ) {
      throw new Error(`Invalid key ${id}: symetric must be ${MIN_SYMMETRIC_BYTES} random bytes at least, in base64`);
    }
    let matches: boolean;
    try {
      const passphrase = SecretString.unwrap(this.parameters.asymetricOptions)?.privateKeyEncoding?.passphrase;
      const privateKey = createPrivateKey({ key: key.privateKey, format: "pem", passphrase });
      matches = createPublicKey(privateKey as any).equals(createPublicKey(key.publicKey));
    } catch {
      if (/^-----BEGIN ENCRYPTED|^Proc-Type: 4,ENCRYPTED/m.test(key.privateKey)) {
        throw new Error(
          `Invalid key ${id}: asymetricOptions.privateKeyEncoding.passphrase does not open its private key, set the one that wrote it`
        );
      }
      throw new Error(`Invalid key ${id}: publicKey and privateKey must be a key pair in PEM format`);
    }
    if (!matches) {
      throw new Error(`Invalid key ${id}: publicKey is not the one of privateKey`);
    }
  }

  /**
   * Get a key from its stored form, wrapped or in clear, and check it
   * @param id - the key id
   * @param stored - the stored key
   * @returns the key, and whether its stored form is not the one of the current wrapper
   */
  protected async readStoredKey(id: string, stored: StoredKey): Promise<{ key: KeysDefinition; outdated: boolean }> {
    const source = JSON.stringify(stored);
    const known = this.unwrapped.get(id);
    if (known?.source === source) {
      return known;
    }
    const read =
      typeof stored.wrapped === "string"
        ? await this.unwrapKey(id, stored)
        : { key: stored as KeysDefinition, outdated: true };
    this.checkKeyMaterial(id, read.key);
    this.unwrapped.set(id, { source, ...read });
    return read;
  }

  /**
   * Change the stored keys, only if no other instance removed or wrapped one since they were read
   * @param update - returns the fields to change from the stored keys, undefined to change nothing
   */
  protected async patchKeys(update: (stored: KeysRegistry) => Promise<Record<string, any> | undefined>): Promise<void> {
    const registry = useRegistry();
    for (let attempt = 1; ; attempt++) {
      let stored = await registry.get<KeysRegistry>("keys");
      if (!stored.revision) {
        await registry.setAttribute("keys", "revision", getUuid("base64"));
        stored = await registry.get<KeysRegistry>("keys");
      }
      const patch = await update(stored);
      if (!patch) {
        return;
      }
      try {
        await registry.patch("keys", { ...patch, revision: getUuid("base64") }, "revision", stored.revision);
        return;
      } catch (err) {
        if (attempt === KEYS_PATCH_ATTEMPTS) {
          throw err;
        }
      }
    }
  }

  /**
   * Wrap the keys that are not wrapped with the current wrapper: stored in clear, or wrapped with the previous one
   */
  protected async wrapStoredKeys(): Promise<void> {
    const wrapper = this.getKeysWrapper();
    if (!wrapper || !this.unprotected.length) {
      return;
    }
    let wrapped: string[] = [];
    await this.patchKeys(async stored => {
      // A key removed meanwhile is not put back
      wrapped = this.unprotected.filter(id => stored[`key_${id}`]);
      const patch: Record<string, any> = {};
      if (this.getKeysMigration()?.length && Object.keys(this.migrating).length) {
        // The last re-encryption could not read what these keys encrypted
        patch.reencrypted = null;
        this.reencrypted = undefined;
      }
      for (const id of wrapped) {
        patch[`key_${id}`] = await this.wrapKey(id, this.keys[id]);
      }
      const record = await this.readMigration(stored);
      if (record?.outdated || Object.keys(this.migrating).some(id => !Object.hasOwn(record?.digests ?? {}, id))) {
        const migration = JSON.stringify({ migration: { ...this.migrating, ...record?.digests } });
        patch.migration = `${wrapper}:${await this.wrapSecret(wrapper, MIGRATION_RECORD, migration)}`;
      }
      return wrapped.length ? patch : undefined;
    });
    this.unprotected = [];
    this.migrating = {};
    this.log("INFO", `Keys wrapped in the registry: ${wrapped.join(", ") || "none"}`);
  }

  /**
   * Digest of a key, to recognize it
   * @param key - the key
   * @returns the digest
   */
  protected static getKeyDigest(key: KeysDefinition): string {
    const { publicKey, privateKey, symetric, created, v } = key;
    return createHash("sha256")
      .update(JSON.stringify([publicKey, privateKey, symetric, created, v]))
      .digest("base64url");
  }

  /**
   * Read the record of the keys that `keysMigration` accepted
   * @param stored - the stored keys
   * @returns the digests by key id, and whether they must be wrapped again; undefined when the current wrapper has none
   */
  protected async readMigration(
    stored: KeysRegistry
  ): Promise<{ digests: Record<string, string>; outdated: boolean } | undefined> {
    const wrapper = this.getKeysWrapper();
    if (!wrapper || typeof stored.migration !== "string" || !stored.migration.startsWith(`${wrapper}:`)) {
      return undefined;
    }
    try {
      const secret = await this.unwrapSecret(wrapper, MIGRATION_RECORD, stored.migration.substring(wrapper.length + 1));
      return { digests: { ...JSON.parse(secret.data).migration }, outdated: secret.previous };
    } catch {
      this.warnOnce("migration", "The record of the migrated keys cannot be read: only the keys named are accepted");
      return { digests: {}, outdated: false };
    }
  }

  /**
   * Find the stored keys that this application did not wrap, and what makes them acceptable
   * @param stored - the stored keys
   * @param ids - their ids
   * @returns what decides whether each is trusted
   */
  protected async getKeysTrust(stored: KeysRegistry, ids: string[]): Promise<KeysTrust> {
    const wrapper = this.getKeysWrapper();
    const isWrapped = (id: string) => typeof stored[`key_${id}`].wrapped === "string";
    const mixed = ids.some(isWrapped);
    const foreign = ids.filter(id => {
      if (wrapper) {
        return !isWrapped(id) || ![wrapper, ENV_WRAPPER].includes(CryptoService.getWrapperName(stored[`key_${id}`]));
      }
      // Without a wrapper, a key in clear next to wrapped ones is only known when it was there before them
      const known =
        this.hasKey(id) &&
        CryptoService.getKeyDigest(this.keys[id]) === CryptoService.getKeyDigest(stored[`key_${id}`] as KeysDefinition);
      return mixed && !isWrapped(id) && !known;
    });
    const named = this.getKeysMigration();
    const record = wrapper && foreign.length ? await this.readMigration(stored) : undefined;
    return {
      foreign,
      named,
      digests: record?.digests ?? {},
      first: this.starting && named?.length === 0 && !record && foreign.length === ids.length
    };
  }

  /**
   * Name of the encrypter that wrapped a stored key
   * @param stored - the stored key
   * @returns the name
   */
  protected static getWrapperName(stored: StoredKey): string {
    return stored.wrapped!.split(":")[0];
  }

  /**
   * Read a stored key that this application did not wrap: only the ones found by the first run of the migration, or
   * named by the operator, are accepted
   * @param id - the key id
   * @param stored - the stored key
   * @param trust - what makes it acceptable
   * @returns the key, and its digest
   * @throws UntrustedKeyError when it is not accepted
   */
  protected async readForeignKey(
    id: string,
    stored: StoredKey,
    trust: KeysTrust
  ): Promise<{ key: KeysDefinition; outdated: boolean; digest: string }> {
    const wrapper = this.getKeysWrapper();
    if (!wrapper) {
      throw new UntrustedKeyError(
        `it is stored in clear next to wrapped keys: set keysEncrypter or ${KEYS_SECRET_ENV} as on the other instances`
      );
    }
    const name = typeof stored.wrapped === "string" ? CryptoService.getWrapperName(stored) : undefined;
    const reason = name === undefined ? "it is stored in clear" : `it is wrapped by '${name}', not by '${wrapper}'`;
    const nameable = NAMED_KEY_ID.test(id);
    if (name !== undefined && !trust.named) {
      throw new UntrustedKeyError(reason, nameable && !REFUSED_WRAPPERS.includes(name));
    }
    const read = await this.readStoredKey(id, stored);
    const digest = CryptoService.getKeyDigest(read.key);
    const recorded = Object.hasOwn(trust.digests, id) ? trust.digests[id] : undefined;
    if (recorded !== undefined && recorded !== digest) {
      throw new UntrustedKeyError(`${reason}, and is not the key that was wrapped under this id`);
    }
    if (trust.named && (recorded || (this.starting && (trust.first || trust.named.includes(id))))) {
      return { ...read, digest };
    }
    throw new UntrustedKeyError(reason, nameable);
  }

  /**
   * What the operator checks before accepting keys, and how
   * @param ids - the key ids
   * @returns the instructions, empty without key
   */
  protected static getAcceptanceAdvice(ids: string[]): string {
    if (!ids.length) {
      return "";
    }
    const times = ids.map(id => {
      const parsed = parseKeyTime(id);
      const time = parsed !== undefined ? parsed * 1000 : NaN;
      return `${id} ${time <= 8.64e15 ? `on ${new Date(time).toISOString()}` : "at an unknown time"}`;
    });
    return (
      ` Check that an instance of your application without this wrapper, as the previous version, was running when the key was created (${times.join(", ")}).` +
      ` Only then, start one instance once with ${KEYS_MIGRATION_ENV}=${ids.join(",")}: what the key encrypted is readable again.` +
      ` Otherwise somebody else wrote it in the store`
    );
  }

  /**
   * Log at ERROR what is not trusted, once per `keysRefresh` at most
   * @param messages - the messages
   */
  protected logUntrusted(messages: string[]) {
    if (!messages.length || this.now() < this.nextUntrustedLog) {
      return;
    }
    this.nextUntrustedLog = this.now() + this.parameters.keysRefresh! * 1000;
    messages.slice(0, IGNORED_KEYS_LOGGED).forEach(message => this.log("ERROR", message));
    if (messages.length > IGNORED_KEYS_LOGGED) {
      this.log("ERROR", `${messages.length - IGNORED_KEYS_LOGGED} other stored keys are ignored`);
    }
  }

  /**
   * Read the stored keys, keeping the loaded ones when they cannot be read
   * @returns true when keys were read
   */
  protected async reload(): Promise<boolean> {
    try {
      return await this.load();
    } catch (err: any) {
      this.logUntrusted([`Cannot read the keys, keeping the loaded ones: ${err.message}`]);
      return false;
    }
  }

  /**
   * Whether a loaded key accepts the tokens and HMACs of the previous versions
   * @param id - the key id
   * @returns true for a key created by a previous version when `legacyTokens` is enabled
   */
  protected acceptsLegacy(id: string): boolean {
    return this.parameters.legacyTokens === true && this.keys[id].v !== KEY_FORMAT;
  }

  /**
   * Derive the key of one use from a symmetric key: what one use signs or encrypts means nothing to another
   * @param id - the key id
   * @param use - the use: `hmac`, `encrypt` or `jwt:<purpose>`
   * @returns a 32 bytes key
   */
  protected deriveKey(id: string, use: string): Uint8Array {
    const cacheId = JSON.stringify([id, use]);
    let key = this.derivedKeys.get(cacheId);
    if (!key) {
      key = new Uint8Array(
        hkdfSync("sha256", Buffer.from(this.keys[id].symetric, "base64"), new Uint8Array(0), `webda:${use}`, 32)
      );
      this.derivedKeys.set(cacheId, key);
    }
    return key;
  }

  /**
   * Current time, the only clock of the key lifecycle
   * @returns milliseconds since the epoch
   */
  protected now(): number {
    return Date.now();
  }

  /**
   * Wait
   * @param ms - milliseconds
   * @returns once elapsed
   */
  protected sleep(ms: number): Promise<void> {
    return new Promise(done => setTimeout(done, ms));
  }

  /**
   * Log a warning once per process
   * @param id - identifies the warning
   * @param message - the message
   */
  protected warnOnce(id: string, message: string) {
    if (!this.warned.has(id)) {
      this.warned.add(id);
      this.log("WARN", message);
    }
  }

  /**
   * Create the first key of an empty registry
   *
   * Another instance starting at the same time may be creating it: its key is used.
   */
  protected async createFirstKey(): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      if ((await this.orFatal(() => this.createKey())) || (this.current && this.hasKey(this.current))) {
        return;
      }
      await this.sleep(200);
    }
    await this.getCurrentKeys();
  }

  /**
   * Whether a key id is one of the loaded keys
   * @param id - the key id
   * @returns true for a loaded key
   */
  protected hasKey(id?: string): boolean {
    return !!this.keys && Object.hasOwn(this.keys, id!);
  }

  /**
   * Creation time of a loaded key
   *
   * A key of the registry is named after its creation time. A key of a keys file is named by the operator: its
   * time is only known from its `created` field.
   * @param id - the key id
   * @returns seconds since the epoch, undefined when unknown
   */
  protected getKeyCreation(id: string): number | undefined {
    const created = this.keys[id].created;
    if (typeof created === "number") {
      return created;
    }
    return this.parameters.keysFile ? undefined : parseKeyTime(id);
  }

  /**
   * Time a loaded key stops verifying: `keyLifespan` after the next key was created
   * @param id - the key id
   * @returns seconds since the epoch, undefined for the current key, a key nothing replaced, or an unknown age
   */
  getKeyExpiration(id: string): number | undefined {
    const lifespan = this.parameters.keyLifespan;
    if (!lifespan || id === this.current) {
      return undefined;
    }
    const created = this.getKeyCreation(id);
    if (created === undefined) {
      return undefined;
    }
    let replaced: number | undefined;
    for (const other of Object.keys(this.keys)) {
      const time = this.getKeyCreation(other);
      if (time !== undefined && time > created && (replaced === undefined || time < replaced)) {
        replaced = time;
      }
    }
    return replaced === undefined ? undefined : replaced + lifespan * 3600;
  }

  /**
   * Whether a loaded key is past its lifespan: it verifies no token and no HMAC
   * @param id - the key id
   * @returns true when expired
   */
  isKeyExpired(id: string): boolean {
    const expiration = this.getKeyExpiration(id);
    return expiration !== undefined && this.now() / 1000 > expiration;
  }

  /**
   * Whether the current key is older than its active period
   * @returns true when a new key must replace it
   */
  protected isRotationDue(): boolean {
    if (!this.current || !this.hasKey(this.current)) {
      return false;
    }
    // Ends the formats of the previous versions, whatever the rotation period
    if (this.keys[this.current].v !== KEY_FORMAT) {
      return true;
    }
    const period = this.parameters.keyActiveLifespan
      ? this.parameters.keyActiveLifespan * 3600
      : this.parameters.autoRotate! * 86400;
    if (!period) {
      return false;
    }
    const created = this.getKeyCreation(this.current);
    return created !== undefined && this.now() / 1000 - created > period;
  }

  /**
   * Warn that the current key of a keys file is older than its active period: the service does not write the file
   */
  protected warnRotationDue() {
    if (this.isRotationDue()) {
      this.warnOnce(
        `rotation:${this.current}`,
        `The current key of keysFile ${this.getKeysFile()} is older than its active period, or was created by a previous version: rotate it with 'webda crypto rotate'`
      );
    }
  }

  /**
   * Learn the keys the other instances created or removed, then rotate and retire
   *
   * The registry is read once per `keysRefresh` at most, four times more often after a failure. A failure is logged
   * and the loaded keys are kept: signing and verifying never depend on the registry being available.
   * @param wait - wait for the read another call started, instead of using the loaded keys meanwhile
   */
  protected async refreshKeys(wait: boolean = false): Promise<void> {
    if (this.parameters.keysFile) {
      await this.refreshKeysFile();
      this.warnRotationDue();
      return;
    }
    const now = this.now();
    if (now < this.nextRefresh) {
      if (wait) {
        await this.refreshing;
      }
      return;
    }
    // Set first: the concurrent calls keep using the loaded keys
    this.nextRefresh = now + this.parameters.keysRefresh! * 1000;
    this.refreshing = this.readAndMaintainKeys().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  /**
   * Read the registry keys, then rotate and retire
   */
  protected async readAndMaintainKeys(): Promise<void> {
    if (await this.reload()) {
      await this.maintainKeys();
    } else {
      this.nextRefresh = Math.min(this.nextRefresh, this.now() + this.parameters.keysRefresh! * 250);
    }
  }

  /**
   * Replace the current key when it is older than its active period and remove the keys past their lifespan
   */
  protected async maintainKeys(): Promise<void> {
    try {
      if (this.isRotationDue()) {
        const previous = this.current;
        if (await this.createKey()) {
          this.log("INFO", `Key ${previous} ends its active period: key ${this.current} replaces it`);
        }
      }
      const removed = await this.retireKeys();
      if (removed.length) {
        this.log("INFO", `Keys past their lifespan removed: ${removed.join(", ")}`);
      }
    } catch (err: any) {
      this.log("WARN", `Cannot maintain the keys, keeping the loaded ones: ${err.message}`);
    }
  }

  /**
   * Whether the data encrypted with a key was re-encrypted with a newer one
   * @param id - the key id
   * @returns true once `webda crypto reencrypt` completed with a newer key
   */
  protected isReencrypted(id: string): boolean {
    const created = this.getKeyCreation(id);
    return created !== undefined && this.reencrypted !== undefined && created < this.reencrypted;
  }

  /**
   * Remove keys from the storage
   *
   * A key is only removed once the data encrypted with it was re-encrypted, unless forced: a value encrypted with
   * a removed key cannot be read anymore.
   * @param options - what to remove
   * @param options.all - every key but the current one, instead of the keys past their lifespan
   * @param options.force - also the keys whose data was not reported re-encrypted
   * @returns the ids removed
   */
  async retireKeys(options: { all?: boolean; force?: boolean } = {}): Promise<string[]> {
    const force = options.force ?? this.parameters.retireWithoutReencryption;
    const removed: string[] = [];
    for (const id of Object.keys(this.keys ?? {})) {
      if (id === this.current || !(options.all || this.isKeyExpired(id))) {
        continue;
      }
      if (force || this.isReencrypted(id)) {
        removed.push(id);
      } else {
        this.warnOnce(
          `retire:${id}`,
          `Key ${id} is kept to decrypt the data encrypted with it: run 'webda crypto reencrypt' so it can be removed`
        );
      }
    }
    if (this.parameters.keysFile) {
      if (removed.length) {
        await this.updateKeysFile(content => removed.forEach(id => delete content[`key_${id}`]));
      }
      return removed;
    }
    if (removed.length) {
      // In one write first: a key being wrapped is not put back
      await this.patchKeys(async () => Object.fromEntries(removed.map(id => [`key_${id}`, null])));
      for (const id of removed) {
        delete this.keys[id];
        delete this.jwks[id];
      }
      // The answer of a read in progress may still hold them
      this.loadedOrder = ++this.loadOrder;
      this.removing.push(...removed);
    }
    while (this.removing.length) {
      await useRegistry().removeAttribute("keys", `key_${this.removing[0]}`);
      this.removing.shift();
    }
    return removed;
  }

  /**
   * Url of the JWKS route, relative to the application root
   * @returns the url or undefined when the JWKS is not exposed (no `url` parameter)
   */
  getJWKSUrl(): string | undefined {
    return this.getUrl(".", ["GET"]);
  }

  /**
   * Public signing keys as a JSON Web Key Set (RFC 7517)
   *
   * Only the asymmetric public keys are published, the symmetric keys never leave the service. The `kid` matches the
   * one {@link jwtSign} writes for asymmetric tokens (`A<keyId>`), so any JOSE library can verify them. Keys of an
   * old rotation stay published until their lifespan ends: tokens they signed remain verifiable.
   * @returns the key set
   */
  getJWKS(): { keys: JsonWebKey[] } {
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
  getJWKSMaxAge(): number {
    const lifespan = this.parameters.keyActiveLifespan;
    if (!lifespan) {
      return 600;
    }
    return Math.max(60, Math.min(3600, Math.floor(lifespan * 360)));
  }

  /**
   * Serve JWKS
   * @param context - the execution context
   */
  @Route(".", ["GET"], {
    description: "Serve JWKS keys",
    get: {
      operationId: "getJWKS"
    }
  })
  async serveJWKS(context: OperationContext) {
    // An instance that only serves the JWKS learns the rotations here
    await this.refreshKeys(true);
    context.setHeader("Cache-Control", `public, max-age=${this.getJWKSMaxAge()}`);
    context.write(this.getJWKS());
  }

  /**
   * Load keys from registry, or from the keys file if `keysFile` is set
   * @returns true if the condition is met
   */
  async load(): Promise<boolean> {
    if (this.parameters.keysFile) {
      return this.refreshKeysFile();
    }
    const order = ++this.loadOrder;
    const started = this.now();
    let load;
    try {
      load = await useRegistry().get<KeysRegistry>("keys");
    } catch (err: any) {
      if (!isNotFound(err)) {
        // New keys would replace the ones that a registry that is down still has
        if (!this.keys) throw new ServiceUnavailable(`Cannot read the keys: ${err.message}`);
        this.log("WARN", `Cannot read the keys, keeping the loaded ones: ${err.message}`);
      }
    }
    if (!load || !load.current) {
      return false;
    }
    await this.setKeys(load, order);
    this.keysRead = started;
    return true;
  }

  /**
   * Absolute path of the keys file
   * @returns the path or undefined when the keys are in the registry
   */
  getKeysFile(): string | undefined {
    return this.parameters.keysFile ? resolve(getAppPath(), this.parameters.keysFile) : undefined;
  }

  /**
   * Read the keys file if it changed since the last read
   *
   * A file that cannot be read or is invalid fails when no keys are loaded yet. Afterwards it is logged and the
   * current keys are kept, so a broken secret update does not break the running service.
   * @returns true once the keys are loaded
   */
  protected async refreshKeysFile(): Promise<boolean> {
    const file = this.getKeysFile()!;
    let signature: string | undefined;
    try {
      // Checking the file metadata is cheap: an unknown key id in a token does not reparse the file
      const info = await stat(file);
      signature = `${info.mtimeMs}:${info.size}:${info.ino}`;
      if (signature === this.keysFileSignature) {
        this.keysRead = this.keysFileBroken ? this.keysRead : this.now();
        return true;
      }
      await this.setKeys(await this.readKeysFile(file));
      this.keysRead = this.now();
      this.keysFileBroken = false;
      // Public keys of a key id can change with the file
      this.jwks = {};
    } catch (err: any) {
      const error = err.message.startsWith("keysFile")
        ? err
        : new Error(`Cannot read keysFile ${file}: ${err.message}`);
      if (!this.keys) {
        throw error;
      }
      this.keysFileBroken = true;
      this.log("WARN", `${error.message}, keeping the previous keys`);
    }
    // Do not retry an invalid file until it changes again
    this.keysFileSignature = signature;
    return true;
  }

  /**
   * Read and validate the keys file
   * @param file - the absolute path
   * @returns the keys
   */
  protected async readKeysFile(file: string): Promise<KeysRegistry> {
    let content: KeysRegistry;
    try {
      content = JSON.parse(await readFile(file, "utf-8"));
    } catch (err: any) {
      throw new Error(`keysFile ${file} is not valid JSON: ${err.message}`);
    }
    if (!content || typeof content !== "object" || Array.isArray(content)) {
      throw new Error(`keysFile ${file} must contain a JSON object`);
    }
    if (!content.current || typeof content.current !== "string") {
      throw new Error(`keysFile ${file} has no 'current' key id`);
    }
    if (!content[`key_${content.current}`]) {
      throw new Error(`keysFile ${file} has no 'key_${content.current}' for the current key`);
    }
    for (const id of Object.keys(content).filter((k): k is `key_${string}` => k.startsWith("key_"))) {
      const entry = content[id] as Record<string, unknown> | undefined;
      const fields = typeof entry?.wrapped === "string" ? ["publicKey"] : ["publicKey", "privateKey", "symetric"];
      for (const field of fields) {
        if (typeof entry?.[field] !== "string") {
          throw new Error(`keysFile ${file}: ${id}.${field} must be a string`);
        }
      }
      if (content[id].created !== undefined && !Number.isFinite(content[id].created)) {
        throw new Error(`keysFile ${file}: ${id}.created must be a number of seconds`);
      }
    }
    return content;
  }

  /**
   * Change the keys file: read, modify, write next to it then rename, so a reader never sees half a file
   * @param update - modifies the content
   */
  protected async updateKeysFile(update: (content: KeysRegistry) => void): Promise<void> {
    const file = this.getKeysFile()!;
    const content = await this.readKeysFile(file);
    update(content);
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(content, undefined, 2), { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } catch (err: any) {
      await rm(temporary, { force: true });
      throw new Error(`Cannot write keysFile ${file}: ${err.message}. Change it where the file is managed`);
    }
    this.keysFileSignature = undefined;
    await this.refreshKeysFile();
  }

  /**
   * Set the keys from their registry format
   *
   * A key of the registry that is not trusted is ignored: it stays in the store, and the newest trusted key is used
   * when it is the current one. A keys file is used as a whole or not at all.
   * @param load - the keys
   * @param order - the {@link loadOrder} of their read, ignored when newer keys are loaded
   * @throws UntrustedKeyError when no stored key is trusted
   */
  protected async setKeys(load: KeysRegistry, order: number = ++this.loadOrder) {
    const read: [string, KeysDefinition][] = [];
    const unprotected: string[] = [];
    const digests: [string, string][] = [];
    const ignored = new Map<string, UntrustedKeyError>();
    const stored = Object.keys(load)
      .filter(name => name.startsWith("key_"))
      .map(name => name.substring(4));
    const removing = stored.filter(id => !load[`key_${id}`]);
    const ids = stored.filter(id => load[`key_${id}`]);
    const trust = this.parameters.keysFile ? undefined : await this.getKeysTrust(load, ids);
    for (const id of ids) {
      const value = load[`key_${id}`];
      try {
        if (!KEY_ID.test(id) && (value.v !== undefined || (id === load.current && !trust))) {
          throw new Error(
            `Invalid key id '${id}': letters, digits, '-' and '_' only. Make another key the current one, this one still reads`
          );
        }
        let result: { key: KeysDefinition; outdated: boolean };
        if (trust?.foreign.includes(id)) {
          const { digest, ...accepted } = await this.readForeignKey(id, value, trust);
          digests.push([id, digest]);
          result = accepted;
        } else {
          result = await this.readStoredKey(id, value);
        }
        read.push([id, result.key]);
        if (result.outdated) {
          unprotected.push(id);
        }
      } catch (err: any) {
        if (!trust) {
          throw err;
        }
        ignored.set(id, err instanceof UntrustedKeyError ? err : new UntrustedKeyError(err.message));
      }
    }
    const usable = read.map(([id]) => id).filter(id => KEY_ID.test(id));
    if (ids.length && !usable.length) {
      const reasons = [...ignored].map(([id, { message }]) => `key ${JSON.stringify(id)}: ${message}`);
      const acceptable = [...ignored.entries()].filter(([, err]) => err.acceptable).map(([id]) => id);
      throw new UntrustedKeyError(
        `No stored key can be used. ${reasons.slice(0, IGNORED_KEYS_LOGGED).join(". ") || "Their ids are invalid"}.` +
          CryptoService.getAcceptanceAdvice(acceptable)
      );
    }
    const keys = Object.fromEntries(read);
    if (order < this.loadedOrder) {
      return;
    }
    this.loadedOrder = order;
    for (const id of [...this.unwrapped.keys()].filter(known => !Object.hasOwn(keys, known))) {
      this.unwrapped.delete(id);
    }
    this.keys = keys;
    this.unprotected = unprotected;
    this.migrating = Object.fromEntries(digests);
    this.ignored = ignored;
    this.removing = removing;
    this.derivedKeys.clear();
    this.reencrypted = typeof load.reencrypted === "number" ? load.reencrypted : undefined;
    this.replacing = typeof load.replacing?.created === "number" ? load.replacing.created : undefined;
    this.storedCurrent = load.current;
    this.current = `${load.current}`.startsWith("init-") ? undefined : `${load.current}`;
    if (trust && this.current && usable.length && !usable.includes(this.current)) {
      this.current = usable.reduce((newest, id) =>
        (this.getKeyCreation(id) ?? 0) > (this.getKeyCreation(newest) ?? 0) ? id : newest
      );
    }
    this.age = this.current ? parseInt(this.current, 36) : NaN;
    this.logUntrusted(
      [...ignored].map(
        ([id, { message, acceptable }]) =>
          `Key ${JSON.stringify(id)} is ignored: ${message}. The other keys are used, and it stays in the store: what it encrypted cannot be read meanwhile.` +
          CryptoService.getAcceptanceAdvice(acceptable ? [id] : [])
      )
    );
  }

  /**
   * Generate asymetric key
   * @returns the result
   */
  generateAsymetricKeys(): { publicKey: string; privateKey: string } {
    const { publicKey, privateKey } = generateAsymmetricKeyPair(
      this.parameters.asymetricType,
      // The private key passphrase can be an encrypted configuration value
      SecretString.unwrap(this.parameters.asymetricOptions)
    );
    return { publicKey, privateKey };
  }

  /**
   * Generate symetric key
   * @returns the result string
   */
  generateSymetricKey(): string {
    return randomBytes(this.parameters.symetricKeyLength! / 8).toString("base64");
  }

  /**
   * Return current key set
   * @returns the result
   */
  async getCurrentKeys(): Promise<{ id: string; keys: KeysDefinition }> {
    // Pick up a new current key from an updated secret or from another instance
    await this.refreshKeys();
    if (!this.keys || !this.current || !this.hasKey(this.current)) {
      let msg = "";
      if (!this.keys) {
        msg = ": No keys";
      } else if (!this.current) {
        msg = ": No current key";
      } else {
        msg = ": Current key does not match";
        msg += " (current=" + this.current + ", keys=[" + Object.keys(this.keys).join(",") + "])";
      }
      throw new Error("CryptoService not initialized" + msg);
    }
    return { keys: this.keys[this.current], id: this.current };
  }

  /**
   * Retrieve a HMAC for a string
   *
   * It is computed with a key derived for this use: it is never the signature of a token.
   * @param data - the data to process
   * @param keyId to use
   * @returns the result string
   */
  public async hmac(data: string | any, keyId?: string): Promise<string> {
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
  public async hmacVerify(data: string | any, hmac: string): Promise<boolean> {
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
  protected withPurpose(data: any, purpose?: string): any {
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
  public async jwtSign(data: any, options?: JWTOptions): Promise<string> {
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
  protected getAsymmetricSigner(current: string): string {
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
   * Check that a key can verify
   *
   * An unknown id reads the registry only when it can be a key another instance just created: an id in the
   * rotation format, newer than the current key and not ahead of the clock, and once per
   * {@link UNKNOWN_KEY_RELOAD_INTERVAL} at most. The concurrent calls wait for that read.
   * @param keyId - the key identifier
   * @param allowExpired - accept a key past its lifespan that is still stored, to decrypt data at rest
   * @returns true if the key is loaded and usable
   */
  async checkKey(keyId: string, allowExpired: boolean = false): Promise<boolean> {
    // The file is the source of truth: a key removed from it is not accepted anymore
    await this.refreshKeys();
    if (!this.hasKey(keyId)) {
      if (this.parameters.keysFile || this.ignored.has(keyId) || !this.canBeNewKey(keyId)) {
        return false;
      }
      await this.refreshing;
      if (!this.hasKey(keyId)) {
        await this.loadUnknownKey();
      }
      if (!this.hasKey(keyId)) {
        return false;
      }
    }
    return allowExpired || !this.isKeyExpired(keyId);
  }

  /**
   * Error of a value encrypted with a key that is not loaded
   * @param id - the key id
   * @returns the error
   */
  protected getUnknownKeyError(id: string): Error {
    return new Error(
      this.ignored.has(id)
        ? `Key ${id} is stored but ignored, as it is not trusted or could not be read: the CryptoService logs why, and what to do`
        : "Unknown key"
    );
  }

  /**
   * Read the registry for an unknown key id, or wait for the read in progress
   */
  protected async loadUnknownKey(): Promise<void> {
    const now = this.now();
    if (!this.unknownKeyRead && now >= this.unknownKeyReload) {
      this.unknownKeyReload = now + UNKNOWN_KEY_RELOAD_INTERVAL;
      this.unknownKeyRead = this.reload().finally(() => {
        this.unknownKeyRead = undefined;
      });
    }
    await this.unknownKeyRead;
  }

  /**
   * Whether an unknown key id can be a key created by another instance since the last read of the registry
   * @param keyId - the key identifier
   * @returns true when reading the registry can find it
   */
  protected canBeNewKey(keyId: string): boolean {
    const time = parseKeyTime(keyId);
    return time !== undefined && time > this.age && time <= this.now() / 1000 + MAX_CLOCK_SKEW;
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
  public async getJWTKey(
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
  public async jwtVerify(token: string, options?: JWTOptions): Promise<string | any> {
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
   * Associated data of an encrypted value: its key and what it is bound to
   * @param id - the key id
   * @param context - what the value is bound to
   * @returns the associated data
   */
  protected static getAssociatedData(id: string, context?: string): Uint8Array {
    return new Uint8Array(Buffer.from(`webda:encrypt:${id}:${typeof context === "string" ? context : ""}`));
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
  public async encrypt(data: any, context?: string, options?: { shortLived?: boolean }): Promise<string> {
    const id = options?.shortLived ? (await this.getCurrentKeys()).id : await this.getStorageKey();
    const encrypted = AuthenticatedEncryption.encrypt(
      this.deriveKey(id, "encrypt"),
      JSON.stringify(data),
      CryptoService.getAssociatedData(id, context)
    );
    return `${ENCRYPTED_PREFIX}${id}.${Buffer.from(encrypted, "base64").toString("base64url")}`;
  }

  /**
   * Seconds an instance keeps encrypting without reading the stored keys
   * @returns the delay
   */
  protected getEncryptionDelay(): number {
    return Math.max(ENCRYPTION_REFRESHES * this.parameters.keysRefresh!, ENCRYPTION_MIN_DELAY);
  }

  /**
   * Get the key to encrypt stored data with: known to be stored recently, and not being replaced
   * @returns the id of the current key
   */
  protected async getStorageKey(): Promise<string> {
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
  getJWTHeader(token: string) {
    return JSON.parse(Buffer.from(token.split(".")[0], "base64").toString());
  }

  /**
   * Start an encryption or decryption pass
   * @param data - the configuration
   * @param options - the options
   * @param path - the path of data
   * @param mode - encrypt or decrypt
   * @returns the pass
   */
  protected static startPass(
    data: any,
    options: ConfigurationEncryptionOptions,
    path: (string | number)[],
    mode: "encrypt" | "decrypt"
  ): EncryptionPass {
    // Read the settings from the configuration itself when given the whole configuration
    const settings = options.settings ?? (path.length === 0 ? data?.parameters?.configurationEncryption : undefined);
    return {
      settings: checkEncryptionSettings(settings ?? {}),
      context: { appPath: options.appPath ?? getAppPath(), mode },
      configured: new Set()
    };
  }

  /**
   * Get an encrypter, configured for this pass
   * @param name - the encrypter name
   * @param pass - the current pass
   * @param path - the configuration path, for messages
   * @returns the encrypter
   */
  protected static async useEncrypter(
    name: string,
    pass: EncryptionPass,
    path: (string | number)[]
  ): Promise<StringEncrypter> {
    const encrypter = CryptoService.requireEncrypter(name, path);
    if (encrypter.configure && !pass.configured.has(name)) {
      pass.configured.add(name);
      await encrypter.configure(pass.settings.encrypters?.[name] ?? {}, pass.context);
    }
    return encrypter;
  }

  /**
   * Encrypt the `encrypt:[<encrypter>:]<plain>` and `sencrypt:[<encrypter>:]<plain>` values of a configuration
   *
   * The structure is modified in place, so a comment-preserving document loaded with
   * `FileUtils.load` can be saved back with its comments.
   *
   * `encrypt:<plain>` uses the default encrypter, `parameters.configurationEncryption.default`. The output
   * always names its encrypter.
   *
   * @param data - the configuration, or a single value
   * @param options - options
   * @param options.migrate - also re-encrypt the already encrypted values with this encrypter, with the
   *   default encrypter when `""`, or with their own encrypter when `true` (same as `upgrade`)
   * @param options.upgrade - also re-encrypt the already encrypted values with their own encrypter, to its
   *   current format or key
   * @param path - the path of data, for error messages
   * @returns the encrypted data
   */
  public static async encryptConfiguration(
    data: any,
    options: { migrate?: string | boolean; upgrade?: boolean } & ConfigurationEncryptionOptions = {},
    path: (string | number)[] = []
  ): Promise<any> {
    return CryptoService.encryptValues(data, CryptoService.startEncryption(data, options, path), path);
  }

  /**
   * Start to encrypt a configuration, see {@link encryptConfiguration}
   * @param data - the configuration, or a single value
   * @param options - options of encryptConfiguration
   * @param path - the path of data
   * @returns the pass
   */
  protected static startEncryption(
    data: any,
    options: { migrate?: string | boolean; upgrade?: boolean } & ConfigurationEncryptionOptions,
    path: (string | number)[]
  ): EncryptionPass {
    const pass = CryptoService.startPass(data, options, path, "encrypt");
    pass.migrate = typeof options.migrate === "string" ? options.migrate : undefined;
    pass.upgrade = options.upgrade || options.migrate === true;
    if (pass.migrate === "") {
      pass.migrate = pass.settings.default;
      if (!pass.migrate) {
        throw new Error(`No default encrypter to migrate to, set ${SETTINGS_PATH}.default`);
      }
    }
    return pass;
  }

  /**
   * Encrypt the values of a configuration, see {@link encryptConfiguration}
   * @param data - the configuration, or a single value
   * @param pass - the current pass
   * @param path - the path of data
   * @returns the encrypted data
   */
  protected static async encryptValues(data: any, pass: EncryptionPass, path: (string | number)[]): Promise<any> {
    if (data !== null && typeof data === "object" && !(data instanceof SecretString)) {
      for (const i in data) {
        // The encryption settings are never encrypted
        if (path.length === 1 && path[0] === "parameters" && i === "configurationEncryption") {
          continue;
        }
        data[i] = await CryptoService.encryptValues(data[i], pass, [...path, i]);
      }
      return data;
    }
    const parsed = parseEncryptedValue(data, pass.settings.default);
    if (!parsed) {
      return data;
    }
    let { encrypter, data: plain } = parsed;
    if (parsed.mode === "crypt") {
      // An opted-out value stays in clear text, it is not migrated to another encrypter
      if ((!pass.migrate && !pass.upgrade) || !encrypter || encrypter === OPT_OUT_ENCRYPTER) {
        return data;
      }
      const target = pass.migrate || encrypter;
      if (target === encrypter) {
        const current = await CryptoService.useEncrypter(encrypter, pass, path);
        if (current.needsUpgrade && !current.needsUpgrade(parsed.data)) {
          return data;
        }
      }
      plain = await CryptoService.decryptValue(encrypter, parsed.data, path, pass);
      encrypter = target;
    } else if (!encrypter) {
      throw new Error(`No default encrypter for the value at ${formatPath(path)}, set ${SETTINGS_PATH}.default`);
    } else if (!CryptoService.getEncrypter(encrypter) && !pass.settings.default) {
      throw new Error(
        `Unknown encrypter '${encrypter}' at ${formatPath(path)} (registered: ${Object.keys(CryptoService.encrypters).join(", ")}), ` +
          `or set ${SETTINGS_PATH}.default to encrypt the whole value with the default encrypter`
      );
    }
    if (plain === MASKED_SECRET) {
      throw new Error(`The value at ${formatPath(path)} is ${MASKED_SECRET}, the mask of a secret: set the secret`);
    }
    const encrypted = await (await CryptoService.useEncrypter(encrypter, pass, path)).encrypt(plain);
    return `${parsed.plain ? "s" : ""}crypt:${encrypter}:${encrypted}`;
  }

  /**
   * Decrypt one value with an encrypter, with a message that never contains the value
   * @param encrypter - the encrypter name
   * @param data - the encrypted data
   * @param path - the configuration path
   * @param pass - the current pass, to configure the encrypter
   * @returns the plain value
   */
  protected static async decryptValue(
    encrypter: string,
    data: string,
    path: (string | number)[],
    pass?: EncryptionPass
  ): Promise<string> {
    const impl = pass
      ? await CryptoService.useEncrypter(encrypter, pass, path)
      : CryptoService.requireEncrypter(encrypter, path);
    try {
      return await impl.decrypt(data);
    } catch (err: any) {
      throw new Error(`Cannot decrypt the value at ${formatPath(path)} with encrypter '${encrypter}': ${err.message}`);
    }
  }

  /**
   * Decrypt the `crypt:` and `scrypt:` values of a configuration
   *
   * - `crypt:<encrypter>:<data>` becomes a {@link SecretString}
   * - `scrypt:<encrypter>:<data>` becomes a plain string, for a module that cannot handle SecretString
   *
   * The input is not modified: a decrypted copy is returned. Only the objects and
   * arrays of a configuration are traversed, not the class instances.
   *
   * A value still marked `encrypt:` is kept as is, with a warning.
   *
   * @param data - the configuration, or a single value
   * @param path - the path of data, for messages
   * @param options - the encryption settings and the application path
   * @returns the decrypted copy
   */
  public static async decryptConfiguration(
    data: any,
    path: (string | number)[] = [],
    options: ConfigurationEncryptionOptions = {}
  ): Promise<any> {
    return CryptoService.decryptValues(data, CryptoService.startPass(data, options, path, "decrypt"), path);
  }

  /**
   * Decrypt the values of a configuration, see {@link decryptConfiguration}
   * @param data - the configuration, or a single value
   * @param pass - the current pass
   * @param path - the path of data
   * @returns the decrypted copy
   */
  protected static async decryptValues(data: any, pass: EncryptionPass, path: (string | number)[]): Promise<any> {
    if (Array.isArray(data)) {
      const res = [];
      for (let i = 0; i < data.length; i++) {
        res.push(await CryptoService.decryptValues(data[i], pass, [...path, i]));
      }
      return res;
    }
    if (isConfigurationObject(data)) {
      const res: any = {};
      for (const i of Object.keys(data)) {
        res[i] = await CryptoService.decryptValues(data[i], pass, [...path, i]);
      }
      return res;
    }
    const parsed = parseEncryptedValue(data);
    if (!parsed) {
      return data;
    }
    if (parsed.mode === "encrypt" || !parsed.encrypter) {
      useLog(
        "WARN",
        `The value at ${formatPath(path)} is marked for encryption but not encrypted, run 'webda config encrypt'`
      );
      return data;
    }
    const plain = await CryptoService.decryptValue(parsed.encrypter, parsed.data, path, pass);
    return parsed.plain ? plain : new SecretString(plain, parsed.encrypter);
  }

  /**
   * Get the encryption settings of the application, merged with the ones of a configuration file
   * @param data - the configuration file content
   * @returns the settings
   */
  protected static getEncryptionSettings(data?: any): ConfigurationEncryption {
    return checkEncryptionSettings(
      mergeConfigurations(
        useApplication().getConfiguration()?.parameters?.configurationEncryption ?? {},
        data?.parameters?.configurationEncryption ?? {}
      )
    );
  }

  /**
   * Encrypt the marked values of a configuration file, keeping its comments
   *
   * Prefix a value with `encrypt:[<encrypter>:]` (SecretString once decrypted) or
   * `sencrypt:[<encrypter>:]` (plain string once decrypted) then run this command.
   *
   * @param file - the configuration file (json, jsonc or yaml) to update
   * @param migrate - re-encrypt the already encrypted values with this encrypter, the default one when empty
   * @param upgrade - re-encrypt the already encrypted values with their own encrypter, to its current format or key
   * @returns the number of values changed
   */
  async encryptConfigurationFile(file: string, migrate?: string, upgrade?: boolean): Promise<number> {
    return CryptoService.encryptFile(file, migrate, upgrade);
  }

  /**
   * Encrypt the secrets of the configuration files, keeping their comments, or check them
   *
   * Encrypts the values marked `encrypt:` or `sencrypt:`, and the plain values of the secret fields: the fields
   * typed `SecretString` or tagged `@secret` in their service parameters, marked `x-webda-secret` in the compiled
   * schemas. The plain secrets are encrypted with the default encrypter.
   *
   * Without `file`, it updates the application configuration and the file of the selected deployment.
   *
   * With `check`, nothing is written: it fails when a secret is not encrypted. It needs no key, so it runs in CI.
   * Only the paths are reported, never the values.
   *
   * It only needs the loaded application: the configuration is not decrypted and no service is created.
   *
   * @param file - the configuration file (json, jsonc or yaml) to update
   * @param migrate - re-encrypt the already encrypted values with this encrypter, the default one when empty
   * @param upgrade - re-encrypt the already encrypted values with their own encrypter, to its current format or key
   * @param check - only check that the secrets are encrypted, write nothing
   * @param strict - with check, report the values still marked `encrypt:` as failures
   * @param format - with check, output format: text or json
   * @param none - with check, accept the values kept in clear text with `crypt:none:`, false to fail on them
   * @param exclude - secret paths to leave alone, comma-separated: not checked, not auto-encrypted
   * @returns with check, 1 when a secret is not encrypted, otherwise 0
   */
  @Command("config encrypt", {
    description: "Encrypt the secrets of the configuration files, or check them with --check",
    // No Core: runs without decrypting the configuration, its sources or the private keys
    phase: "application"
  })
  static async encryptConfigurationFile(
    /**
     * File
     * @alias f @description Configuration file to update (json, jsonc or yaml), the application and deployment files by default
     */
    file?: string,
    /** @description Re-encrypt the already encrypted values with this encrypter, the default one when empty */
    migrate?: string,
    /** @description Re-encrypt the already encrypted values with their own encrypter, to its current format or key */
    upgrade?: boolean,
    /** @description Only check that the secrets are encrypted, write nothing and fail if one is not */
    check: boolean = false,
    /** @description With --check, report the values marked encrypt: as failures */
    strict: boolean = true,
    /** @description With --check, output format: text or json */
    format: "text" | "json" = "text",
    /** @description With --check, accept the values kept in clear text with crypt:none: (--no-none to fail on them) */
    none: boolean = true,
    /** @description Secret paths to leave alone, comma-separated (services.demo.password, units[*].token, $.parameters.**) */
    exclude?: string
  ): Promise<number> {
    const files = CryptoService.getConfigurationFiles(file);
    if (check) {
      return CryptoService.checkFiles(files, { strict, format, none, exclude });
    }
    // The count is logged, not returned: a command result is its exit code
    for (const filename of files) {
      await CryptoService.encryptFile(filename, migrate, upgrade, exclude);
    }
    return 0;
  }

  /**
   * The configuration files to encrypt or check
   * @param file - the file given on the command line
   * @returns the absolute paths: the file, or the application configuration and the selected deployment file
   */
  protected static getConfigurationFiles(file?: string): string[] {
    const app = useApplication();
    if (file) {
      return [resolve(app.getPath(), file)];
    }
    const files = [app.configurationFile, app.getDeployment() ? app.deploymentFile : undefined].filter(
      (f): f is string => Boolean(f && existsSync(f))
    );
    if (!files.length) {
      throw new Error("No configuration file found, use --file");
    }
    return files;
  }

  /**
   * Check that the secrets of configuration files are encrypted
   * @param files - the files to check
   * @param options - check options
   * @param options.strict - report the values still marked `encrypt:` as failures
   * @param options.format - output format: text or json
   * @param options.none - accept the values kept in clear text with `crypt:none:`
   * @param options.exclude - secret paths not checked, comma-separated
   * @returns 1 when a secret is not encrypted, 0 otherwise
   */
  protected static checkFiles(
    files: string[],
    options: { strict?: boolean; format?: "text" | "json"; none?: boolean; exclude?: string } = {}
  ): number {
    const { strict = true, format = "text", none = true, exclude } = options;
    const app = useApplication();
    const failures: (SecretFinding & { file: string })[] = [];
    const warnings: (SecretFinding & { file: string })[] = [];
    for (const filename of files) {
      // Same report on every OS: forward slashes
      const file = (relative(app.getPath(), filename) || filename).replace(/\\/g, "/");
      const findings = CryptoService.findWrittenSecrets(FileUtils.load(filename), exclude);
      for (const finding of findings) {
        const failure =
          finding.reason === "plain" ||
          (strict && finding.reason === "marked") ||
          (!none && finding.reason === "opted-out");
        const message = {
          plain:
            typeof finding.values[0].value === "number"
              ? "secret is a number in clear text, write it between quotes to encrypt it"
              : "secret is not encrypted",
          marked: "secret is marked encrypt: but not encrypted, run 'webda config encrypt'",
          "opted-out": "secret is kept in clear text on purpose (crypt:none:)"
        }[finding.reason];
        useLog(
          failure ? "ERROR" : "WARN",
          `${failure ? "✗" : "!"} ${file}: ${finding.path}${finding.writtenIn ? `, written in ${finding.writtenIn}` : ""} (${finding.type}): ${message}`
        );
        const { location: _location, values: _values, nested: _nested, ...reported } = finding;
        (failure ? failures : warnings).push({ file, ...reported });
      }
    }
    if (format === "json") {
      useOutput(JSON.stringify({ findings: failures, warnings }, undefined, 2));
    } else {
      const optedOut = warnings.filter(w => w.reason === "opted-out").length;
      useOutput(
        (failures.length ? `${failures.length} unencrypted secret(s) found` : "No unencrypted secret found") +
          (optedOut ? `, ${optedOut} kept in clear text on purpose` : "")
      );
    }
    return failures.length ? 1 : 0;
  }

  /**
   * Find the unencrypted secrets of a configuration or deployment file
   *
   * A service the file overrides without its type takes the type of the application configuration, and the
   * file `parameters` are also checked against the services of the application.
   *
   * @param data - the file content, as plain JSON
   * @param exclude - secret paths to leave out, comma-separated patterns, see {@link secretPathExcluder}
   * @returns the findings, with their location in data, without the values
   */
  static findFileSecrets(data: any, exclude?: string | string[]): SecretFinding[] {
    const app = useApplication();
    const services = app.getConfiguration().services ?? {};
    const { findings, unknownTypes } = findConfigurationSecrets(
      { services: data?.services, parameters: data?.parameters, resources: data?.resources, units: data?.units },
      {
        ...getSecretSchemas(app),
        getType: name => services[name]?.type,
        inheritingServices: services
      }
    );
    for (const type of unknownTypes) {
      useLog("WARN", `No schema for service type ${type}, its secrets are not checked`);
    }
    const excluded = secretPathExcluder(exclude);
    return findings.filter(finding => {
      if (!excluded(finding.path)) return true;
      useLog("DEBUG", `Secret ${finding.path} excluded`);
      return false;
    });
  }

  /**
   * Find the unencrypted secrets of a loaded file where they are written
   *
   * In a YAML file, a secret field can get its value from an alias or a merge key. The value of a merged map is found
   * too when the service overrides it: it is still in the file.
   *
   * @param data - the content, from `FileUtils.load`
   * @param exclude - secret paths to leave out, comma-separated patterns, see {@link secretPathExcluder}
   * @returns the findings, with the values to change
   */
  protected static findWrittenSecrets(data: any, exclude?: string | string[]): WrittenSecret[] {
    // Plain JSON: the comment-preserving loader returns wrapper objects
    const visible = CryptoService.findFileSecrets(JSON.parse(JSON.stringify(data)), exclude);
    const written = YAMLProxy.getWritten(data);
    if (!written) {
      return visible.map(finding => ({ ...finding, values: [CryptoService.getValue(data, finding.location!)] }));
    }
    // With each value unencrypted, the findings are all the secret fields: the check of a value then only depends on it
    const fields = JSON.parse(JSON.stringify(written.toFull()), (key, value) =>
      key !== "type" && (value === null || (typeof value !== "object" && classifySecret(value, true) !== "plain"))
        ? "plain"
        : value
    );
    const secrets = new Map<string, WrittenSecret>();
    for (const finding of [...visible, ...CryptoService.findFileSecrets(fields, exclude)]) {
      const location = finding.location!;
      for (const value of written.at(location)) {
        const reason = classifySecret(value.value, finding.nested);
        const writtenIn = value.path.join(".");
        const key = JSON.stringify([finding.path, reason, writtenIn]);
        if (!reason || secrets.has(key)) continue;
        secrets.set(key, {
          ...finding,
          reason,
          ...(writtenIn && writtenIn !== location.join(".") ? { writtenIn } : {}),
          values: [value]
        });
      }
    }
    return [...secrets.values()];
  }

  /**
   * Get the access to a value of a configuration
   * @param data - the configuration
   * @param path - the path of the value
   * @returns the value, to read or change it
   * @throws if the path is not one of the configuration, an inherited property for example
   */
  protected static getValue(data: any, path: (string | number)[]): WrittenValue {
    let parent = data;
    let item = data;
    for (const segment of path) {
      if (!Object.hasOwn(item, segment)) {
        throw new Error(`Unknown configuration path ${path.join(".")}`);
      }
      parent = item;
      item = item[segment];
    }
    const key = path[path.length - 1];
    return {
      path,
      /**
       * Get the value
       * @returns the value
       */
      get value() {
        return parent[key];
      },
      /**
       * Set the value
       */
      set value(value) {
        parent[key] = value;
      }
    };
  }

  /**
   * Get every value of a loaded file, once
   * @param data - the content, from `FileUtils.load`
   * @returns the values
   */
  protected static getWrittenValues(data: any): WrittenValue[] {
    const list = (item: any, path: (string | number)[]): WrittenValue[] =>
      item !== null && typeof item === "object"
        ? Object.keys(item).flatMap(key => list(item[key], [...path, key]))
        : [CryptoService.getValue(data, path)];
    return YAMLProxy.getWritten(data)?.values ?? list(data, []);
  }

  /**
   * Encrypt the secrets of a configuration file, keeping its comments
   *
   * The values marked `encrypt:` or `sencrypt:`, and the plain values of the secret fields, with the default
   * encrypter. A value read through YAML aliases or merge keys is encrypted once, where it is written.
   *
   * @param file - the configuration file (json, jsonc or yaml) to update
   * @param migrate - re-encrypt the already encrypted values with this encrypter, the default one when empty
   * @param upgrade - re-encrypt the already encrypted values with their own encrypter, to its current format or key
   * @param exclude - secret paths not auto-encrypted, comma-separated patterns, see {@link secretPathExcluder}
   * @returns the number of values changed
   * @throws if a secret would stay in clear text in the file, which is then not modified
   */
  static async encryptFile(
    file: string,
    migrate?: string,
    upgrade?: boolean,
    exclude?: string | string[]
  ): Promise<number> {
    const filename = resolve(useApplication().getPath(), file);
    const data = FileUtils.load(filename, undefined, { edit: true });
    const values = CryptoService.getWrittenValues(data).map(item => ({ item, before: item.value }));
    const settings = CryptoService.getEncryptionSettings(data);
    const secrets = CryptoService.findWrittenSecrets(data, exclude);
    const plain = secrets.filter(f => f.reason === "plain");
    if (plain.length && !settings.default) {
      throw new Error(
        `${plain.length} secret(s) are not encrypted in ${filename} (${plain.map(f => f.path).join(", ")}): ` +
          `set ${SETTINGS_PATH}.default or prefix them with encrypt:<encrypter>:`
      );
    }
    for (const secret of plain) {
      for (const item of secret.values) {
        // Another field can read the same value
        if (item.isKey || typeof item.value === "number" || classifySecret(item.value) !== "plain") continue;
        // The encrypter is explicit: a plain value starting with an encrypter name is not misread
        item.value = `encrypt:${settings.default}:${item.value}`;
        useLog("INFO", `Encrypting the plain secret ${secret.writtenIn ?? secret.path}`);
      }
    }
    const pass = CryptoService.startEncryption(
      data,
      { migrate, upgrade, settings, appPath: useApplication().getPath() },
      []
    );
    for (const { item } of values) {
      // The encryption settings are never encrypted
      if (item.isKey || (item.path[0] === "parameters" && item.path[1] === "configurationEncryption")) continue;
      const encrypted = await CryptoService.encryptValues(item.value, pass, [...item.path]);
      if (encrypted !== item.value) {
        item.value = encrypted;
      }
    }
    const left = secrets.filter(secret =>
      secret.values.some(item => {
        const reason = classifySecret(item.value);
        return reason === "plain" || reason === "marked";
      })
    );
    if (left.length) {
      throw new Error(
        `Cannot encrypt ${left.map(f => f.path).join(", ")} in ${filename}, nothing is written: ` +
          `write a number between quotes, and a text that is also the name of a key or an encryption setting in its own field`
      );
    }
    const changes = values.filter(({ item, before }) => item.value !== before).length;
    if (changes) {
      FileUtils.save(data, filename);
    }
    useLog("INFO", `${changes} value(s) encrypted in ${filename}`);
    return changes;
  }

  /**
   * Get the keyring of the `pki` encrypter, as configured for the application
   * @param data - a configuration file content, its settings override the application ones
   * @returns the keyring
   */
  protected static getPkiKeyring(data?: any): PkiKeyring {
    return new PkiKeyring(CryptoService.getEncryptionSettings(data).encrypters?.pki ?? {}, useApplication().getPath());
  }

  /**
   * Generate a key pair for the `pki` encrypter
   *
   * The public key is written in the public keys directory, to commit. The private key is written
   * outside of it, to store in the runtime secrets (a Kubernetes Secret for example), never in the repository.
   *
   * @param kid - the key id
   * @param bits - the RSA modulus length
   * @param out - the private key file
   * @returns the written files
   */
  @Command("config pki generate", {
    description: "Generate a key pair for the pki configuration encrypter",
    // No Core: runs without decrypting the configuration, its sources or the private keys
    phase: "application"
  })
  static async pkiGenerate(
    /** @description Key id, for example 2026-10 */
    kid: string,
    /** @description RSA modulus length */
    bits: number = 4096,
    /** @description Private key file, ./<kid>.pem by default */
    out?: string
  ): Promise<{ publicKey: string; privateKey: string }> {
    checkKid(kid);
    if (!(bits >= PKI_MIN_BITS)) {
      throw new Error(`RSA ${PKI_MIN_BITS} bits at least is required`);
    }
    const keyring = CryptoService.getPkiKeyring();
    const publicKey = resolve(keyring.publicKeysDir, `${kid}.pub.pem`);
    const privateKey = resolve(useApplication().getPath(), out || `${kid}.pem`);
    const fromPublicDir = relative(keyring.publicKeysDir, privateKey);
    if (!fromPublicDir.startsWith("..") && !isAbsolute(fromPublicDir)) {
      throw new Error(`The private key cannot be written in the public keys directory ${keyring.publicKeysDir}`);
    }
    for (const f of [publicKey, privateKey]) {
      if (existsSync(f)) {
        throw new Error(`${f} already exists`);
      }
    }
    const pair = generateKeyPairSync("rsa", {
      modulusLength: bits,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" }
    });
    mkdirSync(keyring.publicKeysDir, { recursive: true });
    writeFileSync(privateKey, pair.privateKey, { mode: 0o600, flag: "wx" });
    writeFileSync(publicKey, pair.publicKey, { flag: "wx" });
    useLog("INFO", `Public key written to ${publicKey}, commit it`);
    useLog("INFO", `Private key written to ${privateKey}, never commit it. Ignore it in git:\n  *.pem\n  !*.pub.pem`);
    useLog(
      "INFO",
      `Store it in the runtime, then delete the local file:\n  kubectl create secret generic webda-pki --from-file=${kid}.pem=${privateKey}`
    );
    useLog("INFO", `Set ${SETTINGS_PATH}.encrypters.pki.activeKey to '${kid}' to encrypt the new values with it`);
    return { publicKey, privateKey };
  }

  /**
   * List the public keys of the `pki` encrypter and the number of values encrypted with each key in a file
   *
   * A key with no value left can be retired.
   *
   * @param file - the configuration file to inspect
   * @returns the active key, the public keys and the values count by kid
   */
  @Command("config pki list", {
    description: "List the pki keys and the values encrypted with each of them",
    // No Core: runs without decrypting the configuration, its sources or the private keys
    phase: "application"
  })
  static async pkiList(
    /**
     * File
     * @alias f @description Configuration file to inspect (json, jsonc or yaml)
     */
    file: string
  ): Promise<{ activeKey?: string; publicKeys: string[]; values: Record<string, number> }> {
    const filename = resolve(useApplication().getPath(), file);
    const data = FileUtils.load(filename);
    const keyring = CryptoService.getPkiKeyring(data);
    const values: Record<string, number> = {};
    const count = (value: any) => {
      if (value !== null && typeof value === "object") {
        Object.values(value).forEach(count);
        return;
      }
      const parsed = parseEncryptedValue(value);
      if (parsed?.mode !== "crypt" || parsed.encrypter !== "pki") {
        return;
      }
      let kid: string;
      try {
        kid = parsePkiValue(parsed.data).kid;
      } catch {
        kid = "<invalid>";
      }
      values[kid] = (values[kid] ?? 0) + 1;
    };
    count(data);
    const publicKeys = keyring.listKids();
    const lines = [
      `Active key: ${keyring.activeKey ?? "<none>"}`,
      `Public keys in ${keyring.publicKeysDir}: ${publicKeys.join(", ") || "<none>"}`,
      `Values in ${filename}:`
    ];
    for (const kid of [...new Set([...publicKeys, ...Object.keys(values)])].sort()) {
      lines.push(`  ${kid}${kid === keyring.activeKey ? " (active)" : ""}: ${values[kid] ?? 0}`);
    }
    useOutput(lines.join("\n"));
    return { activeKey: keyring.activeKey, publicKeys, values };
  }

  /**
   * Generate a keys file for the `keysFile` parameter
   *
   * The keys use the default algorithms: RSA 2048 bits and a 256 bits symmetric key.
   *
   * @param out - the keys file to write
   * @returns the written file
   */
  @Command("crypto generate-keys", {
    description: "Generate a keys file for the CryptoService keysFile parameter",
    // No Core: never reads nor writes the registry
    phase: "application"
  })
  static async cryptoGenerateKeys(
    /** @description Keys file to write */
    out: string = "keys.json"
  ): Promise<string> {
    const file = resolve(getAppPath(), out);
    const params = new CryptoServiceParameters().load({});
    const { publicKey, privateKey } = generateAsymmetricKeyPair(params.asymetricType, params.asymetricOptions);
    // Same id format as the registry rotation
    const created = Math.floor(Date.now() / 1000);
    const id = created.toString(36);
    const keys = {
      current: id,
      [`key_${id}`]: {
        publicKey,
        privateKey,
        symetric: randomBytes(params.symetricKeyLength! / 8).toString("base64"),
        created,
        v: KEY_FORMAT
      }
    };
    try {
      writeFileSync(file, JSON.stringify(keys, undefined, 2), { mode: 0o600, flag: "wx" });
    } catch (err) {
      throw (err as NodeJS.ErrnoException)?.code === "EEXIST" ? new Error(`${file} already exists`) : err;
    }
    useLog("INFO", `Keys written to ${file}, never commit it`);
    useLog(
      "INFO",
      `Store it in the runtime, then delete the local file:\n  kubectl create secret generic webda-crypto-keys --from-file=keys.json=${file}`
    );
    return file;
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
  public async decrypt(token: string, context?: string): Promise<any> {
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
          CryptoService.getAssociatedData(id, context)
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
  protected async decryptLegacy(token: string, context?: string): Promise<any> {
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
  protected getEncryptionKey(token: string): string | undefined {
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
  needsReencryption(token: string): boolean {
    return (
      typeof token !== "string" || !token.startsWith(ENCRYPTED_PREFIX) || this.getEncryptionKey(token) !== this.current
    );
  }

  /**
   * What an encrypted field is bound to: its model, the key of its record and its path in the record
   *
   * The first context is the one to encrypt with. The next ones accept the values encrypted when the model had
   * another name (its `@WebdaAlias`, or a model it extends and replaces), then weaker bindings: before the record
   * had a key, or outside of a model.
   * @param instance - the model instance holding the field
   * @param path - path of the field in the instance, dot separated
   * @returns the contexts to try, the strongest first
   */
  getFieldContexts(instance: any, path: string): (string | undefined)[] {
    const model = instance ? useApplication().getModelId(instance) : undefined;
    if (!model) {
      return [undefined];
    }
    const names = new Set<string>([model]);
    for (
      let clazz = instance.constructor;
      clazz && clazz !== Function.prototype;
      clazz = Object.getPrototypeOf(clazz)
    ) {
      const metadata = Object.hasOwn(clazz, "Metadata") ? clazz.Metadata : {};
      [metadata.Identifier, ...(metadata.Aliases ?? [])].filter(name => name).forEach(name => names.add(name));
    }
    let key: unknown;
    try {
      key = instance.getPrimaryKey();
    } catch {
      // No key yet
    }
    const bind = (record: string) => [...names].map(name => `field|${name}|${record}|${path}`);
    const keyed = key !== undefined && key !== null && key !== "";
    return [
      ...(keyed ? bind(JSON.stringify(key)) : []),
      ...bind(""),
      ...(this.parameters.legacyEncryption === true ? [undefined] : [])
    ];
  }

  /**
   * Decrypt a value bound to one of several contexts
   * @param token - the encrypted value
   * @param contexts - the contexts to try, the one to bind to first
   * @returns the value, the context it is bound to, whether it must be encrypted again with the first context, and
   * whether only its key changes then
   */
  async decryptField(
    token: string,
    contexts: (string | undefined)[]
  ): Promise<{ value: any; context?: string; outdated: boolean; rekey: boolean }> {
    let failure: unknown;
    let hasFailure = false;
    for (const context of contexts) {
      try {
        const value = await this.decrypt(token, context);
        const bound = context === contexts[0];
        const outdated = !bound || this.needsReencryption(token);
        return { value, context, outdated, rekey: outdated && bound && token.startsWith(ENCRYPTED_PREFIX) };
      } catch (err) {
        if (!hasFailure) {
          failure = err;
          hasFailure = true;
        }
      }
    }
    throw failure instanceof Error && failure.message === "Wrong key or altered data"
      ? new Error(
          `${failure.message}: it was altered, or belongs to another record, attribute or model. ` +
            "A renamed model needs a @WebdaAlias with its previous name"
        )
      : failure;
  }

  /**
   * Count and log a value that was not re-encrypted
   * @param report - the report
   * @param failure - where it is and why
   */
  protected reportFailure(report: ReencryptionReport, failure: ReencryptionFailure) {
    report.failed++;
    if (report.failures.length < REENCRYPTION_FAILURES) {
      report.failures.push(failure);
    }
    const location = [failure.model, failure.key, failure.path].filter(part => part !== undefined).join(" ");
    this.log("WARN", `Cannot re-encrypt ${location}: ${failure.reason}`);
  }

  /**
   * Reason of a failure, without the content a JSON error quotes
   * @param err - the error
   * @returns the reason
   */
  protected static failureReason(err: any): string {
    return err instanceof SyntaxError ? "invalid content" : `${err?.message}`;
  }

  /**
   * Find the encrypted values of a record as it is stored
   * @param record - the record
   * @returns their paths and values
   */
  protected static findEncryptedValues(record: any): { path: (string | number)[]; ciphertext: unknown }[] {
    const found: { path: (string | number)[]; ciphertext: unknown }[] = [];
    // The JSON form has no cycle and no accessor: its paths are the stored ones
    const pending: { path: (string | number)[]; value: any }[] = [
      { path: [], value: withStoredForm(() => JSON.parse(JSON.stringify(record))) }
    ];
    while (pending.length) {
      const { path, value } = pending.pop()!;
      if (value === null || typeof value !== "object") {
        continue;
      }
      if (Object.hasOwn(value, "__ciphertext")) {
        // eslint-disable-next-line webda/no-critical-read -- key rotation moves the stored ciphertext as it is
        const { __ciphertext: ciphertext } = value;
        if (ciphertext) {
          found.push({ path, ciphertext });
        }
        continue;
      }
      for (const key of Object.keys(value)) {
        pending.push({ path: [...path, Array.isArray(value) ? Number(key) : key], value: value[key] });
      }
    }
    return found;
  }

  /**
   * Encrypt again, with the current key, every `EncryptedField` of the stores
   *
   * Reads every record of every model, and replaces the values that use another key, each only if it did not change
   * since it was read: a value written meanwhile is kept, and read again. Another pass follows a pass that changed
   * something, as a store can miss a record while it is written. When a pass read everything and found every value
   * encrypted with the current key, it is recorded with the keys: the older keys can then be removed at the end of
   * their lifespan. Safe to run again, and while the application runs.
   * @param options - options
   * @param options.dryRun - only count, write nothing
   * @param options.settle - milliseconds to wait before another pass, for the requests that read a record before it
   * was changed and save it after
   * @returns the report
   */
  async reencryptStores(options: { dryRun?: boolean; settle?: number } = {}): Promise<ReencryptionReport> {
    const dryRun = !!options.dryRun;
    const { id } = await this.getCurrentKeys();
    let report: ReencryptionReport | undefined;
    let settled = false;
    for (let pass = 1; ; pass++) {
      const last = await this.reencryptPass(id, dryRun);
      settled = !dryRun && last.reencrypted === 0;
      report = report ? { ...last, keys: report.keys, reencrypted: report.reencrypted + last.reencrypted } : last;
      if (dryRun || settled || pass === REENCRYPTION_PASSES) {
        break;
      }
      await this.sleep(options.settle ?? 0);
    }
    if (!dryRun && !settled) {
      this.log("WARN", "Values are still written with a previous key: is an instance not learning the current one?");
    }
    report.complete = settled && report.failed === 0 && this.current === id;
    if (report.complete) {
      await this.setReencrypted(this.getKeyCreation(id));
    }
    return report;
  }

  /**
   * Read the stores once, and encrypt again the values that use another key
   * @param id - id of the current key
   * @param dryRun - only count
   * @returns the report of this pass
   */
  protected async reencryptPass(id: string, dryRun: boolean): Promise<ReencryptionReport> {
    const report: ReencryptionReport = {
      key: id,
      dryRun,
      scanned: 0,
      reencrypted: 0,
      failed: 0,
      failures: [],
      keys: {},
      complete: false
    };
    const models = useApplication().getModels();
    const registered = new Set<any>(Object.values(models));
    await runAsSystem(async () => {
      for (const [identifier, model] of Object.entries<any>(models)) {
        // A model without primary key stores no record
        if (!model.Metadata?.PrimaryKey?.length) {
          continue;
        }
        try {
          for await (const record of model.iterate("")) {
            // A record is also listed by the parents of its model: it is handled once, as its own model
            if (record.constructor === model || !registered.has(record.constructor)) {
              report.scanned++;
              await this.reencryptRecord(record, report, identifier);
            }
          }
        } catch (err) {
          this.reportFailure(report, { model: identifier, reason: CryptoService.failureReason(err) });
        }
      }
      if (!dryRun && !report.failed && !report.reencrypted) {
        await this.checkStoredRows(report);
      }
    });
    return report;
  }

  /**
   * Encrypt again the encrypted values of a record
   * @param record - the record
   * @param report - counts the values encrypted again and the failures
   * @param model - identifier of its model
   */
  protected async reencryptRecord(record: any, report: ReencryptionReport, model: string): Promise<void> {
    const primaryKey = record.getPrimaryKey();
    const key = JSON.stringify(primaryKey);
    const failed = new Set<string | undefined>();
    const fail = (path: string | undefined, reason: string) => {
      if (!failed.has(path)) {
        failed.add(path);
        this.reportFailure(report, { model, key, ...(path === undefined ? {} : { path }), reason });
      }
    };
    try {
      let current = record;
      for (let attempt = 1; attempt <= REENCRYPTION_ATTEMPTS; attempt++) {
        let changed = false;
        for (const { path, ciphertext } of CryptoService.findEncryptedValues(current)) {
          const location = path.join(".");
          if (typeof ciphertext !== "string") {
            fail(location, "not an encrypted value");
            continue;
          }
          if (attempt === 1) {
            const kid = this.getEncryptionKey(ciphertext);
            const id = kid !== undefined && this.hasKey(kid) ? kid : "unknown";
            report.keys[id] = (report.keys[id] ?? 0) + 1;
          }
          if (failed.has(location)) {
            continue;
          }
          try {
            const encrypted = await this.reencryptValue(ciphertext, current, path);
            if (encrypted === undefined) {
              continue;
            }
            const replaced =
              report.dryRun ||
              (await record
                .getRepository()
                .compareAndSet?.(primaryKey, [...path, "__ciphertext"], ciphertext, encrypted));
            if (replaced === undefined) {
              fail(location, "the store cannot replace a value atomically");
            } else if (replaced) {
              report.reencrypted++;
            } else {
              changed = true;
            }
          } catch (err) {
            fail(location, CryptoService.failureReason(err));
          }
        }
        if (!changed) {
          return;
        }
        // Gone or stored under another key: this read fails, the next run tells
        current = await record.getRepository().get(primaryKey);
      }
      fail(undefined, "changed during each attempt");
    } catch (err) {
      fail(undefined, CryptoService.failureReason(err));
    }
  }

  /**
   * Encrypt a stored value again when its key is not the current one
   * @param ciphertext - the encrypted value
   * @param record - the record holding it
   * @param path - its path in the record
   * @returns the new encrypted value, undefined to keep the stored one
   */
  protected async reencryptValue(
    ciphertext: string,
    record: any,
    path: (string | number)[]
  ): Promise<string | undefined> {
    record[path[0]]?.bindEncryptedFields?.();
    const field = path.reduce((value, segment) => value?.[segment], record);
    let contexts = field instanceof EncryptedField ? field.getContexts() : [undefined];
    if (contexts[0] === undefined) {
      // The application reads this field without its record: a value bound to nothing must stay so
      const bound = this.getFieldContexts(record, path.join("."));
      const { context } = await this.decryptField(ciphertext, [undefined, ...bound]);
      contexts = context === undefined ? [undefined] : bound;
    }
    const { value, outdated } = await this.decryptField(ciphertext, contexts);
    return outdated ? this.encrypt(value, contexts[0]) : undefined;
  }

  /**
   * Check the rows of the stores with a raw access: the rows of a type the application does not know anymore are
   * listed by no model
   * @param report - counts the values left with another key
   */
  protected async checkStoredRows(report: ReencryptionReport): Promise<void> {
    for (const service of Object.values<any>(useCore().getServices())) {
      const tables: { name: string }[] = service?.getRawTables?.() ?? [];
      for (const { name } of tables) {
        try {
          let token: string | undefined;
          do {
            const page = await service.rawPages(name, 500, token);
            for (const row of page.rows) {
              if (row.unreadable) {
                this.reportFailure(report, { model: name, key: row.key, reason: "the stored row cannot be read" });
              }
              // The metadata of the serializer uses the names of the attributes
              const data = { ...row.data, $serializer: undefined };
              for (const { path, ciphertext } of CryptoService.findEncryptedValues(data)) {
                if (typeof ciphertext !== "string" || this.needsReencryption(ciphertext)) {
                  this.reportFailure(report, {
                    model: name,
                    key: row.key,
                    path: path.join("."),
                    reason: "encrypted with another key in a row that no model lists, or written meanwhile"
                  });
                }
              }
            }
            token = page.continuationToken;
          } while (token !== undefined);
        } catch (err) {
          this.reportFailure(report, { model: name, reason: CryptoService.failureReason(err) });
        }
      }
    }
  }

  /**
   * Record that the data encrypted with the keys older than a key was re-encrypted
   * @param created - creation time of that key
   */
  protected async setReencrypted(created: number | undefined): Promise<void> {
    if (created === undefined) {
      this.log("WARN", "The current key has no creation time: the re-encryption cannot be recorded");
      return;
    }
    try {
      if (this.parameters.keysFile) {
        await this.updateKeysFile(content => {
          content.reencrypted = created;
        });
      } else {
        await useRegistry().setAttribute("keys", "reencrypted", created);
      }
      this.reencrypted = created;
    } catch (err: any) {
      this.log("WARN", `The re-encryption cannot be recorded, removing the older keys must be forced: ${err.message}`);
    }
  }

  /**
   * Wait until every instance uses the current key: an instance learns a new key within `keysRefresh`, or stops
   * encrypting, see {@link getEncryptionDelay}. Twice that delay leaves a margin.
   */
  protected async waitForCurrentKey(): Promise<void> {
    const created = this.getKeyCreation(this.current!);
    if (created === undefined) {
      return;
    }
    const since = this.parameters.keysFile ? created : await this.announceReplacement(created);
    const wait = since + 2 * this.getEncryptionDelay() + 1 - this.now() / 1000;
    if (wait > 0) {
      this.log("INFO", `Waiting ${Math.ceil(wait)}s for the other instances to use key ${this.current}`);
      await this.sleep(wait * 1000);
    }
  }

  /**
   * Tell the instances that data at rest must not be encrypted with an older key anymore: one that does not accept the
   * current key would go on with a key that is about to be removed
   * @param created - creation time of the current key
   * @returns the time it was first told, in seconds
   */
  protected async announceReplacement(created: number): Promise<number> {
    const now = this.now() / 1000;
    const { replacing } = await useRegistry().get<KeysRegistry>("keys");
    this.replacing = Math.max(created, replacing?.created ?? 0);
    // Never lowered: the instances would encrypt again with a key that is about to be removed
    if (replacing && replacing.created >= created) {
      return Math.min(replacing.at, now);
    }
    await useRegistry().setAttribute("keys", "replacing", { created, at: now });
    return now;
  }

  /**
   * Encrypt again, with the current key, every `EncryptedField` of the stores
   *
   * Run it after a rotation and before the previous key reaches the end of its lifespan. See
   * {@link reencryptStores}.
   * @param dryRun - only count, write nothing
   * @returns 1 when a value could not be re-encrypted, 0 otherwise
   */
  @Command("crypto reencrypt", {
    description: "Encrypt the encrypted fields of the stores again with the current key of the CryptoService"
  })
  async reencryptCommand(
    /** @description Only count the values to encrypt again, write nothing */
    dryRun: boolean = false
  ): Promise<number> {
    if (!dryRun) {
      await this.waitForCurrentKey();
    }
    const report = await this.reencryptStores({ dryRun, settle: this.parameters.keysRefresh! * 1000 });
    this.log("INFO", "Re-encryption", report);
    return report.failed || (!dryRun && !report.complete) ? 1 : 0;
  }

  /**
   * Remove the keys past their lifespan from the storage, or every key but the current one
   *
   * A key whose data was not reported re-encrypted by `webda crypto reencrypt` is kept, unless forced.
   * @param all - remove every key but the current one, whatever their age
   * @param force - also remove the keys whose data was not reported re-encrypted: that data cannot be read anymore
   * @returns 1 when a key was kept, 0 otherwise
   */
  @Command("crypto retire", {
    description: "Remove the keys of the CryptoService past their lifespan, or all but the current one with --all"
  })
  async retireCommand(
    /** @description Remove every key but the current one, whatever their age */
    all: boolean = false,
    /** @description Also remove the keys whose data was not re-encrypted: that data cannot be read anymore */
    force: boolean = false
  ): Promise<number> {
    if (!(await this.load())) {
      throw new Error("The stored keys cannot be read: no key is removed");
    }
    const candidates = Object.keys(this.keys).filter(id => id !== this.current && (all || this.isKeyExpired(id)));
    if (force) {
      await this.warnUnreadableValues(candidates);
    }
    const removed = await this.retireKeys({ all, force });
    this.log("INFO", `Keys removed: ${removed.join(", ") || "none"}`);
    const kept = candidates.filter(id => !removed.includes(id));
    if (kept.length) {
      this.log("ERROR", `Keys kept, run 'webda crypto reencrypt' first or use --force: ${kept.join(", ")}`);
    }
    return kept.length ? 1 : 0;
  }

  /**
   * Say how many stored values the removal of keys makes unreadable
   * @param ids - the keys to remove
   */
  protected async warnUnreadableValues(ids: string[]): Promise<void> {
    if (!ids.length) {
      return;
    }
    try {
      const { keys, failed } = await this.reencryptStores({ dryRun: true });
      const lost = ids.reduce((count, id) => count + (keys[id] ?? 0), 0);
      this.log(
        lost || failed ? "WARN" : "INFO",
        `${lost} stored value${lost === 1 ? "" : "s"} encrypted with the removed keys (${ids.join(", ")}) cannot be read anymore` +
          (failed ? `, ${failed} could not be checked` : "")
      );
    } catch (err: any) {
      this.log("WARN", `Cannot count the values that become unreadable: ${err.message}`);
    }
  }

  /**
   * Get next id
   * @returns the result
   */
  getNextId(): { id: string; age: number } {
    // A clock behind the one that created the current key still gives a newer id
    let age = Math.max(Math.floor(this.now() / 1000), (this.age || 0) + 1);
    while (this.ignored.has(age.toString(36))) {
      age++;
    }
    return { age, id: age.toString(36) };
  }

  /**
   * Whether the stored keys are wrapped and this instance would add one in clear: the others would refuse it
   * @param stored - the stored keys
   * @returns true when this instance must not add a key
   */
  protected isWrappedByOthers(stored: KeysRegistry): boolean {
    if (this.getKeysWrapper() || !Object.values(stored).some((key: any) => typeof key?.wrapped === "string")) {
      return false;
    }
    this.warnOnce(
      "unwrapped",
      `This instance cannot rotate the keys: they are wrapped, set keysEncrypter or ${KEYS_SECRET_ENV} as on the other instances`
    );
    return true;
  }

  /**
   * Create a key and make it the current one
   *
   * The registry only takes it when its current key is still the one this instance knows: when several
   * instances rotate together one key wins, and the others load it.
   * @returns true when the key created by this instance is the current one
   */
  protected async createKey(): Promise<boolean> {
    const { age, id } = this.getNextId();
    // Nothing derived from another key of that id is kept
    this.derivedKeys.clear();
    const key: KeysDefinition = {
      ...this.generateAsymetricKeys(),
      symetric: this.generateSymetricKey(),
      created: age,
      v: KEY_FORMAT
    };
    if (this.parameters.keysFile) {
      const stored = await this.wrapKey(id, key);
      await this.updateKeysFile(content => {
        content[`key_${id}`] = stored;
        content.current = id;
      });
      return this.current === id;
    }
    const registry = useRegistry();
    const expected = this.storedCurrent;
    const next = <KeysRegistry>{
      current: id,
      rotationInstance: useCore().getInstanceId(),
      // Outside of the try: a wrapper that fails is not another instance that rotated
      [`key_${id}`]: await this.wrapKey(id, key)
    };
    try {
      if (await registry.exists("keys")) {
        let created = false;
        await this.patchKeys(async stored => {
          // A key stored under this id is never overwritten, trusted or not
          created = stored.current === expected && !stored[`key_${id}`] && !this.isWrappedByOthers(stored);
          if (created && expected) {
            // A key is only added to keys this instance accepts
            await this.setKeys(stored);
          }
          return created ? next : undefined;
        });
        if (!created) {
          throw new Error("Another instance changed the keys");
        }
      } else {
        // Refused when another instance created the entry meanwhile
        await registry.ref("keys").create({ ...next, revision: getUuid("base64") } as any);
        this.replacing = this.reencrypted = undefined;
        this.ignored.clear();
      }
      this.loadedOrder = ++this.loadOrder;
      this.keys ??= {};
      this.keys[id] = key;
      this.current = this.storedCurrent = id;
      this.age = age;
      this.keysRead = this.now();
      return true;
    } catch (err) {
      useLog("TRACE", "Failed to rotate keys", err);
      // Reload as something else has modified
      await this.reload();
      return false;
    }
  }

  /**
   * Replace the current key by a new one
   *
   * The previous keys keep verifying and decrypting until the end of their lifespan. After a leak, `retire`
   * removes them now: the tokens and sessions they signed stop working at once, on the other instances within
   * `keysRefresh`. The encrypted fields of the stores are first encrypted again with the new key; `force` skips
   * it and removes the keys whatever they still protect.
   * @param retire - remove the previous keys once their data is encrypted with the new key
   * @param force - with retire, remove the previous keys without re-encrypting
   */
  @Command("crypto rotate", {
    description: "Replace the current key of the CryptoService, and remove the previous ones with --retire"
  })
  async rotate(
    /** @description Remove the previous keys now, once the stores are encrypted again with the new key */
    retire: boolean = false,
    /** @description With --retire, remove the previous keys without re-encrypting: their data cannot be read anymore */
    force: boolean = false
  ): Promise<void> {
    if (!(await this.createKey())) {
      // Fails when the stored keys are not usable
      const { id } = await this.getCurrentKeys();
      throw new Error(`The keys were not rotated: key ${id} was made current by another instance, or the store failed`);
    }
    this.log("INFO", `Key ${this.current} is now the current key`);
    if (!retire) {
      return;
    }
    if (!force) {
      await this.waitForCurrentKey();
      const report = await this.reencryptStores({ settle: this.parameters.keysRefresh! * 1000 });
      this.log("INFO", "Re-encryption", report);
      if (!report.complete) {
        throw new Error(
          "The previous keys are kept: some values could not be re-encrypted. Use --force to remove them anyway"
        );
      }
    }
    if (force) {
      await this.warnUnreadableValues(Object.keys(this.keys).filter(id => id !== this.current));
    }
    const removed = await this.retireKeys({ all: true, force });
    this.log("INFO", `Keys removed: ${removed.join(", ") || "none"}`);
  }
}

/**
 * Prefix of the current encrypted format of the built-in encrypters
 *
 * Legacy values (AES-256-CTR, unauthenticated) have no prefix: base64 never contains `:`.
 */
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
CryptoService.registerEncrypter("local", {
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
CryptoService.registerEncrypter("pki", pkiEncrypter);

/**
 * Opt-out: `crypt:none:<value>` keeps a value of a secret field in clear text on purpose
 *
 * `webda config encrypt` does not encrypt it, even with `--migrate`, and `--check` reports it as a warning.
 */
CryptoService.registerEncrypter(OPT_OUT_ENCRYPTER, {
  encrypt: async (data: string) => {
    if (/[\r\n]/.test(data)) {
      throw new Error("A multi-line value cannot be kept in clear text with crypt:none:");
    }
    return data;
  },
  decrypt: async (data: string) => data,
  needsUpgrade: () => false
});

export { AuthenticatedEncryption };

export default CryptoService;

/**
 * Return the CryptoService
 *
 * As it is a service, it can be used with the useService hook
 *
 * @returns the result
 */
export function useCrypto() {
  return useService("CryptoService");
}
