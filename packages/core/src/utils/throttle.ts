import { runAsSystem } from "../contexts/execution.js";

/** Throttle configuration options */
export interface ThrottleParameters {
  /** Attempts allowed before a delay is asked between two attempts */
  failedBeforeDelay?: number;
  /** Longest delay between two attempts, in milliseconds */
  lockout?: number;
  /**
   * First delay, in milliseconds: every further attempt doubles it, up to `lockout`. Set it to `lockout` for a
   * fixed delay
   * @default 1000
   */
  delay?: number;
}

/**
 * Delay to wait after the last counted attempt before the next one is checked
 * @param attempts - attempts counted so far
 * @param params - throttle parameters
 * @returns the delay in milliseconds, 0 while attempts are free
 */
export function attemptDelay(attempts: number, params: ThrottleParameters = {}): number {
  const over = attempts - (params.failedBeforeDelay ?? 5);
  if (over < 0) {
    return 0;
  }
  // Past 2^30 the delay is over any lockout
  return Math.min(params.lockout ?? 900000, (params.delay ?? 1000) * 2 ** Math.min(over, 30));
}

/**
 * Check whether a conditional write was refused because its condition no longer holds
 * @param err - error thrown by the write
 * @returns true for a failed condition, false for any other failure
 */
function isConditionFailure(err: any): boolean {
  return /condition/i.test(`${err?.name} ${err?.code} ${err?.message}`);
}

/**
 * Count an attempt on a record before it is checked, and decide whether it must be refused
 *
 * The count is a reservation: it is taken before the secret is checked, so parallel attempts cannot all be checked.
 * The first `failedBeforeDelay` attempts are free: each takes its rank with an atomic increment, and the ones ranked
 * past the threshold are refused and give their rank back. Then a delay is asked after each counted attempt ({@link attemptDelay}); once it
 * has passed, the attempt is taken with one conditional write of the count and the timestamp, so a single request
 * among those arriving together is checked and the others are refused. A refused attempt is not counted: it does not
 * extend the delay. The caller clears the count when an attempt succeeds.
 * @param ref - model reference (e.g. ident.ref(), user.ref())
 * @param attrCount - top-level attribute counting the attempts (e.g. "_loginAttempts", "_mfaAttempts")
 * @param attrTs - top-level attribute holding the timestamp of the last counted attempt
 * @param params - throttle parameters
 * @param currentSnapshot - optional current in-memory record
 * @returns true if this attempt must be refused without checking anything
 */
export async function countAttempt(
  ref: any,
  attrCount: string,
  attrTs: string,
  params: ThrottleParameters = {},
  currentSnapshot?: any
): Promise<boolean> {
  const failedBeforeDelay = params.failedBeforeDelay ?? 5;
  const now = Date.now();
  const snapshot = currentSnapshot ?? (await runAsSystem(() => ref.get()));
  const count: number = snapshot?.[attrCount] ?? 0;
  if (count < failedBeforeDelay) {
    const updated = await runAsSystem(() => ref.incrementAttribute(attrCount));
    const rank = (updated as any)?.[attrCount] ?? (await runAsSystem(() => ref.get()))?.[attrCount];
    if (rank > failedBeforeDelay) {
      // Given back: a refused attempt does not lengthen the delay of the next ones
      await runAsSystem(() => ref.incrementAttribute(attrCount, -1));
      return true;
    }
    await runAsSystem(() => ref.setAttribute(attrTs, now));
    return false;
  }
  // A count without timestamp (data written before the timestamp existed) is a delay that has passed
  if ((snapshot?.[attrTs] ?? 0) + attemptDelay(count, params) > now) {
    return true;
  }
  try {
    await runAsSystem(() => ref.patch({ [attrCount]: count + 1, [attrTs]: now }, attrCount, count));
  } catch (err) {
    if (isConditionFailure(err)) {
      return true;
    }
    throw err;
  }
  return false;
}

/**
 * Attempts counted in the memory of this process, for keys too many to be stored (a source address, an account seen
 * from a source)
 *
 * Same rule as {@link countAttempt}: free attempts, then a delay doubling with each counted attempt. A count is also
 * forgotten at the pace of `failedBeforeDelay` attempts per `lockout`, so a key that stops failing recovers. The
 * check and the count are one synchronous step: parallel requests of this process cannot all pass. The least
 * recently counted keys are dropped past `capacity`.
 */
export class AttemptLedger {
  /** Count and timestamp of the last counted attempt, by key, least recently counted first */
  protected entries = new Map<string, { count: number; at: number }>();

  /**
   * Create a new AttemptLedger
   * @param capacity - keys kept
   */
  constructor(protected capacity: number = 10000) {}

  /**
   * Count an attempt before it is checked
   * @param key - counted key
   * @param params - throttle parameters
   * @param now - clock
   * @returns true if this attempt must be refused without checking anything (it is then not counted)
   */
  count(key: string, params: ThrottleParameters = {}, now: number = Date.now()): boolean {
    const entry = this.entries.get(key);
    const pace = (params.failedBeforeDelay ?? 5) / (params.lockout ?? 900000);
    const count = entry ? Math.max(0, entry.count - (now - entry.at) * pace) : 0;
    // A count partly forgotten has not earned an attempt back yet
    if (entry && entry.at + attemptDelay(Math.ceil(count), params) > now) {
      return true;
    }
    this.entries.delete(key);
    if (this.entries.size >= this.capacity) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(key, { count: count + 1, at: now });
    return false;
  }

  /**
   * Take back the last counted attempt of a key: it succeeded
   * @param key - counted key
   */
  uncount(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.count = Math.max(0, entry.count - 1);
    }
  }

  /**
   * Forget a key
   * @param key - counted key
   */
  clear(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Return the number of keys kept
   * @returns the number of keys kept
   */
  get size(): number {
    return this.entries.size;
  }
}
