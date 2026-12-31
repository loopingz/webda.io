import { AsyncEventEmitter, WebdaError } from "@webda/core";
import { EventEmitter } from "events";

/**
 * Close an iterator at once when its consumer leaves: `return()` of an async generator waits for the pending `next()`
 * @param values - the iterator
 * @param close - ends what the pending `next()` waits for
 * @returns the iterator
 */
function closeAtOnce<T extends AsyncGenerator>(values: T, close: () => void): T {
  const end = values.return.bind(values);
  return Object.assign(values, {
    return: (value?: any) => {
      close();
      return end(value);
    }
  });
}

/**
 * How an {@link EventIterator} keeps the values its consumer has not read yet
 */
export type EventIteratorOptions = {
  /**
   * Values waiting for the consumer above which the iteration fails: a consumer that stopped reading does not keep
   * every event in memory
   * @default 1000
   */
  maxQueue?: number;
  /**
   * Keep only the last value waiting, for values that each replace the one before (the state of an object): a slow
   * consumer skips to the latest
   */
  latest?: boolean;
};

/** Values waiting for the consumer of an {@link EventIterator} above which it fails */
const MAX_QUEUE = 1000;

/**
 * Iterate over events
 *
 * ```
 * for await (const evt of new EventIterator(this.eventEmitter).iterate({"event": true})) {
 *  console.log(evt);
 * }
 * ```
 *
 * This class should optimize to never use more than 1 listener per event / eventEmitter
 */
export class EventIterator {
  /**
   * Listeners
   */
  listeners: { [key: string]: (evt: any) => void };
  /**
   * Events
   */
  events: { [key: string]: (data: any) => any };
  /**
   * Queue
   */
  queue: any[] = [];
  /**
   * Resolve
   */
  resolve: () => void;
  /**
   * Whether running is enabled
   */
  running: boolean;
  /**
   * Error of a transform function: it ends the iteration
   */
  protected failure?: { error: unknown; overflow?: boolean };

  /**
   * Create an async iterator over event emitter events
   * @param eventEmitter - source emitter to listen on
   * @param events - map of event names to transform functions (true = identity)
   * @param prefix - if set, wraps each yielded value in `{ [prefix]: value }`
   * @param initValue - optional initial value to yield first
   * @param options - how the values waiting for the consumer are kept
   */
  constructor(
    protected eventEmitter: EventEmitter | AsyncEventEmitter,
    events: { [key: string]: true | ((data: any) => any) } | string,
    protected prefix?: string,
    protected initValue?: any,
    protected options: EventIteratorOptions = {}
  ) {
    // Simplify for single event iterator
    if (typeof events === "string") {
      events = { [events]: i => i };
    }
    // Replace true by identity function
    for (const i in events) {
      if (events[i] === true) {
        events[i] = i => i;
      }
    }
    this.events = <{ [key: string]: (data: any) => any }>events;
    this.resolve = () => {};
  }

  /**
   * Enqueue a transformed event value for the async iterator to yield
   * @param event - event name used to look up the transform function
   * @param data - raw event payload to transform and enqueue
   */
  async push(event: string, data: any) {
    let tdata: any;
    try {
      tdata = await this.events[event](data);
    } catch (error) {
      this.failure ??= { error };
      this.resolve();
      return;
    }
    if (tdata === undefined || this.failure?.overflow) {
      return;
    }
    if (this.options.latest) {
      this.queue.length = 0;
    } else if (this.queue.length >= (this.options.maxQueue ?? MAX_QUEUE)) {
      // Nothing more is kept for a consumer that does not read
      this.queue.length = 0;
      this.failure = {
        error: new WebdaError.TooManyRequests("Too many events are waiting to be read: subscribe again"),
        overflow: true
      };
      this.resolve();
      return;
    }
    this.queue.push(tdata);
    this.resolve();
  }

  /**
   * Stop the iterator
   */
  stop() {
    this.running = false;
    this.resolve();
  }

  /**
   * Iterate over the event values as they arrive, until stopped or closed by the consumer
   *
   * An error of a transform function is thrown once the values received before it are read. The events are listened to
   * from the first value asked: one emitted while the consumer handles the initial value is not lost.
   * @returns the event values (optionally wrapped with prefix key)
   */
  iterate(): AsyncGenerator<any> {
    return closeAtOnce(this.listen(), () => this.stop());
  }

