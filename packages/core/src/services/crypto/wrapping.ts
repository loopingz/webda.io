import { createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes } from "crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { getUuid } from "@webda/utils";
import { useRegistry } from "../../models/registry.model.js";
import { AuthenticatedEncryption } from "../authenticatedencryption.js";
import type { KeysDefinition } from "../icryptoservice.js";
import { getEncryptionSettings, startPass, useEncrypter } from "./config-encryption.js";
import {
  ENV_WRAPPER,
  KEYS_MIGRATION_ENV,
  KEYS_PATCH_ATTEMPTS,
  KEYS_SECRET_ENV,
  type KeysRegistry,
  type KeysTrust,
  MIGRATION_RECORD,
  MIN_SYMMETRIC_BYTES,
  NAMED_KEY_ID,
  parseKeyTime,
  REFUSED_WRAPPERS,
  SecretString,
  type StoredKey,
  type StringEncrypter,
  UntrustedKeyError
} from "./types.js";

/**
 * Parameters of the encryption of a key with a secret of the environment
 * @param secret - the secret
 * @param id - the key id
 * @param data - the value to encrypt or decrypt
 * @returns the key, the value and the associated data
 */
export function getSecretKey(secret: string, id: string, data: string): [Uint8Array, string, Uint8Array] {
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
export function getWrapper(name: string, id: string, mode: "encrypt" | "decrypt"): Promise<StringEncrypter> {
  const pass = startPass({}, { settings: getEncryptionSettings() }, ["keys"], mode);
  return useEncrypter(name, pass, ["keys", id]);
}

/**
 * Digest of a key, to recognize it
 * @param key - the key
 * @returns the digest
 */
export function getKeyDigest(key: KeysDefinition): string {
  const { publicKey, privateKey, symetric, created, v } = key;
  return createHash("sha256")
    .update(JSON.stringify([publicKey, privateKey, symetric, created, v]))
    .digest("base64url");
}

/**
 * Name of the encrypter that wrapped a stored key
 * @param stored - the stored key
 * @returns the name
 */
export function getWrapperName(stored: StoredKey): string {
  return stored.wrapped!.split(":")[0];
}

/**
 * What the operator checks before accepting keys, and how
 * @param ids - the key ids
 * @returns the instructions, empty without key
 */
export function getAcceptanceAdvice(ids: string[]): string {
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
 * Wrap the secrets of a key
 * @param name - the wrapper name
 * @param id - the key id, bound to the wrapped value
 * @param data - the value
 * @returns the wrapped value
 */
export async function wrapSecret(this: any, name: string, id: string, data: string): Promise<string> {
  if (name === ENV_WRAPPER) {
    return AuthenticatedEncryption.encrypt(...getSecretKey(this.getKeysSecrets()[0], id, data));
  }
  return (await getWrapper(name, id, "encrypt")).encrypt(data);
}

/**
 * Unwrap the secrets of a key
 * @param name - the wrapper name
 * @param id - the key id
 * @param data - the wrapped value
 * @returns the value, and whether it was wrapped with the previous secret
 */
export async function unwrapSecret(
  this: any,
  name: string,
  id: string,
  data: string
): Promise<{ data: string; previous: boolean }> {
  if (name !== ENV_WRAPPER) {
    return { data: await (await getWrapper(name, id, "decrypt")).decrypt(data), previous: false };
  }
  let failure = new Error(`${KEYS_SECRET_ENV} must hold the secret of the keys`);
  for (const [index, secret] of this.getKeysSecrets().entries()) {
    try {
      const value = AuthenticatedEncryption.decrypt(...getSecretKey(secret, id, data));
      return { data: value, previous: index > 0 };
    } catch (err: any) {
      failure = new Error(`${err.message}, is ${KEYS_SECRET_ENV} the secret that wrapped it?`);
    }
  }
  throw failure;
}

/**
 * Get the stored form of a key
 *
 * It is read back before it is returned: a wrapper that does not give the key back never replaces it.
 * @param id - the key id
 * @param key - the key
 * @returns the key with its secrets wrapped when a wrapper is configured
 */
export async function wrapKey(this: any, id: string, key: KeysDefinition): Promise<StoredKey> {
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
export async function unwrapKey(
  this: any,
  id: string,
  stored: StoredKey
): Promise<{ key: KeysDefinition; outdated: boolean }> {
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
    throw new Error(`Cannot unwrap key ${id}: ${err instanceof SyntaxError ? "it does not hold a key" : err.message}`);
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
export function checkKeyMaterial(this: any, id: string, key: KeysDefinition) {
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
export async function readStoredKey(
  this: any,
  id: string,
  stored: StoredKey
): Promise<{ key: KeysDefinition; outdated: boolean }> {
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
export async function patchKeys(
  this: any,
  update: (stored: KeysRegistry) => Promise<Record<string, any> | undefined>
): Promise<void> {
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
export async function wrapStoredKeys(this: any): Promise<void> {
  const wrapper = this.getKeysWrapper();
  if (!wrapper || !this.unprotected.length) {
    return;
  }
  let wrapped: string[] = [];
  await this.patchKeys(async (stored: KeysRegistry) => {
    // A key removed meanwhile is not put back
    wrapped = this.unprotected.filter((id: string) => stored[`key_${id}`]);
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
 * Read the record of the keys that `keysMigration` accepted
 * @param stored - the stored keys
 * @returns the digests by key id, and whether they must be wrapped again; undefined when the current wrapper has none
 */
export async function readMigration(
  this: any,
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
export async function getKeysTrust(this: any, stored: KeysRegistry, ids: string[]): Promise<KeysTrust> {
  const wrapper = this.getKeysWrapper();
  const isWrapped = (id: string) => typeof stored[`key_${id}`].wrapped === "string";
  const mixed = ids.some(isWrapped);
  const foreign = ids.filter(id => {
    if (wrapper) {
      return !isWrapped(id) || ![wrapper, ENV_WRAPPER].includes(getWrapperName(stored[`key_${id}`]));
    }
    // Without a wrapper, a key in clear next to wrapped ones is only known when it was there before them
    const known =
      this.hasKey(id) && getKeyDigest(this.keys[id]) === getKeyDigest(stored[`key_${id}`] as KeysDefinition);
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
 * Read a stored key that this application did not wrap: only the ones found by the first run of the migration, or
 * named by the operator, are accepted
 * @param id - the key id
 * @param stored - the stored key
 * @param trust - what makes it acceptable
 * @returns the key, and its digest
 * @throws UntrustedKeyError when it is not accepted
 */
export async function readForeignKey(
  this: any,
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
  const name = typeof stored.wrapped === "string" ? getWrapperName(stored) : undefined;
  const reason = name === undefined ? "it is stored in clear" : `it is wrapped by '${name}', not by '${wrapper}'`;
  const nameable = NAMED_KEY_ID.test(id);
  if (name !== undefined && !trust.named) {
    throw new UntrustedKeyError(reason, nameable && !REFUSED_WRAPPERS.includes(name));
  }
  const read = await this.readStoredKey(id, stored);
  const digest = getKeyDigest(read.key);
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
 * Read and validate the keys file
 * @param file - the absolute path
 * @returns the keys
 */
export async function readKeysFile(this: any, file: string): Promise<KeysRegistry> {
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
export async function updateKeysFile(this: any, update: (content: KeysRegistry) => void): Promise<void> {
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
 * Whether the stored keys are wrapped and this instance would add one in clear: the others would refuse it
 * @param stored - the stored keys
 * @returns true when this instance must not add a key
 */
export function isWrappedByOthers(this: any, stored: KeysRegistry): boolean {
  if (this.getKeysWrapper() || !Object.values(stored).some((key: any) => typeof key?.wrapped === "string")) {
    return false;
  }
  this.warnOnce(
    "unwrapped",
    `This instance cannot rotate the keys: they are wrapped, set keysEncrypter or ${KEYS_SECRET_ENV} as on the other instances`
  );
  return true;
}
