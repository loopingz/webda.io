/** How a queue slows its producer down */
export interface QueueFlow {
  /** Stop reading from the client */
  pause: () => void;
  /** Read from the client again */
  resume: () => void;
  /** Messages waiting above which a held queue stops its producer */
  messages: number;
  /** Bytes waiting above which a held queue stops its producer */
  bytes: number;
}

/**
 * The flow of a queue that is refused above a limit: its producer is stopped well before
 * @param messages - the most messages it may have
 * @param bytes - the most bytes it may have
 * @param pause - stops reading from the client
 * @param resume - reads from the client again
 * @returns the flow
 */
export function queueFlow(messages: number, bytes: number, pause: () => void, resume: () => void): QueueFlow {
  return { messages: messages / 10, bytes: bytes / 10, pause, resume };
}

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
   * Slows the producer down
   */
  private readonly flow?: QueueFlow;
  /**
   * Whether what reads the queue has an item it is not done with
   */
  private held = false;
  /**
   * Whether the producer is stopped
   */
  private stopped = false;
  /**
   * End the waits of `sleep()`
   */
  private sleepers = new Set<() => void>();

  /**
   * Create a new AsyncQueue instance
   * @param options - optional settings
   * @param options.size - measures an item in bytes, to track `pendingBytes`
   * @param options.flow - slows the producer down while the queue is held, see {@link hold}
   */
  constructor(options: { size?: (item: T) => number; flow?: QueueFlow } = {}) {
    this.size = options.size;
    this.flow = options.flow;
  }

  /**
   * Whether the producer is stopped: what it had already read still comes, and is no reason to refuse it
   * @returns true between the `pause` and the `resume` of the flow
   */
  get paused(): boolean {
    return this.stopped;
  }

  /**
   * The server itself, not the operation, is busy with an item: stop the producer when too many others wait
   */
  hold(): void {
    this.held = true;
    this.regulate();
  }

  /**
   * The server is done with the item of {@link hold}
   */
  release(): void {
    this.held = false;
  }

  /**
   * Stop the producer of a held queue that fills up, and start it again once the queue is nearly empty
   */
  private regulate(): void {
    if (!this.flow) return;
    const { messages, bytes, pause, resume } = this.flow;
    if (!this.stopped && this.held && (this.pending > messages || this.bytes > bytes)) {
      this.stopped = true;
      pause();
    } else if (this.stopped && this.pending <= messages / 10 && this.bytes <= bytes / 10) {
      this.stopped = false;
      resume();
    }
  }

  /**
   * Wait, unless the queue is cut
   * @param ms - the milliseconds to wait, 0 to only check the queue
   * @throws the error of the queue, as soon as it is cut
   */
  async sleep(ms: number): Promise<void> {
    if (!this.error && ms > 0) {
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.sleepers.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, ms);
        this.sleepers.add(wake);
      });
    }
    if (this.error) throw this.error;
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
      this.regulate();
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
      this.regulate();
    }
    if (this.done) return;
    this.done = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  /**
   * End the queue before its natural end: the consumer gets the items already pushed, then the error. Nothing happens
   * once the queue is ended and all its items are consumed (the held one too, see {@link hold}).
   * @param error - thrown to the consumer
   * @param discard - also drop the items not consumed yet
   */
  fail(error: Error, discard: boolean = false): void {
    if (!this.done || this.items.length > 0 || this.held) {
      this.error ??= error;
      for (const waiter of this.waiters.splice(0)) waiter.reject(error);
      for (const wake of [...this.sleepers]) wake();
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
      this.regulate();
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
