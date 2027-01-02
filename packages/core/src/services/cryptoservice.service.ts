import { generateKeyPairSync, hkdfSync, randomBytes } from "crypto";
import { resolve } from "node:path";
import { useCore, useService } from "../core/hooks.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { FatalInitError, ServiceUnavailable } from "../errors/errors.js";
import { Route } from "../rest/irest.js";
import { AuthenticatedEncryption } from "./authenticatedencryption.js";
import { Command } from "./command.js";
import { CryptoServiceParameters, JWTOptions, KeysDefinition } from "./icryptoservice.js";
import type { SecretFinding } from "./secretscheck.js";
import { Service } from "./service.js";
import {
  type ConfigurationEncryptionOptions,
  encrypters,
  type EncryptionPass,
  ENV_WRAPPER,
  getAppPath,
  getEncrypter,
  IGNORED_KEYS_LOGGED,
  type JsonWebKey,
  KEY_FORMAT,
  KEYS_MIGRATION_ENV,
  KEYS_PARAMETERS,
  KEYS_PREVIOUS_SECRET_ENV,
  KEYS_SECRET_ENV,
  type KeysRegistry,
  type KeysTrust,
  MAX_CLOCK_SKEW,
  parseKeyTime,
  type ReencryptionFailure,
  type ReencryptionReport,
  REFUSED_WRAPPERS,
  registerEncrypter,
  SecretString,
  type StoredKey,
  type StringEncrypter,
  UNKNOWN_KEY_RELOAD_INTERVAL,
  UntrustedKeyError,
  type WrittenValue
} from "./crypto/types.js";
import * as configEncryption from "./crypto/config-encryption.js";
import * as wrapping from "./crypto/wrapping.js";
import * as primitives from "./crypto/primitives.js";
import * as reencryption from "./crypto/reencryption.js";
import * as lifecycle from "./crypto/lifecycle.js";

export * from "./crypto/types.js";

/**
 * Typed wrapper for Node's overloaded generateKeyPairSync across CryptoService asymmetric key types
 */
