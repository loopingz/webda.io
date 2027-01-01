import { AsyncLocalStorage } from "node:async_hooks";
import { ServiceParameters } from "../services/serviceparameters.js";
import {
  CancelableLoopPromise,
  CancelablePromise,
  settledWithin,
  WaitDelayer,
  WaitDelayerDefinition,
  WaitDelayerFactories
} from "@webda/utils";
import { PubSubService } from "./pubsubservice.js";
import { useCore, useDynamicService } from "../core/hooks.js";

/**
 * Raw message from queue
 */
export interface MessageReceipt<T = any> {
  /**
   * Message
   */
  Message: T;
  /**
   * Id of message to acknowledge
   */
  ReceiptHandle: string;
}

/**
 * Configuration parameters for Queue
 * @inheritdoc
 */
export class QueueParameters extends ServiceParameters {
  /**
   * Delayer between two failed attempts to process messages
   */
  workerDelayer?: WaitDelayerDefinition;
  /**
   * Define if worker should process multi message received in //
   * @default true
   */
  workerParallelism: boolean = true;
  /**
   * Max number of queue consumers
   * Queue will auto increase to this max number if queue is loaded
   * and it will decrease to just one consumer if no messages are available
   *
   * @default 10
   */
  maxConsumers: number = 10;
  /**
   * Delayer between two receives of the main consumer while the queue returns no message
   *
   * Queues answering immediately when empty (PostgresQueue, AMQPQueue...) would otherwise be polled in a tight
   * loop. The delay grows with the consecutive empty receives, up to `maxIdleDelay`; the time spent in the receive
   * is deducted, so long-polling queues (SQSQueue, FileQueue, MemoryQueue with a timeout) are not slowed down.
   *
   * @default { "type": "exponential", "interval": 50 }
   */
  idleDelayer?: WaitDelayerDefinition;
  /**
   * Maximum delay between two receives while the queue stays empty, in milliseconds
   *
   * It bounds the extra latency of the first message after an idle period, and the polling rate of an idle
   * consumer (4 receives per second at 250ms).
   *
   * @default 250
   */
  maxIdleDelay?: number;
}

/**
 * Default delayer between two receives returning no message
 */
const DEFAULT_IDLE_DELAYER: WaitDelayerDefinition = { type: "exponential", interval: 50 };
/**
 * Default maximum delay between two receives returning no message, in milliseconds
 */
const DEFAULT_MAX_IDLE_DELAY = 250;

/**
 * Default time a cancelled consumer waits for the messages being processed, as `stopTimeout` of the application
 */
const DEFAULT_STOP_TIMEOUT = 30000;

/**
 * State of one `consume()` shared with its receives
 */
export interface QueueConsumerState {
  /**
   * Set once the consumer is cancelled: the messages a receive in progress returns after are given back
   */
  cancelled: boolean;
  /**
   * Batches of messages being processed
   */
  processing: Map<object, Promise<void>>;
}

/**
 * Batch of messages a callback runs for: a callback that cancels its own consumer does not wait for itself
 */
const currentBatch = new AsyncLocalStorage<object>();

/**
 * AbstractQueue implements the worker system
 *
 * A Consumer allows you to define how to process message from
 * the queue, implementing the retries policy
 *
 * @category CoreServices
 */
abstract class Queue<T = any, K extends QueueParameters = QueueParameters> extends PubSubService<T, K> {
  /**
   * Current timeout handler
   */
  protected _timeout: NodeJS.Timeout;
  /**
   * Current pause instance
   */
  protected failedIterations: number;
  /**
   * Delayer
   */
  protected delayer: WaitDelayer;
  /**
   * Delayer between two receives returning no message
   */
  protected idleDelayer: WaitDelayer;
  /**
   * Event prototype
   */
  eventPrototype?: new () => T;

