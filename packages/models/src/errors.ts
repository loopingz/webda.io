/**
 * An object cannot be created under this key: it is in the part of the storage reserved to the framework
 */
export class ReservedKeyError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "RESERVED_KEY";

  /**
   * Create the error of a reserved key
   */
  constructor() {
    super("Reserved primary key");
    this.name = "ReservedKeyError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 400
   */
  getResponseCode(): number {
    return 400;
  }
}

/**
 * The model a repository is asked for does not exist
 *
 * Thrown by `Repository.get()` (so by `ModelRef.get()` and `Model.ref(key).get()`) on a missing key. It answers a
 * request with a 404 (`getResponseCode()`), where a plain `Error` would be a 500: an application reading a key from a
 * client finds it with `instanceof ModelNotFoundError` or `exists()`.
 *
 * The message is the one of the plain `Error` thrown before: `Not found: <key>`.
 */
export class ModelNotFoundError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code: string = "NOT_FOUND";

  /**
   * Create the error of a missing key
   * @param key - the primary key, as stored
   */
  constructor(readonly key: string) {
    super(`Not found: ${key}`);
    this.name = "ModelNotFoundError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 404
   */
  getResponseCode(): number {
    return 404;
  }
}

/**
 * A write was sent to an object that does not exist
 *
 * Thrown by every write of a repository that needs the object (`patch`, `update`, `setAttribute`, `removeAttribute`,
 * `incrementAttributes`, `upsertItemToCollection`, `deleteItemFromCollection`) when no condition is given. It is a
 * {@link ModelNotFoundError}: one `instanceof` finds a missing object, read or written. It answers a request with a
 * 404.
 */
export class StoreNotFoundError extends ModelNotFoundError {
  /** @override */
  override readonly code: string = "STORE_NOTFOUND";

  /**
   * Create the error of a write to a missing object
   * @param uuid - the primary key
   * @param storeName - the name of the store, table or collection
   */
  constructor(uuid: any, storeName: string) {
    super(String(uuid));
    this.message = `Item not found ${uuid} Store(${storeName})`;
    this.name = "StoreNotFoundError";
  }
}

/**
 * The condition of a write does not hold: the object changed since it was read, or it is not there anymore
 *
 * Thrown by every conditional write of a repository, whatever the store: the error of a driver never comes instead.
 * It answers a request with a 412 (`getResponseCode()`).
 */
export class UpdateConditionFailError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "STORE_UPDATE_CONDITION_FAILED";

  /**
   * Create the error of a refused conditional write
   * @param uuid - the primary key
   * @param conditionField - the attribute the condition is on
   * @param condition - the value it was expected to hold
   */
  constructor(uuid: any, conditionField: string, condition?: unknown) {
    super(
      `UpdateCondition not met on ${uuid}.${conditionField} === ${
        condition instanceof Date ? condition.toISOString() : condition
      }`
    );
    this.name = "UpdateConditionFailError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 412
   */
  getResponseCode(): number {
    return 412;
  }
}

/**
 * An object cannot be created: its primary key is taken
 *
 * Thrown by `Repository.create()`, whatever the store. It answers a request with a 409 (`getResponseCode()`).
 *
 * The message is the one of the plain `Error` thrown before: `Already exists: <key>`.
 */
export class AlreadyExistsError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "ALREADY_EXISTS";

  /**
   * Create the error of a taken key
   * @param key - the primary key, as stored
   */
  constructor(readonly key: string) {
    super(`Already exists: ${key}`);
    this.name = "AlreadyExistsError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 409
   */
  getResponseCode(): number {
    return 409;
  }
}

/**
 * A record exists under the key, stored with a type the application does not know: its class was removed or renamed
 *
 * It is never answered as a missing record: the caller would create another one in its place. Declaring the type on the
 * class that takes over, with `@WebdaAlias`, makes the record readable again.
 */
export class UnknownStoredTypeError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "UNKNOWN_STORED_TYPE";

  /**
   * Create the error of a record of an unknown type
   * @param key - the primary key, as stored
   * @param type - the stored type
   * @param candidates - the models an ambiguous type matches, none for an unknown one
   */
  constructor(
    readonly key: string,
    readonly type: string,
    candidates: string[] = []
  ) {
    super(
      candidates.length
        ? `The record '${key}' is stored with the type '${type}', which matches several models (${candidates.join(", ")}): ` +
            `keep @WebdaAlias("${type}") on one of them only`
        : `The record '${key}' is stored with the type '${type}', which the application does not know: ` +
            `declare @WebdaAlias("${type}") on the model that replaces it`
    );
    this.name = "UnknownStoredTypeError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 500: the application has to be fixed, not the request
   */
  getResponseCode(): number {
    return 500;
  }
}

