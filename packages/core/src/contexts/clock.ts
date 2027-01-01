import { createContext, Script } from "node:vm";
import { ServiceUnavailable } from "../errors/errors.js";

/**
 * The clock stopped the work on a client input that the limits accept: the server is slow, or a pattern takes long. The
 * same request can pass later
 */
export class InputTimeout extends ServiceUnavailable {
  /**
   * Create a new InputTimeout
   * @param message - what took too long
   */
  constructor(message: string) {
    super(message);
    this.code = "BUSY";
  }
}

/**
 * Calls the callback in the context below, which holds nothing else
 */
const SCRIPT = new Script("run()");

/**
 * The context {@link SCRIPT} runs in, created on first use
 */
let clockContext: ReturnType<typeof createContext>;

/**
 * Run a synchronous callback, stopped after a time: nothing else than `node:vm` can stop synchronous code
 *
 * It costs about 60 microseconds.
 * @param timeout - the milliseconds it can take, a positive integer
 * @param callback - the callback, which still runs in the current realm
 * @param expired - gives the error to throw when the time is over
 * @returns what the callback returns
 * @throws Error when the callback uses it in turn: the clock of the first one would be lost
 */
export function runWithin<T>(timeout: number, callback: () => T, expired: () => Error): T {
  clockContext ??= createContext({});
  if (clockContext.run) throw new Error("A callback with a clock cannot start another one");
  clockContext.run = callback;
  try {
    return SCRIPT.runInContext(clockContext, { timeout });
  } catch (err) {
    throw err && typeof err === "object" && "code" in err && err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
      ? expired()
      : err;
  } finally {
    clockContext.run = undefined;
  }
}
