import { Counter, Gauge, Histogram } from "../metrics/metrics.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Service } from "../services/service.js";
import { CancelablePromise, settledWithin } from "@webda/utils";
import { useCore } from "../core/hooks.js";

/**
 * `stopTimeout` of an application that does not set it
 */
const DEFAULT_STOP_TIMEOUT = 30000;

/**
 * Events of a PubSubService
 */
export type PubSubEvents = {
  /**
   * This instance is connected again after an interruption: what the others sent meanwhile is lost. A subscriber that
   * keeps something the messages keep up to date reads it again
   */
  "PubSub.MessagesMissed": {};
};

/** Abstract base for publish/subscribe messaging services with metrics tracking */
export default abstract class PubSubService<T = any, K extends ServiceParameters = ServiceParameters> extends Service<
  K,
  PubSubEvents
> {
  /**
   * @override
   */
  declare protected metrics: {
    errors: Counter;
    processing_duration: Histogram;
    messages_sent: Counter;
    messages_received: Counter;
    messages_pending: Gauge;
  };
  /**
   * @override
   */
  initMetrics(): void {
    super.initMetrics();
    this.metrics.messages_sent = this.getMetric(Counter, { name: "messages_sent", help: "Number of messages sent" });
    this.metrics.messages_received = this.getMetric(Counter, {
      name: "messages_received",
      help: "Number of messages received"
    });
    this.metrics.processing_duration = this.getMetric(Histogram, {
      name: "messages_processing_duration",
      help: "Time to consume an item"
    });
    this.metrics.errors = this.getMetric(Counter, {
      name: "messages_errors",
      help: "Number of item in error"
    });
    this.metrics.messages_pending = this.getMetric(Gauge, {
      name: "messages_pending",
      help: "Number of item in the queue",
      collect: async () => {
        try {
          this.metrics.messages_pending.set(await this.size());
        } catch (err) {
          // A queue that cannot be reached does not fail the scrape of every other metric
          this.log("WARN", "Cannot read the number of pending messages", err);
        }
      }
    });
  }
  /**
   * Tell the subscribers that messages may be lost, once connected again. Never rejects: a failing listener is logged
   */
  async messagesMissed(): Promise<void> {
    await this.emit("PubSub.MessagesMissed", {}).catch(() => {
      // Logged by emit
    });
  }

  /**
   * Callbacks in progress of the consumers whose cancel does not wait, see {@link trackCallback}
   */
  private callbacksInProgress = new Set<Promise<unknown>>();

  /**
   * Keep a callback in progress for the stop of the service to wait for it, see {@link waitForTrackedCallbacks}
   *
   * For a service whose consumers are not cancelable processes: their handle is settled as soon as they are
   * subscribed, so the application does not cancel them when it stops.
   * @param work - the callback in progress, which never rejects
   */
  protected trackCallback(work: Promise<unknown>): void {
    const done = () => this.callbacksInProgress.delete(work);
    this.callbacksInProgress.add(work);
    work.then(done, done);
  }

  /**
   * Wait for the callbacks kept by {@link trackCallback}, as {@link waitForCallbacks} does: to call first in `stop()`
   */
  protected async waitForTrackedCallbacks(): Promise<void> {
    await this.waitForCallbacks([...this.callbacksInProgress]);
    // The ones that did not end in time are left: another stop does not wait for them again
    this.callbacksInProgress.clear();
  }

  /**
   * The callbacks kept by {@link trackCallback} have the `stopTimeout` application parameter to end
   * @override
   */
  getStopTimeout(): number {
    return this.callbacksInProgress.size > 0 ? (useCore().getParameters().stopTimeout ?? DEFAULT_STOP_TIMEOUT) : 0;
  }

  /**
   * Wait for the callbacks of a cancelled consumer, for the `stopTimeout` application parameter at most
   *
   * The application stops its services, then its stores, once its consumers are cancelled. A consumer that is a
   * cancelable process (polled, or pushed by a broker) waits this way in its cancel; the others are waited for by the
   * `stop()` of their service ({@link waitForTrackedCallbacks}). A callback that takes longer is left: a queue
   * delivers its message again, a pub/sub does not.
   * @param works - the callbacks in progress
   */
  protected async waitForCallbacks(works: Promise<unknown>[]): Promise<void> {
    if (works.length === 0) {
      return;
    }
    const timeoutMs = useCore().getParameters().stopTimeout ?? DEFAULT_STOP_TIMEOUT;
    if (!(await settledWithin(works, timeoutMs))) {
      this.log(
        "ERROR",
        `${this.getName()}: messages are still being processed ${timeoutMs}ms after the consumer was cancelled (stopTimeout): it ends without them`
      );
    }
  }

  /**
   * Whether the messages of the other instances are received now
   * @returns false during an interruption, always true for a service that does not know it
   */
  isConnected(): boolean {
    return true;
  }

  /**
   * Send an event to the queue
   * @param event
   */
  abstract sendMessage(event: T): Promise<void>;

  /**
   * Unserialize into class
   * @param data - the data to process
   * @param proto - the proto
   * @returns the result
   */
  unserialize<L>(data: string, proto?: { new (): L }): L {
    const message = JSON.parse(data);
    return proto ? this.fillEvent(new proto(), message) : message;
  }

  /**
   * Fill an event with the data of a message: neither its prototype nor its methods can be replaced
   * @param event - the event to fill
   * @param message - the parsed message
   * @returns the event
   */
  protected fillEvent<L>(event: L, message: any): L {
    const target = event as Record<string, unknown>;
    for (const key of Object.keys(message ?? {})) {
      if (key === "__proto__" || key === "constructor") continue;
      let holder: object | null = event as object;
      while (holder && !Object.hasOwn(holder, key)) holder = Object.getPrototypeOf(holder);
      if (holder && typeof Object.getOwnPropertyDescriptor(holder, key)?.value === "function") continue;
      target[key] = message[key];
    }
    return event;
  }

  /**
   * Size of the consumer if any
   * @returns
   */
  abstract size(): Promise<number>;

  /**
   * Subscribe to a channel calling the callback with every Event received
   * @param callback
   * @param eventPrototype
   */
  abstract consume(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    onBind?: () => void
  ): CancelablePromise;
}

export { PubSubService };
