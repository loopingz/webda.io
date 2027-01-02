import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { register } from "prom-client";
import { Queue } from "../index.js";
import { MemoryQueue, MemoryQueueParameters } from "./memoryqueue.service.js";
import { QueueTest } from "./queue.spec.js";
import { CancelablePromise } from "@webda/utils";
import { WebdaApplicationTest } from "../test/application.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";
import { useCore } from "../core/hooks.js";

class Title {
  title: string;

  constructor(title?: string) {
    this.title = title || "";
  }
}
@suite
class MemoryQueueTest extends QueueTest {
  queue: MemoryQueue;

  async beforeEach() {
    await super.beforeEach();
    this.queue = await this.addService(MemoryQueue, {
      expire: 1,
      maxConsumers: 1
    });
  }

  @test
  async missedMessagesAreReportedDespiteAFailingListener() {
    const seen: string[] = [];
    this.queue.on("PubSub.MessagesMissed", async () => {
      seen.push("missed");
      throw new Error("Cannot read again");
    });
    await this.queue["messagesMissed"]();
    assert.deepStrictEqual(seen, ["missed"]);
    assert.strictEqual(this.queue.isConnected(), true);
  }

  static seq: number;
  static resolve: (value: unknown) => void;
  static queue: Queue;
  static failedIterations: any[];
  static workerPromise: CancelablePromise<void>;

  async receiveMessage<K>(proto?: { new (): K }) {
    MemoryQueueTest.seq++;
    switch (MemoryQueueTest.seq) {
      case 1:
        // Test the resume if no messages available
        return [];
      case 2:
        return [
          {
            ReceiptHandle: "msg1",
            Message: MemoryQueueTest.queue.unserialize(JSON.stringify({ title: "plop" }), proto)
          }
        ];
      case 3:
        throw Error();
      case 4:
        // An error occured it should double the pause
        MemoryQueueTest.failedIterations.push(
          // @ts-ignore
          MemoryQueueTest.queue.failedIterations
        );
        return Promise.resolve([
          {
            ReceiptHandle: "msg2",
            Message: MemoryQueueTest.queue.unserialize(JSON.stringify({ title: "plop2" }), proto)
          }
        ]);
      case 5:
        // Error on callback dont generate a double delay
        MemoryQueueTest.failedIterations.push(
          // @ts-ignore
          MemoryQueueTest.queue.failedIterations
        );
        MemoryQueueTest.resolve(MemoryQueueTest.workerPromise.cancel());
        return [];
    }
  }

  async receiveMessageParallelism<K>(proto?: { new (): K }) {
    MemoryQueueTest.seq++;
    if (MemoryQueueTest.seq > 2) {
      await new Promise(r => setTimeout(r, 30000));
      return [];
    }
    switch (MemoryQueueTest.seq) {
      case 1:
        return [
          {
            ReceiptHandle: "msg1",
            Message: { title: "plop" }
          },
          {
            ReceiptHandle: "msg2",
            Message: { title: "plop2" }
          }
        ];
      case 2:
        MemoryQueueTest.resolve(MemoryQueueTest.workerPromise.cancel());
        return [];
    }
  }

  @test
  async worker() {
    MemoryQueueTest.failedIterations = [];
    await new Promise(resolve => {
      MemoryQueueTest.resolve = resolve;
      const queue: Queue = new MemoryQueue("q", {
        workerParallelism: false
      });
      queue.initMetrics();
      MemoryQueueTest.queue = queue;
      // @ts-ignore
      queue.delayer = () => 1;
      MemoryQueueTest.seq = 0;
      // @ts-ignore
      queue._webda = <any>{
        log: () => {}
      };
      queue.receiveMessage = this.receiveMessage.bind(queue);
      queue.deleteMessage = async handle => {
        // Should only have the msg1 handle in deleteMessage as msg2 is fake error
        assert.strictEqual(handle, "msg1");
      };
      const callback = async event => {
        switch (MemoryQueueTest.seq) {
          case 2:
            assert.strictEqual(event.title, "plop");
            return;
          case 4:
            // Simulate error in callback
            throw Error();
        }
      };
      MemoryQueueTest.workerPromise = queue.consume(callback, Title);
    });
    assert.deepStrictEqual(MemoryQueueTest.failedIterations, [1, 0]);
  }

