import { InvalidKeyError, ModelNotFoundError } from "@webda/models";

/**
 * Error with a code
 */
export class CodeError extends Error {
  /**
   * Code
   */
  code: string;

  /**
   * Create a new CodeError instance
   * @param code - the status code
   * @param message - the message
   */
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }

  /**
   * Return error code
   * @returns the result
   */
  getCode() {
    return this.code;
  }

  /**
   * Http response code
   * @returns the result
   */
  getResponseCode() {
    return 500;
  }
}

/** HTTP error with a status code, auto-generating the error code from the class name */
export class HttpError extends CodeError {
  /**
   * Optional structured details for the client. Validation errors put the
   * AJV `errors[]` here so consumers can map field-level failures to the UI
   * without parsing the human-readable message.
   */
  details?: any;

  /** Create a new HttpError
   * @param message - error message
   * @param statusCode - HTTP status code
   * @param details - optional structured details (e.g. validation errors)
   */
  constructor(
    message: string,
    public statusCode: number = 500,
    details?: any
  ) {
    super("", message);
    this.code = this.constructor.name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
    if (details !== undefined) {
      this.details = details;
    }
  }

  /**
   * Get the HTTP status code for this error
   * @returns the result number
   */
  getResponseCode(): number {
    return this.statusCode;
  }
}

/** HTTP 401 Unauthorized error */
export class Unauthorized extends HttpError {
  /** Create a new Unauthorized
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 401);
  }
}

/** HTTP 403 Forbidden error */
export class Forbidden extends HttpError {
  /** Create a new Forbidden
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 403);
  }
}

/** HTTP 415 Unsupported Media Type error */
export class UnsupportedMediaType extends HttpError {
  /** Create a new UnsupportedMediaType
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 415);
  }
}

/** HTTP 404 Not Found error */
export class NotFound extends HttpError {
  /** Create a new NotFound
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 404);
  }
}

/** HTTP 400 Bad Request error */
export class BadRequest extends HttpError {
  /** Create a new BadRequest
   * @param message - error message
   * @param details - optional structured details (e.g. AJV validation errors)
   */
  constructor(message: string, details?: any) {
    super(message, 400, details);
  }
}

/** HTTP 409 Conflict error */
export class Conflict extends HttpError {
  /** Create a new Conflict
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 409);
  }
}

/** HTTP 501 Not Implemented error */
export class NotImplemented extends HttpError {
  /** Create a new NotImplemented
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 501);
  }
}

/** HTTP 503 Service Unavailable error */
export class ServiceUnavailable extends HttpError {
  /** Create a new ServiceUnavailable
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 503);
  }
}

/**
 * The end of a session could not be recorded: a copy of its cookie may still be accepted (503 SESSION_NOT_ENDED)
 */
export class SessionNotEnded extends ServiceUnavailable {
  /**
   * Create a new SessionNotEnded instance
   * @param message - error message
   */
  constructor(message: string = "The session could not be ended on the server") {
    super(message);
  }
}

/**
 * The session of an open connection is over: logout, revocation, expiry (401 SESSION_ENDED)
 */
export class SessionEnded extends Unauthorized {
  /**
   * Create a new SessionEnded instance
   * @param message - error message
   */
  constructor(message: string = "Session ended") {
    super(message);
  }
}

/**
 * The session of an open connection could not be checked for too long (503 SESSION_UNVERIFIED)
 */
export class SessionUnverified extends ServiceUnavailable {
  /**
   * Create a new SessionUnverified instance
   * @param message - error message
   */
  constructor(message: string = "Session cannot be verified") {
    super(message);
  }
}

/** HTTP 429 Too Many Requests error */
export class TooManyRequests extends HttpError {
  /** Create a new TooManyRequests
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 429);
  }
}

/** HTTP 410 Gone error */
export class Gone extends HttpError {
  /** Create a new Gone
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 410);
  }
}

/** HTTP 412 Precondition Failed error */
export class PreconditionFailed extends HttpError {
  /** Create a new PreconditionFailed
   * @param message - error message
   */
  constructor(message: string) {
    super(message, 412);
  }
}

/**
 * Can be used to redirect the user
 */
export class Redirect extends HttpError {
  /** Create a new Redirect
   * @param message - error message
   * @param location - URL to redirect to
   */
  constructor(
    message: string,
    public location: string
  ) {
    super(message, 302);
  }
}

/**
 * Raised inside a streaming operation when its client went away: thrown by the context's write() so the
 * operation's generator is closed (its `finally` blocks run)
 */
export class OperationCancelledError extends Error {
  /** Create the cancellation error */
  constructor() {
    super("Cancelled");
    this.name = "OperationCancelledError";
  }
}

/**
 * Raised by a service `init()`, or while its parameters are loaded, when the application must not start: `Core` stops
 * its startup instead of logging the error and starting the other services (an invalid configuration for example)
 */
export class FatalInitError extends Error {
  /** Code of the error, when it has one */
  code?: string;

  /**
   * Create a new FatalInitError instance
   * @param message - the reason
   * @param options - the error options, with its `cause`, and the code of the error
   */
  constructor(message: string, options?: ErrorOptions & { code?: string }) {
    super(message, options);
    this.name = "FatalInitError";
    if (options?.code) this.code = options.code;
  }
}

/**
 * Whether an error means "not found": a {@link NotFound} or the {@link ModelNotFoundError} a repository throws on a
 * missing key (`Model.ref(key).get()`)
 *
 * The transports map it to their not found answer (GraphQL `NOT_FOUND`, MCP resource not found).
 * @param err - the error
 * @returns true for a not found error
 */
export function isNotFound(err: unknown): err is NotFound | ModelNotFoundError {
  return err instanceof NotFound || err instanceof ModelNotFoundError;
}

/**
 * Whether an error is the {@link InvalidKeyError} of a primary key no repository accepts
 *
 * Code turning the failure of a read into "not found" lets it through: the key names no object, so a `400` reveals
 * nothing about one.
 * @param err - the error
 * @returns true for an invalid key error
 */
export function isInvalidKey(err: unknown): err is InvalidKeyError {
  return err instanceof InvalidKeyError;
}

/**
 * Get the HTTP status an error carries, to turn it into an answer
 *
 * It is read whatever the class of the error: the ones of the models and of the queries (a key no repository accepts,
 * a cost, a scan or a page token refused) are no {@link HttpError}.
 * @param err - what was thrown
 * @returns the status, undefined for an error without one, which is a failure of the server
 */
export function getErrorStatus(err: unknown): number | undefined {
  const { getResponseCode } = (err ?? {}) as { getResponseCode?: unknown };
  const status = typeof getResponseCode === "function" ? getResponseCode.call(err) : undefined;
  return typeof status === "number" ? status : undefined;
}

/**
 * Whether an error is about the request (4xx): its message is meant for the client, the one of any other error is not
 * @param err - what was thrown
 * @returns true for a client error, whatever its class (see {@link getErrorStatus})
 */
export function isClientError(err: unknown): err is Error & { getResponseCode(): number } {
  const status = getErrorStatus(err) ?? 500;
  return err instanceof Error && status >= 400 && status < 500;
}

/**
 * Whether an error carries an HTTP status meant for the client: a {@link HttpError}, or an error of the models and of
 * the queries that has one (see {@link getErrorStatus}). The status of any other {@link CodeError} is not
 * @param err - the error
 * @returns true for an HTTP error
 */
export function isHttpError(err: unknown): err is Error & { getResponseCode(): number } {
  return err instanceof CodeError
    ? err instanceof HttpError
    : err instanceof Error && getErrorStatus(err) !== undefined;
}