const generateAsymmetricKeyPair = generateKeyPairSync as (
  type: CryptoServiceParameters["asymetricType"],
  options: CryptoServiceParameters["asymetricOptions"]
) => { publicKey: string; privateKey: string };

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
  private static encrypters: { [key: string]: StringEncrypter } = encrypters;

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
    registerEncrypter(name, encrypter);
  }

  /**
   * Get a registered encrypter
   * @param name - the encrypter name
   * @returns the encrypter or undefined
   */
  static getEncrypter(name: string): StringEncrypter | undefined {
    return getEncrypter(name);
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
    encrypters["self"] = this;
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
    return wrapping.wrapSecret.call(this, name, id, data);
  }

  /**
   * Unwrap the secrets of a key
   * @param name - the wrapper name
   * @param id - the key id
   * @param data - the wrapped value
   * @returns the value, and whether it was wrapped with the previous secret
   */
  protected async unwrapSecret(name: string, id: string, data: string): Promise<{ data: string; previous: boolean }> {
    return wrapping.unwrapSecret.call(this, name, id, data);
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
    return wrapping.wrapKey.call(this, id, key);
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
    return wrapping.unwrapKey.call(this, id, stored);
  }

  /**
   * Refuse a key whose secrets are not usable: a guessable or empty secret signs tokens anyone can forge
   * @param id - the key id
   * @param key - the key
   */
  protected checkKeyMaterial(id: string, key: KeysDefinition) {
    wrapping.checkKeyMaterial.call(this, id, key);
  }

  /**
   * Get a key from its stored form, wrapped or in clear, and check it
   * @param id - the key id
   * @param stored - the stored key
   * @returns the key, and whether its stored form is not the one of the current wrapper
   */
  protected async readStoredKey(id: string, stored: StoredKey): Promise<{ key: KeysDefinition; outdated: boolean }> {
    return wrapping.readStoredKey.call(this, id, stored);
  }

  /**
   * Change the stored keys, only if no other instance removed or wrapped one since they were read
   * @param update - returns the fields to change from the stored keys, undefined to change nothing
   */
  protected async patchKeys(update: (stored: KeysRegistry) => Promise<Record<string, any> | undefined>): Promise<void> {
    await wrapping.patchKeys.call(this, update);
  }

  /**
   * Wrap the keys that are not wrapped with the current wrapper: stored in clear, or wrapped with the previous one
   */
  protected async wrapStoredKeys(): Promise<void> {
    await wrapping.wrapStoredKeys.call(this);
  }

  /**
   * Read the record of the keys that `keysMigration` accepted
   * @param stored - the stored keys
   * @returns the digests by key id, and whether they must be wrapped again; undefined when the current wrapper has none
   */
  protected async readMigration(
    stored: KeysRegistry
  ): Promise<{ digests: Record<string, string>; outdated: boolean } | undefined> {
    return wrapping.readMigration.call(this, stored);
  }

  /**
   * Find the stored keys that this application did not wrap, and what makes them acceptable
   * @param stored - the stored keys
   * @param ids - their ids
   * @returns what decides whether each is trusted
   */
  protected async getKeysTrust(stored: KeysRegistry, ids: string[]): Promise<KeysTrust> {
    return wrapping.getKeysTrust.call(this, stored, ids);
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
    return wrapping.readForeignKey.call(this, id, stored, trust);
  }

  /**
   * What the operator checks before accepting keys, and how
   * @param ids - the key ids
   * @returns the instructions, empty without key
   */
  protected static getAcceptanceAdvice(ids: string[]): string {
    return wrapping.getAcceptanceAdvice(ids);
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
    return lifecycle.retireKeys.call(this, options);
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
    return primitives.getJWKS.call(this);
  }

  /**
   * Cache duration of the JWKS in seconds
   *
   * A tenth of the key active lifespan, between one minute and one hour: verifiers see a new key well before the
   * previous one stops signing, and unknown `kid` refetches remain rare.
   * @returns the max-age
   */
  getJWKSMaxAge(): number {
    return primitives.getJWKSMaxAge.call(this);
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
    return lifecycle.load.call(this);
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
    return lifecycle.refreshKeysFile.call(this);
  }

  /**
   * Read and validate the keys file
   * @param file - the absolute path
   * @returns the keys
   */
  protected async readKeysFile(file: string): Promise<KeysRegistry> {
    return wrapping.readKeysFile.call(this, file);
  }

  /**
   * Change the keys file: read, modify, write next to it then rename, so a reader never sees half a file
   * @param update - modifies the content
   */
  protected async updateKeysFile(update: (content: KeysRegistry) => void): Promise<void> {
    await wrapping.updateKeysFile.call(this, update);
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
    await lifecycle.setKeys.call(this, load, order);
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
    return primitives.hmac.call(this, data, keyId);
  }

  /**
   * Verify a HMAC for a string
   * @param data - the data to process
   * @param hmac - the HMAC instance
   * @returns true if the condition is met
   */
  public async hmacVerify(data: string | any, hmac: string): Promise<boolean> {
    return primitives.hmacVerify.call(this, data, hmac);
  }

  /**
   * Add the purpose of a token to its claims, for the tokens whose key cannot be derived from the purpose
   * @param data - the claims
   * @param purpose - the purpose
   * @returns the claims to sign
   */
  protected withPurpose(data: any, purpose?: string): any {
    return primitives.withPurpose.call(this, data, purpose);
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
    return primitives.jwtSign.call(this, data, options);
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
    return primitives.getAsymmetricSigner.call(this, current);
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
    await primitives.getJWTKey.call(this, header, callback, purpose, found);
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
    return primitives.jwtVerify.call(this, token, options);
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
    return primitives.encrypt.call(this, data, context, options);
  }

  /**
   * Seconds an instance keeps encrypting without reading the stored keys
   * @returns the delay
   */
  protected getEncryptionDelay(): number {
    return primitives.getEncryptionDelay.call(this);
  }

  /**
   * Get the key to encrypt stored data with: known to be stored recently, and not being replaced
   * @returns the id of the current key
   */
  protected async getStorageKey(): Promise<string> {
    return primitives.getStorageKey.call(this);
  }

  /**
   * Parse the JWT header section
   * @param token - the token
   * @returns the result
   */
  getJWTHeader(token: string) {
    return primitives.getJWTHeader.call(this, token);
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
    return configEncryption.encryptConfiguration(data, options, path);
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
    return configEncryption.decryptValue(encrypter, data, path, pass);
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
    return configEncryption.decryptConfiguration(data, path, options);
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
    return configEncryption.encryptConfigurationFile(file, migrate, upgrade, check, strict, format, none, exclude);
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
    return configEncryption.findFileSecrets(data, exclude);
  }

  /**
   * Get the access to a value of a configuration
   * @param data - the configuration
   * @param path - the path of the value
   * @returns the value, to read or change it
   * @throws if the path is not one of the configuration, an inherited property for example
   */
  protected static getValue(data: any, path: (string | number)[]): WrittenValue {
    return configEncryption.getValue(data, path);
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
    return configEncryption.encryptFile(file, migrate, upgrade, exclude);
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
    return configEncryption.pkiGenerate(kid, bits, out);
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
    return configEncryption.pkiList(file);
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
    return configEncryption.cryptoGenerateKeys(out);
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
    return primitives.decrypt.call(this, token, context);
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
    return primitives.decryptLegacy.call(this, token, context);
  }

  /**
   * Id of the key a value returned by {@link encrypt} is encrypted with
   * @param token - the encrypted value
   * @returns the key id, undefined when it is not such a value
   */
  protected getEncryptionKey(token: string): string | undefined {
    return primitives.getEncryptionKey.call(this, token);
  }

  /**
   * Whether a value returned by {@link encrypt} must be encrypted again: its key is not the current one, or it
   * has the format of a previous version
   * @param token - the encrypted value
   * @returns true when {@link encrypt} would return something else
   */
  needsReencryption(token: string): boolean {
    return primitives.needsReencryption.call(this, token);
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
    return reencryption.getFieldContexts.call(this, instance, path);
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
    return reencryption.decryptField.call(this, token, contexts);
  }

  /**
   * Count and log a value that was not re-encrypted
   * @param report - the report
   * @param failure - where it is and why
   */
  protected reportFailure(report: ReencryptionReport, failure: ReencryptionFailure) {
    reencryption.reportFailure.call(this, report, failure);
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
    return reencryption.reencryptStores.call(this, options);
  }

  /**
   * Read the stores once, and encrypt again the values that use another key
   * @param id - id of the current key
   * @param dryRun - only count
   * @returns the report of this pass
   */
  protected async reencryptPass(id: string, dryRun: boolean): Promise<ReencryptionReport> {
    return reencryption.reencryptPass.call(this, id, dryRun);
  }

  /**
   * Encrypt again the encrypted values of a record
   * @param record - the record
   * @param report - counts the values encrypted again and the failures
   * @param model - identifier of its model
   */
  protected async reencryptRecord(record: any, report: ReencryptionReport, model: string): Promise<void> {
    await reencryption.reencryptRecord.call(this, record, report, model);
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
    return reencryption.reencryptValue.call(this, ciphertext, record, path);
  }

  /**
   * Check the rows of the stores with a raw access: the rows of a type the application does not know anymore are
   * listed by no model
   * @param report - counts the values left with another key
   */
  protected async checkStoredRows(report: ReencryptionReport): Promise<void> {
    await reencryption.checkStoredRows.call(this, report);
  }

  /**
   * Record that the data encrypted with the keys older than a key was re-encrypted
   * @param created - creation time of that key
   */
  protected async setReencrypted(created: number | undefined): Promise<void> {
    await lifecycle.setReencrypted.call(this, created);
  }

  /**
   * Wait until every instance uses the current key: an instance learns a new key within `keysRefresh`, or stops
   * encrypting, see {@link getEncryptionDelay}. Twice that delay leaves a margin.
   */
  protected async waitForCurrentKey(): Promise<void> {
    await lifecycle.waitForCurrentKey.call(this);
  }

  /**
   * Tell the instances that data at rest must not be encrypted with an older key anymore: one that does not accept the
   * current key would go on with a key that is about to be removed
   * @param created - creation time of the current key
   * @returns the time it was first told, in seconds
   */
  protected async announceReplacement(created: number): Promise<number> {
    return lifecycle.announceReplacement.call(this, created);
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
    await reencryption.warnUnreadableValues.call(this, ids);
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
    return wrapping.isWrappedByOthers.call(this, stored);
  }

  /**
   * Create a key and make it the current one
   *
   * The registry only takes it when its current key is still the one this instance knows: when several
   * instances rotate together one key wins, and the others load it.
   * @returns true when the key created by this instance is the current one
   */
  protected async createKey(): Promise<boolean> {
    return lifecycle.createKey.call(this);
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
    await lifecycle.rotate.call(this, retire, force);
  }
}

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
