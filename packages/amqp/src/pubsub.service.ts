import { PubSubService, ServiceParameters, SecretString, WebdaError } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import * as amqplib from "amqplib";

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
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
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
   * @override
   * @param event - the event to publish
   * @param routingKey - the routing key to use
   */
  async sendMessage(event: T, routingKey: string = ""): Promise<void> {
    this.metrics.messages_sent.inc();
    this.getChannel().publish(this.parameters.channel, routingKey, Buffer.from(JSONUtils.stringify(event)));
  }

  /**
   * Subscriptions: they leave the connection that is closed and are made again on the next one
   */
  protected consumers = new Set<{ attach: () => void; detach: () => Promise<void> }>();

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
   * A connection that the broker or the network closes is opened again, with a growing delay between two attempts
   * ({@link reconnectDelay}): meanwhile a send fails with `AMQP_NOT_CONNECTED`, and the consumers wait.
   * @param params - the service parameters
   * @returns what closes this connection, once its consumers are done
   */
  protected async connect(params: K): Promise<() => Promise<void>> {
    let closing = false;
    let timer: NodeJS.Timeout | undefined;
    const release = () => Promise.allSettled([...this.consumers].map(consumer => consumer.detach()));
    const reconnect = async (released: Promise<unknown>, attempt: number) => {
      try {
        await released;
        await open();
      } catch (err) {
        // Closed meanwhile by this service
        if (closing) return;
        this.log("ERROR", `Cannot reconnect to AMQP, attempt ${attempt}`, err);
        timer = setTimeout(() => reconnect(Promise.resolve(), attempt + 1), this.reconnectDelay(attempt));
      }
    };
    const open = async () => {
      const conn = await amqplib.connect(SecretString.unwrap(params.url) as string);
      // Without a listener, an error of the connection is thrown in the process
      conn.on("error", err => this.log("WARN", `AMQP connection error: ${err?.message}`));
      conn.on("close", () => {
        // Closed by this service, or not the current one any more
        if (closing || this.conn !== conn) return;
        this.log("WARN", "AMQP connection lost: reconnecting");
        const released = release();
        this.conn = undefined;
        this.channel = undefined;
        reconnect(released, 1);
      });
      const ignore = () => {
        /* already closed */
      };
      let channel: amqplib.Channel;
      let exchange: amqplib.Replies.AssertExchange;
      try {
        channel = await conn.createChannel();
        // The parameters give the exchange its default type
        const { type, ...options } = params.exchange!;
        exchange = await channel.assertExchange(params.channel, type!, options);
      } catch (err) {
        await conn.close().catch(ignore);
        throw err;
      }
      if (closing) {
        // Closed by this service while a lost connection was being opened again
        await conn.close().catch(ignore);
        return;
      }
      this.exchange = exchange;
      this.channel = channel;
      this.conn = conn;
      this.consumers.forEach(consumer => consumer.attach());
    };
    await open();
    return async () => {
      closing = true;
      clearTimeout(timer);
      await Promise.all([...this.consumers].map(consumer => consumer.detach()));
      await this.disconnect();
    };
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
   * Close the AMQP connection
   */
  protected async disconnect(): Promise<void> {
    if (this.conn) {
      const conn = this.conn;
      this.conn = undefined;
      this.channel = undefined;
      await conn.close().catch(() => {
        /* already closed */
      });
    }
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
   * Close the AMQP connection
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect();
    await super.stop();
  }

  /**
   * Return queue size
   * @returns the number of messages in the subscription queue
   */
  async size(): Promise<number> {
    return (await this.getChannel().assertQueue(this.parameters.subscription)).messageCount;
  }

  /**
   * Work a queue calling the callback with every Event received
   * If the callback is called without exception the message is acknowledged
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
    let fail: (reason: unknown) => void;
    const processing = new Set<Promise<void>>();
    const process = async (ch: amqplib.Channel, msg: amqplib.ConsumeMessage) => {
      this.metrics.messages_received.inc();
      const end = this.metrics.processing_duration.startTimer();
      try {
        await callback(this.unserialize(msg.content.toString() || "", eventPrototype));
        ch.ack(msg);
      } catch (err) {
        this.metrics.errors.inc();
        this.log("ERROR", `Message ${msg.properties?.messageId}`, err);
        ch.nack(msg, false, false);
      } finally {
        end();
      }
    };
    const subscribe = async () => {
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
          fail("Cancelled by server");
          return;
        }
        const work = process(ch, msg);
        processing.add(work);
        work.finally(() => processing.delete(work));
      });
      channel = ch;
      consumerTag = reply.consumerTag;
    };
    const unsubscribe = async () => {
      const ch = channel;
      channel = undefined;
      if (ch && consumerTag) {
        await ch.cancel(consumerTag);
      }
      await Promise.allSettled(processing);
    };
    const consumer = {
      attach: () => {
        subscribe().catch(err => fail(err));
      },
      detach: unsubscribe
    };
    return new CancelablePromise(
      (_resolve, reject) => {
        fail = reason => {
          this.consumers.delete(consumer);
          reject(reason);
        };
        this.consumers.add(consumer);
        subscribe().then(() => onBind?.(), fail);
      },
      async () => {
        this.consumers.delete(consumer);
        await unsubscribe();
      }
    );
  }
}

export { AMQPPubSubService };
