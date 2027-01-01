/**
 * How long, and how often, a write refused by a concurrent one is sent again
 */
export interface ConflictRetryOptions {
  /**
   * Time after which the write is not sent again, in milliseconds
   * @default 30000
   */
  maxTime?: number;
  /**
   * Longest wait before the second attempt, in milliseconds: it doubles with each attempt
   * @default 5
   */
  delay?: number;
  /**
   * Longest wait between two attempts, in milliseconds
   * @default 500
   */
  maxDelay?: number;
}

/**
 * Default {@link ConflictRetryOptions}
 */
export const DEFAULT_CONFLICT_RETRY: Readonly<Required<ConflictRetryOptions>> = Object.freeze({
  maxTime: 30_000,
  delay: 5,
  maxDelay: 500
});

/**
 * Run a write made of a read and of a replacement under the version that was read, again while another write of the
 * same object wins in between
 *
 * A store without atomic writes uses it: what bounds the attempts is time, as their number grows with the writers of
 * one object. Each attempt waits for a random time, within a bound that doubles, so the writers do not meet again.
 * @param write - reads the object and writes it
 * @param isConflict - whether an error of the write tells the object changed since it was read
 * @param options - the time allowed and the waits
 * @returns the result of the write
 * @throws the conflict of the last attempt once the time is over, and any other error of the write
 * @throws RangeError for a time or a wait that is not a number from zero: the write would be sent again for ever
 */
export async function retryOnConflict<R>(
  write: () => Promise<R>,
  isConflict: (error: unknown) => boolean,
  options: ConflictRetryOptions = {}
): Promise<R> {
  const { maxTime = DEFAULT_CONFLICT_RETRY.maxTime, delay = DEFAULT_CONFLICT_RETRY.delay } = options;
  const { maxDelay = DEFAULT_CONFLICT_RETRY.maxDelay } = options;
  for (const [name, value] of Object.entries({ maxTime, delay, maxDelay })) {
    if (typeof value !== "number" || !(value >= 0)) {
      throw new RangeError(`${name} of a conflict retry must be a time in milliseconds, not ${value}`);
    }
  }
  const deadline = performance.now() + maxTime;
  for (let attempt = 0; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (!isConflict(error)) throw error;
      const wait = Math.random() * Math.min(maxDelay, delay * 2 ** attempt);
      if (performance.now() + wait >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}