  @test
  async parallelized() {
    let op = 0;
    const run = async (parallel: boolean) => {
      await new Promise(resolve => {
        const queue: Queue = new MemoryQueue("q", {
          workerParallelism: parallel
        });
        queue.initMetrics();
        MemoryQueueTest.queue = queue;
        MemoryQueueTest.resolve = resolve;
        // @ts-ignore
        queue.delayer = () => 1;
        MemoryQueueTest.seq = 0;
        // @ts-ignore
        queue._webda = <any>{
          log: () => {}
        };
        queue.receiveMessage = this.receiveMessageParallelism.bind(queue);
        queue.deleteMessage = async handle => {};
        const callback = async event => {
          if (event.title === "plop") {
            await this.sleep(300);
            op = 1;
          } else {
            await this.sleep(100);
            op *= 2;
          }
        };
        MemoryQueueTest.workerPromise = queue.consume(callback, undefined);
      });
    };
    await run(true);
    assert.strictEqual(op, 1, 'It should have been run in parallel so op=0 as *2 will happen before =1"');
    await run(false);
    assert.strictEqual(op, 2, 'It should have been run in parallel so op=2 as *2 will happen after =1"');
  }

  /**
   * Consume a queue whose receiveMessage is replaced, for a duration
   *
   * @param params - queue parameters
   * @param receive - the receiveMessage replacement
   * @param durationMs - how long to consume
   * @returns the number of receives and the time the cancellation took
   */
  async consumeFor(params: any, receive: (call: number) => Promise<any[]>, durationMs: number) {
    const queue: Queue = new MemoryQueue("idle", params);
    queue.initMetrics();
    let calls = 0;
    queue.receiveMessage = async () => receive(++calls);
    queue.deleteMessage = async () => {};
    const consumer = queue.consume(async () => {});
    await this.sleep(durationMs);
    const start = Date.now();
    await consumer.cancel();
    await consumer;
    return { calls, cancelMs: Date.now() - start, queue };
  }

  @test
  async idleConsumerDoesNotSpin() {
    // An empty queue answering immediately (PostgresQueue, AMQPQueue) was polled thousands of times per second
    const { calls } = await this.consumeFor({ idleDelayer: { type: "linear", interval: 50 } }, async () => [], 300);
    assert.ok(calls >= 3 && calls <= 8, `${calls} receives in 300ms, expected about 6`);
  }

  @test
  async idleDelayBacksOffUpToTheMaximum() {
    const queue = new MemoryQueue("idle", {} as any);
    // Default: exponential from 50ms
    assert.deepStrictEqual(
      [1, 2, 3, 4].map(n => queue.getIdleDelay(n)),
      [50, 100, 200, 400]
    );
    assert.strictEqual(new MemoryQueueParameters().load().maxIdleDelay, 250);
    // 10, 20, 40 then capped at 40ms: about 3 + (400 - 70) / 40 receives
    const { calls } = await this.consumeFor(
      { idleDelayer: { type: "exponential", interval: 10 }, maxIdleDelay: 40 },
      async () => [],
      400
    );
    assert.ok(calls >= 7 && calls <= 14, `${calls} receives in 400ms, expected about 11`);
  }

  @test
  async longPollingIsNotDelayed() {
    // A receive already waiting longer than the idle delay is not followed by an extra wait
    const { calls } = await this.consumeFor(
      { idleDelayer: { type: "linear", interval: 50 } },
      async () => {
        await this.sleep(100);
        return [];
      },
      560
    );
    assert.ok(calls >= 5, `${calls} receives in 560ms, expected 5 or 6`);
  }

  @test
  async cancelDuringIdleWait() {
    const { calls, cancelMs } = await this.consumeFor(
      { idleDelayer: { type: "linear", interval: 10000 }, maxIdleDelay: 10000 },
      async () => [],
      50
    );
    assert.strictEqual(calls, 1);
    assert.ok(cancelMs < 1000, `cancel took ${cancelMs}ms, the idle wait should be interrupted`);
  }

