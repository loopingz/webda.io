/**
 * A push-based async iterable: producers push, one consumer iterates. `end()` (or the consumer leaving the loop)
 * finishes it; items pushed after the end are dropped. `fail()` finishes it with an error, thrown to the consumer.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  /**
   * Items
   */
  private items: T[] = [];
  /**
   * Waiters
   */
  private waiters: { resolve: (result: IteratorResult<T>) => void; reject: (error: Error) => void }[] = [];
  /**
   * Done
   */
  private done = false;
  /**
   * Error that ended the queue
   */
  private error?: Error;
  /**
   * Sizes
   */
  private sizes: number[] = [];
  /**
   * Bytes
   */
  private bytes = 0;
  /**
   * Size
   */
  private readonly size?: (item: T) => number;

  /**
   * Create a new AsyncQueue instance
   * @param options - optional settings
   * @param options.size - measures an item in bytes, to track `pendingBytes`
   */
  constructor(options: { size?: (item: T) => number } = {}) {
    this.size = options.size;
  }

  /**
   * Get whether the queue is finished
   * @returns whether the queue is finished
   */
  get ended(): boolean {
    return this.done;
  }

  /**
   * Push operation
   * @param item - the next item
   * @param size - its size in bytes (defaults to the size function's result)
   */
  push(item: T, size?: number): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else {
      const bytes = size ?? this.size?.(item) ?? 0;
      this.items.push(item);
      this.sizes.push(bytes);
      this.bytes += bytes;
    }
  }

  /**
   * Get the size of the items pushed and not yet consumed (0 when no size is given)
   * @returns the size of the items pushed and not yet consumed (0 when no size is given)
   */
  get pendingBytes(): number {
    return this.bytes;
  }

  /**
   * Get the number of items pushed and not yet consumed
   * @returns the number of items pushed and not yet consumed
   */
  get pending(): number {
    return this.items.length;
  }

  /**
   * No more items.
   * @param discard - also drop the items not consumed yet
   */
  end(discard: boolean = false): void {
    if (discard) {
      this.items.length = 0;
      this.sizes.length = 0;
      this.bytes = 0;
    }
    if (this.done) return;
    this.done = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  /**
   * End the queue before its natural end: the consumer gets the items already pushed, then the error. Nothing happens
   * once the queue is ended.
   * @param error - thrown to the consumer
   * @param discard - also drop the items not consumed yet
   */
  fail(error: Error, discard: boolean = false): void {
    if (!this.done) {
      this.error = error;
      for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    }
    this.end(discard);
  }

  /**
   * Return the next item, without ending the queue (unlike breaking out of a for await)
   * @returns the next item, without ending the queue (unlike breaking out of a for await)
   */
  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      const value = this.items.shift()!;
      this.bytes -= this.sizes.shift()!;
      return Promise.resolve({ value, done: false });
    }
    if (this.error) return Promise.reject(this.error);
    if (this.done) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  /**
   * Return the async iterator for this instance
   * @returns the iterator
   */
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
      return: async () => {
        this.end();
        return { value: undefined, done: true };
      }
    };
  }
}
