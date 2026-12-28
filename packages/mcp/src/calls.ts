import { WebdaError } from "@webda/core";

/**
 * Counts running calls and refuses those over a limit
 */
export class CallLimit {
  /**
   * Calls running now
   */
  running = 0;

  /**
   * Create a new CallLimit instance
   * @param max - running calls allowed at the same time
   */
  constructor(readonly max: number) {}

  /**
   * Start a call counted by every limit, or by none when one of them is reached
   * @param limits - the limits the call counts for
   * @returns what to call, once, when the call is over
   * @throws TooManyRequests when a limit is reached
   */
  static start(...limits: CallLimit[]): () => void {
    if (limits.some(limit => limit.running >= limit.max)) {
      throw new WebdaError.TooManyRequests("Too many running calls, try again once one of them is over");
    }
    limits.forEach(limit => limit.running++);
    return () => limits.forEach(limit => limit.running--);
  }
}
