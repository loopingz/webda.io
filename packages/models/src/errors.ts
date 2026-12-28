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
