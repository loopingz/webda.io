import { PubSubService, SecretString, ServiceParameters } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import {
  closeValkey,
  connectValkey,
  requireValkey,
  type ValkeyClient,
  type ValkeyConnectionParameters
} from "./connection.js";

/**
 * Configuration for {@link ValkeyPubSub}
 */
export class ValkeyPubSubParameters extends ServiceParameters implements ValkeyConnectionParameters {
  /**
   * Address of the server: `valkey://[user:password@]host[:port][/database]`, `valkeys://` over TLS
   *
   * Can be encrypted with `webda config encrypt`
   * @example "valkey://localhost:6379"
   */
  url: string | SecretString;
  /**
   * The address is the one of a node of a Valkey Cluster
   *
   * @default false
   */
  cluster?: boolean;
  /**
   * Options given as they are to the client (`iovalkey`)
   */
  options?: { [key: string]: any };
  /**
   * Channel the messages are published to and received from
   */
  channel: string;
}

/**
 * Pub/sub on a Valkey channel: every instance that consumes receives each message
 *
 * A message is not kept: an instance that is not connected when it is published never gets it. The service emits
 * `PubSub.MessagesMissed` when its subscription comes back after a connection was lost.
 *
 * @WebdaModda ValkeyPubSub
 */
export default class ValkeyPubSub<
  T = any,
  K extends ValkeyPubSubParameters = ValkeyPubSubParameters
> extends PubSubService<T, K> {
  /**
   * Connection that publishes
   */
  client?: ValkeyClient;
  /**
   * Connection that receives: a connection that subscribed takes no other command
   */
  subscriber?: ValkeyClient;
  /**
   * What each consumer does with a message
   */
  protected consumers = new Set<(message: string) => void>();

  /**
   * @override
   * @returns this service
   */
  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(params => this.connect(params));
    return this;
  }

  /**
   * Open the connections
   * @param params - the service parameters
   * @returns what closes them
   */
  protected async connect(params: K): Promise<() => Promise<void>> {
    const onError = (err: Error) => this.log("ERROR", "Valkey connection", err.message);
    const client = connectValkey(params, onError);
    const subscriber = connectValkey(params, onError);
    let subscribed = false;
    // The client subscribes again by itself: what was published meanwhile is lost
    subscriber.on("ready", () => {
      if (subscribed && this.consumers.size) void this.messagesMissed();
      subscribed = true;
    });
    subscriber.on("message", (_channel: string, message: string) => {
      this.consumers.forEach(consumer => consumer(message));
    });
    this.client = client;
    this.subscriber = subscriber;
    try {
      await client.ping();
      if (this.consumers.size) await subscriber.subscribe(params.channel);
    } catch (err) {
      await this.disconnect();
      throw err;
    }
    return () => this.disconnect();
  }

  /**
   * Close the connections
   */
  protected async disconnect(): Promise<void> {
    const { client, subscriber } = this;
    this.client = this.subscriber = undefined;
    await Promise.all([closeValkey(client), closeValkey(subscriber)]);
  }

  /**
   * Release what a failed `init()` opened
   * @override
   */
  async retryInit(): Promise<this> {
    await this.stop();
    return this.init();
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect();
    await super.stop();
  }

  /**
   * @override
   * @param event - the event to publish
   */
  async sendMessage(event: T): Promise<void> {
    this.metrics.messages_sent.inc();
    await requireValkey(this.client).publish(this.parameters.channel, JSONUtils.stringify(event));
  }

  /**
   * A channel keeps nothing
   * @returns 0
   */
  async size(): Promise<number> {
    return 0;
  }

  /**
   * Call the callback with every event published on the channel
   * @param callback - invoked with each event received
   * @param eventPrototype - optional class to rehydrate JSON into
   * @param onBind - invoked once the subscription is made
   * @returns a cancelable subscription handle
   */
  consume(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    onBind?: () => void
  ): CancelablePromise {
    const processing = new Set<Promise<void>>();
    const consumer = (message: string) => {
      this.metrics.messages_received.inc();
      const end = this.metrics.processing_duration.startTimer();
      const work = (async () => callback(this.unserialize(message, eventPrototype)))()
        .catch(err => {
          this.metrics.errors.inc();
          this.log("ERROR", `Message on ${this.parameters.channel}`, err);
        })
        .finally(() => {
          end();
          processing.delete(work);
        });
      processing.add(work);
    };
    return new CancelablePromise(
      (_resolve, reject) => {
        this.consumers.add(consumer);
        requireValkey(this.subscriber)
          .subscribe(this.parameters.channel)
          .then(
            () => onBind?.(),
            err => {
              this.consumers.delete(consumer);
              reject(err);
            }
          );
      },
      async () => {
        this.consumers.delete(consumer);
        if (!this.consumers.size) {
          await this.subscriber?.unsubscribe(this.parameters.channel).catch(() => {
            /* connection already closed */
          });
        }
        await this.waitForCallbacks([...processing]);
      }
    );
  }
}

export { ValkeyPubSub };
