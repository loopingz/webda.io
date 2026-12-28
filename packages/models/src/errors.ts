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
  readonly code = "NOT_FOUND";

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
 * Check one value of a primary key: text or a finite number, not empty, without control character
 * @param value - the value of a key field, or the whole key of a single-field model
 * @throws InvalidKeyError when the value cannot be part of a key
 */
export function assertKeyValue(value: unknown): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InvalidKeyError("not a finite number");
    }
    return;
  }
  if (typeof value !== "string") {
    throw new InvalidKeyError("not a string");
  }
  if (value === "") {
    throw new InvalidKeyError("empty");
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) {
    throw new InvalidKeyError("control character");
  }
  if (!value.isWellFormed()) {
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