  @test
  async cancelDuringReceiveSkipsTheIdleWait() {
    // The receive in progress when cancelling returns no message: the loop ends without the idle wait
    const queue: Queue = new MemoryQueue("idle", {
      idleDelayer: { type: "linear", interval: 10000 },
      maxIdleDelay: 10000
    } as any);
    queue.initMetrics();
    queue.receiveMessage = async () => {
      await this.sleep(100);
      return [];
    };
    const consumer = queue.consume(async () => {});
    await this.sleep(50);
    const start = Date.now();
    await consumer.cancel();
    await consumer;
    assert.ok(Date.now() - start < 1000, `the consumer ended ${Date.now() - start}ms after the cancellation`);
  }

  /**
   * Cancel a consumer while it processes the messages of its first receive
   *
   * @param params - queue parameters
   * @param callback - the callback of the consumer, given the consumer to cancel it itself
   * @param messages - number of messages of the first receive
   * @returns what was deleted and logged, and the time the cancellation took
   */
  async cancelWhileProcessing(
    params: any,
    callback: (event: any, consumer: { cancel: () => Promise<void> }) => Promise<void>,
    messages: number = 1
  ) {
    const queue: Queue = new MemoryQueue("stopping", { maxConsumers: 1, ...params });
    queue.initMetrics();
    const deleted: string[] = [];
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    let calls = 0;
    queue.receiveMessage = async () =>
      ++calls === 1 ? [...Array(messages).keys()].map(id => ({ ReceiptHandle: `m${id}`, Message: { id } })) : [];
    queue.deleteMessage = async id => {
      deleted.push(id);
    };
    const consumer = queue.consume(event => callback(event, consumer));
    await this.sleep(20);
    const start = Date.now();
    await consumer.cancel();
    return { deleted, logs, cancelMs: Date.now() - start, calls, consumer };
  }

  @test
  async cancelWaitsForTheMessagesBeingProcessed() {
    // The application stops once its consumers are cancelled: a callback still running would be cut
    for (const workerParallelism of [true, false]) {
      const done: number[] = [];
      const { deleted, calls } = await this.cancelWhileProcessing(
        { workerParallelism },
        async event => {
          await this.sleep(100);
          done.push(event.id);
        },
        2
      );
      assert.deepStrictEqual(done, [0, 1], `workerParallelism ${workerParallelism}`);
      assert.deepStrictEqual(deleted, ["m0", "m1"]);
      // No receive started while waiting
      assert.strictEqual(calls, 1);
    }
  }

  @test
  async cancelFromACallbackDoesNotWaitForItself() {
    let cancelled = false;
    const { cancelMs, deleted } = await this.cancelWhileProcessing({}, async (_event, consumer) => {
      await consumer.cancel();
      cancelled = true;
    });
    assert.strictEqual(cancelled, true);
    assert.ok(cancelMs < 1000, `cancel took ${cancelMs}ms`);
    assert.deepStrictEqual(deleted, ["m0"]);
  }

  @test
  async cancelWaitsForStopTimeoutAtMost() {
    const parameters = useCore().getParameters();
    const stopTimeout = parameters.stopTimeout;
    try {
      parameters.stopTimeout = 50;
      let ended = false;
      const { cancelMs, logs, consumer } = await this.cancelWhileProcessing({}, async () => {
        await this.sleep(400);
        ended = true;
      });
      assert.strictEqual(ended, false);
      assert.ok(cancelMs >= 40 && cancelMs < 350, `cancel took ${cancelMs}ms`);
      assert.deepStrictEqual(logs, [
        "ERROR stopping: messages are still being processed 50ms after the consumer was cancelled (stopTimeout): it ends without them"
      ]);
      await consumer;

      // 0 waits without limit, as for the services
      parameters.stopTimeout = 0;
      let finished = false;
      const unlimited = await this.cancelWhileProcessing({}, async () => {
        await this.sleep(150);
        finished = true;
      });
      assert.strictEqual(finished, true);
      assert.deepStrictEqual(unlimited.logs, []);
      assert.deepStrictEqual(unlimited.deleted, ["m0"]);
    } finally {
      parameters.stopTimeout = stopTimeout;
    }
  }

