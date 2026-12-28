import { useLog } from "@webda/workout";

/**
 * Errors of a connection or of a stream: they concern one client, not the state of the process
 */
const CONNECTION_ERROR =
  /^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ERR_STREAM_PREMATURE_CLOSE|ERR_STREAM_DESTROYED|ERR_STREAM_WRITE_AFTER_END|ERR_HTTP2_(STREAM_ERROR|SESSION_ERROR|INVALID_SESSION|INVALID_STREAM|STREAM_CANCEL|GOAWAY_SESSION)|ERR_SSL_\w+)$/;

/**
 * What to do with a promise rejected without a handler
 */
export type UnhandledRejectionPolicy = "log" | "exit";

let rejectionPolicy: UnhandledRejectionPolicy = "log";

/**
 * Tell whether an error comes from a connection or a stream that closed or failed
 * @param err - the error
 * @returns true for a connection error
 */
export function isConnectionError(err: any): boolean {
  return typeof err?.code === "string" && CONNECTION_ERROR.test(err.code);
}

/**
 * Last resort for an exception that nothing caught
 *
 * A connection error raised without a listener is logged and the process keeps serving: it concerns one client, and
 * exiting would let any client stop the server for all the others. After any other exception the state of the
 * process is unknown: it is logged and the process exits, for its supervisor to restart it.
 * @param err - the exception
 * @param exit - ends the process
 */
export function onUncaughtException(err: any, exit: (code: number) => void = process.exit): void {
  if (isConnectionError(err)) {
    useLog("WARN", "Connection error without a listener", err);
    return;
  }
  useLog("ERROR", "Uncaught exception", err);
  exit(1);
}

/**
 * Last resort for a promise rejected without a handler
 *
 * It is logged, and the process keeps serving unless the policy is `exit`: the failed task is the only one affected,
 * and exiting would turn a missing `await` or `catch` reached by one request into an outage for all the others.
 * @param reason - the rejection
 * @param exit - ends the process
 */
export function onUnhandledRejection(reason: unknown, exit: (code: number) => void = process.exit): void {
  useLog("ERROR", "Unhandled rejection", reason);
  if (rejectionPolicy === "exit") {
    exit(1);
  }
}

/**
 * Install the last-resort handlers of the process, once
 * @param policy - what to do with a promise rejected without a handler
 */
export function installProcessErrorHandlers(policy: UnhandledRejectionPolicy = "log"): void {
  rejectionPolicy = policy;
  const handlers = {
    uncaughtException: (err: any) => onUncaughtException(err),
    unhandledRejection: (reason: unknown) => onUnhandledRejection(reason)
  };
  for (const [event, handler] of Object.entries(handlers)) {
    if (!process.listeners(event as any).some((listener: any) => listener._webda)) {
      (handler as any)._webda = true;
      process.on(event, handler);
    }
  }
}
