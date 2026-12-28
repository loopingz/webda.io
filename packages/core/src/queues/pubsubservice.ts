import { Counter, Gauge, Histogram } from "../metrics/metrics.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Service } from "../services/service.js";
import { CancelablePromise } from "@webda/utils";

/** Abstract base for publish/subscribe messaging services with metrics tracking */
export default abstract class PubSubService<
  T = any,
  K extends ServiceParameters = ServiceParameters
> extends Service<K> {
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
    for (const key of Object.keys(message ?? {})) {
      if (key === "__proto__" || key === "constructor") continue;
      let holder: object = event as object;
      while (holder && !Object.hasOwn(holder, key)) holder = Object.getPrototypeOf(holder);
      if (holder && typeof Object.getOwnPropertyDescriptor(holder, key).value === "function") continue;
      event[key] = message[key];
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