  @test
  async messagesReceivedByACancelledConsumerAreGivenBack() {
    const run = async (stop: boolean) => {
      const queue = await this.addService(MemoryQueue, { maxConsumers: 1 }, `stopping-${stop}`);
      queue.log = (() => {}) as any;
      const released: string[] = [];
      (queue as any).messageReleased = async (receipt: any) => {
        released.push(receipt.ReceiptHandle);
      };
      let calls = 0;
      queue.receiveMessage = async () => {
        await this.sleep(80);
        return ++calls === 1 ? [{ ReceiptHandle: "late", Message: {} as any }] : [];
      };
      queue.deleteMessage = async () => {};
      let processed = 0;
      const consumer = queue.consume(async () => {
        processed++;
      });
      await this.sleep(20);
      // The receive in progress is not waited for
      await consumer.cancel();
      if (stop) await queue.stop();
      await consumer;
      assert.strictEqual(calls, 1);
      return { processed, released };
    };
    // The application stops: what the receive returns is not processed while the services stop
    assert.deepStrictEqual(await run(true), { processed: 0, released: ["late"] });
    // Only the consumer is cancelled: its callback is not called once the cancel is done either
    assert.deepStrictEqual(await run(false), { processed: 0, released: ["late"] });
  }

  @test
  async noCallbackStartsWhileTheCancelWaits() {
    // On SIGTERM the consumers are cancelled, then the services are stopped: the queue still runs meanwhile
    const queue: Queue = new MemoryQueue("sigterm", { maxConsumers: 2 });
    queue.initMetrics();
    queue.log = (() => {}) as any;
    const given: string[] = [];
    // A queue that does not make a message visible again by itself
    (queue as any).messageReleased = Queue.prototype["messageReleased"];
    (queue as any).messageFailed = async (receipt: any) => {
      given.push(receipt.ReceiptHandle);
    };
    queue.deleteMessage = async () => {};
    let calls = 0;
    queue.receiveMessage = async () => {
      const call = ++calls;
      // The first message starts an additional consumer
      if (call === 1) return [{ ReceiptHandle: "first", Message: "first" as any }];
      // Its long poll returns while the callback of the third receive is waited for
      if (call === 2) {
        await this.sleep(80);
        return [{ ReceiptHandle: "late", Message: "late" as any }];
      }
      if (call === 3) return [{ ReceiptHandle: "slow", Message: "slow" as any }];
      await this.sleep(20);
      return [];
    };
    const started: string[] = [];
    const running = new Set<string>();
    const consumer = queue.consume(async (message: any) => {
      started.push(message);
      if (message !== "slow") return;
      running.add(message);
      await this.sleep(200);
      running.delete(message);
    });
    await this.sleep(30);
    assert.deepStrictEqual([started, [...running], calls], [["first", "slow"], ["slow"], 3]);
    await consumer.cancel();
    // What the shutdown relies on: nothing runs, and nothing starts, once the cancel is done
    assert.deepStrictEqual([...running], []);
    await consumer;
    await this.sleep(100);
    assert.deepStrictEqual(started, ["first", "slow"]);
    // As a failed message by default
    assert.deepStrictEqual(given, ["late"]);
    // A consumer cancelled while its callback runs starts no additional consumer after it
    assert.strictEqual(calls, 3);
  }