  /**
   * Receive one or several messages
   */
  abstract receiveMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]>;

  /**
   * Delete one message based on its receipt
   * @param id
   */
  abstract deleteMessage(id: string): Promise<void>;

  /**
   * Called by the worker when the callback of a message failed, or when the message could not be deleted
   *
   * Most queues deliver the message again by themselves once its visibility timeout is over. A queue that has to
   * give the message back explicitly does it here; it must not throw.
   * @param _receipt - the message
   */
  protected async messageFailed(_receipt: MessageReceipt): Promise<void> {
    // Redelivered by the queue
  }

  /**
   * Called by the worker for a message that a cancelled consumer received: its callback is not called
   *
   * As a failed message by default: the queue delivers it again once its visibility timeout is over. A queue that
   * can make the message visible at once, without counting this delivery, does it here; it must not throw.
   * @param receipt - the message
   */
  protected async messageReleased(receipt: MessageReceipt): Promise<void> {
    await this.messageFailed(receipt);
  }

  /**
   * Create the delayers
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      this.delayer = WaitDelayerFactories.get(params.workerDelayer);
      this.idleDelayer = WaitDelayerFactories.get(params.idleDelayer ?? DEFAULT_IDLE_DELAYER);
    });
    return this;
  }

  /**
   * Receive and process message from the queue
   *
   * @param callback - the callback of the consumer
   * @param eventPrototype - the event prototype of the consumer
   * @param consumer - the state of the consumer: its messages in progress are what its cancel waits for
   * @returns the result
   */
  protected async consumerReceiveMessage(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    consumer?: QueueConsumerState
  ): Promise<{
    speed: number;
    items: number;
  }> {
    try {
      let speed = Date.now();
      const items = await this.receiveMessage(eventPrototype);
      this.metrics.messages_received.inc(items.length);
      speed = Date.now() - speed;
      this.failedIterations = 0;
      if (items.length === 0) {
        return { speed, items: items.length };
      }
      const msgWorker = async (msg: MessageReceipt<T>) => {
        const end = this.metrics.processing_duration.startTimer();
        try {
          await callback(msg.Message);
          await this.deleteMessage(msg.ReceiptHandle);
        } catch (err) {
          this.metrics.errors.inc();
          this.log("ERROR", `Message ${msg.ReceiptHandle}`, err);
          await this.messageFailed(msg);
        } finally {
          end();
        }
      };
      if (consumer?.cancelled) {
        // The cancel is what the shutdown waits for before it stops the services: nothing waits for a callback
        // started after it, and the caller of a plain cancel believes its callback is not called anymore
        this.log(
          "DEBUG",
          `${this.getName()}: ${items.length} message(s) received by a cancelled consumer are given back`
        );
        await Promise.all(items.map(item => this.messageReleased(item)));
        // As an empty receive: it starts no additional consumer, and ends the one that made it
        return { speed, items: 0 };
      }
      const batch = {};
      const work = currentBatch.run(batch, async () => {
        if (this.parameters.workerParallelism) {
          // Parallelized processing
          await Promise.all(items.map(msgWorker));
        } else {
          // Serialized processing
          for (const item of items) {
            await msgWorker(item);
          }
        }
      });
      consumer?.processing.set(batch, work);
      try {
        await work;
      } finally {
        consumer?.processing.delete(batch);
      }
      return { speed, items: items.length };
    } catch (err) {
      this.failedIterations += 1;
      this.log("ERROR", err);
      await new Promise(resolve => setTimeout(resolve, this.delayer(this.failedIterations)));
      return { speed: 0, items: -1 };
    }
  }

  /**
   * Wait for the messages a cancelled consumer is processing, for the `stopTimeout` application parameter at most
   *
   * The application stops right after its consumers are cancelled: a callback still running would write to services
   * that are stopped, and its message would be processed again by another worker. A callback that takes longer is
   * left: its message is delivered again once its visibility timeout ends.
   * @param consumer - the state of the consumer
   */
  protected async waitForProcessing(consumer: QueueConsumerState): Promise<void> {
    // Called from a callback of this consumer: its own batch ends after the cancel
    const own = currentBatch.getStore();
    const works = [...consumer.processing].filter(([batch]) => batch !== own).map(([, work]) => work);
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
   * Delay before the next receive after consecutive receives returned no message, before the `maxIdleDelay` cap
   *
   * @param emptyReceives - number of consecutive empty receives, starting at 1
   * @returns the delay in milliseconds
   */
  getIdleDelay(emptyReceives: number): number {
    this.idleDelayer ??= WaitDelayerFactories.get(this.parameters.idleDelayer ?? DEFAULT_IDLE_DELAYER);
    return this.idleDelayer(emptyReceives);
  }

  /**
   * Return the max consumers for the queue
   *
   * It is overridable so if a queue can retrieve several message at once
   * it can just use the worker // and several messages at once
   *
   * SQS for example will return this.parameters.maxConsumers / 10
   *
   * @returns the result number
   */
  getMaxConsumers(): number {
    return this.parameters.maxConsumers;
  }

  /**
   * Work a queue calling the callback with every Event received
   * If the callback is called without exception the `deleteMessage` is called
   *
   * Cancelling the consumer stops the receives, then waits for the messages being processed, for the `stopTimeout`
   * application parameter at most: the application can stop once the cancel is done. The callback is not called
   * for the messages a receive in progress returns after the cancel: they are given back to the queue
   * ({@link messageReleased}).
   * The promise of the consumer resolves once its receives in progress ended: await it before consuming the queue
   * with another callback.
   * @param callback - the callback function
   * @param eventPrototype - the event prototype
   * @returns the result
   */
  consume(callback: (event: T) => Promise<void>, eventPrototype?: { new (): T }): CancelablePromise {
    this.failedIterations = 0;
    const consumers = new Set<CancelableLoopPromise>();
    let emptyReceives = 0;
    const state: QueueConsumerState = { cancelled: false, processing: new Map() };
    let idle: { timer: NodeJS.Timeout; resolve: () => void } | undefined;
    const idleWait = (ms: number) =>
      new Promise<void>(resolve => {
        idle = { timer: setTimeout(resolve, ms), resolve };
      }).finally(() => {
        idle = undefined;
      });
    const childQueueCallback = async (canceller: () => Promise<void>) => {
      const res = await this.consumerReceiveMessage(callback, eventPrototype, state);
      // If an error occured or no results found, stop the child
      if (res.items <= 0) {
        await canceller();
      }
    };
    const parentQueueCallback = async (_canceller: () => Promise<void>) => {
      const res = await this.consumerReceiveMessage(callback, eventPrototype, state);
      if (res.items === 0) {
        // Do not poll an empty queue in a tight loop: wait, minus the time the receive already waited
        emptyReceives++;
        const wait = Math.min(this.parameters.maxIdleDelay ?? DEFAULT_MAX_IDLE_DELAY, this.getIdleDelay(emptyReceives));
        // A receive interrupted by cancel() ends the loop right away
        if (wait - res.speed > 0 && !state.cancelled) {
          await idleWait(wait - res.speed);
        }
        return;
      }
      emptyReceives = 0;
      // Not for a consumer cancelled while its callback ran: the receive of a new one would only be given back
      if (res.items > 0 && !state.cancelled && res.speed < 3000 && consumers.size < this.getMaxConsumers() - 1) {
        this.log("TRACE", `Launching a new queue consumer for ${this.getName()}`);
        const consumer = new CancelableLoopPromise(childQueueCallback);
        // Add consumer to our list
        consumers.add(consumer);
        // Remove consumer once finished
        consumer.finally(() => {
          consumers.delete(consumer);
        });
      }
    };
    const mainLoop = async (canceller: () => Promise<void>) => {
      await parentQueueCallback(canceller);
      if (state.cancelled) {
        // The consumer ends with its last receive: one of the additional consumers still running would take the
        // messages sent after, for a callback that its caller believes ended
        await Promise.allSettled([...consumers]);
      }
    };
    return new CancelableLoopPromise(mainLoop, async () => {
      // Stop waiting for the next receive
      state.cancelled = true;
      if (idle) {
        clearTimeout(idle.timer);
        idle.resolve();
      }
      await Promise.all(Array.from(consumers).map(c => c.cancel()));
      await this.waitForProcessing(state);
    });
  }
}

