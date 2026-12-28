import { Counter, Gauge, Histogram } from "../metrics/metrics.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Service } from "../services/service.js";
import { CancelablePromise } from "@webda/utils";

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
        this.metrics.messages_pending.set(await this.size());
      }
    });
  }
  /**
   * Tell the subscribers that messages may be lost, once connected again. Never rejects: a failing listener is logged
   */
  protected async messagesMissed(): Promise<void> {
    await this.emit("PubSub.MessagesMissed", {}).catch(() => {
      // Logged by emit
    });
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
    if (proto) {
      return Object.assign(new proto(), JSON.parse(data));
    }
    return JSON.parse(data);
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