  @test
  async aMessageGivenBackIsVisibleAtOnce() {
    const queue: MemoryQueue = new MemoryQueue("released", { maxConsumers: 1, expire: 60, timeout: 0.2 } as any);
    queue.initMetrics();
    queue.log = (() => {}) as any;
    const first: any[] = [];
    const cancelled = queue.consume(async message => {
      first.push(message);
    });
    await this.sleep(20);
    // Its receive still waits for a message
    await cancelled.cancel();
    const second: any[] = [];
    const consumer = queue.consume(async message => {
      second.push(message);
    });
    await this.sleep(20);
    await queue.sendMessage({ id: 1 });
    await this.sleep(50);
    await consumer.cancel();
    await Promise.all([cancelled, consumer]);
    // Received by the cancelled consumer, then by the next one without waiting for the 60 seconds of its lock
    assert.deepStrictEqual(first, []);
    assert.deepStrictEqual(second, [{ id: 1 }]);
    assert.strictEqual(await queue.size(), 0);
    // Nothing else receives for the cancelled consumer, whose promise ends
    const wide: MemoryQueue = new MemoryQueue("released-wide", { maxConsumers: 3, timeout: 0.2 } as any);
    wide.initMetrics();
    wide.log = (() => {}) as any;
    let called = 0;
    const alone = wide.consume(async () => {
      called++;
    });
    await this.sleep(20);
    await alone.cancel();
    const receive = vi.spyOn(wide, "receiveMessage");
    await wide.sendMessage({ id: 3 });
    await alone;
    assert.strictEqual(receive.mock.calls.length, 0);
    assert.strictEqual(called, 0);
    assert.strictEqual((await wide.receiveMessage()).length, 1);
    // Not counted as a delivery, and a message deleted meanwhile is ignored
    await queue.sendMessage({ id: 2 });
    const [message] = await queue.receiveMessage();
    await queue["messageReleased"](message);
    assert.strictEqual(queue["_queue"][message.ReceiptHandle].Deliveries, 0);
    await queue.deleteMessage(message.ReceiptHandle);
    await queue["messageReleased"](message);
    assert.strictEqual(await queue.size(), 0);
  }

  @test
  async theConsumerEndsWithTheReceivesOfItsAdditionalConsumers() {
    const queue: Queue = new MemoryQueue("ending", { maxConsumers: 2, idleDelayer: { type: "linear", interval: 10 } });
    queue.initMetrics();
    queue.deleteMessage = async () => {};
    let calls = 0;
    let receiving = 0;
    queue.receiveMessage = async () => {
      const call = ++calls;
      receiving++;
      try {
        if (call === 1) return [{ ReceiptHandle: "m1", Message: {} }];
        // The additional consumer started by the first message waits for the next one
        if (call === 2) await this.sleep(200);
        return [];
      } finally {
        receiving--;
      }
    };
    const consumer = queue.consume(async () => {});
    await this.sleep(50);
    const start = Date.now();
    await consumer.cancel();
    assert.ok(Date.now() - start < 100, "the cancel does not wait for a receive");
    assert.strictEqual(receiving, 1);
    // A receive still in progress would take a message sent to the next consumer of the queue
    await consumer;
    assert.strictEqual(receiving, 0);
  }

  @test
  async additionalConsumerStaysWhileMessagesArrive() {
    // The first message starts a second consumer: it keeps receiving until a receive comes back empty
    const received: number[] = [];
    const { calls } = await this.consumeFor(
      { idleDelayer: { type: "linear", interval: 20 }, maxConsumers: 2 },
      async call => {
        if (call > 6) return [];
        received.push(call);
        return [{ ReceiptHandle: `m${call}`, Message: {} }];
      },
      150
    );
    assert.deepStrictEqual(received, [1, 2, 3, 4, 5, 6]);
    assert.ok(calls > 6, `${calls} receives`);
  }

  @test
  async idleDelayResetsAfterAMessage() {
    // Empty receives wait 20ms, 40ms; the third receive gets a message; the fourth starts the backoff again at 20ms
    const times: number[] = [];
    await this.consumeFor(
      { idleDelayer: { type: "exponential", interval: 20 }, maxConsumers: 1 },
      async call => {
        times.push(Date.now());
        return call === 3 ? [{ ReceiptHandle: "m", Message: {} }] : [];
      },
      200
    );
    assert.ok(times.length >= 5, `${times.length} receives`);
    const gap = times[4] - times[3];
    assert.ok(gap >= 15 && gap < 60, `the wait after the message should be back to 20ms, got ${gap}ms`);
  }