/**
 * Configuration parameters of a queue that counts the deliveries of its messages
 * @inheritdoc
 */
export class CountedQueueParameters extends QueueParameters {
  /**
   * Number of times a message is delivered before it is moved to `deadLetterQueue`, 0 for no limit
   *
   * A message is delivered again each time its visibility timeout ends before it is deleted: because its callback
   * failed, or because its worker died. Without a limit, a message that always fails is delivered forever.
   * `deadLetterQueue` is required with a limit.
   *
   * @default 0
   */
  maxDeliveries?: number;
  /**
   * Name of the queue service that receives the messages delivered `maxDeliveries` times without being deleted
   */
  deadLetterQueue?: string;
}

/**
 * A message as its queue stores it: `body` is its JSON text, `payload` its value when the storage parses it
 */
export type CountedMessage = {
  /**
   * Id of the message to acknowledge
   */
  receipt: string;
  /**
   * Deliveries of the message, this one included
   */
  deliveries: number;
} & ({ body: string } | { payload: unknown });

/**
 * A queue that counts the deliveries of each message, and moves the ones delivered too many times to another queue
 *
 * The implementation increments the count of a message each time it gives it to a receiver, and returns what
 * {@link deliver} keeps.
 *
 * @category CoreServices
 */
abstract class CountedQueue<T = any, K extends CountedQueueParameters = CountedQueueParameters> extends Queue<T, K> {
  /**
   * Refuse a limit of deliveries without a queue for the messages over it
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      if (params.maxDeliveries! > 0 && !params.deadLetterQueue) {
        throw new Error(`${this.getName()}: maxDeliveries requires deadLetterQueue`);
      }
      if (params.deadLetterQueue === this.getName()) {
        throw new Error(`${this.getName()}: deadLetterQueue cannot be the queue itself`);
      }
      this.checkDeadLetterQueue(params.deadLetterQueue);
    });
    return this;
  }

  /**
   * Refuse a `deadLetterQueue` that is not a queue service, or that leads back to a queue it comes from
   *
   * Otherwise both would only show when a message is moved: it would stay in the queue, or go round forever.
   * @param target - the `deadLetterQueue` of this queue
   */
  protected checkDeadLetterQueue(target?: string): void {
    if (!target) return;
    const core = useCore();
    const chain = [this.getName()];
    // Read from the parameters: getting a service creates it, which would never end with a cycle
    for (let name: string | undefined = target; name;) {
      const cycle = chain.includes(name);
      chain.push(name);
      if (cycle) {
        throw new Error(`${this.getName()}: deadLetterQueue makes a cycle: ${chain.join(" -> ")}`);
      }
      const created = core.getServices()[name] as CountedQueue | undefined;
      name = (created?.getParameters() ?? core.getConfiguration()[name])?.deadLetterQueue;
    }
    if (!(useDynamicService(target) instanceof Queue)) {
      throw new Error(`${this.getName()}: deadLetterQueue '${target}' is not a queue service`);
    }
  }

