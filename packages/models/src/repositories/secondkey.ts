import { createHash } from "crypto";

/** Longest second key, in UTF-8 bytes: the key column of the SQL stores and a file name stop there */
const MAX_SECOND_KEY_LENGTH = 255;

/** Start of every second key: no model creates a record under a key starting with it */
export const SECOND_KEY_PREFIX = "$Webda.";

/**
 * Whether a key is in the part of the storage reserved to the second keys, compared without case: some file systems
 * do not tell the case of a name
 * @param key - the storage key
 * @returns true for a reserved key
 */
export function isReservedKey(key: string): boolean {
  return key.slice(0, SECOND_KEY_PREFIX.length).toLowerCase() === SECOND_KEY_PREFIX.toLowerCase();
}

/** Marks a key object that already addresses the second key of a record */
export const SECOND_KEY = Symbol("webda.secondKey");

/**
 * Whether a creation was refused because its key is taken
 * @param err - the error of the repository
 * @returns true for a taken key
 */
export function isAlreadyExists(err: any): boolean {
  return /already exists/i.test(String(err?.message));
}

/**
 * Start of the second keys of a model
 *
 * A framework model whose records carry an authority (tokens, revocations, identities...) declares a static
 * `StorageNamespace`, inherited by its subclasses. Its records are stored under their primary key. When a record of
 * another model holds this key, they are stored under `$Webda.<namespace>$<key>`: an application record never prevents
 * the creation of a framework one.
 * @param model - the model
 * @returns the prefix, undefined for a model without namespace
 */
export function secondKeyPrefix(model: any): string | undefined {
  return model?.StorageNamespace ? `${SECOND_KEY_PREFIX}${model.StorageNamespace}$` : undefined;
}

/**
 * Second key of a record
 *
 * A key which would be longer than {@link MAX_SECOND_KEY_LENGTH} with the prefix is replaced by its SHA-256, after a `#`
 * instead of the `$`: it is never the second key of another record.
 * @param prefix - the start of the second keys of the model, see {@link secondKeyPrefix}
 * @param key - the primary key, in its stored form
 * @returns the second key
 */
export function secondKey(prefix: string, key: string): string {
  return Buffer.byteLength(prefix + key) <= MAX_SECOND_KEY_LENGTH
    ? prefix + key
    : `${prefix.slice(0, -1)}#${createHash("sha256").update(key).digest("hex")}`;
}
