import { PubSubService, ServiceParameters, SecretString, WebdaError } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import * as amqplib from "amqplib";
import { AMQPLink, publish } from "./connection.js";

/**
 * Configuration for {@link AMQPPubSubService}
 */
export class AMQPPubSubParameters extends ServiceParameters {
  /**
   * AMQP connection url
   *
   * Can be encrypted with `webda config encrypt`
   * @example "amqp://localhost:5672"
   */
  url: string | SecretString;
  /**
   * Exchange name to publish to and consume from
   */
  channel: string;
  /**
   * Queue name used to subscribe, empty to let the broker generate one
   * @default ""
   */
  subscription: string;
  /**
   * Exchange
   */
  exchange?: {
    /**
     * Type
     * @default fanout
     */
    type?: string;
    /**
     * if true, the exchange will survive broker restarts.
     * @default true
     */
    durable?: boolean;
    /**
     * if true, messages cannot be published directly to the exchange
     * (i.e., it can only be the target of bindings, or possibly create messages ex-nihilo).
     * @default false
     */
    internal?: boolean;
    /**
     * if true, the exchange will be destroyed once the number of bindings for which it is the source drop to zero.
     * @default false
     */
    autoDelete?: boolean;
    /**
     * an exchange to send messages to if this exchange can’t route them to any queues.
     *
     * Specific to RabbitMQ
     */
    alternateExchange?: string;
    /**
     * any additional arguments that may be needed by an exchange
     */
    arguments?: any;
  };

  /**
   * Wait for the broker to confirm each message published
   *
   * `sendMessage` resolves once the broker took the message, and rejects when it did not. Set to false to publish
   * without waiting: a message sent just before the connection is lost is then lost without any error.
   *
   * @default true
   */
  confirm?: boolean;
  /**
   * Publish persistent messages: the durable queues bound to the exchange keep them through a restart of the broker
   *
   * @default true
   */
  persistent?: boolean;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.confirm ??= true;
    this.persistent ??= true;
    this.exchange ??= {};
    this.exchange.type ??= "fanout";
    return this;
  }
}

/**
 * Pub/sub backed by an AMQP exchange
 *
 * @see https://www.rabbitmq.com/tutorials/tutorial-three-python.html
 * @WebdaModda AMQPPubSub
 */
export default class AMQPPubSubService<
  T = any,
  K extends AMQPPubSubParameters = AMQPPubSubParameters