  @test
  async basic() {
    const queue: MemoryQueue = <MemoryQueue>this.queue;
    // For coverage
    assert.strictEqual(queue.getParameters().expire, 1, "1s");
    assert.strictEqual(queue.getParameters().expireMs, 1000, "1s should be convert to ms");
    assert.strictEqual(new MemoryQueueParameters().load().expire, 30, "default should be 30s");
    assert.strictEqual(new MemoryQueueParameters().timeoutMs, 0);
    queue.__clean();
    // Should not have issue with unknown receipt
    await queue.deleteMessage("bouzouf");
    this.stub(queue.getParameters(), "timeoutMs").get(() => 1);
    assert.strictEqual((await queue.receiveMessage()).length, 0);
    // Nothing is eventually consistent in memory: no need for the 1s pauses made for the remote queues
    return this.simple(queue, false, 10);
  }

  @test
  async receiveWithoutTimeoutWaitsForAMessage() {
    const queue: MemoryQueue = <MemoryQueue>this.queue;
    queue.__clean();
    // An expiration of 0 falls back to the default
    assert.strictEqual(new MemoryQueueParameters().load({ expire: 0 }).expireMs, 30000);
    // No timeout: the read is only ended by a message
    assert.strictEqual(queue.getParameters().timeoutMs, 0);
    let received: any[] | undefined;
    const reading = queue.receiveMessage().then(items => (received = items));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.strictEqual(received, undefined, "still waiting");
    await queue.sendMessage({ title: "wake up" });
    await reading;
    assert.deepStrictEqual(
      received!.map(item => item.Message),
      [{ title: "wake up" }]
    );
    // A claimed message is not handed out again before it expires
    assert.deepStrictEqual(await queue.getItem(), []);
    await queue.deleteMessage(received![0].ReceiptHandle);
  }

  @test
  async uuid() {
    const queue: MemoryQueue = <MemoryQueue>this.queue;
    const first = true;
    let callCount = 0;
    // @ts-ignore
    queue._queue = new Proxy(queue._queue, {
      get: (q, prop) => {
        callCount += 1;
        if (callCount === 1) {
          return "plop";
        }
      }
    });
    await queue.sendMessage({});
    assert.strictEqual(callCount, 2);
    await register.metrics();
  }

  @test
  async aMessageOnlyFillsTheData() {
    class Order {
      id: string;
      private _total: number = 0;

      /**
       * @param value - the total
       */
      set total(value: number) {
        this._total = value;
      }

      /**
       * @returns the total
       */
      get total(): number {
        return this._total;
      }

      /**
       * @returns true
       */
      isValid(): boolean {
        return true;
      }
    }
    const message =
      '{"id":"o1","total":3,"extra":{"a":1},"__proto__":{"admin":true},"constructor":{"name":"x"},"isValid":"no","toString":1}';
    const order: any = this.queue.unserialize(message, Order);
    assert.ok(order instanceof Order);
    assert.strictEqual(order.admin, undefined);
    assert.strictEqual(order.constructor, Order);
    assert.strictEqual(order.isValid(), true);
    assert.strictEqual(typeof order.toString, "function");
    assert.strictEqual(order.id, "o1");
    assert.strictEqual(order.total, 3);
    assert.deepStrictEqual(order.extra, { a: 1 });
    assert.deepStrictEqual(this.queue.unserialize("null", Order), new Order());
    assert.deepStrictEqual(this.queue.unserialize('{"id":1}'), { id: 1 });
  }

