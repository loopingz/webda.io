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