> extends PubSubService<T, K> {
  /**
   * Channel
   */
  channel?: amqplib.Channel;
  /**
   * Conn
   */
  conn?: amqplib.ChannelModel;
  /**
   * Exchange
   */
  exchange: amqplib.Replies.AssertExchange;
  /**
   * Connection opened again when it is lost
   */
  protected link?: AMQPLink;
  /**
   * Set when a subscription was interrupted: `PubSub.MessagesMissed` is emitted once one is made again
   */
  protected missed = false;

  /**
   * Get the active AMQP channel
   * @returns the active AMQP channel
   * @throws CodeError when the service is not connected
   */
  protected getChannel(): amqplib.Channel {
    if (!this.channel) {
      throw new WebdaError.CodeError("AMQP_NOT_CONNECTED", "AMQP service is not connected");
    }
    return this.channel;
  }

  /**
   * Publish a message, persistent unless `persistent` is disabled
   *
   * Resolves once the broker confirmed the message, unless `confirm` is disabled.
   * @override
   * @param event - the event to publish
   * @param routingKey - the routing key to use
   */
  async sendMessage(event: T, routingKey: string = ""): Promise<void> {
    const channel = this.getChannel();
    const content = Buffer.from(JSONUtils.stringify(event));
    const options = { persistent: this.parameters.persistent };
    await publish(this.link!.confirm, confirmed =>
      (channel as amqplib.ConfirmChannel).publish(this.parameters.channel, routingKey, content, options, confirmed)
    );
    this.metrics.messages_sent.inc();
  }

  /**
   * Subscriptions: they leave the channel that is closed and are made again on the next one
   */
  protected consumers = new Set<{
    /** Subscribe on the current channel */
    attach: () => void;
    /** Leave a channel that is still open, once the callbacks in progress are done */
    detach: () => Promise<void>;
    /** Forget a channel that is lost */
    lose: () => void;
    /** Leave for good: the service stops */
    end: () => Promise<void>;
  }>();
  /**
   * Queue each subscription of this instance reads
   */
  protected subscriptions = new Map<object, string>();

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
   * Open the connection, declare the exchange and subscribe the consumers again
   *
   * A connection or a channel that the broker or the network closes is opened again, with a growing delay between
   * two attempts ({@link reconnectDelay}): meanwhile a send fails with `AMQP_NOT_CONNECTED`, and the consumers wait.
   * What was published meanwhile is lost for this instance: `PubSub.MessagesMissed` is emitted once it listens again.
   * @param params - the service parameters
   * @returns what closes this connection, once its consumers are done
   */
  protected async connect(params: K): Promise<() => Promise<void>> {
    const link = new AMQPLink({
      url: SecretString.unwrap(params.url) as string,
      confirm: params.confirm!,
      setup: async channel => {
        // The parameters give the exchange its default type
        const { type, ...options } = params.exchange!;
        this.exchange = await channel.assertExchange(params.channel, type!, options);
      },
      onConnection: conn => {
        this.conn = conn;
      },
      onChannel: channel => {
        this.channel = channel;
        // The subscriptions are made on the main channel: they follow it
        if (channel) {
          this.consumers.forEach(consumer => consumer.attach());
        } else {
          this.missed ||= this.subscriptions.size > 0;
          this.consumers.forEach(consumer => consumer.lose());
        }
      },
      log: (level, ...args) => this.log(level, ...args),
      delay: attempt => this.reconnectDelay(attempt)
    });
    await link.open();
    this.link = link;
    return () => this.disconnect();
  }

  /**
   * Delay before an attempt to open a lost connection again: 500ms, doubled each time, 30s at most
   * @param attempt - the attempts already made, from 1
   * @returns the delay in milliseconds
   */
  protected reconnectDelay(attempt: number): number {
    return Math.min(30000, 500 * 2 ** (attempt - 1));
  }

  /**
   * Close the AMQP connection, once the consumers left it
   * @param end - true when the consumers do not join the next connection
   */
  protected async disconnect(end: boolean = false): Promise<void> {
    const link = this.link;
    this.link = undefined;
    // A lost connection is not opened again from here
    link?.stop();
    await Promise.all([...this.consumers].map(consumer => (end ? consumer.end() : consumer.detach())));
    this.conn = undefined;
    this.channel = undefined;
    await link?.close();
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
   * Close the AMQP connection and end the consumers
   *
   * A reconnection in progress is given up.
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect(true);
    await super.stop();
  }

  /**
   * @override
   * @returns false while the connection or its channel is lost
   */
  isConnected(): boolean {
    return this.channel !== undefined;
  }

  /**
   * A subscription is made: tell the listeners when one was interrupted before
   */
  protected subscribed(): void {
    if (!this.missed) return;
    this.missed = false;
    void this.messagesMissed();
  }

  /**
   * Return queue size
   * @returns the number of messages waiting in the queues this instance subscribed with
   */
  async size(): Promise<number> {
    const channel = this.getChannel();
    let size = 0;
    // Only existing queues are read: declaring one here would leave it behind, or close the channel when it exists
    // with other options
    for (const queue of new Set(this.subscriptions.values())) {
      size += (await channel.checkQueue(queue)).messageCount;
    }
    return size;
  }

  /**
   * Work a queue calling the callback with every Event received
   * If the callback is called without exception the message is acknowledged
   *
   * A subscription interrupted by the broker is made again, with the {@link reconnectDelay} delay between two
   * attempts; only the first one rejects the promise when it fails.
   * @param callback - invoked with each event received
   * @param eventPrototype - optional class to rehydrate JSON into
   * @param onBind - invoked once the subscription is bound
   * @returns a cancelable subscription handle
   */
  consume(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    onBind?: () => void
  ): CancelablePromise {
    let channel: amqplib.Channel | undefined;
    let consumerTag: string | undefined;
    // Changes each time the consumer leaves a channel: what was started before is given up
    let run = 0;
    let retryTimer: NodeJS.Timeout | undefined;
    // Consecutive failed subscriptions
    let failures = 0;
    let bound = false;
    let fail: (reason: unknown) => void;
    let finish: () => void;
    const processing = new Set<Promise<void>>();
    const ignore = () => {
      /* already closed */
    };
    const settle = (msg: amqplib.ConsumeMessage, action: () => void) => {
      try {
        action();
      } catch (err) {
        // The channel closed meanwhile
        this.log("WARN", `Cannot settle message ${msg.fields.deliveryTag}`, err);
      }
    };
    const process = async (ch: amqplib.Channel, msg: amqplib.ConsumeMessage) => {
      this.metrics.messages_received.inc();
      const end = this.metrics.processing_duration.startTimer();
      try {
        await callback(this.unserialize(msg.content.toString() || "", eventPrototype));
      } catch (err) {
        this.metrics.errors.inc();
        this.log("ERROR", `Message ${msg.properties?.messageId}`, err);
        settle(msg, () => ch.nack(msg, false, false));
        return;
      } finally {
        end();
      }
      settle(msg, () => ch.ack(msg));
    };
    const leave = () => {
      run++;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const left = { channel, consumerTag };
      channel = undefined;
      consumerTag = undefined;
      this.subscriptions.delete(consumer);
      return left;
    };
    const subscribe = async (mine: number) => {
      // Acknowledgements go to the channel that delivered the message
      const ch = this.getChannel();
      const queue = await ch.assertQueue(this.parameters.subscription, {
        exclusive: true,
        durable: false,
        autoDelete: true
      });
      await ch.bindQueue(queue.queue, this.parameters.channel, "*");
      const reply = await ch.consume(queue.queue, msg => {
        if (msg === null) {
          // Cancelled on a channel the consumer already left
          if (mine !== run) return;
          // The broker cancelled the consumer: its queue was deleted
          this.log("WARN", `AMQP subscription to ${this.parameters.channel} cancelled by the broker`);
          leave();
          this.missed = true;
          retry();
          return;
        }
        const work = process(ch, msg);
        processing.add(work);
        work.finally(() => processing.delete(work));
      });
      if (mine !== run) {
        // The consumer left this channel meanwhile
        await ch.cancel(reply.consumerTag).catch(ignore);
        return;
      }
      channel = ch;
      consumerTag = reply.consumerTag;
      this.subscriptions.set(consumer, queue.queue);
      failures = 0;
      this.subscribed();
      if (!bound) {
        bound = true;
        onBind?.();
      }
    };
    const start = (first: boolean = false) => {
      const mine = run;
      subscribe(mine).catch(err => {
        // Counted even when the failure closed the channel: the next one does not subscribe at once
        failures++;
        if (first) {
          fail(err);
        } else if (mine === run) {
          this.log("ERROR", `Cannot subscribe to ${this.parameters.channel}`, err);
          retry();
        }
      });
    };
    const retry = () => {
      retryTimer = setTimeout(() => start(), this.reconnectDelay(failures + 1));
    };
    const unsubscribe = async () => {
      const left = leave();
      if (left.channel && left.consumerTag) {
        await left.channel.cancel(left.consumerTag).catch(ignore);
      }
      await this.waitForCallbacks([...processing]);
    };
    const consumer = {
      // A subscription that just failed may be what closed the former channel
      attach: () => (failures > 0 ? retry() : start()),
      detach: unsubscribe,
      lose: () => void leave(),
      end: async () => {
        await unsubscribe();
        finish();
      }
    };
    return new CancelablePromise(
      (resolve, reject) => {
        finish = () => {
          this.consumers.delete(consumer);
          resolve();
        };
        fail = reason => {
          leave();
          this.consumers.delete(consumer);
          reject(reason);
        };
        if (!this.channel && !this.link) {
          fail(new WebdaError.CodeError("AMQP_NOT_CONNECTED", "AMQP service is not connected"));
          return;
        }
        this.consumers.add(consumer);
        // While the channel is lost, the consumer subscribes on the next one
        if (this.channel) start(true);
      },
      async () => {
        this.consumers.delete(consumer);
        await unsubscribe();
      }
    );
  }
}

export { AMQPPubSubService };
