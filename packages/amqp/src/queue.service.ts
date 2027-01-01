import { MessageReceipt, Queue, QueueParameters, SecretString, WebdaError } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import * as amqplib from "amqplib";
import { randomUUID } from "node:crypto";
import { AMQPLink, publish } from "./connection.js";

/**
 * Configuration for {@link AMQPQueue}
 */
export class AMQPQueueParameters extends QueueParameters {
  /**
   * AMQP connection url
   *
   * Can be encrypted with `webda config encrypt`
   * @example "amqp://localhost:5672"
   */
  url: string | SecretString;
  /**
   * Queue name
   */
  queue: string;
  /**
   * Options passed to assertQueue
   */
  queueOptions?: any;
  /**
   * Subscribe with `basic.consume` instead of polling with `basic.get`
   *
   * `consume()` opens its own channel with a prefetch of `maxConsumers`: the broker pushes the messages as they
   * arrive, at most `maxConsumers` being processed at once. A message whose callback fails is requeued after
   * the `workerDelayer` delay, so it is delivered again: the delay follows the failures of that message in this
   * consumer. Set to false to poll with `receiveMessage`, where the delay is the first one of `workerDelayer`.
   *
   * @default true
   */
  push?: boolean;
  /**
   * Longest delay before a failed message is requeued, or a refused subscription tried again, in milliseconds
   *
   * The default `workerDelayer` doubles the delay at each failure, without limit: a message that failed 15 times
   * would wait more than 4 hours, kept by its consumer.
   *
   * @default 300000
   */
  maxRetryDelay?: number;
  /**
   * Wait for the broker to confirm each message sent
   *
   * `sendMessage` resolves once the broker took the message, and rejects when it did not. Set to false to send
   * without waiting: a message sent just before the connection is lost is then lost without any error.
   *
   * @default true
   */
  confirm?: boolean;
  /**
   * Send persistent messages: with a durable queue they survive a restart of the broker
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
    this.maxRetryDelay ??= 300000;
    return this;
  }
}

/**
 * Messages whose failures a consumer remembers: the oldest are forgotten, and wait the first delay again
 */
const MAX_TRACKED_FAILURES = 1000;

/**
 * Implements a Queue stored in AMQP
 *
 * @WebdaModda
 */
export default class AMQPQueue<T = any, K extends AMQPQueueParameters = AMQPQueueParameters> extends Queue<T, K> {
  /**
   * Channel
   */
  channel?: amqplib.Channel;
  /**
   * Conn
   */
  conn?: amqplib.ChannelModel;
  /**
   * Connection opened again when it is lost
   */
  protected link?: AMQPLink;
  /**
   * Channel that delivered each message received with `receiveMessage`: a delivery tag means nothing on another one
   */
  protected receipts = new WeakMap<object, amqplib.Channel>();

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
   * Consumers subscribed with `basic.consume`: they leave the connection that is closed and join the next one
   */
  protected consumers = new Set<{
    /** Subscribe on the current connection */
    attach: () => void;
    /** Leave a connection that is still open, once the callbacks in progress are done */
    detach: () => Promise<void>;
    /** Forget a connection that is lost */
    lose: () => void;
    /** Leave for good: the service stops */
    end: () => Promise<void>;
  }>();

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
   * Open the connection, declare the queue and subscribe the consumers again
   *
   * A connection or a channel that the broker or the network closes is opened again, with a growing delay between
   * two attempts ({@link reconnectDelay}): meanwhile a send fails with `AMQP_NOT_CONNECTED`, and the consumers wait.
   * @param params - the service parameters
   * @returns what closes this connection, once its consumers are done
   */
  protected async connect(params: K): Promise<() => Promise<void>> {
    const link = new AMQPLink({
      url: SecretString.unwrap(params.url) as string,
      confirm: params.confirm!,
      setup: channel => channel.assertQueue(params.queue, params.queueOptions),
      onConnection: conn => {
        this.conn = conn;
        // The consumers have their own channel: they only follow the connection
        this.consumers.forEach(consumer => (conn ? consumer.attach() : consumer.lose()));
      },
      onChannel: channel => {
        this.channel = channel;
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
   * Delay before a failed message is requeued or a refused subscription tried again: the one of `workerDelayer`,
   * `maxRetryDelay` at most
   * @param failures - the failures so far, from 1
   * @returns the delay in milliseconds
   */
  protected retryDelay(failures: number): number {
    return Math.min(this.parameters.maxRetryDelay!, this.delayer(failures));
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
   * Send a message, persistent unless `persistent` is disabled
   *
   * Resolves once the broker confirmed the message, unless `confirm` is disabled. The message has an id, by which
   * a consumer counts its failures.
   * @override
   * @param event - the event to enqueue
   */
  async sendMessage(event: T): Promise<void> {
    const channel = this.getChannel();
    const content = Buffer.from(JSONUtils.stringify(event));
    const options = { persistent: this.parameters.persistent, messageId: randomUUID() };
    await publish(this.link!.confirm, confirmed =>
      (channel as amqplib.ConfirmChannel).sendToQueue(this.parameters.queue, content, options, confirmed)
    );
    this.metrics.messages_sent.inc();
  }

  /**
   * @override
   * @param proto - optional prototype to rehydrate the payload into
   * @returns the received message if any
   */
  async receiveMessage<L>(proto?: new () => L): Promise<MessageReceipt<L>[]> {
    const channel = this.getChannel();
    const msg = await channel.get(this.parameters.queue);
    if (msg === false) {
      return [];
    }
    this.receipts.set(msg, channel);
    const receipt: MessageReceipt<L> = { ReceiptHandle: <any>msg, Message: undefined as L };
    try {
      receipt.Message = this.unserialize(msg.content.toString(), proto);
    } catch (err) {
      // Given back like a message whose callback failed: it would stay unacknowledged until the channel closes
      this.metrics.errors.inc();
      this.log("ERROR", `Message ${msg.fields.deliveryTag} cannot be read, it goes back to the queue`, err);
      await this.messageFailed(receipt);
      return [];
    }
    return [receipt];
  }

  /**
   * Channel that delivered a message, when it can still acknowledge it
   * @param receipt - the receipt handle returned by {@link receiveMessage}
   * @returns the channel, undefined once it is closed: the broker delivers the message again
   */
  protected receiptChannel(receipt: unknown): amqplib.Channel | undefined {
    const channel = this.receipts.get(receipt as object);
    return channel && channel === this.channel ? channel : undefined;
  }

  /**
   * Acknowledge a message on the channel that delivered it
   *
   * After a reconnection the delivery tag of a message received before would designate another message of the
   * new channel: the acknowledgement is refused, and the broker delivers the message again.
   * @override
   * @param id - the receipt handle returned by {@link receiveMessage}
   */
  async deleteMessage(id: string): Promise<void> {
    const channel = this.receiptChannel(id);
    if (!channel) {
      throw new WebdaError.CodeError(
        "AMQP_RECEIPT_EXPIRED",
        "This message was not received on the current AMQP channel: the broker delivers it again"
      );
    }
    this.receipts.delete(<any>id);
    channel.ack(<any>id);
  }

  /**
   * Give a message back to the broker after the `workerDelayer` delay, when its callback failed while polling
   * @override
   * @param receipt - the receipt of the message
   */
  protected async messageFailed(receipt: MessageReceipt): Promise<void> {
    const timer = setTimeout(() => {
      const channel = this.receiptChannel(receipt.ReceiptHandle);
      this.receipts.delete(<any>receipt.ReceiptHandle);
      // On a closed channel the broker already took the message back
      channel?.nack(<any>receipt.ReceiptHandle, false, true);
    }, this.retryDelay(1));
    // The broker takes the message back when the process ends
    timer.unref();
  }

  /**
   * @override
   * @returns the number of messages ready in the queue
   */
  async size(): Promise<number> {
    // A declaration with other options than the ones of the queue makes the broker close the channel
    return (await this.getChannel().checkQueue(this.parameters.queue)).messageCount;
  }

  /**
   * Work the queue, with the messages pushed by the broker when `push` is enabled
   *
   * The callback runs as each message is delivered; the message is acknowledged once it succeeds. When it fails,
   * or when the message cannot be read, the message is rejected and requeued after the `workerDelayer` delay.
   * The delay grows with the failures of the message, counted by its id, up to `maxRetryDelay`: a message sent
   * without one by another producer waits the first delay each time. Cancelling stops the delivery, waits
   * for the callbacks in progress, for the `stopTimeout` application parameter at most, and closes the channel: the
   * messages not acknowledged go back to the queue.
   *
   * @override
   * @param callback - the callback function
   * @param eventPrototype - the event prototype
   * @returns the consumer, resolved once cancelled
   */
  consume(callback: (event: T) => Promise<void>, eventPrototype?: { new (): T }): CancelablePromise {
    if (!this.parameters.push) {
      return super.consume(callback, eventPrototype);
    }
    let channel: amqplib.Channel | undefined;
    let consumerTag: string | undefined;
    let cancelled = false;
    // Changes each time the consumer leaves a connection: what was started before is given up
    let run = 0;
    let retryTimer: NodeJS.Timeout | undefined;
    // Failed deliveries by message id: the delay of a message does not depend on the failures of the others
    const failures = new Map<string, number>();
    const failed = (msg: amqplib.ConsumeMessage): number => {
      const id = msg.properties?.messageId;
      if (!id) return 1;
      const count = (failures.get(id) ?? 0) + 1;
      // The last one that failed is the last one forgotten
      failures.delete(id);
      failures.set(id, count);
      if (failures.size > MAX_TRACKED_FAILURES) {
        failures.delete(failures.keys().next().value!);
      }
      return count;
    };
    let failedSubscriptions = 0;
    let finish: () => void;
    const processing = new Set<Promise<void>>();
    const requeues = new Set<NodeJS.Timeout>();
    const ignore = () => {
      /* already closed */
    };
    const process = async (ch: amqplib.Channel, msg: amqplib.ConsumeMessage) => {
      this.metrics.messages_received.inc();
      const end = this.metrics.processing_duration.startTimer();
      try {
        await callback(this.unserialize(msg.content.toString(), eventPrototype));
      } catch (err) {
        this.metrics.errors.inc();
        this.log("ERROR", `Message ${msg.fields.deliveryTag}`, err);
        // Requeue later: an immediate requeue would deliver a failing message again in a tight loop
        const timer = setTimeout(
          () => {
            requeues.delete(timer);
            try {
              ch.nack(msg, false, true);
            } catch {
              // The channel is closing: the broker requeues the message
            }
          },
          this.retryDelay(failed(msg))
        );
        requeues.add(timer);
        return;
      } finally {
        end();
      }
      failures.delete(msg.properties?.messageId);
      try {
        ch.ack(msg);
      } catch (err) {
        // The channel closed meanwhile: the broker requeues the message
        this.log("WARN", `Cannot acknowledge message ${msg.fields.deliveryTag}`, err);
      }
    };
    const subscribe = async (mine: number) => {
      if (!this.conn) {
        throw new WebdaError.CodeError("AMQP_NOT_CONNECTED", "AMQP service is not connected");
      }
      const ch = await this.conn.createChannel();
      ch.on("error", err => this.log("WARN", `AMQP consumer channel error: ${err.message}`));
      ch.on("close", () => {
        // Closed by this consumer, or with a connection it left
        if (mine !== run || channel !== ch) return;
        requeues.forEach(timer => clearTimeout(timer));
        requeues.clear();
        // Closed by the broker or an error: subscribe again
        channel = undefined;
        consumerTag = undefined;
        retry();
      });
      // A refused subscription closes the channel: its `close` listener is what schedules the next attempt
      channel = ch;
      await ch.prefetch(this.getMaxConsumers());
      const reply = await ch.consume(this.parameters.queue, msg => {
        if (msg === null) {
          // The broker cancelled the consumer: the queue was deleted
          this.log("WARN", `AMQP consumer of ${this.parameters.queue} cancelled by the broker`);
          ch.close().catch(ignore);
          return;
        }
        const work = process(ch, msg);
        processing.add(work);
        work.finally(() => processing.delete(work));
      });
      if (mine !== run) {
        // The consumer left this connection meanwhile
        await ch.close().catch(ignore);
        return;
      }
      consumerTag = reply.consumerTag;
      failedSubscriptions = 0;
    };
    const start = () => {
      const mine = run;
      subscribe(mine).catch(err => {
        if (mine !== run) return;
        this.log("ERROR", `Cannot consume ${this.parameters.queue}`, err);
        const refused = channel;
        retry();
        // A channel that the refusal left open is closed: the attempt is already scheduled
        refused?.close().catch(ignore);
      });
    };
    // One attempt at a time: a refused subscription is reported by its promise and by the close of its channel
    const retry = () => {
      if (retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        start();
      }, this.retryDelay(++failedSubscriptions));
    };
    const leave = () => {
      run++;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const left = { channel, consumerTag };
      channel = undefined;
      consumerTag = undefined;
      requeues.forEach(timer => clearTimeout(timer));
      requeues.clear();
      return left;
    };
    const unsubscribe = async () => {
      const left = leave();
      if (left.channel && left.consumerTag) {
        await left.channel.cancel(left.consumerTag).catch(ignore);
      }
      // For `stopTimeout` at most: the broker gives back the message of a callback that never ends with the channel
      await this.waitForCallbacks([...processing]);
      // Messages waiting to be requeued go back to the queue with the channel
      await left.channel?.close().catch(ignore);
    };
    const consumer = {
      attach: start,
      detach: unsubscribe,
      // The callbacks in progress cannot acknowledge on a lost connection: nothing to wait for
      lose: () => void leave(),
      end: async () => {
        cancelled = true;
        await unsubscribe();
        finish();
      }
    };
    return new CancelablePromise<void>(
      (resolve, reject) => {
        finish = () => {
          this.consumers.delete(consumer);
          resolve();
        };
        if (!this.conn && !this.link) {
          reject(new WebdaError.CodeError("AMQP_NOT_CONNECTED", "AMQP service is not connected"));
          return;
        }
        this.consumers.add(consumer);
        // While the connection is lost, the consumer joins the next one
        if (this.conn) start();
      },
      async () => {
        if (!cancelled) await consumer.end();
      }
    );
  }

  /**
   * Purge the queue, used by tests
   */
  async __clean(): Promise<void> {
    await this.getChannel().purgeQueue(this.parameters.queue);
  }
}

export { AMQPQueue };