  @test
  async poisonMessagesAreMovedToTheDeadLetterQueue() {
    const dead = await this.addService(MemoryQueue, { expire: 0.05, timeout: 0.01 }, "Dead");
    const queue = await this.addService(
      MemoryQueue,
      { expire: 0.05, timeout: 0.01, maxDeliveries: 2, deadLetterQueue: "Dead" },
      "Counted"
    );
    // The clock only moves here: a pause of the process between two receives does not end a visibility timeout
    const now = Date.now;
    let clock = now();
    Date.now = () => clock;
    const expire = () => {
      clock += 60;
    };
    try {
      await this.poison(queue, dead, async () => expire());
      assert.strictEqual(await queue.size(), 0);
      // A storage that parses the messages gives their value
      assert.deepStrictEqual(
        await queue["deliver"]([{ receipt: "parsed", deliveries: 1, payload: { title: "parsed" } }]),
        [{ ReceiptHandle: "parsed", Message: { title: "parsed" } }]
      );

      // A message that cannot be read does not hide the next ones, and is moved in its turn
      const logs: string[] = [];
      queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
      queue["_queue"]["broken"] = { Body: "{not json", Claimed: 0, Deliveries: 0, ReceiptHandle: "broken" };
      await queue.sendMessage({ title: "next" });
      for (let delivery = 1; delivery <= 2; delivery++) {
        assert.deepStrictEqual(
          (await queue.receiveMessage(Title)).map(msg => msg.Message),
          [new Title("next")]
        );
        expire();
      }
      // The dead-letter queue is not there: the messages stay
      delete useCore().getServices()["Dead"];
      assert.deepStrictEqual(await queue.receiveMessage(), []);
      assert.strictEqual(await queue.size(), 2);
      useCore().getServices()["Dead"] = dead;
      expire();
      assert.deepStrictEqual(await queue.receiveMessage(), []);
      assert.strictEqual(await queue.size(), 0);
      assert.deepStrictEqual(
        (await Promise.all([dead.receiveMessage(), dead.receiveMessage()])).flat().map(msg => msg.Message),
        ["{not json", { title: "next" }]
      );
      assert.deepStrictEqual(logs, [
        "ERROR Message broken cannot be read, it stays in the queue",
        "ERROR Message broken cannot be read, it stays in the queue",
        "ERROR Message broken cannot be moved to Dead, it stays in the queue",
        `ERROR Message ${logs[3].split(" ")[2]} cannot be moved to Dead, it stays in the queue`,
        "ERROR Message broken moved to Dead: delivered 3 times without being deleted",
        `ERROR Message ${logs[3].split(" ")[2]} moved to Dead: delivered 3 times without being deleted`
      ]);
    } finally {
      Date.now = now;
    }
  }

  @test
  async eachConsumerKeepsItsCallback() {
    const queue = await this.addService(MemoryQueue, { expire: 1, timeout: 0.01, maxConsumers: 1 }, "Shared");
    const seen: any[] = [];
    const first = queue.consume(async event => {
      seen.push(["first", event]);
    });
    // A second consumer of the same queue, with its own callback and prototype, that leaves
    const second = queue.consume(async event => {
      seen.push(["second", event]);
    }, Title);
    await Promise.all([second.cancel(), second.catch(() => {})]);
    await queue.sendMessage({ title: "for the first" });
    for (let i = 0; i < 100 && seen.length === 0; i++) await this.sleep(10);
    await Promise.all([first.cancel(), first.catch(() => {})]);
    assert.deepStrictEqual(seen, [["first", { title: "for the first" }]]);
    assert.ok(!(seen[0][1] instanceof Title));
  }

  @test
  async aLimitOfDeliveriesNeedsADeadLetterQueue() {
    await assert.rejects(
      () => this.addService(MemoryQueue, { maxDeliveries: 3 }, "Unbounded"),
      /Unbounded: maxDeliveries requires deadLetterQueue/
    );
    await assert.rejects(
      () => this.addService(MemoryQueue, { maxDeliveries: 3, deadLetterQueue: "Loop" }, "Loop"),
      /Loop: deadLetterQueue cannot be the queue itself/
    );
  }

  @test
  async aDeadLetterQueueIsAQueueThatDoesNotLeadBack() {
    await assert.rejects(
      () => this.addService(MemoryQueue, { maxDeliveries: 3, deadLetterQueue: "Missing" }, "Orphan"),
      /Orphan: deadLetterQueue 'Missing' is not a queue service/
    );
    // A service that is not a queue
    await assert.rejects(
      () => this.addService(MemoryQueue, { maxDeliveries: 3, deadLetterQueue: "Registry" }, "Misled"),
      /Misled: deadLetterQueue 'Registry' is not a queue service/
    );
    // A cycle, with a queue that is created and with one that is only configured
    const configuration = useCore().getConfiguration();
    this.registerService(new MemoryQueue("Second", new MemoryQueueParameters().load({ deadLetterQueue: "Third" })));
    configuration["Third"] = { type: "Webda/MemoryQueue", deadLetterQueue: "First" };
    try {
      await assert.rejects(
        () => this.addService(MemoryQueue, { maxDeliveries: 3, deadLetterQueue: "Second" }, "First"),
        /First: deadLetterQueue makes a cycle: First -> Second -> Third -> First/
      );
      // A cycle further in the chain is refused as well
      await assert.rejects(
        () => this.addService(MemoryQueue, { maxDeliveries: 3, deadLetterQueue: "Second" }, "Outside"),
        /Outside: deadLetterQueue makes a cycle: Outside -> Second -> Third -> First -> Second/
      );
    } finally {
      delete configuration["Third"];
    }
    // A chain that ends is accepted
    await this.addService(MemoryQueue, {}, "Last");
    await this.addService(MemoryQueue, { maxDeliveries: 1, deadLetterQueue: "Last" }, "Middle");
    await this.addService(MemoryQueue, { maxDeliveries: 1, deadLetterQueue: "Middle" }, "Start");
  }