  /**
   * Async generator that yields event values as they arrive, until stopped
   * @yields transformed event values (optionally wrapped with prefix key)
   */
  protected async *listen(): AsyncGenerator<any> {
    this.running = true;
    // using a queue and not the once method in case 2 events are sent successively
    this.listeners = {};
    let added = 0;
    try {
      added = Object.keys(this.events).length;
      this.eventEmitter.setMaxListeners(this.eventEmitter.getMaxListeners() + added);
      for (const event in this.events) {
        this.listeners[event] = data => {
          this.push(event, data);
        };
        // We might have multiple listeners on the same event
        // We could optimize by keeping a map but not sure it is better
        (this.eventEmitter as any).on(event, this.listeners[event]);
      }
      // Listening already: what changes while the consumer handles the initial value is queued
      if (this.initValue) {
        let value = this.initValue;
        if (this.initValue instanceof Promise) {
          value = await value;
        }
        yield this.prefix ? { [this.prefix]: value } : value;
      }
      while (true) {
        if (this.running && this.queue.length === 0 && !this.failure) {
          // Wait for next event
          await new Promise<void>(resolve => {
            this.resolve = resolve;
          });
        }
        if (!this.running) {
          break;
        }
        if (this.queue.length === 0 && this.failure) {
          throw this.failure.error;
        }
        const value = this.queue.shift();
        // Prefix the answer into an object
        yield this.prefix ? { [this.prefix]: value } : value;
      }
    } finally {
      // Remove all listeners
      Object.keys(this.listeners).forEach(event => {
        (this.eventEmitter as any).removeListener(event, this.listeners[event]);
      });
      this.listeners = {};
      // Avoid creating a map to get one listener that will ultimately be the same as having multiple listeners
      this.eventEmitter.setMaxListeners(this.eventEmitter.getMaxListeners() - added);
    }
  }
}

/**
 * Type guard checking whether a value implements the AsyncGenerator protocol
 * @param it - value to test
 * @returns true if the value has asyncIterator, next, and throw methods
 */
function isAsyncGenerator(it: any): it is AsyncGenerator {
  return (
    typeof it?.[Symbol.asyncIterator] == "function" &&
    typeof it["next"] == "function" &&
    typeof it["throw"] == "function"
  );
}

/**
 * What a merged iterator shares with the function that closes it
 */
type MergeState = {
  /**
   * Whether the consumer left
   */
  closed: boolean;
  /**
   * Ends the wait for a value
   */
  wake: () => void;
};

/**
 * Assemble to event iterator into one
 */
export class MergedIterator {
  /**
   * Merge multiple async generators and promises into a single async stream
   *
   * The sources are closed with it: when the consumer leaves, even while a value is awaited or before the first one, and
   * when one of them throws. The error is thrown once the values received before it are read. A consumer slower than
   * the sources gets the last value of each of them.
   * @param data - map of keys to async generators, promises, or plain values
   * @param ignoreUndefined - skip yielding when a value resolves to undefined
   * @param transformer - transform function applied to each resolved value
   * @returns the object holding the last value of each source, each time one changes
   */
  static iterate(
    data: any,
    ignoreUndefined = false,
    transformer: (data: any) => any = a => a
  ): AsyncGenerator<Record<string, any>> {
    const state: MergeState = { closed: false, wake: () => {} };
    const close = () => {
      state.closed = true;
      state.wake();
      for (const source of Object.values(data).filter(isAsyncGenerator)) {
        // Not awaited: a source can be waiting for something that never comes
        (async () => source.return?.(undefined))().catch(() => {});
      }
    };
    return closeAtOnce(MergedIterator.merge(data, ignoreUndefined, transformer, state, close), close);
  }

  /**
   * Read the sources, and yield when one of them has a value
   * @param data - map of keys to async generators, promises, or plain values
   * @param ignoreUndefined - skip a value that is undefined
   * @param transformer - transform function applied to each value of a generator
   * @param state - shared with the function that closes the iterator
   * @param close - closes the sources
   * @yields the object holding the last value of each source
   */
  protected static async *merge(
    data: any,
    ignoreUndefined: boolean,
    transformer: (data: any) => any,
    state: MergeState,
    close: () => void
  ): AsyncGenerator<Record<string, any>> {
    const res: Record<string, unknown> = {};
    let available = false;
    let failure: { error: unknown } | undefined;
    let running = 0;
    const read = async (source: () => Promise<void>) => {
      running++;
      try {
        await source();
      } catch (error) {
        failure ??= { error };
      }
      running--;
      state.wake();
    };
    try {
      for (const i in data) {
        const attr = data[i];
        if (isAsyncGenerator(attr)) {
          read(async () => {
            let done: boolean | undefined;
            while (!done && !state.closed) {
              const info = await attr.next();
              done = info.done;
              if (info.value !== undefined || !ignoreUndefined) {
                res[i] = transformer(info.value);
              }
              available = true;
              state.wake();
            }
          });
        } else if (attr instanceof Promise) {
          read(async () => {
            res[i] = await attr;
            available = true;
          });
        } else {
          res[i] = attr;
        }
      }
      yield res;
      while (!state.closed) {
        if (available) {
          // Before the yield: a source can send a value, or end, while the consumer runs
          available = false;
          yield res;
        } else if (failure) {
          throw failure.error;
        } else if (running) {
          await new Promise<void>(resolve => {
            state.wake = resolve;
          });
        } else {
          return;
        }
      }
    } finally {
      close();
    }
  }
}
