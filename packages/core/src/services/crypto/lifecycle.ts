import { stat } from "node:fs/promises";
import { getUuid } from "@webda/utils";
import { isNotFound, ServiceUnavailable } from "../../errors/errors.js";
import { useCore } from "../../core/hooks.js";
import { useLog } from "../../loggers/hooks.js";
import { useRegistry } from "../../models/registry.model.js";
import type { KeysDefinition } from "../icryptoservice.js";
import { IGNORED_KEYS_LOGGED, KEY_FORMAT, KEY_ID, type KeysRegistry, UntrustedKeyError } from "./types.js";
import * as wrapping from "./wrapping.js";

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
export async function retireKeys(this: any, options: { all?: boolean; force?: boolean } = {}): Promise<string[]> {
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
      await this.updateKeysFile((content: KeysRegistry) => removed.forEach(id => delete content[`key_${id}`]));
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
 * Load keys from registry, or from the keys file if `keysFile` is set
 * @returns true if the condition is met
 */
export async function load(this: any): Promise<boolean> {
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
 * Read the keys file if it changed since the last read
 *
 * A file that cannot be read or is invalid fails when no keys are loaded yet. Afterwards it is logged and the
 * current keys are kept, so a broken secret update does not break the running service.
 * @returns true once the keys are loaded
 */
export async function refreshKeysFile(this: any): Promise<boolean> {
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
    const error = err.message.startsWith("keysFile") ? err : new Error(`Cannot read keysFile ${file}: ${err.message}`);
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
 * Set the keys from their registry format
 *
 * A key of the registry that is not trusted is ignored: it stays in the store, and the newest trusted key is used
 * when it is the current one. A keys file is used as a whole or not at all.
 * @param load - the keys
 * @param order - the {@link loadOrder} of their read, ignored when newer keys are loaded
 * @throws UntrustedKeyError when no stored key is trusted
 */
export async function setKeys(this: any, load: KeysRegistry, order: number = ++this.loadOrder) {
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
        wrapping.getAcceptanceAdvice(acceptable)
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
        wrapping.getAcceptanceAdvice(acceptable ? [id] : [])
    )
  );
}

/**
 * Create a key and make it the current one
 *
 * The registry only takes it when its current key is still the one this instance knows: when several
 * instances rotate together one key wins, and the others load it.
 * @returns true when the key created by this instance is the current one
 */
export async function createKey(this: any): Promise<boolean> {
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
    await this.updateKeysFile((content: KeysRegistry) => {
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
      await this.patchKeys(async (stored: KeysRegistry) => {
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
export async function rotate(
  this: any,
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

/**
 * Record that the data encrypted with the keys older than a key was re-encrypted
 * @param created - creation time of that key
 */
export async function setReencrypted(this: any, created: number | undefined): Promise<void> {
  if (created === undefined) {
    this.log("WARN", "The current key has no creation time: the re-encryption cannot be recorded");
    return;
  }
  try {
    if (this.parameters.keysFile) {
      await this.updateKeysFile((content: KeysRegistry) => {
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
export async function waitForCurrentKey(this: any): Promise<void> {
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
export async function announceReplacement(this: any, created: number): Promise<number> {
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