  @test
  async aConsumerSurvivesAFailedCallbackAndAnUnreadableMessage() {
    const queue = await this.addService(MemoryQueue, { expire: 0.05, timeout: 0.01 }, "Failing");
    await this.consumeFailures(queue, async body => {
      queue["_queue"]["raw"] = { Body: body, Claimed: 0, Deliveries: 0, ReceiptHandle: "raw" };
    });
  }

  @test
  async aQueueThatCannotBeReachedDoesNotFailTheMetrics() {
    const queue = await this.addService(MemoryQueue, {}, "Unreachable");
    const logs: string[] = [];
    queue.log = ((level: string, ...args: any[]) => logs.push(`${level} ${args[0]}`)) as any;
    queue.size = async () => {
      throw new Error("Not connected");
    };
    await register.metrics();
    assert.deepStrictEqual(logs, ["WARN Cannot read the number of pending messages"]);
  }
}

@suite
class MemoryQueueParametersChangeTest extends WebdaApplicationTest {
  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: { Queue: { type: "Webda/MemoryQueue", workerDelayer: { type: "exponential", interval: 3 } } }
    };
  }

  @test
  async delayersFollowTheirParameters() {
    const queue: any = useCore().getServices()["Queue"];
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.strictEqual(queue.delayer(2), 6);
    assert.deepStrictEqual(
      await changeParameters({
        Queue: { workerDelayer: { type: "exponential", interval: 7 }, idleDelayer: { type: "linear", interval: 11 } }
      }),
      []
    );
    assert.strictEqual(queue.delayer(2), 14);
    assert.strictEqual(queue.getIdleDelay(2), 11);
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(queue.delayer(2), 6);
    assert.strictEqual(queue.getIdleDelay(1), 50);
  }

  @test
  async theStopOfAServiceWaitsForTheCallbacksItTracks() {
    const queue: any = new MemoryQueue("tracked", {} as any);
    const parameters: any = useCore().getParameters();
    const { stopTimeout } = parameters;
    try {
      parameters.stopTimeout = 250;
      assert.strictEqual(queue.getStopTimeout(), 0);
      let release: () => void = () => {};
      queue.trackCallback(new Promise<void>(resolve => (release = resolve)));
      // The application gives the service the time its callbacks have
      assert.strictEqual(queue.getStopTimeout(), 250);
      let waited = false;
      const wait = queue.waitForTrackedCallbacks().then(() => (waited = true));
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.strictEqual(waited, false);
      release();
      await wait;
      assert.strictEqual(queue.getStopTimeout(), 0);
      // A callback that is left is not waited for again
      parameters.stopTimeout = 20;
      queue.trackCallback(new Promise<void>(() => {}));
      await queue.waitForTrackedCallbacks();
      assert.strictEqual(queue.getStopTimeout(), 0);
      // The default of the application
      delete parameters.stopTimeout;
      const failed = Promise.reject(new Error("callback"));
      queue.trackCallback(failed);
      assert.strictEqual(queue.getStopTimeout(), 30000);
      await queue.waitForTrackedCallbacks();
      assert.strictEqual(queue.getStopTimeout(), 0);
    } finally {
      parameters.stopTimeout = stopTimeout;
    }
  }
}
