import { randomUUID } from "node:crypto";
import { Logger } from "@webda/workout";

/**
 * A function that returns the number of milliseconds to wait before the next retry attempt.
 *
 * @param retries - The number of attempts made so far.
 * @returns Milliseconds to wait before the next attempt.
 */
export type WaitDelayer = (retries: number) => number;

/**
 * Return a delayer that always waits for the same fixed amount of time.
 *
 * @param pause - Number of milliseconds to wait between retries.
 * @returns A `WaitDelayer` that always returns `pause`.
 */
export function WaitLinearDelay(pause: number): WaitDelayer {
  return () => pause;
}

/**
 * Pause execution for the given number of milliseconds.
 *
 * @param time - Duration to wait in milliseconds.
 * @returns A Promise that resolves after `time` ms.
 */
export async function sleep(time: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, time);
  });
}

/**
 * Yield control back to the event loop for the specified number of ticks.
 *
 * @param ticks - Number of `setImmediate` ticks to await (default `1`).
 * @returns A Promise that resolves after all ticks have elapsed.
 */
export async function nextTick(ticks: number = 1): Promise<void> {
  while (ticks-- > 0) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

/**
 * Return a delayer that uses exponential back-off: `2^(retries-1) * pause` ms.
 *
 * @param pause - Base pause in milliseconds.
 * @returns A `WaitDelayer` implementing exponential back-off.
 */
export function WaitExponentialDelay(pause: number): WaitDelayer {
  return (retries: number) => Math.pow(2, retries - 1) * pause;
}

/**
 * A factory function that creates a `WaitDelayer` from a base interval.
 */
export type WaitDelayerFactory = (interval: number) => WaitDelayer;

/**
 * Configuration object for selecting and parameterizing a `WaitDelayer` from the registry.
 */
export interface WaitDelayerDefinition {
  /**
   * Base interval in milliseconds passed to the delayer factory.
   */
  interval: number;
  /**
   * Key identifying the factory in `WaitDelayerFactories.registry` (e.g. `"linear"`, `"exponential"`).
   */
  type: string;
}

/**
 * Registry of named `WaitDelayerFactory` functions.
 * Built-in entries: `"linear"` and `"exponential"`.
 */
export class WaitDelayerFactories {
  /**
   * Registry
   */
  static registry: { [key: string]: WaitDelayerFactory } = {
    linear: WaitLinearDelay,
    exponential: WaitExponentialDelay
  };

  /**
   * Register a custom delayer factory under the given type name.
   *
   * @param type - The name to register the factory under.
   * @param delayer - The factory function to register.
   */
  static registerFactory(type: string, delayer: WaitDelayerFactory) {
    WaitDelayerFactories.registry[type] = delayer;
  }

  /**
   * Look up and return a delayer factory by type name.
   *
   * @param type - The registered factory name.
   * @returns The corresponding `WaitDelayerFactory`.
   */
  static getFactory(type: string): WaitDelayerFactory {
    return WaitDelayerFactories.registry[type];
  }

  /**
   * Create a `WaitDelayer` from a `WaitDelayerDefinition`.
   *
   * @param definition - Specifies the factory type and base interval
   *   (default: `{ interval: 1000, type: "exponential" }`).
   * @returns The constructed `WaitDelayer`.
   */
  static get(definition: WaitDelayerDefinition = { interval: 1000, type: "exponential" }): WaitDelayer {
    return WaitDelayerFactories.getFactory(definition.type)(definition.interval);
  }
}

/**
 * Poll an async callback until it resolves the promise itself, returns `true`, or the retry limit is reached.
 *
 * Some AWS APIs require minutes of polling. This method calls `callback` repeatedly until it
 * returns `true` (or calls `resolve`), or until `retries` is exhausted — in which case the
 * returned Promise rejects with a timeout message.
 *
 * @param callback - Called on each attempt. Receives `resolve` and `reject` to settle early.
 *   Return `true` to signal success without calling `resolve`.
 * @param retries - Maximum number of polling attempts.
 * @param title - Optional label used for logging and timeout error messages.
 * @param logger - Optional logger for progress reporting.
 * @param delayer - Delay strategy between calls (default: `WaitExponentialDelay(1000)`).
 * @returns A Promise that resolves with the value passed to `resolve`, or rejects on timeout.
 */
export async function WaitFor<T = any>(
  callback: (resolve: (value: T) => void, reject: (reason?: any) => void) => Promise<boolean>,
  retries: number,
  title?: string,
  logger?: Logger,
  delayer?: WaitDelayer
): Promise<T> {
  if (!delayer) {
    delayer = WaitDelayerFactories.get();
  }
  return new Promise<T>(async (mainResolve, mainReject) => {
    let tries: number = 0;
    const uuid = randomUUID();
    if (logger) {
      logger.logProgressStart(uuid, retries, title ?? "");
    }
    while (retries > tries++) {
      if (title && logger) {
        logger.log("DEBUG", "[" + tries + "/" + retries + "]", title);
      }
      if (logger) {
        logger.logProgressUpdate(tries, uuid, title ?? "");
      }
      if (await callback(mainResolve, mainReject)) {
        if (logger) {
          logger.logProgressUpdate(retries, uuid, title ?? "");
        }
        mainResolve(undefined as T);
        return;
      }
      await sleep(delayer(tries));
    }
    mainReject("Timeout while waiting for " + title);
  });
}

/**
 * Wait for promises to settle, for a time at most.
 *
 * @param promises - What to wait for: a rejection counts as settled.
 * @param timeoutMs - Longest wait in milliseconds; `0` or less waits without limit.
 * @returns `false` when the time elapsed before every promise settled.
 */
export async function settledWithin(promises: Iterable<Promise<unknown>>, timeoutMs: number): Promise<boolean> {
  const done = Promise.allSettled(promises).then(() => true);
  if (!(timeoutMs > 0)) {
    return done;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      done,
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A Promise subclass that can be cancelled via its `cancel()` method.
 * All active instances are tracked so that `cancelAll()` can terminate them at once.
 */
export class CancelablePromise<T = void> extends Promise<T> {
  /**
   * Cancel the promise, invoking the optional `onCancel` hook and rejecting with `"Cancelled"`. The hook runs once:
   * another call returns the promise of the first.
   */
  cancel: () => Promise<void>;

  /**
   * Create a new CancelablePromise instance
   * @param callback - Executor function receiving `resolve` and `reject`.
   * @param onCancel - Optional async hook called before rejecting on cancel.
   */
  constructor(
    callback: (resolve: (res: T) => void, reject: (err: any) => void) => void = () => {
      // noop
    },
    onCancel?: () => Promise<void>
  ) {
    let localReject: () => Promise<void> = async () => {};
    // `this` is not available until super() returns, but the executor runs (and may settle) synchronously
    const ref: { self?: CancelablePromise<T> } = {};
    let settled = false;
    const done = () => {
      settled = true;
      if (ref.self) {
        CancelablePromise.unregisterInteruptableProcess(ref.self);
      }
    };
    let cancelling: Promise<void> | undefined;
    super((resolve, reject) => {
      // A second call, while the hook of the first still waits, ends with it
      localReject = () =>
        (cancelling ??= (async () => {
          if (onCancel) {
            await onCancel();
          }
          reject("Cancelled");
          done();
        })());
      try {
        callback(
          (...args) => {
            resolve(...args);
            done();
          },
          (...args) => {
            reject(...args);
            done();
          }
        );
      } catch (err) {
        reject(err);
        done();
      }
    });
    ref.self = this;
    this.cancel = localReject;
    if (!settled) {
      CancelablePromise.registerInteruptableProcess(this);
    }
  }

  /**
   * Return plain Promise for derived methods like `then` and `catch`, so awaiting or
   * chaining does not register extra promises that `cancelAll()` would reject unobserved.
   *
   * @returns the Promise constructor
   */
  static get [Symbol.species]() {
    return Promise;
  }

  /** Set of all active `CancelablePromise` instances. */
  static promises: Set<CancelablePromise<any>> = new Set();

  /**
   * Add a promise to the global active set.
   *
   * @param promise - The promise to register.
   */
  static registerInteruptableProcess(promise: CancelablePromise<any>) {
    this.promises.add(promise);
  }

  /**
   * Remove a promise from the global active set.
   *
   * @param promise - The promise to unregister.
   */
  static unregisterInteruptableProcess(promise: CancelablePromise<any>) {
    this.promises.delete(promise);
  }

  /**
   * Cancel all currently active `CancelablePromise` instances.
   *
   * @returns A Promise that resolves once every active promise has been cancelled.
   */
  static async cancelAll(): Promise<void> {
    await Promise.all(Array.from(this.promises).map(p => p.cancel()));
  }
}

/**
 * A Promise subclass that repeatedly invokes `callback` in a loop until `cancel()` is called.
 * Registered with `CancelablePromise` so that `CancelablePromise.cancelAll()` can stop it.
 */
export class CancelableLoopPromise extends Promise<void> {
  /**
   * Cancel the loop, stopping future iterations then invoking the optional `onCancel` hook. The hook runs once:
   * another call returns the promise of the first.
   */
  cancel: () => Promise<void>;

  /**
   * Create a new CancelableLoopPromise instance
   * @param callback - Async function called repeatedly. Receives the `cancel` function so it
   *   can self-cancel if needed.
   * @param onCancel - Optional async hook called when `cancel()` is invoked, once no other iteration can start:
   *   the iteration in progress is not interrupted, the hook can wait for it.
   */
  constructor(callback: (canceller: () => Promise<void>) => Promise<void>, onCancel?: () => Promise<void>) {
    let localReject: () => Promise<void> = async () => {};
    let shouldRun = true;
    // `this` is not available until super() returns, but the first iteration starts synchronously
    const ref: { self?: CancelableLoopPromise } = {};
    let cancelling: Promise<void> | undefined;
    super(resolve => {
      // A second call, while the hook of the first still waits, ends with it
      localReject = () =>
        (cancelling ??= (async () => {
          // Before the hook: no iteration starts while it waits for what the loop left in progress
          shouldRun = false;
          if (ref.self) {
            CancelablePromise.unregisterInteruptableProcess(ref.self);
          }
          if (onCancel) {
            await onCancel();
          }
        })());
      const loop = (): Promise<void> | undefined => {
        if (shouldRun) {
          return callback(localReject).then(loop);
        }
      };
      resolve(callback(localReject).then(loop));
    });
    ref.self = this;
    this.cancel = localReject;
    if (shouldRun) {
      CancelablePromise.registerInteruptableProcess(this);
    }
  }

  /**
   * Return plain Promise for derived methods like `then` and `catch`.
   *
   * @returns the Promise constructor
   */
  static get [Symbol.species]() {
    return Promise;
  }
}
