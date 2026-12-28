import { createHash } from "node:crypto";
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
 * Check whether a conditional write was refused because its condition no longer holds. An error about the expression of
 * the condition (`Invalid ConditionExpression`) is a failure of the store, not a condition that was checked
 * @param err - error thrown by the write
 * @returns true for a failed condition, false for any other failure
 */
export function isConditionFailure(err: any): boolean {
  return /condition([ _]failed| not met)|ConditionalCheckFailed/i.test(`${err?.name} ${err?.code} ${err?.message}`);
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
 * Give back an attempt counted by {@link countAttempt} that was not checked in the end (the server was busy)
 * @param ref - model reference given to countAttempt
 * @param attrCount - attribute counting the attempts
 * @param attrTs - attribute holding the timestamp of the last counted attempt
 * @param params - throttle parameters
 * @param before - the record, or its two attributes, as it was before countAttempt
 */
export async function uncountAttempt(
  ref: any,
  attrCount: string,
  attrTs: string,
  params: ThrottleParameters,
  before: any
): Promise<void> {
  const count: number = before?.[attrCount] ?? 0;
  await runAsSystem(async () => {
    if (count < (params.failedBeforeDelay ?? 5)) {
      await ref.incrementAttribute(attrCount, -1);
      // A success cleared the count meanwhile: it never goes below zero, that would be a free attempt more
      await ref.patch({ [attrCount]: 0 }, attrCount, -1).catch(ignoreConditionFailure);
      return;
    }
    // The delay runs from the last attempt that was checked, unless another one was counted since
    await ref
      .patch({ [attrCount]: count, [attrTs]: before[attrTs] ?? 0 }, attrCount, count + 1)
      .catch(ignoreConditionFailure);
  });
}

/**
 * Ignore the failure of a conditional write whose condition no longer holds
 * @param err - error thrown by the write
 * @throws any other error
 */
function ignoreConditionFailure(err: unknown): void {
  if (!isConditionFailure(err)) {
    throw err;
  }
}

/**
 * Return the network a client address belongs to: one caller holds many IPv6 addresses
 * @param ip - client address
 * @param bits - length of the IPv6 prefix, a multiple of 16: 48 by default, what one site is commonly given
 * @returns the IPv4 address itself, the IPv6 network, "" without address
 */
export function networkPrefix(ip: string | undefined, bits: number = 48): string {
  if (!ip?.includes(":")) {
    return ip ?? "";
  }
  const [head, tail = ""] = ip.split("::");
  const groups = head.split(":").filter(Boolean);
  const last = tail.split(":").filter(Boolean);
  while (groups.length + last.length < 8) {
    groups.push("0");
  }
  return `${[...groups, ...last].slice(0, bits / 16).join(":")}::/${bits}`;
}

/**
 * Return a count that is forgotten at the pace of `failedBeforeDelay` attempts per `lockout`
 * @param entry - count and timestamp of the last counted attempt
 * @param entry.count - attempts counted
 * @param entry.at - timestamp of the last one
 * @param params - throttle parameters
 * @param now - clock
 * @returns the count, less what was forgotten since the last attempt
 */
export function remainingAttempts(
  entry: { count: number; at: number },
  params: ThrottleParameters,
  now: number
): number {
  const pace = (params.failedBeforeDelay ?? 5) / (params.lockout ?? 900000);
  return Math.max(0, entry.count - (now - entry.at) * pace);
}

/**
 * Check whether the next attempt comes too early, for a count that is forgotten over time ({@link remainingAttempts})
 * @param entry - count and timestamp of the last counted attempt
 * @param entry.count - attempts counted
 * @param entry.at - timestamp of the last one
 * @param params - throttle parameters
 * @param now - clock
 * @returns true while the next attempt must wait
 */
export function isAttemptDelayed(
  entry: { count: number; at: number },
  params: ThrottleParameters,
  now: number
): boolean {
  // A count partly forgotten has not earned an attempt back yet
  return entry.at + attemptDelay(Math.ceil(remainingAttempts(entry, params, now)), params) > now;
}

/** Count and timestamp of the last counted attempt of a key */
interface LedgerEntry {
  /** Attempts counted */
  count: number;
  /** Timestamp of the last one */
  at: number;
  /** Entry before the last attempt, to take it back */
  previous?: LedgerEntry;
}

/**
 * Attempts counted in the memory of this process, for keys too many to be stored (a source address, an account seen
 * from a source)
 *
 * Same rule as {@link countAttempt}: free attempts, then a delay doubling with each counted attempt. A count is also
 * forgotten at the pace of `failedBeforeDelay` attempts per `lockout`, so a key that stops failing recovers. The
 * check and the count are one synchronous step: parallel requests of this process cannot all pass. The least
 * recently counted keys are dropped past `capacity`. Keys are kept as digests: their length does not matter.
 */
export class AttemptLedger {
  /** Entries by digest of the key, least recently counted first */
  protected entries = new Map<string, LedgerEntry>();

  /**
   * Create a new AttemptLedger
   * @param capacity - keys kept
   */
  constructor(protected capacity: number = 10000) {}

  /**
   * Return what a key is kept as
   * @param key - counted key
   * @returns its digest
   */
  protected digest(key: string): string {
    return createHash("sha256").update(key).digest("base64url");
  }

  /**
   * Check whether an attempt would be refused, without counting it
   * @param key - counted key
   * @param params - throttle parameters
   * @param now - clock
   * @returns true while the key must wait
   */
  isDelayed(key: string, params: ThrottleParameters = {}, now: number = Date.now()): boolean {
    const entry = this.entries.get(this.digest(key));
    return !!entry && isAttemptDelayed(entry, params, now);
  }

  /**
   * Count an attempt before it is checked
   * @param key - counted key
   * @param params - throttle parameters
   * @param now - clock
   * @returns true if this attempt must be refused without checking anything (it is then not counted)
   */
  count(key: string, params: ThrottleParameters = {}, now: number = Date.now()): boolean {
    if (this.isDelayed(key, params, now)) {
      return true;
    }
    const id = this.digest(key);
    const entry = this.entries.get(id);
    this.entries.delete(id);
    if (this.entries.size >= this.capacity) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(id, {
      count: (entry ? remainingAttempts(entry, params, now) : 0) + 1,
      at: now,
      previous: entry && { count: entry.count, at: entry.at }
    });
    return false;
  }

  /**
   * Take back the last counted attempt of a key: it succeeded, or was not checked
   * @param key - counted key
   */
  uncount(key: string): void {
    const id = this.digest(key);
    const entry = this.entries.get(id);
    if (!entry) {
      return;
    }
    if (entry.count <= 1) {
      this.entries.delete(id);
      return;
    }
    // Without parallel attempts, the entry is exactly what it was
    this.entries.set(id, entry.previous ?? { count: entry.count - 1, at: entry.at });
  }

  /**
   * Forget a key
   * @param key - counted key
   */
  clear(key: string): void {
    this.entries.delete(this.digest(key));
  }

  /**
   * Return the number of keys kept
   * @returns the number of keys kept
   */
  get size(): number {
    return this.entries.size;
  }
}
