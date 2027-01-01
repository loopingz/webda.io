/**
 * What the store may do for one query of a client
 */
export interface ScanLimits {
  /**
   * Most items read to answer it, whatever the number returned
   */
  maxItems: number;
  /**
   * Longest time spent reading, in milliseconds
   */
  maxTime: number;
}

/**
 * Default {@link ScanLimits}
 */
export const DEFAULT_SCAN_LIMITS: Readonly<ScanLimits> = Object.freeze({ maxItems: 20_000, maxTime: 5_000 });

let scanLimits: ScanLimits = { ...DEFAULT_SCAN_LIMITS };

/**
 * Change the limits of the client queries of this process
 * @param limits - the limits to change; the others keep their value. Without argument the defaults are restored
 * @returns the limits now in use
 * @throws RangeError for a limit that is not a positive integer
 */
export function setScanLimits(limits: Partial<ScanLimits> = DEFAULT_SCAN_LIMITS): Readonly<ScanLimits> {
  const next = { ...scanLimits };
  for (const key of ["maxItems", "maxTime"] as const) {
    const value = limits[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Invalid scan limit ${key}: ${value}`);
    }
    next[key] = value;
  }
  scanLimits = next;
  return scanLimits;
}

/**
 * A client query the store cannot answer within its {@link ScanLimits}, nor continue from a token
 *
 * It answers a request with a 400: a narrower query is accepted.
 */
export class ScanLimitError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "SCAN_LIMIT";

  /**
   * Create the error
   * @param reason - what went over the limit
   */
  constructor(reason: string) {
    super(`${reason}: use a narrower query`);
    this.name = "ScanLimitError";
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
 * Items and time left to a client query, shared by its successive store pages
 *
 * A store stops reading when it is exhausted and returns what it found with a continuation token: a page can then be
 * shorter than its LIMIT, or empty, and still have a token. Whatever is left, a store reads something, so that a
 * caller following the tokens always moves forward.
 */
export class ScanBudget {
  /**
   * Items read
   */
  private read = 0;
  /**
   * Most items a store read to sort them itself
   */
  private sortedItems = 0;
  /**
   * What {@link once} read last
   */
  private last?: { owner: object; query: string; value: unknown };
  /**
   * When the query started
   */
  private readonly start = performance.now();

  /**
   * Create a new ScanBudget
   * @param limits - the limits, the ones of the process by default
   */
  constructor(readonly limits: Readonly<ScanLimits> = scanLimits) {}

  /**
   * Count items read by the store
   * @param items - how many
   */
  take(items: number): void {
    this.read += items;
  }

  /**
   * Tell how many items a store had to read to sort them itself: they are not taken from the budget, which the pages
   * of the query share, but such a read is refused past `maxItems`
   * @param items - how many
   */
  noteSorted(items: number): void {
    this.sortedItems = Math.max(this.sortedItems, items);
  }

  /**
   * Most items a store read at once to sort them itself
   * @returns the count, to compare with `maxItems`
   */
  get sorted(): number {
    return this.sortedItems;
  }

  /**
   * Read something once for the successive pages of the query
   * @param owner - the repository reading
   * @param query - the query without its page
   * @param read - reads it
   * @returns what was read, now or for a former page
   */
  once<R>(owner: object, query: string, read: () => R): R {
    if (this.last?.owner !== owner || this.last.query !== query) {
      this.last = { owner, query, value: read() };
    }
    return this.last.value as R;
  }

  /**
   * Items read so far
   * @returns the count
   */
  get used(): number {
    return this.read;
  }

  /**
   * Time left
   * @returns milliseconds, zero or less when none is left
   */
  get remainingTime(): number {
    return this.limits.maxTime - (performance.now() - this.start);
  }

  /**
   * Whether the store must stop
   * @returns true when no item or no time is left
   */
  get exhausted(): boolean {
    return this.read >= this.limits.maxItems || this.remainingTime <= 0;
  }
}

let provider: (() => ScanBudget | undefined) | undefined;

/**
 * Set how {@link scanBudget} finds the budget of the running client query (`@webda/core` does)
 * @param source - returns the budget, undefined for a query of the application
 */
export function setScanBudgetProvider(source?: () => ScanBudget | undefined): void {
  provider = source;
}

/**
 * Budget of the client query being run
 * @returns the budget, undefined for a query of the application: it is not limited
 */
export function scanBudget(): ScanBudget | undefined {
  return provider?.();
}