  /**
   * Turn the messages just locked into what a receiver gets
   *
   * A message already delivered `maxDeliveries` times is moved to `deadLetterQueue` instead. A message that cannot
   * be read is skipped and logged, so the rest of its batch is still delivered: it is counted like the others, and
   * moved in its turn.
   * @param entries - the messages locked, with their count of deliveries
   * @param proto - optional prototype to rehydrate the messages into
   * @returns the messages to deliver
   */
  protected async deliver<L>(entries: CountedMessage[], proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const max = this.parameters.maxDeliveries!;
    const messages: MessageReceipt<L>[] = [];
    for (const entry of entries) {
      let payload: unknown;
      let unreadable: unknown;
      try {
        payload = "body" in entry ? JSON.parse(entry.body) : entry.payload;
      } catch (err) {
        unreadable = err;
        // Kept as it is stored
        payload = (entry as { body: string }).body;
      }
      if (max > 0 && entry.deliveries > max) {
        await this.deadLetter(entry, payload);
      } else if (unreadable) {
        this.metrics.errors.inc();
        this.log("ERROR", `Message ${entry.receipt} cannot be read, it stays in the queue`, unreadable);
      } else {
        messages.push({
          ReceiptHandle: entry.receipt,
          Message: proto ? this.fillEvent(new proto(), payload) : (payload as L)
        });
      }
    }
    return messages;
  }

  /**
   * Get the queue of the messages delivered too many times
   * @returns the `deadLetterQueue` service
   */
  protected getDeadLetterQueue(): Queue {
    return useDynamicService<Queue>(this.parameters.deadLetterQueue!);
  }

  /**
   * Move a message to `deadLetterQueue`
   *
   * It is sent there before it is deleted here: when one of the two fails the message stays in this queue, and is
   * moved at its next delivery.
   * @param entry - the message
   * @param payload - its value
   */
  protected async deadLetter(entry: CountedMessage, payload: unknown): Promise<void> {
    const target = this.parameters.deadLetterQueue!;
    try {
      await this.getDeadLetterQueue().sendMessage(payload);
      await this.deleteMessage(entry.receipt);
    } catch (err) {
      this.log("ERROR", `Message ${entry.receipt} cannot be moved to ${target}, it stays in the queue`, err);
      return;
    }
    this.log(
      "ERROR",
      `Message ${entry.receipt} moved to ${target}: delivered ${entry.deliveries - 1} times without being deleted`
    );
  }
}

export { Queue, CountedQueue };