/**
 * Longest primary key a repository accepts, in UTF-8 bytes
 *
 * Every backend can hold it: an Elasticsearch document id stops at 512 bytes, a file name at 255 (the stores writing
 * one file per object check their own limit).
 */
export const MAX_KEY_LENGTH = 512;

/**
 * The primary key given to a repository cannot be one
 *
 * A key is the text every backend builds a file name, a row key, a document id or a line of a file from. A value
 * that is not text (an object or an array is turned into text by a method it controls), an empty or oversized one,
 * one holding a control character or text that is not well-formed Unicode is refused before any backend sees it.
 * It answers a request with a 400 (`getResponseCode()`).
 */
export class InvalidKeyError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "INVALID_KEY";

  /**
   * Create the error of a refused key
   * @param reason - what is wrong with the key, without the key itself
   */
  constructor(reason: string) {
    super(`Invalid primary key: ${reason}`);
    this.name = "InvalidKeyError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 400
   */
  getResponseCode(): number {
    return 400;
  }
}

/**
 * An increment met a value that is not a number
 *
 * An increment adds to a number, or counts from zero for an attribute that is not there. Any other stored value is
 * left as it is: a text is never appended to, nor read as a number. It answers a request with a 409
 * (`getResponseCode()`).
 */
export class NotANumberError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "NOT_A_NUMBER";

  /**
   * Create the error of a refused increment
   * @param attribute - the attribute that cannot be incremented
   */
  constructor(attribute: string) {
    super(`Cannot increment '${attribute}': its value or its increment is not a number`);
    this.name = "NotANumberError";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 409
   */
  getResponseCode(): number {
    return 409;
  }
}

/**
 * Text of one value of a primary key, as the repositories store it
 *
 * A key is text, a number, a boolean, a bigint, a date, or a link to an object, read through its key. Any other
 * object would be turned into text by its own `toString`.
 * @param value - the value of a key field, or the whole key of a single-field model
 * @returns the text
 * @throws InvalidKeyError when the value cannot be part of a key
 */
export function keyText(value: any): string {
  if (["string", "number", "boolean", "bigint"].includes(typeof value) || value instanceof Date) {
    return String(value);
  }
  if (typeof value?.getPrimaryKey !== "function") {
    throw new InvalidKeyError("not a string");
  }
  let key: any;
  try {
    key = value.getPrimaryKey();
  } catch {
    // A link to nothing
    throw new InvalidKeyError("empty");
  }
  if (key === null || typeof key !== "object" || key instanceof Date) {
    return keyText(key);
  }
  if (Array.isArray(key)) {
    throw new InvalidKeyError("not a string");
  }
  // A composite key: its fields, joined by its own function
  for (const part of Object.values(key)) {
    if (typeof part !== "function") {
      keyText(part);
    }
  }
  return String(key);
}

/**
 * Check one value of the primary key of a new object: see {@link keyText}, not empty, without control character
 * @param value - the value of a key field, or the whole key of a single-field model
 * @throws InvalidKeyError when the value cannot be part of a key
 */
export function assertKeyValue(value: unknown): void {
  const text = keyText(value);
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new InvalidKeyError("not a finite number");
  }
  if (text === "") {
    throw new InvalidKeyError("empty");
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) {
    throw new InvalidKeyError("control character");
  }
  if (!text.isWellFormed()) {
    throw new InvalidKeyError("malformed text");
  }
}

/**
 * Check the stored form of a primary key
 * @param key - the key as a backend stores it
 * @throws InvalidKeyError when it is longer than {@link MAX_KEY_LENGTH}
 */
export function assertKeyLength(key: string): void {
  // A UTF-8 encoding is at most three bytes per UTF-16 unit: only count when it can matter
  if (
    key.length > MAX_KEY_LENGTH ||
    (key.length * 3 > MAX_KEY_LENGTH && new TextEncoder().encode(key).length > MAX_KEY_LENGTH)
  ) {
    throw new InvalidKeyError(`longer than ${MAX_KEY_LENGTH} bytes`);
  }
}
